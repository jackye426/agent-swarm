import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { assignAgent, clientView } from "../src/client-orchestration.ts";
import { git } from "../src/git.ts";
import { missionHttp } from "../src/mcp.ts";
import { initialize, proposalDigest, step } from "../src/mission.ts";
import { missionMessages, openQuestions } from "../src/mission-messages.ts";
import { mainOrchestrator } from "../src/main-orchestrator.ts";
import { PluginRunner } from "../src/plugin-runner.ts";
import { QuestionEvents, questionEvent } from "../src/question-events.ts";
import type { DispatchRole } from "../src/types.ts";

const example = join(import.meta.dirname, "../examples/importer");
const agents = {
  single: {
    path: "record.mjs",
    test: "test/record.test.mjs",
    expected: { savedId: "R-17", savedName: "Fern Lake" },
    code: "export function toRecord(id, name) { return { id, name }; }",
  },
  batch: {
    path: "batch.mjs",
    test: "test/batch.test.mjs",
    expected: {
      enabled: true,
      count: 2,
      firstId: "R-17",
      lastName: "Iris Hill",
    },
    code: "export const batchEnabled = true; export function batchRows(rows) { return rows; }",
  },
  repair: {
    path: "storage.mjs",
    test: "test/storage.test.mjs",
    expected: { singleId: "R-17", lastId: "R-29" },
    code: "export function rowsToStore(rows) { return rows; }",
  },
};
function feature(id: keyof typeof agents) {
  return {
    id,
    skill: "records",
    files: [agents[id].path],
    dependsOn: [],
    description: "Preserve the input fields in the " + id + " case.",
    expectedBehavior: "Store each requested record exactly.",
    verificationSteps: "Check the output and persisted records.",
  };
}

