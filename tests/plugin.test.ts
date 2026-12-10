import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { Agent } from "../src/agent.ts";
import {
  authorizePlan,
  planAccessToken,
  planResource,
} from "../src/chatgpt-auth.ts";
import { missionHttp } from "../src/mcp.ts";
import { git } from "../src/git.ts";
import { proposalDigest } from "../src/mission.ts";
import { PluginRunner } from "../src/plugin-runner.ts";
import { Store } from "../src/store.ts";
import type { Mission } from "../src/types.ts";

test("OAuth grants and refreshes authorize only plan-backed roles, and a failed stream never falls back to a paid key", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "taskgraph-auth-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const oldDir = process.env.TASKGRAPH_AUTH_DIR;
  process.env.TASKGRAPH_AUTH_DIR = dir;
  t.after(() => {
    if (oldDir === undefined) delete process.env.TASKGRAPH_AUTH_DIR;
    else process.env.TASKGRAPH_AUTH_DIR = oldDir;
  });
  const rawFetch = globalThis.fetch,
    issuer = "https://auth.openai.com";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), alg: "RS256", kid: "test" };
  const calls: string[] = [];
  let authorization: URL;
  let refreshes = 0,
    failStream = false;
  let askDuringTurn = false;
  const directScopes =
    "resource.invoke offline_access openid chatgpt.tokens.use.direct";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "127.0.0.1") return rawFetch(input, init);
      if (url.href === issuer + "/.well-known/jwks.json")
        return Response.json({ keys: [jwk] });
      if (url.href === issuer + "/api/accounts/oauth/token") {
        const params = new URLSearchParams(String(init!.body));
        assert.equal(params.get("resource"), planResource);
        assert.equal(params.get("client_id"), "oaiapp_fixture");
        if (params.get("grant_type") === "refresh_token") {
          refreshes++;
          assert.equal(params.get("refresh_token"), "fixture-refresh");
          return Response.json({
            access_token: "renewed",
            refresh_token: "rotated",
            expires_in: 3600,
            token_type: "Bearer",
          });
        }
        assert.equal(
          params.get("redirect_uri"),
          authorization.searchParams.get("redirect_uri"),
        );
        const id = await new SignJWT({
          nonce: authorization.searchParams.get("nonce"),
        })
          .setProtectedHeader({ alg: "RS256", kid: "test" })
          .setIssuer(issuer)
          .setAudience("oaiapp_fixture")
          .setSubject("fixture-subject")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        return Response.json({
          access_token: "first",
          refresh_token: "fixture-refresh",
          expires_in: 3600,
          token_type: "Bearer",
          scope: directScopes,
          id_token: id,
        });
      }
      if (url.href === planResource + "/responses") {
        calls.push("plan");
        assert.equal(
          new Headers(init!.headers).get("authorization"),
          "Bearer renewed",
        );
        const payload = JSON.parse(String(init!.body));
        assert.equal(payload.store, false);
        assert.equal(payload.stream, true);
        assert.ok(payload.instructions.includes("Return valid JSON"));
        assert.equal(payload.input[0].role, "user");
        const event = failStream
          ? {
              type: "response.failed",
              response: {
                error: { code: "subscription_sharing_usage_limit_exceeded" },
              },
            }
          : {
              type: "response.completed",
              response: {
                output: askDuringTurn && payload.tools && !payload.input.some((m: {content: string}) => m.content === "The orchestrator answered.") ? [
                  { type: "function_call", name: "send_mission_message", call_id: "fixture-call",
                    arguments: JSON.stringify({ text: "Which file?", reply_to: null, request_reply: true }) },
                ] : [
                  {
                    type: "message",
                    content: [{ type: "output_text", text: '{"ok":true}' }],
                  },
                ],
              },
            };
        return new Response(
          "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      assert.equal(
        url.href,
        "https://reviewer.example.invalid/v1/chat/completions",
      );
      assert.equal(
        new Headers(init!.headers).get("authorization"),
        "Bearer fixture-review-key",
      );
      calls.push("reviewer");
      return Response.json({
        choices: [
          { message: { content: '{"ok":true}' }, finish_reason: "stop" },
        ],
      });
    },
  );
  let ready!: (link: string) => void;
  const link = new Promise<string>((ok) => {
    ready = ok;
  });
  const login = authorizePlan(ready);
  const redirect = await rawFetch(await link, { redirect: "manual" });
  authorization = new URL(redirect.headers.get("location")!);
  assert.equal(
    authorization.searchParams.get("client_id"),
    "dynamic_agent_client",
  );
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
  const callback = new URL(authorization.searchParams.get("redirect_uri")!);
  callback.search = new URLSearchParams({
    state: "wrong",
    code: "fixture",
    client_id: "oaiapp_fixture",
  }).toString();
  assert.equal((await rawFetch(callback)).status, 400);
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  assert.equal((await rawFetch(callback)).status, 200);
  await login;
  assert.equal(await planAccessToken(), "first");
  const vaultFile = join(dir, "account.sqlite");
  assert.equal(statSync(vaultFile).mode & 0o777, 0o600);
  const db = new DatabaseSync(vaultFile);
  db.exec("UPDATE login SET grant=json_set(grant,'$.expires',0)");
  db.close();
  assert.deepEqual(await Promise.all([planAccessToken(), planAccessToken()]), [
    "renewed",
    "renewed",
  ]);
  assert.equal(refreshes, 1);
  const store = new Store(dir, true);
  t.after(() => store.close());
  const m = {
    models: {},
    version: 0,
    head: "candidate",
    revision: "revision",
    project: { maxModelCalls: 10 },
    routing: {
      project: "booking",
      primary: { provider: "chatgpt-plan", model: "account-model" },
      reviewer: {
        profile: "independent",
        model: "review-model",
        url: "https://reviewer.example.invalid/v1",
        keyEnv: "TASKGRAPH_FIXTURE_KEY",
      },
    },
  } as Mission;
  store.persist(m, "test");
  const priorKey = process.env.TASKGRAPH_FIXTURE_KEY;
  process.env.TASKGRAPH_FIXTURE_KEY = "fixture-review-key";
  t.after(() => {
    if (priorKey === undefined) delete process.env.TASKGRAPH_FIXTURE_KEY;
    else process.env.TASKGRAPH_FIXTURE_KEY = priorKey;
  });
  const schema = z.object({ ok: z.boolean() });
  for (const role of ["orchestrator", "worker", "browser", "scrutiny"] as const)
    assert.deepEqual(
      await new Agent(store, m, role, "Role assignment").ask("Report", schema),
      { ok: true },
    );
  askDuringTurn = true;
  const worker = new Agent(store, m, "worker", "Role assignment");
  let sent = false;
  worker.channel = {
    sync: async () => sent ? "The orchestrator answered." : undefined,
    observe: async () => {},
    needsAttention: () => false,
    finish: () => true,
    send(body) { assert.equal(body.text, "Which file?"); sent = true; },
  };
  assert.deepEqual(await worker.ask("Report", schema), { ok: true });
  assert.ok(sent);
  failStream = true;
  await assert.rejects(
    new Agent(store, m, "worker", "Role assignment").ask("Report", schema),
    /subscription_sharing_usage_limit_exceeded/,
  );
  assert.deepEqual(calls, ["plan", "plan", "plan", "reviewer", "plan", "plan", "plan"]);
  assert.doesNotMatch(
    JSON.stringify(store.events()),
    /fixture-review-key|fixture-refresh|Bearer renewed/,
  );
});

