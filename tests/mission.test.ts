import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Agent } from "../src/agent.ts";
import { scrutinize } from "../src/roles.ts";
import { cliProbe } from "../src/cli-validation.ts";
import {
  handoffFindings,
  reportFindings,
  validateGate,
} from "../src/findings.ts";
import { exportReview, missionReview } from "../src/review.ts";
import { checkout, git, safePath } from "../src/git.ts";
import {
  appendNodeTest,
  fixtureTestSchema,
  nodeTestSchema,
  testFromFixture,
} from "../src/node-test.ts";
import {
  control,
  initialize,
  proposalDigest,
  recoverPrepared,
  step,
} from "../src/mission.ts";
import { Store } from "../src/store.ts";
import {
  requireAdvancement,
  requireReviewHandoffs,
  requireVerification,
  writeHandoff,
  writeVerification,
} from "../src/records.ts";
import {
  currentReport,
  dueAssertions,
  featureTestFixture,
  validatePlan,
  validateResults,
  type Feature,
  type Handoff,
  type Mission,
  type Report,
} from "../src/types.ts";

const example = resolve(import.meta.dirname, "../examples/booking");
const feature: Feature = {
  id: "book",
  skill: "node-feature",
  files: ["booking.mjs"],
  fulfills: ["CONFIRM"],
  dependsOn: [],
  description: "Implement booking",
  expectedBehavior: "Show confirmation",
  verificationSteps: "Book a place",
};
const assertion = {
  id: "CONFIRM",
  outcome: "A booking shows confirmation",
  visibleText: "Booking confirmed",
  afterReload: false,
};

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "missions-test-")),
    source = join(dir, "source"),
    home = join(dir, "mission");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(example, "app"), source, { recursive: true });
  git(source, "init", "-qb", "main");
  git(source, "add", ".");
  git(source, "commit", "-qm", "starter");
  const store = initialize(
    home,
    source,
    join(example, "brief.md"),
    join(example, "project.json"),
  );
  t.after(() => store.close());
  const m = store.read();
  m.contract = { assertions: [assertion] };
  m.milestones = [{ id: "first", title: "Booking", features: [feature] }];
  m.revision = proposalDigest(m);
  m.stage = "approval";
  store.saveProposal(m);
  return { store, source, home, m };
}
function recordFixtures(store: Store, m: Mission) {
  if (!m.handoffs.length) {
    m.handoffs.push(
      writeHandoff(store, {
        mission: m.id,
        feature,
        milestone: 0,
        revision: m.revision,
        session: "fixture-worker",
        base: m.head,
        candidate: m.head,
        outcome: "success",
        completed: "Structured state fixture",
        remaining: [],
        issues: [],
        skillFeedback: { followed: true, deviations: [], suggestions: [] },
        commands: [],
        tests: [],
      }),
    );
  }
  m.reports = m.reports.map((r) => {
    if (r.record || r.revision !== m.revision) return r;
    const evidence = "evidence/" + r.session + "/check.json";
    mkdirSync(join(store.dir, "evidence", r.session), { recursive: true });
    writeFileSync(join(store.dir, evidence), JSON.stringify({ fixture: true }));
    return writeVerification(store, m, {
      ...r,
      checks:
        r.role === "scrutiny"
          ? [
              {
                command: m.project.check,
                exitCode: r.results.every((x) => x.verdict === "fail") ? 1 : 0,
                output: "Unit fixture",
              },
            ]
          : [],
      results: r.results.map((x) => ({ ...x, evidence })),
    });
  });
}
test("approval binds the exact proposal and cannot launch from a draft or a stale digest", async (t) => {
  const { store, m } = setup(t);
  assert.equal((await step(store)).stage, "approval");
  await assert.rejects(control(store, "approve", ["stale"]), /exact pending/);
  await control(store, "approve", [m.revision]);
  const changed = store.read();
  changed.contract.assertions[0].visibleText = "Different";
  store.persist(changed, "fixture");
  assert.match((await step(store)).blocked || "", /approved proposal/);
  assert.equal(store.read().handoffs.length, 0);
});
test("scope edits invalidate approval while preserving the durable history", async (t) => {
  const { store, m, home } = setup(t);
  await control(store, "approve", [m.revision]);
  const file = join(home, "changed.md");
  writeFileSync(file, "Use a waiting list.");
  const revised = await control(store, "revise", [file]);
  assert.equal(revised.approved, null);
  assert.equal(revised.stage, "draft");
  assert.ok(
    store.db.prepare("SELECT 1 FROM revisions WHERE id=?").get(m.revision),
  );
  await assert.rejects(
    control(store, "approve", [m.revision]),
    /exact pending/,
  );
});
test("declining an exact proposal records the decision before any worker can start", async (t) => {
  const { store, m } = setup(t);
  await assert.rejects(control(store, "decline", ["stale"]), /exact pending/);
  const declined = await control(store, "decline", [m.revision]);
  assert.equal(declined.stage, "draft");
  assert.equal(declined.approved, null);
  assert.match(declined.blocked || "", /declined/);
  assert.equal((await step(store)).handoffs.length, 0);
  assert.deepEqual(
    store
      .events()
      .filter((e) => e.kind === "decline")
      .map((e) => e.data.args),
    [[m.revision]],
  );
  assert.ok(!store.events().some((e) => e.kind === "session_started"));
});
test("planning persists a missing QA dependency before proposing or changing code", async (t) => {
  const { store, m, home } = setup(t);
  m.stage = "draft";
  m.revision = "";
  m.milestones = [];
  store.persist(m, "fixture");
  const prior = process.env.TASKGRAPH_CHROMIUM;
  process.env.TASKGRAPH_CHROMIUM = join(home, "absent-browser");
  try {
    const blocked = await step(store);
    assert.equal(blocked.stage, "draft");
    assert.match(blocked.blocked || "", /Chromium executable unavailable/);
    assert.equal(blocked.handoffs.length, 0);
    assert.equal(blocked.head, m.base);
  } finally {
    if (prior === undefined) delete process.env.TASKGRAPH_CHROMIUM;
    else process.env.TASKGRAPH_CHROMIUM = prior;
  }
});
test("the mission cannot be initialized inside its source through a symlinked parent", (t) => {
  const { home, source } = setup(t);
  const alias = join(home, "alias");
  symlinkSync(source, alias);
  assert.throws(
    () =>
      initialize(
        join(alias, "nested"),
        source,
        join(example, "brief.md"),
        join(example, "project.json"),
      ),
    /outside the source/,
  );
});
test("one process holds the dispatch lease, read access and a pause request remain available", async (t) => {
  const { store, home, m } = setup(t);
  const second = new Store(home);
  t.after(() => second.close());
  await store.exclusive(async () => {
    assert.equal(second.read().revision, m.revision);
    await assert.rejects(
      second.exclusive(async () => 1),
      /already active/,
    );
    await control(second, "pause", []);
  });
  assert.equal((await step(store)).paused, true);
  assert.equal((await control(store, "resume", [])).paused, false);
});
test("redelivery of a dispatch version does not execute another role", async (t) => {
  const { store, m } = setup(t);
  await control(store, "approve", [m.revision]);
  const count = store.events().length;
  assert.equal((await step(store, m.version)).stage, "worker");
  assert.equal(store.events().length, count);
});
test("revalidation records the operator's reason and preserves the candidate and earlier findings", async (t) => {
  const { store, m } = setup(t);
  await assert.rejects(
    control(store, "revalidate", ["reason"]),
    /under validation/,
  );
  m.stage = "correct";
  m.approved = m.revision;
  m.reports.push({
    role: "scrutiny",
    session: "previous",
    revision: m.revision,
    candidate: m.head,
    milestone: 0,
    results: [{ id: "CONFIRM", verdict: "fail", observed: "previous finding" }],
  });
  store.persist(m, "fixture");
  await assert.rejects(control(store, "revalidate", []), /reason/);
  const next = await control(store, "revalidate", [
    "Verify the observation on the same commit",
  ]);
  assert.equal(next.stage, "scrutiny");
  assert.equal(next.head, m.head);
  assert.deepEqual(next.reports, m.reports);
  assert.deepEqual(
    store.events().findLast((e) => e.kind === "revalidate")?.data.args,
    ["Verify the observation on the same commit"],
  );
});
function prepare(m: Mission, store: Store) {
  const work = checkout(store.dir, m.head);
  git(work, "commit", "--allow-empty", "-qm", "separate accepted feature");
  const candidate = git(work, "rev-parse", "HEAD");
  const handoff: Handoff = {
    mission: m.id,
    feature,
    revision: m.revision,
    session: "fixture",
    milestone: 0,
    base: m.head,
    candidate,
    outcome: "success",
    completed: "unit fixture",
    remaining: [],
    issues: [],
    skillFeedback: { followed: true, deviations: [], suggestions: [] },
    commands: [],
    tests: [],
  };
  const next = structuredClone(m);
  next.head = candidate;
  const saved = writeHandoff(store, handoff);
  next.handoffs.push(saved);
  next.stage = "scrutiny";
  store.prepare(next, saved);
  return candidate;
}
for (const window of ["before Git moves", "after Git moves"]) {
  test(
    "crash recovery accepts the prepared commit exactly once " + window,
    (t) => {
      const { store, m, home, source } = setup(t),
        candidate = prepare(m, store);
      const bare = join(home, "repo.git"),
        ref = "refs/heads/" + m.branch;
      if (window === "after Git moves")
        git(bare, "update-ref", ref, candidate, m.head);
      recoverPrepared(store);
      recoverPrepared(store);
      assert.equal(git(bare, "rev-parse", ref), candidate);
      assert.equal(store.read().handoffs.length, 1);
      assert.equal(store.read().stage, "scrutiny");
      assert.equal(
        store.events().filter((x) => x.kind === "worker_accepted").length,
        1,
      );
      assert.equal(git(source, "rev-parse", "main"), m.base);
    },
  );
}
test("reconciliation refuses an unrelated branch tip", (t) => {
  const { store, m, home } = setup(t);
  prepare(m, store);
  const other = checkout(home, m.head);
  git(other, "commit", "--allow-empty", "-qm", "unrelated");
  const foreign = git(other, "rev-parse", "HEAD"),
    bare = join(home, "repo.git");
  git(bare, "update-ref", "refs/heads/" + m.branch, foreign, m.head);
  assert.throws(() => recoverPrepared(store), /diverged/);
  assert.equal(git(bare, "rev-parse", m.branch), foreign);
  assert.equal(store.read().head, m.head);
});
test("plans require complete coverage, prior dependencies, named skills and bounded files", (t) => {
  const { m } = setup(t),
    check = (f: Feature) =>
      validatePlan(
        m.contract,
        [{ id: "one", title: "work", features: [f] }],
        m.project,
      );
  check(feature);
  assert.throws(() => check({ ...feature, dependsOn: ["later"] }), /order/);
  assert.throws(() => check({ ...feature, skill: "unknown" }), /skill/);
  assert.throws(() => check({ ...feature, files: ["other.js"] }), /scope/);
  assert.throws(
    () => check({ ...feature, files: ["cancellation.mjs"] }),
    /scope/,
  );
  assert.throws(() => check({ ...feature, fulfills: ["other"] }), /assertion/);
  assert.throws(
    () =>
      validatePlan(
        {
          ...m.contract,
          assertions: [assertion, { ...assertion, id: "unowned" }],
        },
        m.milestones,
        m.project,
      ),
    /owning/,
  );
});
test("evidence requires exact coverage on the current candidate, revision and milestone", (t) => {
  const { m } = setup(t);
  m.milestone = 1;
  m.milestones.push({
    id: "next",
    title: "Cancellation",
    features: [{ ...feature, id: "cancel", fulfills: ["CANCEL"] }],
  });
  m.contract.assertions.push({ ...assertion, id: "CANCEL" });
  const ids = dueAssertions(m).map((a) => a.id);
  assert.deepEqual(ids, ["CONFIRM", "CANCEL"]);
  assert.throws(
    () =>
      validateResults(ids, [
        { id: "CANCEL", verdict: "pass", observed: "yes" },
      ]),
    /coverage/,
  );
  m.reports.push({
    role: "scrutiny",
    session: "old",
    revision: "old",
    candidate: m.head,
    milestone: 1,
    results: [],
  });
  m.reports.push({
    role: "scrutiny",
    session: "other",
    revision: m.revision,
    candidate: "wrong",
    milestone: 1,
    results: [],
  });
  assert.equal(currentReport(m, "scrutiny"), undefined);
});
test("a project symlink cannot turn a scoped edit into a host write", (t) => {
  const { home } = setup(t);
  const work = join(home, "work");
  symlinkSync(tmpdir(), join(work, "outside"));
  assert.throws(() => safePath(work, "outside/file"), /Unsupported/);
  assert.throws(() => safePath(work, "../mission.sqlite"), /Invalid/);
  assert.throws(() => safePath(work, ".git/config"), /Invalid/);
});
test("native test scaffolding binds the declared exports and keeps earlier tests", (t) => {
  const { home } = setup(t);
  const work = join(home, "work");
  const path = "test/booking.test.mjs";
  const schema = nodeTestSchema([path], ["booking.mjs"]);
  const input = {
    path,
    title: "the booking stub returns an empty notice",
    imports: [{ module: "booking.mjs", names: ["book"] }],
    setup: [{ name: "items", expression: "[]" }],
    assertions: [
      { actualExpression: "book(items, 'Guest')", expectedExpression: "''" },
    ],
  };
  assert.throws(() =>
    schema.parse({
      ...input,
      imports: [{ module: "../outside", names: ["external"] }],
    }),
  );
  const first = appendNodeTest("", schema.parse(input));
  assert.throws(
    () =>
      appendNodeTest(
        "",
        schema.parse({
          ...input,
          setup: [{ name: "items", expression: "[].push(1); []" }],
        }),
      ),
    /single JavaScript expression/,
  );
  const amended = appendNodeTest(
    first,
    schema.parse({ ...input, title: "a second empty notice" }),
  );
  assert.ok(amended.startsWith(first));
  writeFileSync(join(work, path), amended);
  const result = execFileSync(process.execPath, ["--test", path], {
    cwd: work,
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.match(result, /pass 2/);
});

test("the cancellation fixture passes the same fresh, booked array to the product and leaves verdicts to the worker", (t) => {
  const { home, m } = setup(t);
  const work = join(home, "work");
  const path = "test/cancellation.test.mjs";
  const cancelFeature = { ...feature, fulfills: ["CANCEL"] };
  const fixture = featureTestFixture(cancelFeature, m.project)!;
  assert.equal(
    featureTestFixture(
      { ...cancelFeature, fixFor: "failed-candidate" },
      m.project,
    ),
    undefined,
  );
  const schema = fixtureTestSchema([path], fixture);
  const proposal = {
    path,
    title: "the existing booking is cancelled",
    expected: { cancelled: true, historyStatus: "Cancelled" },
  };
  assert.throws(() =>
    schema.parse({
      ...proposal,
      setup: [{ name: "rows", expression: "[].push({})" }],
    }),
  );
  assert.throws(() =>
    schema.parse({
      ...proposal,
      expected: { cancelled: 1, historyStatus: "Cancelled" },
    }),
  );
  assert.throws(() =>
    schema.parse({ ...proposal, expected: { cancelled: true } }),
  );
  const generated = testFromFixture(fixture, schema.parse(proposal));
  const once = appendNodeTest("", generated);
  writeFileSync(
    join(work, path),
    appendNodeTest(once, {
      ...generated,
      title: "a second guest gets a separate fixture",
    }),
  );
  const check = () =>
    spawnSync(process.execPath, ["--test", path], {
      cwd: work,
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
  const unprepared = check();
  assert.equal(unprepared.status, 1);
  assert.match(unprepared.stdout, /requires one booked record/);
  assert.doesNotMatch(unprepared.stdout, /ERR_ASSERTION/);
  writeFileSync(
    join(work, "booking.mjs"),
    `export let last;
export function book(rows, name) {
  if (!Array.isArray(rows) || rows.length || rows === last) throw new Error("expected fresh array");
  last = rows;
  rows.push({ name, status: "Booked" });
  return "Booking confirmed";
}`,
  );
  const red = check();
  assert.equal(red.status, 1);
  assert.match(red.stdout, /ERR_ASSERTION/);
  writeFileSync(
    join(work, "cancellation.mjs"),
    `import { last } from "./booking.mjs";
export function cancel(rows, name) {
  if (rows !== last || rows[0].name !== name) throw new Error("wrong cancellation fixture");
  rows[0].status = "Cancelled";
  return true;
}`,
  );
  const green = check();
  assert.equal(green.status, 0, green.stdout + green.stderr);
  assert.match(green.stdout, /pass 2/);
});

test("the confirmation repair reproduces the notice with the app's active cancellation setting", (t) => {
  const { home, m } = setup(t);
  const work = join(home, "work");
  const fix = { ...feature, fixFor: m.head };
  assert.equal(featureTestFixture(feature, m.project), undefined);
  assert.equal(
    featureTestFixture({ ...fix, fulfills: ["CONFIRM", "CANCEL"] }, m.project),
    undefined,
  );
  const fixture = featureTestFixture(fix, m.project)!;
  const path = "test/confirmation-view.test.mjs";
  const regression = testFromFixture(
    fixture,
    fixtureTestSchema([path], fixture).parse({
      path,
      title: "a booking displays its notice",
      expected: { onArrival: "", afterBooking: "Booking confirmed" },
    }),
  );
  writeFileSync(join(work, path), appendNodeTest("", regression));
  writeFileSync(
    join(work, "booking.mjs"),
    'export function book(rows, name) { rows.push({ name, status: "Booked" }); return "Booking confirmed"; }',
  );
  const check = () =>
    spawnSync(process.execPath, ["--test", path], {
      cwd: work,
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
  assert.equal(check().status, 0);
  writeFileSync(
    join(work, "cancellation.mjs"),
    "export const canCancel = true;",
  );
  const red = check();
  assert.equal(red.status, 1);
  assert.match(red.stdout, /ERR_ASSERTION/);
  assert.match(red.stdout, /actual: ''/);
  assert.match(red.stdout, /expected: 'Booking confirmed'/);
  const observed = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import { observe } from "./fixtures/confirmation-flow.mjs"; console.log(JSON.stringify(observe()));',
      ],
      { cwd: work, encoding: "utf8" },
    ),
  );
  assert.deepEqual(observed.inputs, {
    onArrival: { notice: "", canCancel: true },
    afterBooking: { notice: "Booking confirmed", canCancel: true },
  });
  assert.equal(observed.afterBooking, "");
  writeFileSync(
    join(work, "confirmation-view.mjs"),
    "export function confirmationText(notice) { return notice; }",
  );
  const green = check();
  assert.equal(green.status, 0, green.stdout);
});

test("a configured fixture is present at initialization and outside worker edit scopes", (t) => {
  const { home, source, m } = setup(t);
  const config = join(home, "fixture-manifest.json");
  const fixture = m.project.initialTestFixtures!.CANCEL;
  const create = (
    module: string,
    key:
      | "initialTestFixtures"
      | "correctiveTestFixtures" = "initialTestFixtures",
  ) => {
    writeFileSync(
      config,
      JSON.stringify({
        ...m.project,
        [key]: { CANCEL: { ...fixture, module } },
      }),
    );
    return initialize(
      join(home, "other-mission"),
      source,
      join(example, "brief.md"),
      config,
    );
  };
  assert.throws(() => create("cancellation.mjs"), /Duplicate project path/);
  assert.throws(
    () => create("test/cancellation.test.mjs"),
    /Duplicate project path/,
  );
  assert.throws(() => create("fixtures/missing.mjs"), /ENOENT/);
  assert.throws(
    () => create("confirmation-view.mjs", "correctiveTestFixtures"),
    /Duplicate project path/,
  );
  assert.throws(
    () => create("fixtures/missing.mjs", "correctiveTestFixtures"),
    /ENOENT/,
  );
});

test("an incomplete worker and coverage suggestion survive reopening and dispatch redelivery", async (t) => {
  const { store, home, m } = setup(t);
  const available = spawnSync("bwrap", [
    "--unshare-user",
    "--ro-bind",
    "/",
    "/",
    "--",
    "/bin/true",
  ]);
  if (available.status !== 0)
    return t.skip("requires a working Bubblewrap sandbox");
  let outcomes = 0;
  t.mock.method(Agent.prototype, "ask", async (prompt: string) => {
    if (prompt.includes("Design ONE"))
      return {
        path: "test/booking.test.mjs",
        title: "a booking displays confirmation",
        imports: [{ module: "booking.mjs", names: ["book"] }],
        setup: [],
        assertions: [
          {
            actualExpression: "book([], 'Sam')",
            expectedExpression: "'Booking confirmed'",
          },
        ],
      };
    if (prompt.includes("Implement the smallest"))
      return {
        expectedBehavior: "Record the guest and return the confirmation.",
        files: [
          {
            path: "booking.mjs",
            content:
              "export function book(rows, name) { rows.push({ name, status: 'Booked' }); return 'Booking confirmed'; }",
          },
        ],
      };
    if (prompt.includes("Hand back")) {
      const partial = ++outcomes === 1;
      return {
        outcome: partial ? "partial" : "success",
        completed: "Added the booking behavior and exercised the suite.",
        remaining: partial
          ? ["Review the attempted edit with a fresh worker."]
          : [],
        issues: partial
          ? [
              {
                severity: "suggestion",
                description:
                  "Consider covering optional appointment reminders.",
              },
            ]
          : [],
        skillFeedback: { followed: true, deviations: [], suggestions: [] },
      };
    }
    return {
      "F-2": {
        action: "dismiss",
        reason:
          "Appointment reminders are outside the approved booking contract.",
      },
    };
  });
  await control(store, "approve", [m.revision]);
  const partial = await step(store);
  assert.equal(partial.stage, "triage", partial.blocked ?? "");
  assert.equal(partial.head, m.base);
  assert.deepEqual(partial.handoffs, []);
  assert.deepEqual(
    partial.findings?.map((f) => f.kind),
    ["unfinished", "advisory"],
  );
  const reopened = new Store(home);
  t.after(() => reopened.close());
  const decided = await step(reopened, partial.version);
  assert.equal(decided.stage, "worker", decided.blocked ?? "");
  assert.deepEqual(
    decided.findings?.map((f) => f.decisions[0].action),
    ["retry", "dismiss"],
  );
  assert.equal((await step(store, partial.version)).version, decided.version);
  const retried = await step(store, decided.version);
  assert.equal(retried.stage, "scrutiny", retried.blocked ?? "");
  assert.equal(
    (await step(reopened, decided.version)).version,
    retried.version,
  );
  assert.equal(outcomes, 2);
  assert.equal(retried.handoffs.length, 1);
  assert.deepEqual(
    retried.handoffs[0].commands.map((command) => command.phase),
    ["baseline", "regression", "implementation"],
  );
  const item = missionReview(reopened, "CONFIRM").traces[0];
  assert.deepEqual(
    item.attempts.map((a) => a.status),
    ["incomplete", "accepted"],
  );
  assert.match(
    readFileSync(join(home, item.attempts[0].handoff.patchEvidence), "utf8"),
    /test\/booking.test.mjs/,
  );
  assert.deepEqual(
    item.attempts.map((a) => a.handoff.attempt),
    item.attempts.map((a) => a.dispatch),
  );
  assert.deepEqual(
    item.findings[0].decisions.map((d) => d.action),
    ["retry", "verified"],
  );
  assert.equal(item.findings[1].decisions.length, 1);
});

test("required findings survive stale proofs and ordinary operator controls; fresh passes close them", async (t) => {
  const { store, m } = setup(t);
  await control(store, "approve", [m.revision]);
  m.approved = m.revision;
  const report = (
    role: Report["role"],
    verdict: "pass" | "fail",
    session: string,
  ): Report => ({
    role,
    session,
    revision: m.revision,
    candidate: m.head,
    milestone: 0,
    results: [{ id: "CONFIRM", verdict, observed: session }],
  });
  const failed = report("browser", "fail", "missing-notice");
  m.reports = [report("scrutiny", "pass", "scrutiny-1"), failed];
  reportFindings(m, failed);
  recordFixtures(store, m);
  validateGate(m, store);
  store.persist(m, "validation", failed);
  assert.equal(m.stage, "correct");
  await assert.rejects(
    control(store, "resolve", ["F-1", "dismiss", "works locally"]),
    /unanswered/,
  );
  assert.equal(
    (await control(store, "resume", [])).findings![0].decisions.length,
    0,
  );
  m.reports.push({
    ...report("browser", "pass", "different-revision"),
    revision: "stale",
  });
  recordFixtures(store, m);
  validateGate(m, store);
  assert.equal(m.stage, "correct");
  assert.equal(m.findings![0].decisions.length, 0);
  m.reports.push(report("browser", "pass", "browser-only-rerun"));
  recordFixtures(store, m);
  validateGate(m, store);
  assert.equal(m.stage, "scrutiny");
  assert.equal(m.findings![0].decisions.length, 0);
  m.reports.push(
    report("scrutiny", "pass", "scrutiny-2"),
    report("browser", "pass", "observed-notice"),
  );
  recordFixtures(store, m);
  validateGate(m, store);
  assert.equal(m.stage, "complete");
  assert.equal(m.findings![0].decisions[0].action, "verified");
  assert.deepEqual(m.findings![0].decisions[0].validationSessions, [
    "scrutiny-2",
    "observed-notice",
  ]);
});

test("retry limits survive restarts, require a reason and cannot be cleared by resume", async (t) => {
  const { store, m } = setup(t);
  await control(store, "approve", [m.revision]);
  m.approved = m.revision;
  const partial = (session: string): Handoff => ({
    feature,
    session,
    mission: m.id,
    milestone: 0,
    revision: m.revision,
    base: m.head,
    candidate: m.head,
    outcome: "failure",
    completed: "Attempted the feature",
    remaining: ["Booking still fails"],
    issues: [],
    skillFeedback: { followed: true, deviations: [], suggestions: [] },
    commands: [],
    tests: [],
  });
  handoffFindings(m, partial("first"), false);
  m.stage = "triage";
  m.triageReturn = "worker";
  store.persist(m, "incomplete_handoff", partial("first"));
  const retry = await step(store);
  handoffFindings(retry, partial("second"), false);
  retry.stage = "triage";
  retry.triageReturn = "worker";
  store.persist(retry, "incomplete_handoff", partial("second"));
  const stopped = await step(store);
  assert.match(stopped.blocked ?? "", /Resolve findings F-2/);
  assert.equal((await control(store, "resume", [])).blocked, stopped.blocked);
  await assert.rejects(
    control(store, "resolve", ["F-2", "dismiss", "skip"]),
    /Unsupported/,
  );
  await assert.rejects(control(store, "resolve", ["F-2", "retry"]), /reason/);
  const resolved = await control(store, "resolve", [
    "F-2",
    "retry",
    "Use the approved fixture.",
  ]);
  assert.equal(resolved.blocked, null);
  assert.equal((await step(store)).stage, "worker");
  assert.equal(resolved.findings![1].decisions.at(-1)?.by, "operator");
});

test("registry, cursor watch and a portable review work on an existing directory", (t) => {
  const { home, m } = setup(t);
  const env = { ...process.env, TASKGRAPH_HOME: join(home, "registry") };
  const cli = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [resolve(import.meta.dirname, "../src/cli.ts"), ...args],
      { encoding: "utf8", env },
    );
  assert.deepEqual(JSON.parse(cli("list")), []);
  cli("status", home);
  assert.equal(JSON.parse(cli("list"))[0].id, m.id);
  const events = JSON.parse(cli("events", m.id));
  assert.equal(
    JSON.parse(
      cli("watch", m.id, "--after", String(events.at(-2).seq), "--once"),
    ).seq,
    events.at(-1).seq,
  );
  assert.equal(
    cli("watch", m.id, "--after", String(events.at(-1).seq), "--once"),
    "",
  );
  assert.deepEqual(
    JSON.parse(cli("review", m.id, "--assertion", "CONFIRM")).traces[0]
      .features,
    [feature],
  );
  const out = join(home, "export");
  assert.equal(JSON.parse(cli("review", m.id, "--export", out)).head, m.head);
  assert.match(
    git(home, "bundle", "list-heads", join(out, "mission.bundle")),
    new RegExp(m.head),
  );
  const db = new Store(home);
  try {
    assert.throws(() => exportReview(db, out), /already exists/);
    assert.throws(() => missionReview(db, "UNKNOWN"), /Unknown assertion/);
  } finally {
    db.close();
  }
});

test("covered review suggestions cite both passing sessions without dispatching another worker", async (t) => {
  const { store, m } = setup(t);
  m.approved = m.revision;
  const scrutiny: Report = {
    role: "scrutiny",
    session: "review",
    revision: m.revision,
    candidate: m.head,
    milestone: 0,
    results: [{ id: "CONFIRM", verdict: "pass", observed: "passed checks" }],
    notes: [
      {
        feature: feature.id,
        assertions: ["CONFIRM"],
        session: "reviewer-1",
        text: "Consider adding an empty-name test.",
      },
    ],
  };
  const browser: Report = {
    ...scrutiny,
    role: "browser",
    session: "browser",
    notes: [],
  };
  m.reports = [scrutiny, browser];
  reportFindings(m, scrutiny);
  reportFindings(m, {
    ...scrutiny,
    session: "review-2",
    notes: scrutiny.notes!.map((n) => ({ ...n, session: "reviewer-2" })),
  });
  recordFixtures(store, m);
  validateGate(m, store);
  assert.equal(m.stage, "triage");
  store.persist(m, "validation", browser);
  const complete = await step(store, m.version);
  assert.equal(complete.stage, "complete");
  assert.equal(complete.corrections.length, 0);
  assert.equal(complete.findings!.length, 1);
  assert.equal(complete.findings![0].origins.length, 2);
  assert.deepEqual(complete.findings![0].decisions[0].validationSessions, [
    "review",
    "browser",
  ]);
  assert.equal(complete.findings![0].decisions[0].action, "dismiss");
});
test("scoped follow-ups inherit the owner and survive redelivery as one feature", async (t) => {
  const { store, m } = setup(t);
  m.approved = m.revision;
  const h: Handoff = {
    feature,
    mission: m.id,
    milestone: 0,
    base: m.base,
    candidate: m.head,
    revision: m.revision,
    session: "worker-1",
    outcome: "success",
    completed: "Implemented booking",
    remaining: [],
    issues: [
      {
        severity: "non_blocking",
        description: "A second booking overwrites the first record.",
      },
    ],
    skillFeedback: { followed: true, deviations: [], suggestions: [] },
    commands: [],
    tests: [],
  };
  m.handoffs = [h];
  handoffFindings(m, h, true);
  m.stage = "triage";
  m.triageReturn = "validated";
  store.persist(m, "fixture");
  t.mock.method(Agent.prototype, "ask", async () => ({
    "F-1": {
      action: "follow_up",
      reason: "Both visitors must keep their booked records.",
    },
  }));
  const decided = await step(store, m.version);
  assert.equal(decided.stage, "worker");
  const [follow] = decided.corrections;
  assert.equal(follow.findingId, "F-1");
  assert.deepEqual(follow.files, feature.files);
  assert.deepEqual(follow.fulfills, ["CONFIRM"]);
  assert.deepEqual(follow.dependsOn, [feature.id]);
  assert.equal((await step(store, m.version)).corrections.length, 1);
});
test("a revised brief only supersedes an open finding when the operator approves its new scope", async (t) => {
  const { store, home, m } = setup(t);
  await control(store, "approve", [m.revision]);
  m.approved = m.revision;
  reportFindings(m, {
    role: "browser",
    session: "broken",
    revision: m.revision,
    candidate: m.head,
    milestone: 0,
    results: [{ id: "CONFIRM", verdict: "fail", observed: "notice absent" }],
  });
  store.persist(m, "fixture");
  const brief = join(home, "revision.md");
  writeFileSync(
    brief,
    "Keep the booking confirmation, update the wording of the proposal.",
  );
  const revised = await control(store, "revise", [brief]);
  assert.deepEqual(revised.findings![0].decisions, []);
  revised.contract = m.contract;
  revised.milestones = m.milestones;
  revised.revision = proposalDigest(revised);
  revised.stage = "approval";
  store.saveProposal(revised);
  const approved = await control(store, "approve", [revised.revision]);
  assert.equal(approved.findings![0].decisions.at(-1)?.action, "supersede");
  assert.equal(approved.findings![1].revision, revised.revision);
  assert.deepEqual(approved.findings![1].assertions, ["CONFIRM"]);
  assert.deepEqual(approved.findings![1].decisions, []);
});

test(
  "watch stays attached through approval and resumes by event sequence",
  { timeout: 12000 },
  async (t) => {
    const { store, home, m } = setup(t);
    const env = { ...process.env, TASKGRAPH_HOME: join(home, "registry") };
    const script = resolve(import.meta.dirname, "../src/cli.ts");
    execFileSync(process.execPath, [script, "status", home], { env });
    const cursor = store.events().at(-1)!.seq;
    const child = spawn(
      process.execPath,
      [script, "watch", m.id, "--after", String(cursor)],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    t.after(() => child.kill());
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    const closed = new Promise<number | null>((done, reject) => {
      child.once("close", done);
      child.once("error", reject);
    });
    const first = new Promise((done) => child.stdout.once("data", done));
    store.event("watch_fixture_ready", {});
    await first;
    const approved = await control(store, "approve", [m.revision]);
    approved.stage = "complete";
    store.persist(approved, "fixture_completed");
    assert.equal(await closed, 0);
    const seen = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      seen.map((e) => e.seq),
      store.events(cursor).map((e) => e.seq),
    );
    assert.deepEqual(
      seen.filter((e) => e.kind !== "orchestrator_decision").map((e) => e.kind),
      ["watch_fixture_ready", "approve", "fixture_completed"],
    );
  },
);

test("the CLI witness checks the process result and reads fresh JSON after exit", (t) => {
  const available = spawnSync("bwrap", [
    "--unshare-user",
    "--ro-bind",
    "/",
    "/",
    "--",
    "/bin/true",
  ]);
  if (available.status !== 0)
    return t.skip("requires a working Bubblewrap sandbox");
  const { home } = setup(t);
  const work = join(home, "work");
  writeFileSync(
    join(work, "persist.mjs"),
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      "const [mode] = process.argv.slice(2);",
      'const row = JSON.parse(readFileSync(0, "utf8"));',
      'if (mode === "wrong") row.id = "incorrect";',
      'if (mode !== "missing") writeFileSync("saved.json", JSON.stringify(row));',
      'console.log("Saved");',
      'if (mode === "nonzero") process.exitCode = 3;',
    ].join("\n"),
  );
  const test = {
    args: ["correct"],
    stdin: '{"id":"A4"}',
    exitCode: 0,
    stdout: "Saved\n",
    records: [{ path: "saved.json", json: { id: "A4" } }],
  };
  const run = (mode: string) =>
    cliProbe(work, ["node", "persist.mjs"], { ...test, args: [mode] });
  assert.equal(run("correct").pass, true);
  const wrong = run("wrong");
  assert.deepEqual(
    [wrong.actual.exitCode, wrong.actual.stdout],
    [0, "Saved\n"],
  );
  assert.deepEqual(wrong.actual.records[0].value, { id: "incorrect" });
  assert.equal(wrong.pass, false);
  const empty = run("missing");
  assert.equal(empty.pass, false);
  assert.equal(empty.actual.records[0].error, "file missing");
  assert.equal(run("nonzero").pass, false);
});

test("review refuses missing, malformed and stale handoffs and explicit restoration preserves the rejected file", async (t) => {
  const { store, m, home } = setup(t);
  m.approved = m.revision;
  recordFixtures(store, m);
  const h = m.handoffs[0],
    file = join(home, h.record!.path);
  const original = readFileSync(file, "utf8");
  const held = join(home, "held-handoff.md");
  renameSync(file, held);
  assert.throws(
    () => requireReviewHandoffs(store, m),
    /Missing worker-handoff/,
  );
  writeFileSync(file, "All tests passed. Ready for review.");
  assert.throws(
    () => requireReviewHandoffs(store, m),
    /Malformed worker-handoff/,
  );
  writeFileSync(
    file,
    original.replace(h.candidate, "0".repeat(h.candidate.length)),
  );
  assert.throws(
    () => requireReviewHandoffs(store, m),
    /Stale worker-handoff.*candidate/,
  );
  m.stage = "scrutiny";
  store.persist(m, "fixture");
  const blocked = await step(store);
  assert.match(blocked.blocked ?? "", /Stale worker-handoff/);
  assert.ok(
    !store
      .events()
      .some((e) => e.kind === "session_started" && e.data.role === "scrutiny"),
  );
  await control(store, "records", ["--restore"]);
  assert.equal(readFileSync(file, "utf8"), original);
  assert.ok(
    readFileSync(join(home, "records/decisions.md"), "utf8").includes(
      "Stale worker-handoff",
    ),
  );
  assert.equal(readFileSync(held, "utf8"), original);
});
test("advancement requires current, complete verification and the independent evidence files", (t) => {
  const { store, m, home } = setup(t);
  m.stage = "scrutiny";
  m.reports = ["scrutiny", "browser"].map((role) => ({
    role: role as Report["role"],
    session: "verify-" + role,
    revision: m.revision,
    candidate: m.head,
    milestone: 0,
    results: [
      {
        id: "CONFIRM",
        verdict: "pass",
        observed: "Unit fixture independent result",
      },
    ],
  }));
  recordFixtures(store, m);
  requireAdvancement(store, m);
  const r = m.reports[0],
    file = join(home, r.record!.path);
  const original = readFileSync(file, "utf8");
  renameSync(file, join(home, "retained-review.md"));
  assert.throws(
    () => requireAdvancement(store, m),
    /Missing verification-report/,
  );
  writeFileSync(
    file,
    original.replace(r.candidate, "0".repeat(r.candidate.length)),
  );
  assert.throws(
    () => requireAdvancement(store, m),
    /Stale verification-report.*candidate/,
  );
  writeFileSync(file, original);
  assert.throws(
    () =>
      requireVerification(store, m, {
        ...r,
        candidate: "0".repeat(r.candidate.length),
      }),
    /Stale scrutiny structured/,
  );
  assert.throws(
    () => requireVerification(store, m, { ...r, results: [] }),
    /Incomplete assertion coverage/,
  );
  writeFileSync(join(home, r.results[0].evidence!), '{"changed":true}');
  assert.throws(() => requireAdvancement(store, m), /Changed evidence/);
  assert.equal(m.stage, "scrutiny");
});
test("passing prose and a missing required command cannot override structured verification", (t) => {
  const { store, m, home } = setup(t);
  recordFixtures(store, m);
  const evidence = "evidence/passing-prose.json";
  mkdirSync(join(home, "evidence"), { recursive: true });
  writeFileSync(join(home, evidence), '{"exitCode":1}');
  const bad: Report = writeVerification(store, m, {
    role: "scrutiny",
    session: "review-no-command",
    revision: m.revision,
    candidate: m.head,
    milestone: 0,
    checks: [],
    results: [
      {
        id: "CONFIRM",
        verdict: "pass",
        observed: "All checks passed.",
        evidence,
      },
    ],
  });
  assert.throws(
    () => requireVerification(store, m, bad),
    /did not run the required command/,
  );
  const failed: Report = writeVerification(store, m, {
    ...bad,
    record: undefined,
    session: "review-failed-command",
    checks: [
      { command: m.project.check, exitCode: 1, output: "failing assertion" },
    ],
  });
  assert.throws(
    () => requireVerification(store, m, failed),
    /required command failed/,
  );
  const unknown: Report = writeVerification(store, m, {
    ...bad,
    record: undefined,
    session: "review-cannot-verify",
    results: [
      {
        id: "CONFIRM",
        verdict: "inconclusive",
        observed: "The executable is unavailable.",
        evidence,
      },
    ],
  });
  requireVerification(store, m, unknown);
  m.reports = [unknown];
  assert.throws(() => requireAdvancement(store, m), /CONFIRM inconclusive/);
});
test("a prepared handoff must remain readable before recovery moves Git", (t) => {
  const { store, m, home } = setup(t);
  const next = prepare(m, store);
  const h = store.prepared()!.handoffs.at(-1)!;
  renameSync(join(home, h.record!.path), join(home, "missing-at-recovery.md"));
  assert.throws(() => recoverPrepared(store), /Missing worker-handoff/);
  assert.equal(
    git(join(home, "repo.git"), "rev-parse", "refs/heads/" + m.branch),
    m.head,
  );
  assert.notEqual(next, m.head);
  assert.ok(store.prepared());
});

test("restart retains an interrupted worker's observed checks as a separate attempt", async (t) => {
  const { store, m, home } = setup(t);
  await control(store, "approve", [m.revision]);
  const dispatch = {
    id: "interrupted-attempt",
    stage: "worker",
    feature: feature.id,
    revision: m.revision,
    candidate: m.head,
  };
  store.event("dispatch_started", dispatch);
  store.event("session_started", {
    role: "worker",
    session: "interrupted-worker",
    candidate: m.head,
    revision: m.revision,
  });
  store.event("worker_check", {
    session: "interrupted-worker",
    feature: feature.id,
    command: m.project.check,
    exitCode: 0,
    output: "Earlier baseline output",
  });
  t.mock.method(Agent.prototype, "ask", async () => {
    throw new Error("Stop the new worker in this fixture");
  });
  const state = await step(store);
  assert.ok(state.blocked);
  const previous = store
    .events()
    .find((e) => e.kind === "worker_failed" && e.data.attempt === dispatch.id)!
    .data as Handoff;
  assert.equal(previous.commands[0].output, "Earlier baseline output");
  assert.ok(
    readFileSync(join(home, previous.record!.path), "utf8").includes(
      "interrupted worker",
    ),
  );
  assert.equal(state.head, m.head);
  const attempts = missionReview(store).traces[0].attempts;
  assert.equal(attempts[0].status, "interrupted");
  assert.equal(attempts[0].handoff.record.path, previous.record!.path);
});

test("scrutiny keeps resolved red-test history separate from current defects", async (t) => {
  const available = spawnSync("bwrap", [
    "--unshare-user",
    "--ro-bind",
    "/",
    "/",
    "--",
    "/bin/true",
  ]);
  if (available.status !== 0)
    return t.skip("requires a working Bubblewrap sandbox");
  const { store, m, home } = setup(t);
  recordFixtures(store, m);
  let status: "current" | "resolved" = "resolved";
  t.mock.method(Agent.prototype, "ask", async () => ({
    summary: "Independent current-candidate review",
    coverageNotes: [],
    defects: [
      {
        id: "CONFIRM",
        finding:
          "The regression test failed before the implementation passed it.",
        status,
      },
    ],
  }));
  const resolved = await scrutinize(store, m, join(home, "work"));
  assert.equal(resolved.results[0].verdict, "pass");
  assert.equal(resolved.reviews![0].defects[0].status, "resolved");
  status = "current";
  const current = await scrutinize(store, m, join(home, "work"));
  assert.equal(current.results[0].verdict, "fail");
  assert.equal(current.checks![0].exitCode, 0);
});