async function listen(t: TestContext, server: Server) {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

test(
  "a delegated worker and orchestrator initiate independently and finish their exchange across a killed worker process",
  { timeout: 60_000 },
  async (t) => {
    if (
      spawnSync("bwrap", [
        "--unshare-user",
        "--ro-bind",
        "/",
        "/",
        "--",
        "/bin/true",
      ]).status !== 0
    )
      return t.skip("requires a working Bubblewrap sandbox");
    const dir = mkdtempSync(join(tmpdir(), "taskgraph-conversation-"));
    const repo = join(dir, "repo");
    cpSync(join(example, "app"), repo, { recursive: true });
    git(repo, "init", "-qb", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Conversation fixture");
    let release!: () => void;
    const untilRestart = new Promise<void>((resolve) => {
      release = resolve;
    });
    let restarted = false;
    const url = await listen(
      t,
      createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { messages, tools } = JSON.parse(
          Buffer.concat(chunks).toString(),
        );
        const prompts: string[] = messages
          .filter((m: { role: string }) => m.role === "user")
          .map((m: { content: string }) => m.content);
        type Item = {
          id: string;
          text: string;
          sender: string;
          reply_to: string | null;
        };
        let content, tool;
        let toolName="send_mission_message";
        if (!tools || tools.some((t:{function:{name:string}})=>t.function.name==="inspect_repository")) {
          const info = JSON.parse(
            prompts
              .findLast(
                (p) =>
                  p.includes('"replyRequired"') && p.includes('"conversation"'),
              )!
              .split("\nResponse schema:")[0],
          );
          assert.ok(
            info.history.some(
              (event: { excerpt?: string }) =>
                event.excerpt === "prior evidence from the main mission",
            ),
          );
          const history: Item[] = info.conversation;
          const question = history.find((m) =>
            info.replyRequired.includes(m.id),
          );
          if (
            history.some((x) => x.sender === "orchestrator") &&
            history.some((x) => x.sender === "worker") &&
            !restarted
          )
            await untilRestart;
          const hasInspection=messages.some((m:{role:string,content?:string})=>m.role==="tool" && m.content?.includes("function toRecord"));
          if (question && history.some(x=>x.sender==="orchestrator")) {
            if (!hasInspection) {
              toolName="inspect_repository";
              tool={path:"record.mjs",needle:"function toRecord"};
            } else content={text:"Keep the supplied ID including its prefix.",request_reply:false};
          } else if (question) {
            content={text:"Which behavior are you testing?",request_reply:true};
          } else {
            content={next:info.feature&&!history.some(x=>x.sender==="orchestrator")
              ? {action:"send",text:"Which behavior are you testing?",reply_to:null,request_reply:true}
              : {action:"continue"}};
          }
        } else {
          const history: Item[] = prompts
            .filter((p) => p.startsWith("Shared mission conversation."))
            .flatMap((p) => JSON.parse(p.slice(p.indexOf("\n") + 1)));
          const proactive = history.find(
            (m) => m.text === "Which behavior are you testing?",
          );
          if (
            history.some((x) => x.sender === "orchestrator") &&
            history.some((x) => x.sender === "worker") &&
            !restarted
          )
            await untilRestart;
          if (!history.some((m) => m.text === "How should I store the ID?")) {
            // Hold the first worker response in flight until the proactive owner message is durable.
            for (let i = 0; i < 300 && !missionMessages(store, m.revision).some(x => x.sender === "orchestrator"); i++) await delay(20);
            assert.ok(missionMessages(store, m.revision).some(x => x.sender === "orchestrator"));
            tool = {
              text: "How should I store the ID?",
              reply_to: null,
              request_reply: true,
            };
          } else if (
            proactive &&
            !history.some((m) => m.reply_to === proactive.id)
          ) {
            tool = {
              text: "I will test the persisted ID.",
              reply_to: proactive.id,
              request_reply: false,
            };
          } else {
            assert.ok(
              history.some(
                (m) => m.text === "Keep the supplied ID including its prefix.",
              ),
            );
            const task = prompts.findLast((p) =>
              p.includes("\nResponse schema:"),
            )!;
            const item = agents.single;
            if (task.includes("Use Bash to complete"))
              content = { handoff: null };
            else if (task.includes("Design ONE"))
              content = {
                path: item.test,
                title: "Keep supplied ID",
                expected: item.expected,
              };
            else if (task.includes("Implement the smallest"))
              content = {
                files: [{ path: item.path, content: item.code }],
                expectedBehavior: "Retain supplied ID",
              };
            else
              content = {
                outcome: "success",
                completed: "Checked stored record.",
                remaining: [],
                issues: [],
                skillFeedback: {
                  followed: true,
                  deviations: [],
                  suggestions: [],
                },
              };
          }
        }
        const message = tool
          ? {
              tool_calls: [
                {
                  function: {
                    name: toolName,
                    arguments: JSON.stringify(tool),
                  },
                },
              ],
            }
          : { content: JSON.stringify(content) };
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            choices: [{ message }],
            usage: { total_tokens: 3 },
          }),
        );
      }),
    );
    const store = initialize(
      join(dir, "mission"),
      repo,
      { text: "Persist the supplied fields" },
      join(example, "project.json"),
      {
        project: "importer",
        primary: { provider: "local", model: "fixture", url },
        reviewer: {
          profile: "independent",
          model: "fixture",
          url,
          keyEnv: "UNUSED",
        },
      },
      { project: "importer", reviewerProfile: "independent" },
    );
    const m = store.read();
    m.contract = {
      assertions: [
        { id: "SINGLE", outcome: "Persist ID", evidenceCase: "SINGLE" },
      ],
    };
    m.milestones = [
      {
        id: "import",
        title: "Persist",
        features: [{ ...feature("single"), fulfills: ["SINGLE"] }],
      },
    ];
    m.approved = m.revision = proposalDigest(m);
    m.delegation = { revision: m.revision };
    m.stage = "worker";
    store.persist(m, "test_approved");
    const owner = mainOrchestrator(store, m);
    store.event("workflow_result", {revision: m.revision, action: "inspect", path:"record.mjs", excerpt:"prior evidence from the main mission"});
    const assigned = await assignAgent(
      store,
      m.version,
      m.revision,
      "worker",
      "single",
      "runner",
    );
    const program =
      "import {Store} from './src/store.ts'; import {step} from './src/mission.ts'; const s=new Store(process.argv[1]);try{await step(s,s.read().version,process.argv[2])}finally{s.close()}";
    const launch = () =>
      spawn(
        process.execPath,
        ["--input-type=module", "-e", program, store.dir, assigned.id],
        { cwd: join(import.meta.dirname, ".."), stdio: "inherit" },
      );
    let child = launch();
    try {
      for (
        let i = 0;
        i < 300 && missionMessages(store, m.revision).length < 2;
        i++
      )
        await delay(35);
      const before = missionMessages(store, m.revision);
      assert.equal(
        before.length,
        2,
        JSON.stringify({
          blocked: store.read().blocked,
          recent: store
            .events()
            .slice(-8)
            .map((e) => ({
              kind: e.kind,
              role: e.data.role,
              reason: e.data.reason,
            })),
        }),
      );
      assert.ok(before.every((msg) => !msg.reply_to && msg.request_reply));
      assert.deepEqual(
        new Set(before.map((msg) => msg.sender)),
        new Set(["worker", "orchestrator"]),
      );
      const stopped = once(child, "exit");
      child.kill("SIGKILL");
      assert.equal((await stopped)[1], "SIGKILL");
      assert.equal(store.read().assignment?.id, assigned.id);
      restarted = true;
      release();
      child = launch();
      assert.equal((await once(child, "exit"))[0], 0);
      const transcript = missionMessages(store, m.revision);
      assert.equal(transcript.length, 4);
      assert.ok(transcript.filter(msg => msg.sender === "orchestrator").every(msg => msg.session === owner.id));
      assert.equal(store.events().filter(e => e.kind === "session_started" && e.data.role === "orchestrator").length, 1);
      assert.ok(transcript.every((msg) => msg.assignment === assigned.id));
      assert.deepEqual(openQuestions(transcript), []);
      assert.ok(
        store
          .events()
          .some(
            (e) =>
              e.kind === "conversation_inspection" &&
              e.data.path === "record.mjs",
          ),
      );
      const workers = transcript.filter((msg) => msg.sender === "worker");
      assert.notEqual(workers[0].session, workers[1].session);
      assert.equal(
        store.events().findLast(e=>e.kind==="handoff_saved")?.data.attempt,
        assigned.id,
        store.read().blocked ?? "",
      );
      assert.equal(store.read().head, m.head);
    } finally {
      release();
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("a chat can inspect a fresh mission before any model route or credential is configured", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "taskgraph-chat-draft-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const oldHome = process.env.TASKGRAPH_HOME;
  process.env.TASKGRAPH_HOME = join(dir, "registry");
  t.after(() => {
    if (oldHome === undefined) delete process.env.TASKGRAPH_HOME;
    else process.env.TASKGRAPH_HOME = oldHome;
  });
  const repo = join(dir, "source");
  cpSync(join(example, "app"), repo, { recursive: true });
  git(repo, "init", "-qb", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Draft planning fixture");
  const config = join(dir, "runner.json");
  writeFileSync(
    config,
    JSON.stringify({
      stateDir: "missions",
      projects: {
        importer: { repo, manifest: join(example, "project.json") },
        other: { repo },
      },
      primary: { provider: "chatgpt-plan" },
      reviewers: { independent: {} },
    }),
  );
  const runner = new PluginRunner(config);
  t.after(() => runner.close());
  const request = randomUUID();
  const unscoped = runner.plan(
    request,
    "other",
    "Inspect record IDs.",
    "independent",
    "client",
  );
  assert.equal(unscoped.project_manifest, null);
  assert.equal(
    runner.plan(
      request,
      "other",
      "Inspect record IDs.",
      "independent",
      "client",
    ).mission_id,
    unscoped.mission_id,
  );
  assert.ok(
    runner
      .status(unscoped.mission_id, undefined, ["fixtures"])
      .inventory?.includes("fixtures/single.mjs"),
  );
  runner.recover();
  const manifest = JSON.parse(
    readFileSync(join(example, "project.json"), "utf8"),
  );
  await assert.rejects(
    runner.scope(unscoped.mission_id, 0, manifest),
    /current/,
  );
  const scoped = await runner.scope(
    unscoped.mission_id,
    unscoped.version,
    manifest,
  );
  assert.equal(scoped.commit, unscoped.commit);
  assert.equal(scoped.project_manifest?.start[0], "node");
  await assert.rejects(
    runner.scope(scoped.mission_id, unscoped.version, manifest),
    /current/,
  );
  const draft = runner.plan(
    randomUUID(),
    "importer",
    "Preserve input record IDs.",
    "independent",
    "client",
  );
  assert.equal(draft.stage, "draft");
  await assert.rejects(
    runner.scope(draft.mission_id, draft.version, manifest),
    /per-mission scope/,
  );
  assert.equal(draft.reviewer_profile, "independent");
  assert.equal(draft.primary_model, undefined);
  assert.ok(draft.inventory?.includes("storage.mjs"));
  const store = runner.open(draft.mission_id);
  t.after(() => store.close());
  runner.recover();
  await assert.rejects(step(store), /active chat/);
  assert.deepEqual(
    store.events().map((e) => e.kind),
    ["created"],
  );
});

test(
  "two MCP clients orchestrate scoped agents, recover handoffs and repair a failed CLI assertion",
  { timeout: 90_000 },
  async (t) => {
    if (
      spawnSync("bwrap", [
        "--unshare-user",
        "--ro-bind",
        "/",
        "/",
        "--",
        "/bin/true",
      ]).status !== 0
    )
      return t.skip("requires a working Bubblewrap sandbox");
    const dir = mkdtempSync(join(tmpdir(), "taskgraph-chat-led-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const env = {
      TASKGRAPH_HOME: join(dir, "registry"),
      TASKGRAPH_CLIENT_TEST_KEY: "test-reviewer",
    };
    for (const [name, value] of Object.entries(env)) {
      const previous = process.env[name];
      process.env[name] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      });
    }
    const calls: { model: string; keyed: boolean }[] = [];
    const worker = new EventEmitter();
    const started = once(worker, "started"),
      finish = once(worker, "finish");
    t.after(() => {
      worker.emit("finish");
    });
    let partial = true,
      retryVerifier = true;
    const questionId = randomUUID();
    let workerAsked = false;
    let workerReceivedAnswer = false;
    const reviewGuidance = "Check both record formats on this checkpoint.";
    const reviewAnswer = "Use the supplied examples for both formats.";
    let reviewerAsked = false;
    let reviewerReceived = false;
    const modelUrl = await listen(
      t,
      createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { messages, model, tools } = JSON.parse(
          Buffer.concat(chunks).toString(),
        );
        const prompt: string = messages.findLast((m: { role:string; content?: string }) => m.role==="user" && m.content?.includes("\nResponse schema:")).content;
        calls.push({
          model,
          keyed: req.headers.authorization === "Bearer test-reviewer",
        });
        if (calls.length === 1) {
          worker.emit("started");
          await finish;
        }
        let reply;
        if (model === "review") {
          if (retryVerifier) {
            retryVerifier = false;
            res.writeHead(503).end();
            return;
          }
          const incoming = JSON.parse(prompt.split("\nResponse schema:")[0]);
          if (incoming.assignmentGuidance === reviewGuidance) {
            assert.ok(tools.some((t: {function: {name:string}}) => t.function.name === "send_mission_message"));
            if (!reviewerAsked) {
              reviewerAsked = true;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({next:{
                action:"send_mission_message",text:"Which examples should I inspect?",reply_to:null,request_reply:true
              }})}}]}));
              return;
            }
            reviewerReceived = JSON.stringify(messages).includes(reviewAnswer);
            assert.ok(reviewerReceived);
          }
          reply = {
            claims: JSON.parse(prompt.split("\nResponse schema:")[0]).assertions.map((a:{id:string}) => ({
              assertion:a.id, claim:"The approved check succeeded", method:"inspection", source:"project_check",
              quote:"exit 0", verdict:"pass", observation:"The independent check exited successfully.",
            })),
            summary: "Reviewed the current candidate.",
            defects: [],
            coverageNotes: [],
          };
        } else {
          if (workerAsked && JSON.stringify(messages).includes("Keep the prefix.")) workerReceivedAnswer = true;
          if (!workerAsked && JSON.stringify(messages).includes(questionId)) {
            workerAsked = true;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: {
              name: "send_mission_message", arguments: JSON.stringify({ text: "Yes. Should IDs keep their prefix?",
                reply_to: questionId, request_reply: true }),
            } }] } }] }));
            return;
          }
          const data = JSON.parse(
            messages[1].content
              .split("\nResponse schema:")[0]
              .split("\n")
              .at(-1),
          );
          const id = data.feature.id as keyof typeof agents;
          const item = agents[id];
          if (prompt.includes("Use Bash to complete")) reply={handoff:null};
          else if (prompt.includes("Design ONE"))
            reply = {
              path: item.test,
              title: "Observed " + id,
              expected: item.expected,
            };
          else if (prompt.includes("Implement the smallest"))
            reply = {
              files: [{ path: item.path, content: item.code }],
              expectedBehavior: "Preserve the input records.",
            };
          else if (prompt.includes("Hand back")) {
            reply = {
              outcome: partial ? "partial" : "success",
              completed: "Tested the " + id + " behavior.",
              remaining: partial
                ? ["Repeat the batch change in a fresh attempt."]
                : [],
              issues: partial
                ? [
                    {
                      severity: "suggestion",
                      description: "Consider an optional display command.",
                    },
                  ]
                : [],
              skillFeedback: {
                followed: true,
                deviations: [],
                suggestions: [],
              },
            };
            partial = false;
          } else {
            res.writeHead(400).end("Unexpected worker prompt");
            return;
          }
        }
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(model==="review" ? {next:{action:"submit",result:reply}} : reply) } }],
          }),
        );
      }),
    );
    const repo = join(dir, "repo");
    cpSync(join(example, "app"), repo, { recursive: true });
    git(repo, "init", "-qb", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Importer starter");
    const config = join(dir, "runner.json");
    writeFileSync(
      config,
      JSON.stringify({
        stateDir: "missions",
        projects: {
          importer: { repo, manifest: join(example, "project.json") },
        },
        primary: { provider: "local", model: "builder", url: modelUrl },
        reviewers: {
          independent: {
            model: "review",
            url: modelUrl,
            keyEnv: "TASKGRAPH_CLIENT_TEST_KEY",
          },
        },
      }),
    );
    const runner = new PluginRunner(config);
    t.after(() => runner.close());
    const token = "authenticated-client-test-connection".repeat(2);
    const httpUrl = await listen(t, missionHttp(runner, token));
    const stdio = new Client({ name: "stdio-orchestrator-test", version: "1" });
    await stdio.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dirname, "../src/mcp.ts"), "--stdio"],
        env: {
          ...env,
          TASKGRAPH_RUNNER_CONFIG: config,
          PATH: process.env.PATH!,
        },
      }),
    );
    t.after(() => stdio.close());
    const http = new Client({ name: "http-orchestrator-test", version: "1" });
    await http.connect(
      new StreamableHTTPClientTransport(new URL(httpUrl + "/mcp"), {
        requestInit: {
          headers: {
            authorization: "Bearer " + token,
            origin: "https://chatgpt.com",
          },
        },
      }),
    );
    t.after(() => http.close());
    let client = stdio;
    async function call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(JSON.stringify(result.content));
      return result.structuredContent as ReturnType<PluginRunner["status"]> &
        ReturnType<typeof clientView>;
    }
    const open = {
      request_id: randomUUID(),
      project: "importer",
      reviewer_profile: "independent",
      brief: "Store single and batch records accurately.",
    };
    const draft = await call("open_mission", open);
    const mission_id = draft.mission_id;
    assert.equal((await call("open_mission", open)).mission_id, mission_id);
    assert.equal(draft.primary_model, undefined);
    assert.match(draft.files!["GUIDE.md"], /records.json/);
    await assert.rejects(
      call("get_mission", { mission_id, paths: ["../runner.json"] }),
      /scoped/,
    );
    const source = await call("get_mission", {
      mission_id,
      paths: ["storage.mjs"],
    });
    assert.match(source.files!["storage.mjs"], /pending/);
    const assertions = ["SINGLE", "BATCH"].map((id) => ({
      id,
      outcome: "The importer persists the complete input records.",
      evidenceCase: id,
    }));
    const features = [
      { ...feature("single"), fulfills: ["SINGLE"] },
      { ...feature("batch"), fulfills: ["BATCH"] },
    ];
    const plan = {
      mission_id,
      version: draft.version,
      contract: { assertions },
      milestones: [{ id: "import", title: "Import records", features }],
    };
    const bad = structuredClone(plan);
    bad.milestones[0].features[0].files = ["storage.mjs"];
    await assert.rejects(call("submit_plan", bad), /file scope/);
    const proposal = await call("submit_plan", plan);
    assert.equal(proposal.primary_model, "builder");
    assert.equal(proposal.reviewer_model, "review");
    const revision = proposal.revision!;
    const fixed = { mission_id, revision };
    const store = runner.open(mission_id);
    t.after(() => store.close());
    assert.equal((await step(store)).stage,"approval");
    await assert.rejects(
      call("dispatch_agent", {
        ...fixed,
        version: proposal.version,
        role: "worker",
        feature_id: "single",
      }),
      /unavailable/,
    );
    await assert.rejects(
      call("approve_and_start", { mission_id, revision: "0".repeat(64) }),
      /stale/,
    );
    let state = await call("approve_and_start", fixed);
    assert.equal(state.active_assignment, null);
    assert.equal(calls.length, 0);
    assert.deepEqual(
      state.eligible_features.map((f) => f.id),
      ["single", "batch"],
    );
    function args(role: DispatchRole, feature_id?: string) {
      return { ...fixed, version: state.version, role, feature_id };
    }
    async function waitFor(id: string) {
      for (let i = 0; i < 300; i++) {
        const current = await call("get_mission", {
          mission_id,
          assignment_id: id,
        });
        if (current.result) return current;
        await delay(50);
      }
      throw new Error("Assignment did not return a result: " + id);
    }
    async function decide(choice: import("../src/workflow.ts").WorkflowChoice) {
      const r=await call("mission_decision",{...fixed,version:state.version,request_id:randomUUID(),choice});
      for(let i=0;i<240;i++) {
        const v=await call("get_mission",{mission_id});
        if(!v.workflow?.pending && v.version>state.version+1) return v;
        await delay(50);
      }
      throw Error("Missing decision receipt");
    }
    async function run(role: DispatchRole, feature_id?: string) {
      const receipt = await call("dispatch_agent", args(role, feature_id));
      return waitFor(receipt.assignment!.id);
    }
    assert.ok(state.available_roles.includes("cli"));
    await assert.rejects(
      call("dispatch_agent", args("worker", "unknown")),
      /eligible/,
    );
    runner.questions.close();
    runner.questions = new QuestionEvents(runner.index, id => runner.open(id), async (_url, _headers, body) => {
      const event = JSON.parse(body);
      if (event.type === "verification") return { status: 200, body: JSON.stringify({ challenge: event.challenge }) };
      try {
        const { assignment_id, message_id, reply_request_id } = event.data;
        const exchange = runner.readMessages(mission_id, revision, 0).messages;
        const question = exchange.find(entry => entry.id === message_id);
        if (question?.worker_role === "scrutiny") {
          assert.ok((await call("get_mission", {mission_id})).conversation.open_questions.some((q:{id:string})=>q.id===message_id));
          await call("send_mission_message", {...fixed, assignment_id, request_id:reply_request_id, reply_to:message_id, text:reviewAnswer, request_reply:false});
          return { status:202, body:"" };
        }
        assert.equal(exchange.length, 2);
        assert.equal(exchange[1].reply_to, questionId);
        assert.equal(exchange[1].id, message_id);
        assert.equal(exchange[1].assignment, assignment_id);
        const page = await http.callTool({name:"read_mission_messages", arguments:{...fixed, after:exchange[0].seq}});
        assert.deepEqual(page.structuredContent, { messages: [exchange[1]] });
        assert.equal((await call("get_mission", { mission_id })).conversation.open_questions[0].id, message_id);
        await call("send_mission_message", { ...fixed, assignment_id, request_id: reply_request_id,
          text: "Keep the prefix.", reply_to: message_id, request_reply: false });
        worker.emit("answered");
        return {status: 202, body: ""};
      } catch (error) {
        worker.emit("error", error);
        return {status: 422, body: ""};
      }
    });
    await http.request({ method: "events/subscribe", params: { name: questionEvent, arguments: { mission_id },
      delivery: {mode: "webhook", url: "https://example.org/mission-control", secret: "whsec_" + Buffer.alloc(32, 1).toString("base64")} } }, z.object({id: z.string()}));
    const first = args("worker", "batch");
    const receipt = await call("dispatch_agent", first);
    await started;
    await stdio.close();
    client = http;
    const inFlight = await call("dispatch_agent", first);
    assert.equal(inFlight.active_assignment, receipt.assignment!.id);
    assert.equal(inFlight.result, null);
    const contact = { ...fixed, assignment_id: receipt.assignment!.id, request_id: questionId,
      text: "Are you testing the persisted records?", reply_to: null, request_reply: true };
    await call("send_mission_message", contact);
    await call("send_mission_message", contact);
    await assert.rejects(call("send_mission_message", { ...contact, text: "A conflicting resend." }), /different message/);
    await assert.rejects(call("send_mission_message", { ...contact, request_id: randomUUID(), assignment_id: randomUUID() }), /no longer active/);
    const answered = once(worker, "answered");
    worker.emit("finish");
    await answered;
    state = await waitFor(receipt.assignment!.id);
    assert.equal(workerReceivedAnswer, true);
    assert.equal(state.result.outcome, "partial");
    assert.equal(state.stage, "orchestrate");
    assert.notEqual(state.result.candidate, draft.commit);
    assert.equal(state.commit,draft.commit);
    assert.ok(state.result.patchEvidence);
    assert.equal(
      (await call("dispatch_agent", first)).assignment?.id,
      receipt.assignment?.id,
    );
    await assert.rejects(
      call("dispatch_agent", { ...first, feature_id: "single" }),
      /different agent/,
    );
    const unfinished = state.findings.find((f) => f.kind === "unfinished")!;
    const advisory = state.findings.find((f) => f.kind === "advisory")!;
    state = await call("decide_finding", {
      ...fixed,
      version: state.version,
      finding_id: unfinished.id,
      action: "retry",
      reason: "Retry the saved partial handoff.",
    });
    state = await call("decide_finding", {
      ...fixed,
      version: state.version,
      finding_id: advisory.id,
      action: "dismiss",
      reason: "Display commands are outside the brief.",
    });
    state = await run("worker", "batch");
    assert.equal(state.result.kind, "handoff_saved");
    state=await decide({action:"adopt",target:state.result.session,reason:"Adopt batch"});
    runner.recover();
    assert.deepEqual(
      (await call("get_mission", { mission_id })).eligible_features.map(
        (f) => f.id,
      ),
      ["single"],
    );
    // Simulate the MCP process dying after recording the assignment and before launching it.
    const queued = await assignAgent(
      store,
      state.version,
      revision,
      "worker",
      "single",
    );
    const restarted = new PluginRunner(config);
    try {
      restarted.recover();
      state = await waitFor(queued.id);
    } finally {
      restarted.close();
    }
    state=await decide({action:"adopt",target:state.result.session,reason:"Adopt single"});
    assert.ok(state.available_roles.includes("scrutiny"));
    state = await run("cli");
    assert.deepEqual(
      state.result.results.map((r: { verdict: string }) => r.verdict),
      ["fail", "pass"],
    );
    const failed = state.assignment!.id;
    assert.ok(state.available_roles.includes("scrutiny"));
    state = await run("scrutiny");
    assert.match(state.result.reason,/503/);
    assert.equal(state.blocked,null);
    state = await decide({action:"review",role:"scrutiny",target:state.commit,reason:reviewGuidance});
    assert.ok(reviewerAsked && reviewerReceived);
    assert.equal(state.stage,"orchestrate");
    const repair = { ...feature("repair"), dependsOn: ["single", "batch"] };
    await assert.rejects(
      call("submit_correction", {
        ...fixed,
        version: state.version,
        feature: { ...repair, files: ["import.mjs"] },
      }),
      /scope/,
    );
    state = await call("submit_correction", {
      ...fixed,
      version: state.version,
      feature: repair,
    });
    assert.deepEqual(state.eligible_features[0].fulfills, ["SINGLE"]);
    state = await run("worker", "repair");
    state=await decide({action:"adopt",target:state.result.session,reason:"Adopt repair"});
    const repaired = state.commit;
    state = await run("scrutiny");
    assert.equal(state.stage, "orchestrate");
    state = await run("cli");
    state=await decide({action:"finish",reason:"Both validators passed"});
    assert.equal(state.stage, "complete");
    assert.equal(state.result.candidate, repaired);
    assert.deepEqual(
      state.result.results.map((r: { verdict: string }) => r.verdict),
      ["pass", "pass"],
    );
    assert.match(
      (await call("get_mission", { mission_id, assignment_id: failed })).result
        .results[0].observed,
      /pending/,
    );
    assert.deepEqual(
      calls.map((c) => c.keyed),
      calls.map((c) => c.model === "review"),
    );
    assert.equal(
      store
        .events()
        .filter(
          (e) => e.kind === "session_started" && e.data.role === "orchestrator",
        ).length,
      0,
    );
    assert.equal(
      store.events().filter(e=>e.kind==="dispatch_started" && ["worker","cli","scrutiny"].includes(e.data.stage)).length,
      9,
    );
    assert.equal(git(repo, "rev-parse", "HEAD"), draft.commit);
  },
);