test("authenticated HTTP advertises only registered project tools and rejects unknown missions and foreign origins", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "taskgraph-http-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "runner.json");
  writeFileSync(
    config,
    JSON.stringify({
      stateDir: dir,
      projects: { booking: { repo: ".", manifest: "project.json" } },
      primary: { provider: "chatgpt-plan", model: "account-model" },
      reviewers: {
        independent: {
          model: "review-model",
          url: "https://reviewer.example.invalid/v1",
          keyEnv: "TASKGRAPH_FIXTURE_KEY",
        },
      },
    }),
  );
  const runner = new PluginRunner(config);
  t.after(() => runner.close());
  const token = "private-transport-test-token".repeat(2);
  const server = missionHttp(runner, token);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = new URL("http://127.0.0.1:" + address.port + "/mcp");
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  assert.equal(
    (
      await fetch(url, {
        method: "POST",
        headers: {
          origin: "https://untrusted.example",
          authorization: "Bearer " + token,
        },
      })
    ).status,
    403,
  );
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: {
          authorization: "Bearer " + token,
          origin: "https://claude.ai",
        },
      },
    }),
  );
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map((x) => x.name).sort(), [
    "approve_and_start",
    "attach_review_source",
    "decide_finding",
    "delegate_mission",
    "dispatch_agent",
    "get_mission",
    "list_projects",
    "mission_decision",
    "open_mission",
    "plan_mission",
    "read_mission_messages",
    "register_project",
    "resume_mission",
    "review_mission",
    "scope_mission",
    "send_mission_message",
    "submit_correction",
    "submit_plan",
  ]);
  const missing = await client.callTool({
    name: "get_mission",
    arguments: { mission_id: "41222aa5-a323-41cb-abb3-961140f9f879" },
  });
  assert.equal(missing.isError, true);
  const unknown = await client.callTool({
    name: "plan_mission",
    arguments: {
      project: "../other",
      brief: "Example",
      request_id: "41222aa5-a323-41cb-abb3-961140f9f879",
      reviewer_profile: "independent",
    },
  });
  assert.equal(unknown.isError, true);
  assert.doesNotMatch(
    readFileSync(config, "utf8"),
    /private-transport-test-token/,
  );
});

