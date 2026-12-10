import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.ts";
import type { Mission } from "../src/types.ts";
import { PluginRunner } from "../src/plugin-runner.ts";
import { missionHttp } from "../src/mcp.ts";
import { postMessage } from "../src/mission-messages.ts";
import { QuestionEvents, questionEvent, workflowEvent } from "../src/question-events.ts";
import {
  publicAddress,
  callbackUrl,
  verifyCallback,
  type WebhookPost,
} from "../src/event-webhook.ts";

test("callback verification requires a public HTTPS destination and an echoed signed challenge", async () => {
  assert.throws(() => callbackUrl("http://example.org/path"));
  for (const address of [
    "127.0.0.1",
    "169.254.1.1",
    "198.18.0.2",
    "::1",
    "::ffff:127.0.0.1",
    "fc00::1",
    "2001:db8::1",
  ])
    assert.equal(publicAddress(address), false, address);
  for (const address of ["8.8.8.8", "2606:4700:4700::1111"])
    assert.equal(publicAddress(address), true);
  const key = "whsec_" + randomBytes(32).toString("base64");
  await assert.rejects(
    verifyCallback(
      async () => ({ status: 200, body: '{"challenge":"wrong"}' }),
      new URL("https://example.org/question"),
      "test",
      key,
    ),
    /challenge/,
  );
});

