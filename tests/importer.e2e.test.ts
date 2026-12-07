import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { git } from "../src/git.ts";
import type { Mission } from "../src/types.ts";
import type { missionReview } from "../src/review.ts";
import { Store } from "../src/store.ts";

test(
  "one approval imports records, catches a wrong stored ID despite exit zero, and repairs both commands",
  { skip: process.env.TASKGRAPH_LIVE !== "1" },
  () => {
    const root = resolve(import.meta.dirname, "..");
    const example = join(root, "examples/importer");
    const dir = mkdtempSync(
      join(process.env.TASKGRAPH_DEMO_ROOT || tmpdir(), "importer-mission-"),
    );
    const source = join(dir, "source"),
      home = join(dir, "mission");
    console.log("Importer mission evidence: " + home);
    cpSync(join(example, "app"), source, { recursive: true });
    git(source, "init", "-qb", "main");
    git(source, "add", ".");
    git(source, "commit", "-qm", "Importer starter");
    const base = git(source, "rev-parse", "HEAD");
    const cli = (...args: string[]) =>
      execFileSync(process.execPath, [join(root, "src/cli.ts"), ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          TASKGRAPH_HOME: process.env.TASKGRAPH_HOME || join(dir, "registry"),
        },
        maxBuffer: 16 * 1024 * 1024,
      });
    const planned: Mission = JSON.parse(
      cli(
        "plan",
        home,
        source,
        join(example, "brief.md"),
        join(example, "project.json"),
      ),
    );
    assert.equal(planned.stage, "approval", planned.blocked ?? "");
    assert.deepEqual(
      planned.milestones.map((s) => s.features.flatMap((f) => f.fulfills)),
      [["SINGLE"], ["BATCH"]],
    );
    assert.deepEqual(
      planned.contract.assertions.map((a) => a.evidenceCase).sort(),
      ["BATCH", "SINGLE"],
    );
    const id = planned.id;
    assert.ok(JSON.parse(cli("list")).some((m: Mission) => m.id === id));
    cli("approve", id, planned.revision);
    cli("run", id);
    const m: Mission = JSON.parse(cli("status", id));
    assert.equal(m.stage, "complete", m.blocked ?? "");
    const failed = m.reports.find(
      (r) =>
        r.role === "cli" &&
        r.results.some((x) => x.id === "SINGLE" && x.verdict === "fail"),
    );
    assert.ok(failed);
    assert.equal(failed.milestone, 1);
    assert.equal(failed.results.find((x) => x.id === "BATCH")?.verdict, "pass");
    const observed = JSON.parse(
      failed.results.find((x) => x.id === "SINGLE")!.observed,
    );
    assert.equal(observed.exitCode, 0);
    assert.equal(observed.stdout, "Imported 1\n");
    assert.equal(observed.records[0].value[0].id, "pending");
    assert.ok(
      m.reports.some(
        (r) =>
          r.role === "cli" &&
          r.milestone === 0 &&
          r.results.some((x) => x.id === "SINGLE" && x.verdict === "pass"),
      ),
    );
    const repair = m.handoffs.find(
      (h) =>
        h.feature.fixFor === failed.candidate &&
        h.feature.fulfills.includes("SINGLE"),
    );
    assert.ok(repair);
    for (const role of ["cli", "scrutiny"]) {
      const last = m.reports.findLast((r) => r.role === role);
      assert.equal(last?.candidate, m.head);
      assert.equal(last?.revision, planned.revision);
      assert.deepEqual(
        last.results.map((r) => r.verdict),
        ["pass", "pass"],
      );
    }
    assert.equal(git(source, "rev-parse", "main"), base);
    const trace: ReturnType<typeof missionReview> = JSON.parse(
      cli("review", id, "--assertion", "SINGLE"),
    );
    assert.equal(trace.traces.length, 1);
    const item = trace.traces[0];
    assert.equal(item.approvals.length, 1);
    const finding = item.findings.find(
      (f) =>
        f.kind === "required" &&
        f.origins.some((o) => o.candidate === failed.candidate),
    );
    assert.ok(finding);
    assert.ok(
      finding.decisions.some(
        (d) => d.action === "follow_up" && d.feature === repair.feature.id,
      ),
    );
    assert.equal(finding.decisions.at(-1)?.action, "verified");
    assert.equal(finding.decisions.at(-1)?.candidate, m.head);
    assert.ok(item.attempts.some((x) => x.candidate === repair.candidate));
    const broken = item.validation.find(
      (v) => v.candidate === failed.candidate && v.role === "cli",
    )!;
    assert.equal(broken.candidateFeature, m.milestones[1].features[0].id);
    assert.equal(
      item.attempts.find((x) => x.candidate === failed.candidate)?.session,
      broken.workerSession,
    );
    const db = new Store(home);
    try {
      const events = db.events();
      assert.equal(events.filter((e) => e.kind === "approve").length, 1);
      const approval = events.find((e) => e.kind === "approve")!;
      assert.ok(
        events.some(
          (e) => e.kind === "repository_discovery" && e.seq < approval.seq,
        ),
      );
      assert.deepEqual(
        events.filter(
          (e) =>
            e.seq > approval.seq &&
            [
              "resolve",
              "resume",
              "decline",
              "answer",
              "revise",
              "revalidate",
              "model",
              "pause_requested",
              "blocked",
              "dispatch_interrupted",
            ].includes(e.kind),
        ),
        [],
      );
      const tail = cli(
        "watch",
        id,
        "--after",
        String(events.at(-2)!.seq),
        "--once",
      )
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
      assert.deepEqual(
        tail.map((e) => e.seq),
        [events.at(-1)!.seq],
      );
    } finally {
      db.close();
    }
    const exported = join(dir, "export");
    cli("review", id, "--export", exported);
    const witness = item.validation.find(
      (v) => v.role === "cli" && v.candidate === m.head,
    )!;
    assert.deepEqual(
      JSON.parse(readFileSync(join(exported, witness.evidence!), "utf8")).actual
        .records[0].value,
      [{ id: "R-17", name: "Fern Lake" }],
    );
  },
);
