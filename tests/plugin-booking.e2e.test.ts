import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { git } from "../src/git.ts";
import { exportReview } from "../src/review.ts";
import { PluginRunner } from "../src/plugin-runner.ts";

test(
  "a disconnected plugin mission finds and repairs the booking regression with the alternate key confined to scrutiny",
  { skip: process.env.TASKGRAPH_PLUGIN_LIVE !== "1", timeout: 3_600_000 },
  async (t) => {
    const root = resolve(import.meta.dirname, ".."),
      example = join(root, "examples", "booking");
    const dir = mkdtempSync(
      join(process.env.TASKGRAPH_DEMO_ROOT || tmpdir(), "plugin-booking-"),
    );
    console.log("Plugin mission evidence: " + dir);
    const source = join(dir, "source");
    cpSync(join(example, "app"), source, { recursive: true });
    git(source, "init", "-qb", "main");
    git(source, "add", ".");
    git(source, "commit", "-qm", "Booking starter");
    const input = JSON.parse(
      readFileSync(process.env.TASKGRAPH_RUNNER_CONFIG!, "utf8"),
    );
    const profile =
      process.env.TASKGRAPH_TEST_REVIEWER || Object.keys(input.reviewers)[0];
    const config = join(dir, "runner.json");
    writeFileSync(
      config,
      JSON.stringify({
        primary: input.primary,
        reviewers: { [profile]: input.reviewers[profile] },
        stateDir: dir,
        projects: {
          booking: { repo: source, manifest: join(example, "project.json") },
        },
      }),
      { mode: 0o600 },
    );
    const transportEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        (p): p is [string, string] => p[1] !== undefined,
      ),
    );
    async function connect() {
      const client = new Client({
        name: "booking-plugin-acceptance",
        version: "1.0.0",
      });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [join(root, "src/mcp.ts"), "--stdio"],
          env: {
            ...transportEnv,
            TASKGRAPH_RUNNER_CONFIG: config,
            TASKGRAPH_HOME: join(dir, "registry"),
          },
        }),
      );
      return client;
    }
    let client = await connect();
    t.after(() => client.close());
    async function call(name: string, args: Record<string, unknown>) {
      const out = await client.callTool({ name, arguments: args });
      assert.ok(!out.isError, JSON.stringify(out.content));
      return out.structuredContent as Record<string, unknown>;
    }
    const plan = {
      request_id: randomUUID(),
      project: "booking",
      brief: readFileSync(join(example, "brief.md"), "utf8"),
      reviewer_profile: profile,
    };
    const first = await call("plan_mission", plan);
    const id = first.mission_id as string;
    assert.equal((await call("plan_mission", plan)).mission_id, id);
    const runner = new PluginRunner(config);
    t.after(() => runner.close());
    const store = runner.open(id);
    t.after(() => store.close());
    async function until(stage: string) {
      for (;;) {
        const state = store.read();
        assert.equal(state.blocked, null, state.blocked || "");
        if (state.stage === stage) return state;
        await delay(1000);
      }
    }
    await until("approval");
    const proposal = await call("get_mission", { mission_id: id });
    assert.ok(proposal.proposal);
    const approval = { mission_id: id, revision: proposal.revision };
    assert.equal(
      (await call("approve_and_start", approval)).approved,
      proposal.revision,
    );
    await client.close();
    await until("complete");
    client = await connect();
    assert.equal((await call("approve_and_start", approval)).stage, "complete");
    const report = await client.callTool({
      name: "review_mission",
      arguments: { mission_id: id, assertion_id: "CONFIRM" },
    });
    assert.ok(!report.isError);
    const full = runner.review(id);
    const evidence = full.result.traces.flatMap((a) => a.validation);
    const failure = evidence.find(
      (v) => v.id === "CONFIRM" && v.role === "browser" && v.verdict === "fail",
    );
    assert.ok(failure && failure.candidate !== full.result.commit);
    for (const assertion of ["CONFIRM", "CANCEL"])
      assert.ok(
        evidence.some(
          (v) =>
            v.id === assertion &&
            v.candidate === full.result.commit &&
            v.role === "browser" &&
            v.verdict === "pass",
        ),
      );
    assert.ok(Array.isArray(report.content));
    assert.equal(report.content.filter((c) => c.type === "image").length, 2);
    const events = store.events();
    assert.equal(events.filter((e) => e.kind === "approve").length, 1);
    const requests = events
      .filter((e) => e.kind === "model_request")
      .map((e) => e.data);
    assert.deepEqual(
      [
        ...new Set(
          requests
            .filter((r) => r.provider === "chat-completions")
            .map((r) => r.role),
        ),
      ],
      ["scrutiny"],
    );
    assert.ok(
      requests.every((r) =>
        r.role === "scrutiny"
          ? r.reviewerProfile === profile
          : r.provider === input.primary.provider,
      ),
    );
    exportReview(store, join(dir, "export"));
    console.log(
      JSON.stringify({
        mission: id,
        primary: input.primary.provider,
        profile,
        failed: failure.candidate,
        repaired: full.result.commit,
        modelCalls: full.result.model_calls,
      }),
    );
  },
);