test(
  "a missing plan grant blocks the draft and a replayed approval launches only the pinned route",
  { timeout: 20_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "taskgraph-recovery-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const env = {
      TASKGRAPH_AUTH_DIR: join(dir, "auth"),
      TASKGRAPH_HOME: join(dir, "registry"),
      TASKGRAPH_TEST_REVIEW_KEY: "fixture",
    };
    for (const [name, value] of Object.entries(env)) {
      const previous = process.env[name];
      process.env[name] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      });
    }
    const example = join(import.meta.dirname, "../examples/booking"),
      source = join(dir, "source");
    cpSync(join(example, "app"), source, { recursive: true });
    git(source, "init", "-qb", "main");
    git(source, "add", ".");
    git(source, "commit", "-qm", "starter");
    const config = join(dir, "runner.json");
    writeFileSync(
      config,
      JSON.stringify({
        stateDir: "runs",
        projects: {
          booking: { repo: source, manifest: join(example, "project.json") },
        },
        primary: { provider: "chatgpt-plan", model: "account-model" },
        reviewers: {
          review: {
            model: "external-review",
            url: "https://reviewer.example.invalid/v1",
            keyEnv: "TASKGRAPH_TEST_REVIEW_KEY",
          },
        },
      }),
    );
    const runner = new PluginRunner(config);
    t.after(() => runner.close());
    const request = "41222aa5-a323-41cb-abb3-961140f9f879";
    const first = runner.plan(request, "booking", "Make a booking.", "review");
    const duplicate = runner.plan(
      request,
      "booking",
      "Make a booking.",
      "review",
    );
    assert.equal(first.mission_id, duplicate.mission_id);
    assert.throws(
      () => runner.plan(request, "booking", "A different goal", "review"),
      /different brief/,
    );
    const store = runner.open(first.mission_id);
    t.after(() => store.close());
    while (!store.read().blocked) await delay(50);
    const m = store.read();
    assert.match(m.blocked!, /Authorize this runner/);
    assert.equal(
      store
        .events()
        .filter(
          (e) => e.kind === "session_started" && e.data.role === "scrutiny",
        ).length,
      0,
    );
    m.stage = "approval";
    m.blocked = null;
    m.contract.assertions = [
      {
        id: "CONFIRM",
        outcome: "A booking shows confirmation",
        visibleText: "Booking confirmed",
        afterReload: false,
      },
    ];
    m.revision = proposalDigest(m);
    const changed = structuredClone(m);
    changed.routing!.reviewer.model = "different-model";
    assert.notEqual(proposalDigest(changed), m.revision);
    store.saveProposal(m);
    store.db.prepare("INSERT OR IGNORE INTO signal VALUES ('pause')").run();
    await assert.rejects(runner.approve(m.id, "0".repeat(64)), /stale/);
    await Promise.all([
      runner.approve(m.id, m.revision),
      runner.approve(m.id, m.revision),
    ]);
    while (!store.read().paused) await delay(50);
    assert.equal(store.read().approved, m.revision);
    assert.equal(store.events().filter((e) => e.kind === "approve").length, 1);
  },
);
