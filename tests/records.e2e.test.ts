import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { git } from "../src/git.ts";
import { Store } from "../src/store.ts";
import { currentReport, type Mission } from "../src/types.ts";
import { requireAdvancement } from "../src/records.ts";

test(
  "Markdown gates block bad handoffs, retain independent review and recover a constraint in a fresh worker",
  { skip: process.env.TASKGRAPH_LIVE !== "1" },
  () => {
    const root = resolve(import.meta.dirname, "..");
    const runs = resolve(
      process.env.TASKGRAPH_RECORDS_RUNS ?? join(root, ".taskgraph-runs"),
    );
    mkdirSync(runs, { recursive: true });
    const resume = process.env.TASKGRAPH_RECORDS_RESUME;
    const dir = resume ? resolve(resume) : mkdtempSync(join(runs, "records-"));
    const source = join(dir, "source"),
      home = join(dir, "mission");
    const brief = join(dir, "brief.md"),
      project = join(dir, "project.json");
    if (!resume) {
      mkdirSync(join(source, "skills"), { recursive: true });
      mkdirSync(join(source, "test"));
      const put = (path: string, text: string) =>
        writeFileSync(join(source, path), text);
      put(
        "id.mjs",
        "export function publicId(value) { return String(Number(value)); }\n",
      );
      put(
        "cli.mjs",
        'import { publicId } from "./id.mjs"; const [arg] = process.argv.slice(2); console.log(arg === "--help" ? "print-id ID" : publicId(arg));\n',
      );
      put(
        "GUIDE.md",
        "IDs are opaque strings. Keep every character, including leading zeroes. Never parse an ID as a number or trim it. publicId(value) returns the original ID.",
      );
      put(
        "skills/node.md",
        "Run the suite, add a failing assertion for the ID behavior, implement only the assigned file and run the suite again. Record the data invariant in the handoff.",
      );
      put(
        "test/starter.test.mjs",
        'import { test } from "node:test"; import assert from "node:assert/strict"; import { publicId } from "../id.mjs"; test("ordinary ID", () => assert.equal(publicId("7"), "7"));\n',
      );
      git(source, "init", "-qb", "main");
      git(source, "add", ".");
      git(source, "commit", "-qm", "Opaque ID starter");
      writeFileSync(
        brief,
        "Implement one feature in one milestone. The print-id CLI must print the supplied ID intact. Use assertion OPAQUE and evidenceCase OPAQUE. Use node-feature and edit only id.mjs. No other product behavior is requested.",
      );
      writeFileSync(
        project,
        JSON.stringify(
          {
            productFiles: ["id.mjs"],
            testFiles: ["test/id.test.mjs"],
            contextFiles: ["GUIDE.md", "test/starter.test.mjs"],
            skills: { "node-feature": "skills/node.md" },
            check: ["node", "--test"],
            start: ["node", "cli.mjs"],
            userGuide:
              "print-id takes one string argument and prints it unchanged.",
            cliCases: {
              OPAQUE: {
                args: ["0007"],
                stdin: "",
                exitCode: 0,
                stdout: "0007\n",
                records: [],
              },
            },
            maxCorrections: 2,
          },
          null,
          2,
        ),
      );
    }
    const env = { ...process.env, TASKGRAPH_HOME: join(dir, "registry") };
    const call = (action: string, args: string[] = [], expected = 0) => {
      try {
        const out = execFileSync(
          process.execPath,
          [join(root, "src/cli.ts"), action, home, ...args],
          { env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
        );
        assert.equal(expected, 0);
        return JSON.parse(out) as Mission;
      } catch (e) {
        const failed = e as Error & { status?: number; stdout?: string };
        assert.equal(failed.status, expected, failed.message);
        return JSON.parse(String(failed.stdout)) as Mission;
      }
    };
    let m: Mission;
    if (resume) {
      m = call("status");
      assert.equal(m.handoffs.length, 1);
      if (m.stage !== "complete")
        m = call("revalidate", [
          "Independently check the current candidate. Worker red checks precede the accepted fix. Preserve prior review attempts.",
        ]);
    } else {
      m = call("plan", [source, brief, project]);
      assert.equal(m.stage, "approval", m.blocked ?? "");
      assert.equal(m.contract.assertions[0].id, "OPAQUE");
      m = call("approve", [m.revision]);
      m = call("step");
    }
    assert.ok(["scrutiny", "complete"].includes(m.stage), m.blocked ?? "");
    const h = m.handoffs[0],
      record = join(home, h.record!.path);
    assert.ok(
      h.constraints?.some((c) => /zero|opaque|character|string/i.test(c)),
    );
    const original = readFileSync(record, "utf8");
    let missing: string | null, stale: string | null;
    if (m.stage === "complete") {
      const store = new Store(home);
      try {
        requireAdvancement(store, m);
        const failures = store
          .events()
          .filter(
            (e) => e.kind === "blocked" && e.data.candidate === h.candidate,
          );
        missing = failures.find((e) =>
          String(e.data.reason).startsWith("Missing worker-handoff"),
        )?.data.reason;
        stale = failures.find((e) =>
          String(e.data.reason).startsWith("Stale worker-handoff"),
        )?.data.reason;
        assert.ok(missing && stale, "missing persisted handoff gate proof");
        console.log("RECORDED BLOCK missing handoff — " + missing);
        console.log("RECORDED BLOCK stale handoff — " + stale);
      } finally {
        store.close();
      }
    } else {
      const held = join(dir, "builder-handoff-" + randomUUID() + ".md");
      renameSync(record, held);
      const reviewers = () => {
        const store = new Store(home);
        try {
          return store
            .events()
            .filter(
              (e) => e.kind === "session_started" && e.data.role === "scrutiny",
            ).length;
        } finally {
          store.close();
        }
      };
      const initialReviewers = reviewers();
      m = call("step", [], 2);
      assert.match(m.blocked ?? "", /Missing worker-handoff/);
      assert.equal(reviewers(), initialReviewers);
      console.log("BLOCKED missing handoff — " + m.blocked);
      missing = m.blocked;
      writeFileSync(record, original.replace(h.candidate, h.base));
      call("resume");
      m = call("step", [], 2);
      assert.match(m.blocked ?? "", /Stale worker-handoff.*candidate/);
      assert.equal(reviewers(), initialReviewers);
      console.log("BLOCKED stale handoff — " + m.blocked);
      stale = m.blocked;
      renameSync(record, held + ".stale");
      renameSync(held, record);
      call("resume");
      m = call("step");
      assert.equal(m.stage, "cli", m.blocked ?? "");
      m = call("step");
      if (m.stage === "triage") m = call("step");
      assert.equal(m.stage, "complete", m.blocked ?? "");
    }
    const report = currentReport(m, "scrutiny")!;
    assert.equal(report.candidate, h.candidate);
    assert.equal(report.role, "scrutiny");
    assert.ok(report.reviews?.every((r) => r.session !== h.session));
    assert.equal(readFileSync(record, "utf8"), original);
    assert.ok(existsSync(join(home, report.record!.path)));
    const recovered = JSON.parse(
      execFileSync(
        process.execPath,
        [join(root, "tests/recall-records.ts"), home],
        { env, encoding: "utf8", maxBuffer: 1024 * 1024 },
      ),
    );
    assert.notEqual(recovered.session, h.session);
    assert.ok(report.reviews?.every((r) => r.session !== recovered.session));
    assert.equal(recovered.priorConversationMessages, 0);
    assert.equal(recovered.source, h.record!.path);
    assert.ok(original.includes(recovered.quote));
    assert.equal(recovered.exampleInput, "0007");
    assert.equal(recovered.exampleOutput, "0007");
    const decisionLog = readFileSync(
      join(home, "records/decisions.md"),
      "utf8",
    );
    assert.ok(
      decisionLog.includes("Stop work") &&
        decisionLog.includes("Complete the mission") &&
        decisionLog.includes(h.candidate),
    );
    const receipt = {
      mission: m.id,
      home,
      candidate: m.head,
      missing,
      stale,
      handoff: h.record,
      verification: report.record,
      reviewerSessions: report.reviews?.map((r) => r.session),
      recovery: recovered,
      records: [
        "records/contracts/" + m.revision + ".md",
        h.record!.path,
        ...m.reports.map((r) => r.record!.path),
        "records/decisions.md",
      ],
    };
    writeFileSync(
      join(dir, "result.json"),
      JSON.stringify(receipt, null, 2) + "\n",
    );
    console.log("Verified commit " + m.head);
    console.log("Recovered constraint — " + recovered.constraint);
    console.log("Records demo files " + dir);
  },
);
