import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { Store } from "../src/store.ts";
import type { Mission } from "../src/types.ts";
import type { missionReview } from "../src/review.ts";

const root = resolve(import.meta.dirname, "..");
const live = process.env.TASKGRAPH_LIVE === "1";
const unattended = process.env.TASKGRAPH_BOOKING_UNATTENDED === "1";

test(
  unattended
    ? "a fresh booking mission discovers and repairs the regression without operator input after approval"
    : "an approved booking mission survives restart, discovers a regression in Chromium and repairs it",
  { skip: !live },
  async () => {
    const resumeHome = process.env.TASKGRAPH_BOOKING_RESUME;
    if (unattended)
      assert.ok(!resumeHome, "An unattended run requires a fresh mission");
    const dir = resumeHome
      ? dirname(resolve(resumeHome))
      : mkdtempSync(
          join(process.env.TASKGRAPH_DEMO_ROOT || tmpdir(), "booking-mission-"),
        );
    const source = join(dir, "source");
    const home = resumeHome ? resolve(resumeHome) : join(dir, "mission");
    console.log("Booking mission evidence: " + home);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
    if (!resumeHome) {
      cpSync(join(root, "examples/booking/app"), source, { recursive: true });
      git("init", "-q", "-b", "main");
      git("add", ".");
      git(
        "-c",
        "user.name=Demo",
        "-c",
        "user.email=demo@localhost",
        "commit",
        "-qm",
        "Booking starter",
      );
    }
    const original = git("rev-parse", "main");
    async function cli(args: string[], env = {}, code = 0): Promise<Mission> {
      const proc = spawn(
        process.execPath,
        [join(root, "src/cli.ts"), ...args],
        {
          env: { ...process.env, ...env },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      const output: Buffer[] = [];
      proc.stdout.on("data", (b) => output.push(b));
      const status = await new Promise<number | null>((done, reject) => {
        proc.on("error", reject);
        proc.on("close", done);
      });
      const stdout = Buffer.concat(output).toString();
      const result = JSON.parse(
        args[0] === "run"
          ? stdout
              .split("\n")
              .filter((line) => !line.startsWith('{"checkpoint":'))
              .join("\n")
          : stdout,
      );
      assert.equal(
        status,
        code,
        args.join(" ") + ": " + (result.blocked || ""),
      );
      return result;
    }
    let state = resumeHome
      ? await cli(["status", home])
      : await cli([
          "plan",
          home,
          source,
          join(root, "examples/booking/brief.md"),
          join(root, "examples/booking/project.json"),
        ]);
    assert.equal(state.base, original);
    if (!resumeHome) assert.equal(state.stage, "approval");
    assert.deepEqual(
      state.contract.assertions.map((a) => a.visibleText).sort(),
      ["Booking confirmed", "Cancelled"],
    );
    assert.equal(state.milestones.length, 2);
    assert.deepEqual(
      state.milestones.map((s) => s.features.map((f) => f.files)),
      [[["booking.mjs"]], [["cancellation.mjs"]]],
    );
    assert.deepEqual(
      state.milestones.map((s) => s.features.map((f) => f.fulfills)),
      [[["CONFIRM"]], [["CANCEL"]]],
    );
    assert.ok(
      state.milestones[1].features[0].dependsOn.includes(
        state.milestones[0].features[0].id,
      ),
    );
    assert.equal(
      state.contract.assertions.find((a) => a.id === "CANCEL")?.afterReload,
      true,
    );
    if (state.stage === "approval") {
      assert.equal(state.handoffs.length, 0);
      state = await cli(["approve", home, state.revision]);
    }
    assert.equal(state.approved, state.revision);
    assert.ok(!state.blocked, state.blocked || "");
    function readEvents() {
      const store = new Store(home);
      try {
        return store.events();
      } finally {
        store.close();
      }
    }
    const events = readEvents();
    const approval = events.find(
      (e) => e.kind === "approve" && e.data.revision === state.revision,
    );
    assert.ok(approval);
    assert.ok(
      !events.some(
        (e) =>
          e.seq < approval.seq &&
          e.kind === "session_started" &&
          e.data.role === "worker",
      ),
    );
    if (unattended) {
      state = await cli(["run", home]);
    } else {
      const cancellation = state.handoffs.find(
        (h) => h.feature.id === state.milestones[1].features[0].id,
      )?.candidate;
      const receipt = join(dir, "restart.json");
      const priorRestart = existsSync(receipt)
        ? JSON.parse(readFileSync(receipt, "utf8"))
        : null;
      let restartSeen =
        !!cancellation &&
        (events.some(
          (e) =>
            e.kind === "dispatch_interrupted" &&
            e.data.stage === "scrutiny" &&
            e.data.candidate === cancellation,
        ) ||
          (priorRestart?.candidate === cancellation &&
            priorRestart.signal === "SIGKILL" &&
            priorRestart.observedStage === "scrutiny"));
      const missing = events.find(
        (e) =>
          e.kind === "blocked" &&
          e.data.stage === "browser" &&
          String(e.data.reason).includes("unavailable-chromium"),
      );
      let blockedSeen =
        !!missing &&
        events.some((e) => e.kind === "resume" && e.seq > missing.seq);
      for (let n = 0; n < 30 && state.stage !== "complete"; n++) {
        if (!restartSeen && state.milestone === 1 && state.stage === "worker") {
          let committed = "";
          const proc = spawn(
            process.execPath,
            [join(root, "src/cli.ts"), "run", home],
            { stdio: ["ignore", "pipe", "inherit"] },
          );
          const closed = new Promise<NodeJS.Signals | null>((done, reject) => {
            proc.once("close", (_code, signal) => done(signal));
            proc.once("error", reject);
          });
          let lines = "";
          proc.stdout.on("data", (chunk) => {
            lines += chunk;
            while (lines.includes("\n")) {
              const i = lines.indexOf("\n"),
                line = lines.slice(0, i);
              lines = lines.slice(i + 1);
              if (!line.startsWith('{"checkpoint":')) continue;
              const { checkpoint } = JSON.parse(line);
              if (checkpoint.stage === "scrutiny" && !checkpoint.blocked) {
                committed = checkpoint.head;
                proc.kill("SIGKILL");
              }
            }
          });
          const signal = await closed;
          state = await cli(["status", home]);
          assert.ok(
            committed,
            state.blocked || "missing post-commit checkpoint",
          );
          assert.equal(signal, "SIGKILL");
          assert.equal(state.head, committed);
          assert.equal(state.stage, "scrutiny");
          writeFileSync(
            receipt,
            JSON.stringify({
              candidate: committed,
              observedStage: state.stage,
              signal: "SIGKILL",
            }) + "\n",
          );
          restartSeen = true;
        }
        if (!blockedSeen && state.stage === "browser") {
          state = await cli(
            ["step", home],
            { TASKGRAPH_CHROMIUM: join(dir, "unavailable-chromium") },
            2,
          );
          assert.match(state.blocked || "", /chromium|browser/i);
          assert.equal(state.stage, "browser");
          state = await cli(["resume", home]);
          blockedSeen = true;
        }
        state = await cli(["step", home]);
        console.log(
          state.stage,
          state.milestone,
          state.head.slice(0, 8),
          state.blocked || "",
        );
        assert.ok(!state.blocked, state.blocked || "");
      }
      assert.ok(
        restartSeen,
        "missing observed interruption at the cancellation-to-scrutiny boundary",
      );
      assert.ok(
        blockedSeen,
        "missing browser dependency block and operator resume",
      );
    }
    assert.equal(state.stage, "complete");
    const confirmation = state.contract.assertions.find(
      (a) => a.visibleText === "Booking confirmed",
    )!.id;
    const failures = state.reports.filter(
      (r) =>
        r.role === "browser" &&
        r.results.some((x) => x.id === confirmation && x.verdict === "fail"),
    );
    assert.ok(
      failures.length,
      "browser independently observed the earlier confirmation regression",
    );
    const failed = failures[0];
    assert.equal(failed.milestone, 1);
    assert.ok(
      state.reports.some(
        (r) =>
          r.role === "browser" &&
          r.milestone === 0 &&
          r.results.some((x) => x.id === confirmation && x.verdict === "pass"),
      ),
    );
    const cancelOnBroken = failed.results.find((x) => x.id === "CANCEL");
    assert.equal(
      cancelOnBroken?.verdict,
      "pass",
      "cancellation still works on the broken candidate",
    );
    const cancelActions: string[] = JSON.parse(
      cancelOnBroken!.observed,
    ).actions;
    assert.ok(
      cancelActions.includes("click Cancel booking") &&
        cancelActions.includes("reload to verify persistence"),
    );
    assert.ok(
      JSON.parse(
        failed.results.find((x) => x.id === confirmation)!.observed,
      ).actions.includes("click Book"),
    );
    assert.ok(
      state.handoffs.some(
        (h) =>
          h.feature.fixFor === failed.candidate &&
          h.feature.fulfills.includes(confirmation),
      ),
    );
    for (const role of ["scrutiny", "browser"]) {
      const final = state.reports.find(
        (r) =>
          r.role === role &&
          r.candidate === state.head &&
          r.revision === state.revision,
      );
      assert.ok(
        final &&
          final.results.length === 2 &&
          final.results.every((x) => x.verdict === "pass"),
      );
    }
    for (const r of state.reports.filter((r) => r.role === "browser")) {
      for (const x of r.results) {
        assert.ok(x.evidence && existsSync(join(home, x.evidence)));
        if (x.verdict === "inconclusive") {
          assert.ok(
            JSON.parse(readFileSync(join(home, x.evidence), "utf8")).reason,
          );
          continue;
        }
        assert.equal(
          readFileSync(join(home, x.evidence)).subarray(1, 4).toString(),
          "PNG",
        );
      }
    }
    const commits = state.handoffs.map((h) => h.candidate);
    assert.equal(new Set(commits).size, commits.length);
    for (const [i, handoff] of state.handoffs.entries()) {
      assert.equal(handoff.base, i === 0 ? original : commits[i - 1]);
      assert.equal(handoff.commands[0].exitCode, 0);
      assert.ok(
        handoff.commands.some(
          (c) => c.exitCode !== 0 && c.output.includes("ERR_ASSERTION"),
        ),
      );
      assert.equal(handoff.commands.at(-1)?.exitCode, 0);
    }
    const sessions = [...state.handoffs, ...state.reports].map(
      (r) => r.session,
    );
    assert.equal(new Set(sessions).size, sessions.length);
    assert.equal(git("rev-parse", "main"), original);
    if (unattended) {
      const history = readEvents();
      assert.equal(history.filter((e) => e.kind === "approve").length, 1);
      const correction = state.handoffs.find(
        (h) => h.feature.fixFor === failed.candidate,
      )!;
      const examples = history.find(
        (e) =>
          e.kind === "regression_examples" &&
          e.data.session === correction.session &&
          e.data.candidate === failed.candidate &&
          e.data.revision === state.approved,
      )?.data.examples;
      assert.ok(
        Array.isArray(examples),
        "missing executed corrective examples",
      );
      assert.deepEqual(
        examples.find((e) => e.field === "afterBooking"),
        {
          field: "afterBooking",
          inputs: { notice: "Booking confirmed", canCancel: true },
          actual: "",
          expected: "Booking confirmed",
        },
      );
      const afterApproval = history.filter((e) => e.seq > approval.seq);
      const operatorKinds = new Set([
        "approve",
        "decline",
        "answer",
        "revise",
        "model",
        "pause_requested",
        "paused",
        "resume",
        "resolve",
        "revalidate",
      ]);
      const controls = afterApproval.filter((e) => operatorKinds.has(e.kind));
      const blockers = afterApproval.filter((e) =>
        ["blocked", "clarification_requested", "dispatch_interrupted"].includes(
          e.kind,
        ),
      );
      assert.deepEqual(controls, [], "post-approval operator actions");
      assert.deepEqual(blockers, [], "blocked or interrupted dispatches");
      const inspect = (...args: string[]) =>
        execFileSync(process.execPath, [join(root, "src/cli.ts"), ...args], {
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });
      assert.ok(
        JSON.parse(inspect("list")).some((row: Mission) => row.id === state.id),
      );
      const trace: ReturnType<typeof missionReview> = JSON.parse(
        inspect("review", state.id, "--assertion", confirmation),
      );
      const item = trace.traces[0];
      const finding = item.findings.find(
        (f) =>
          f.kind === "required" &&
          f.origins.some(
            (o) => o.candidate === failed.candidate && o.source === "browser",
          ),
      );
      assert.ok(finding);
      assert.ok(
        finding.decisions.some(
          (d) =>
            d.feature === correction.feature.id && d.action === "follow_up",
        ),
      );
      const verified = finding.decisions.at(-1)!;
      assert.equal(verified.action, "verified");
      assert.equal(verified.candidate, state.head);
      assert.deepEqual(
        verified.validationSessions?.sort(),
        item.validation
          .filter((v) => v.candidate === state.head)
          .map((v) => v.session)
          .sort(),
      );
      assert.ok(
        item.attempts.some(
          (attempt) => attempt.candidate === correction.candidate,
        ),
      );
      assert.ok(
        state.findings!.every(
          (f) =>
            f.decisions.length && f.decisions.every((d) => d.reason.trim()),
        ),
      );
      const tail = inspect(
        "watch",
        state.id,
        "--after",
        String(history.at(-2)!.seq),
        "--once",
      );
      assert.equal(JSON.parse(tail).seq, history.at(-1)!.seq);
      writeFileSync(
        join(home, "unattended.json"),
        JSON.stringify(
          {
            mission: state.id,
            revision: state.revision,
            approvalEvent: approval.seq,
            finalCommit: state.head,
            postApprovalOperatorEvents: controls.length,
            blockedOrInterruptedDispatches: blockers.length,
          },
          null,
          2,
        ) + "\n",
      );
    }
    writeFileSync(
      join(dir, "result.json"),
      JSON.stringify(
        {
          revision: state.revision,
          head: state.head,
          failed: failed.candidate,
          home,
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(home, "review.json"),
      JSON.stringify(state, null, 2) + "\n",
    );
    writeFileSync(
      join(home, "events.jsonl"),
      readEvents()
        .map((event) => JSON.stringify(event))
        .join("\n") + "\n",
    );
    execFileSync("git", [
      "-C",
      join(home, "repo.git"),
      "bundle",
      "create",
      join(home, "booking.bundle"),
      "refs/heads/" + state.branch,
    ]);
  },
);