test("a committed worker question pushes through the MCP subscription and resumes after an interrupted delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "taskgraph-question-"));
  const config = join(dir, "runner.json");
  writeFileSync(
    config,
    JSON.stringify({
      stateDir: dir,
      projects: { example: { repo: dir } },
      primary: {
        provider: "local",
        model: "fixture",
        url: "http://localhost:1",
      },
      reviewers: { independent: {} },
    }),
  );
  const runner = new PluginRunner(config),
    store = new Store(dir, true);
  const mission = randomUUID(),
    assignment = randomUUID(),
    revision = "e".repeat(64),
    worker = randomUUID();
  const m = {
    id: mission,
    version: 0,
    stage: "worker",
    head: "1".repeat(40),
    revision,
    approved: revision,
    client: { project: "example", reviewerProfile: "independent" },
    project: {},
    milestones: [],
    corrections: [],
    handoffs: [],
    reports: [],
    contract: { assertions: [] },
    milestone: 0,
    assignment: {
      id: assignment,
      role: "worker",
      feature: "example",
      revision,
    },
  } as unknown as Mission;
  store.persist(m, "fixture");
  runner.index
    .prepare("INSERT INTO requests VALUES (?,?,?,?)")
    .run(randomUUID(), "fixture", mission, dir);
  const key = randomBytes(32),
    secret = "whsec_" + key.toString("base64");
  const seen: {
    eventId: string;
    data: { message_id: string; reply_request_id: string; question: string };
  }[] = [];
  let challenges = 0;
  const post: WebhookPost = async (_url, headers, body) => {
    const id = headers["webhook-id"],
      stamp = headers["webhook-timestamp"];
    assert.equal(
      headers["webhook-signature"],
      "v1," +
        createHmac("sha256", key)
          .update(id + "." + stamp + "." + body)
          .digest("base64"),
    );
    const event = JSON.parse(body);
    if (event.type === "verification") {
      challenges++;
      return {
        status: 200,
        body: JSON.stringify({ challenge: event.challenge }),
      };
    }
    assert.equal(event.eventId, id);
    assert.equal(event.name, questionEvent);
    assert.equal(event.data.mission_id, mission);
    assert.equal(event.data.assignment_id, assignment);
    assert.equal(event.data.worker_session, worker);
    seen.push(event);
    return { status: seen.length === 1 ? 503 : 202, body: "" };
  };
  const install = () => {
    runner.questions.close();
    runner.questions = new QuestionEvents(
      runner.index,
      (id) => runner.open(id),
      post,
    );
  };
  install();
  const token = "one-private-fixture-user".repeat(2);
  const server = missionHttp(runner, token);
  const port = await new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      resolve(addr.port);
    }),
  );
  async function rpc(method: string, params: object) {
    const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    const json = await response.json();
    assert.equal(json.error, undefined, JSON.stringify(json.error));
    return json.result;
  }
  async function until(check: () => boolean) {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await delay(25);
    }
    assert.ok(check(), "Timed out waiting for event delivery");
  }
  const subscription = {
    name: questionEvent,
    arguments: { mission_id: mission },
    delivery: {
      mode: "webhook",
      url: "https://example.org/pinned-chat",
      secret,
    },
  };
  const request = () =>
    postMessage(store, revision, assignment, "worker", worker, randomUUID(), {
      text: "Which field?",
      reply_to: null,
      request_reply: true,
    });
  try {
    const init = await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "fixture", version: "1" },
    });
    assert.deepEqual(init.capabilities.events, {});
    assert.equal((await rpc("events/list", {})).events[0].name, questionEvent);
    const sub = await rpc("events/subscribe", subscription);
    assert.equal((await rpc("events/subscribe", subscription)).id, sub.id);
    assert.equal(challenges, 1);
    postMessage(store, revision, assignment, "worker", worker, randomUUID(), {
      text: "Progress",
      reply_to: null,
      request_reply: false,
    });
    const question = request();
    await until(() =>
      store
        .events()
        .some((e) => e.kind === "question_delivery" && e.data.status === 503),
    );
    install();
    runner.questions.recover();
    await until(() =>
      store
        .events()
        .some((e) => e.kind === "question_delivery" && e.data.accepted),
    );
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0], seen[1]);
    assert.equal(seen[1].eventId, question.id);
    const answer = {
      mission_id: mission,
      revision,
      assignment_id: assignment,
      request_id: seen[1].data.reply_request_id,
      reply_to: question.id,
      text: "Use the saved field.",
      request_reply: false,
    };
    const reply = await rpc("tools/call", {
      name: "send_mission_message",
      arguments: answer,
    });
    assert.equal(reply.structuredContent.reply_to, question.id);
    assert.deepEqual(
      (
        await rpc("tools/call", {
          name: "send_mission_message",
          arguments: answer,
        })
      ).structuredContent,
      reply.structuredContent,
    );
    await rpc("events/unsubscribe", subscription);
    await rpc("events/unsubscribe", subscription);
    request();
    await delay(120);
    assert.equal(seen.length, 2);
    assert.equal(
      store
        .events()
        .filter(
          (e) =>
            e.kind === "mission_message" && e.data.sender === "orchestrator",
        ).length,
      1,
    );
    assert.ok(!JSON.stringify(store.events()).includes(secret));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    runner.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a persisted handoff wakes Mission Control without an active worker and replays only once",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"taskgraph-observation-"));
  const db=new DatabaseSync(join(dir,"subscriptions.sqlite")), store=new Store(dir,true);
  const id=randomUUID(),rev="c".repeat(64);
  const m={id,version:0,stage:"orchestrate",approved:rev,revision:rev,client:{project:"test",reviewerProfile:"fixture"}} as Mission;
  store.persist(m,"fixture");
  const observed:{eventId:string;data:{sequence:number;candidate:string;observation:string}}[]=[];
  const post:WebhookPost=async(_url,_headers,body)=>{
    const e=JSON.parse(body);
    if(e.type==="verification")return {status:200,body:JSON.stringify({challenge:e.challenge})};
    observed.push(e);
    return {status:202,body:""};
  };
  let events=new QuestionEvents(db,()=>new Store(dir),post,workflowEvent);
  t.after(()=>{events.close();store.close();db.close();rmSync(dir,{recursive:true,force:true});});
  const candidate="1".repeat(40);
  store.event("incomplete_handoff",{revision:rev,candidate,session:randomUUID()});
  const seq=store.events().at(-1)!.seq;
  await events.handle("events/subscribe",{name:workflowEvent,arguments:{mission_id:id},delivery:{mode:"webhook",url:"https://example.org/mission",secret:"whsec_"+randomBytes(32).toString("base64")}});
  for(let i=0;i<100 && !observed.length;i++)await delay(10);
  assert.equal(observed.length,1);
  assert.deepEqual(observed[0].data,{mission_id:id,revision:rev,sequence:seq,observation:"incomplete_handoff",candidate});
  events.close();
  events=new QuestionEvents(db,()=>new Store(dir),post,workflowEvent);events.recover();
  store.event("validation",{revision:rev,candidate,role:"scrutiny"});
  for(let i=0;i<100 && observed.length<2;i++)await delay(10);
  assert.deepEqual(observed.map(e=>e.data.observation),["incomplete_handoff","validation"]);
});
