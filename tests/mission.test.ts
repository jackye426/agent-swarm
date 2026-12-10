import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import {
  cpSync,
  readFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { attachSource, checkClaim, sourceVersion, summarizeClaims } from "../src/review-evidence.ts";
import { responseInput, chatMessages } from "../src/plan-response.ts";
import { WorkerShell } from "../src/worker-shell.ts";
import { Agent } from "../src/agent.ts";
import { restoreRegression, restoreRetry } from "../src/retry.ts";
import { advanceDelegatedMission, enableDelegation } from "../src/delegation.ts";
import { reviewSections, workFeature } from "../src/roles.ts";

test("review sections preserve every file, hunk and oversized line", () => {
  const one = "diff --git a/a b/a\n+alpha\n";
  const two = "diff --git a/b b/b\n+" + "x".repeat(110) + "\n";
  const parts = reviewSections(one + two, 40);
  assert.equal(parts[0].source, one);
  assert.equal(parts.map((p) => p.source).join(""), one + two);
  assert.ok(parts.every((p) => p.source.length <= 40));
  assert.ok(parts.slice(1).every((p) => p.file === "a/b b/b"));
});
import { cliProbe } from "../src/cli-validation.ts";
import {
  handoffFindings,
  reportFindings,
} from "../src/findings.ts";
import { exportReview, missionReview } from "../src/review.ts";
import { checkout, git, safePath } from "../src/git.ts";
import {
  appendNodeTest,
  placeNodeTests,
  repairTestSetup,
  fixtureTestSchema,
  nodeTestSchema,
  testFromFixture,
} from "../src/node-test.ts";
test("retry fixture repairs preserve accepted tests and saved assertions", () => {
  const original = "test('accepted', () => {});\n";
  const added = appendNodeTest(original, {
    path: "test.mjs",
    title: "adapter",
    imports: [],
    setup: [{ name: "adapter", expression: "'stub'" }],
    assertions: [
      { actualExpression: "adapter", expectedExpression: "'connected'" },
    ],
  });
  assert.match(
    repairTestSetup(original, added, "'stub'", "'connected'"),
    /const adapter = \('connected'\)/,
  );
  assert.throws(() =>
    repairTestSetup(original, added, "'accepted'", "'other'"),
  );
  assert.throws(() =>
    repairTestSetup(original, added, "'connected'", "'stub'"),
  );
});
test("retry coverage spills to an approved file without overwriting saved tests", () => {
  const existing = { "test/prior.mjs": "x".repeat(31999), "extra/new.mjs": "" };
  const proposal = {
    path: "test/prior.mjs",
    title: "new behavior",
    imports: [{ module: "product.mjs", names: ["load"] }],
    setup: [],
    assertions: [{ actualExpression: "load()", expectedExpression: "42" }],
  };
  const added = placeNodeTests(existing, [proposal], ["extra/new.mjs"]);
  assert.deepEqual([...added.keys()], ["extra/new.mjs"]);
  assert.match(added.get("extra/new.mjs")!, /\.\.\/product\.mjs/);
  assert.throws(() => placeNodeTests(existing, [proposal], []), RangeError);
});
import {
  control,
  initialize,
  proposalDigest,
  recoverPrepared,
  savePlan,
  step,
} from "../src/mission.ts";
import { submitPlan } from "../src/client-orchestration.ts";
import { Store } from "../src/store.ts";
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

import { randomUUID } from "node:crypto";
import { submitOrder, advanceWorkflow, verifyEvidence, type WorkflowChoice } from "../src/workflow.ts";

async function perform(store: Store, choice: WorkflowChoice) {
  const m=store.read();
  const order={id:randomUUID(),version:m.version,revision:m.revision,by:"fixture-orchestrator",choice};
  await submitOrder(store,order);
  await advanceWorkflow(store);
  return store.read();
}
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

function testClaim(store: Store, m: Mission) {
  return checkClaim(store, m, "observer", {assertion:"CONFIRM",claim:"The independent command succeeded",
    method:"inspection",source:"project_check",quote:"exit 0",verdict:"pass",observation:"Exit status was zero"},
    {candidate_diff:"",project_check:"exit 0"});
}

function setup(t: TestContext, testFiles?: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "missions-test-")),
    source = join(dir, "source"),
    home = join(dir, "mission");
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
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const m = store.read();
  if (testFiles) m.project.testFiles = testFiles;
  m.contract = { assertions: [assertion] };
  m.milestones = [{ id: "first", title: "Booking", features: [feature] }];
  m.revision = proposalDigest(m);
  m.stage = "approval";
  store.saveProposal(m);
  return { store, source, home, m };
}
for (const mode of ["chat-led", "unattended"]) {
  test(`${mode} plan requires the exact worker check on the pinned commit`, async (t) => {
    const { store, m, home, source } = setup(t);
    const oldRevision = m.revision;
    const milestones = m.milestones;
    const futureTest = "test/future starter.test.mjs";
    // Both the source branch and the last disposable checkout contain it.
    // The pinned commit does not.
    writeFileSync(join(source, futureTest), "");
    git(source, "add", futureTest);
    git(source, "commit", "-qm", "Add future test after the mission pin");
    writeFileSync(join(home, "work", futureTest), "");
    m.project.check = ["node", "--test", futureTest];
    m.project.cliCases = {
      CONFIRM: { args: [], stdin: "", stdout: "", exitCode: 0, records: [] },
    };
    m.project.start = ["node"];
    m.project.cliPreflightArgs = ["--version"];
    const contract = { assertions: [{ ...assertion, evidenceCase: "CONFIRM" }] };
    m.contract = contract;
    if (mode === "chat-led") {
      m.client = { project: "booking", reviewerProfile: "independent" };
      m.routing = {
        project: "booking",
        primary: { provider: "chatgpt-plan", model: "fixture" },
        reviewer: {
          profile: "independent",
          model: "fixture",
          url: "https://example.invalid",
          keyEnv: "FIXTURE",
        },
      };
    }
    const propose = () =>
      mode === "chat-led"
        ? submitPlan(store, m, { contract, milestones })
        : savePlan(store, m, milestones);
    assert.throws(propose, /Worker baseline failed/);
    const failed = store.read();
    assert.equal(failed.stage, "draft");
    assert.equal(failed.revision,proposalDigest(failed));
    assert.deepEqual(failed.milestones,milestones);
    assert.ok(failed.blocked?.includes(m.head));
    assert.ok(failed.blocked?.includes(JSON.stringify(m.project.check)));
    assert.match(failed.blocked!, /exit 1/);
    assert.match(failed.blocked!, /Could not find.*future starter\.test\.mjs/);
    await assert.rejects(control(store, "approve", [oldRevision]), /exact pending/);

    m.project.check = ["node", "--test", "test/starter.test.mjs"];
    propose();
    const ready = store.read();
    assert.equal(ready.blocked, null);
    assert.equal(ready.stage, "approval");
    assert.equal(ready.baselineRevision, ready.revision);
    await control(store, "approve", [ready.revision]);
    const passes = store.events().filter((e) => e.kind === "approval_baseline_passed");
    assert.equal(passes.length, 1);
    assert.deepEqual(passes[0].data.command, m.project.check);
    assert.equal(passes[0].data.candidate, m.head);
  });
}

test("a pending proposal from an older runner checks the baseline before approval", async (t) => {
  const { store, m } = setup(t);
  m.project.check = ["node", "-e", "console.error('missing fixture'); process.exit(7)"];
  m.revision = proposalDigest(m);
  store.saveProposal(m);
  await assert.rejects(control(store, "approve", [m.revision]), /exit 7[\s\S]*missing fixture/);
  assert.equal(store.read().approved, null);
  assert.equal(store.read().stage, "draft");
});

test("approval binds the exact proposal and cannot launch from a draft or a stale digest", async (t) => {
  const { store, m } = setup(t);
  assert.equal((await step(store)).stage, "approval");
  await assert.rejects(control(store, "approve", ["stale"]), /exact pending/);
  await control(store, "approve", [m.revision]);
  const changed = store.read();
  changed.contract.assertions[0].visibleText = "Different";
  store.persist(changed, "fixture");
  await assert.rejects(step(store), /must be approved/);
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
  assert.equal((await step(store, m.version)).stage, "orchestrate");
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
  assert.deepEqual(store.events().at(-1)?.data.args, [
    "Verify the observation on the same commit",
  ]);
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
  next.handoffs.push(handoff);
  next.stage = "scrutiny";
  store.prepare(next, handoff);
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
  const cliInput = {
    ...input,
    imports: [],
    setup: [
      {
        name: "output",
        expression:
          "(await import('node:child_process')).execFileSync(process.execPath, ['--version'], {encoding:'utf8'}).trim()",
      },
    ],
    assertions: [
      { actualExpression: "output", expectedExpression: "process.version" },
    ],
  };
  assert.throws(() => schema.parse(cliInput));
  const cliTest = nodeTestSchema([path], [], true).parse(cliInput);
  writeFileSync(join(work, path), appendNodeTest("", cliTest));
  execFileSync(process.execPath, ["--test", path], { cwd: work });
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

async function exerciseWorkerRetry(t: TestContext, fullTestFile: boolean) {
  const { store, home, m } = setup(t, fullTestFile ? ["test/booking.test.mjs"] : undefined);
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
  let implementationCalls = 0;
  t.mock.method(Agent.prototype, "ask", async (prompt: string) => {
    if (prompt.includes("Design ONE")) {
      if (outcomes === 1) {
        assert.match(prompt, /Continue the restored implementation/);
        assert.match(prompt, /rows.push/);
        return {
          path: "test/booking.test.mjs",
          title: "the saved booking retains the supplied name",
          imports: [{ module: "booking.mjs", names: ["book"] }],
          setup: [
            { name: "rows", expression: "[]" },
            { name: "confirmation", expression: "book(rows, 'Jun')" },
          ],
          assertions: [
            { actualExpression: "rows[0]?.name", expectedExpression: "'Jun'" },
          ],
        };
      }
      return {
        path: "test/booking.test.mjs",
        title: "a booking displays confirmation",
        imports: [{ module: "booking.mjs", names: ["book"] }],
        setup: fullTestFile
          ? [{ name: "rows", expression: "[] /*" + "x".repeat(31500) + "*/" }]
          : [],
        assertions: [
          {
            actualExpression: "book([], 'Sam')",
            expectedExpression: "'Booking confirmed'",
          },
        ],
      };
    }
    if (prompt.includes("Implement the smallest")) {
      if (outcomes)
        return {
          expectedBehavior:
            "The restored implementation satisfies the added test.",
          files: [],
        };
      implementationCalls++;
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
    }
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
  const assignment={action:"work",feature:feature.id,reason:"Exercise retry",instruction:"Implement and test booking"} as const;
  const partial = await perform(store,assignment);
  assert.equal(partial.stage, "orchestrate", partial.blocked ?? "");
  assert.equal(partial.head, m.base);
  assert.deepEqual(partial.handoffs, []);
  assert.deepEqual(
    partial.findings?.map((f) => f.kind),
    ["unfinished", "advisory"],
  );
  const reopened = new Store(home);
  t.after(() => reopened.close());
  await perform(reopened,{action:"finding",finding:"F-1",disposition:"retry",reason:"Resume saved work"});
  const decided = await perform(reopened,{action:"finding",finding:"F-2",disposition:"dismiss",reason:"Outside this contract"});
  assert.equal(decided.stage, "orchestrate", decided.blocked ?? "");
  assert.deepEqual(
    decided.findings?.map((f) => f.decisions[0].action),
    ["retry", "dismiss"],
  );
  assert.equal((await step(store, partial.version)).version, decided.version);
  const saved = reopened.events().find((e) => e.kind === "incomplete_handoff")!
    .data as Handoff;
  const patchPath = join(home, saved.patchEvidence!);
  const patch = readFileSync(patchPath, "utf8");
  const work = checkout(home, m.base);
  assert.equal(
    restoreRetry(reopened, { ...decided, head: "stale" }, work, saved.feature),
    undefined,
  );
  assert.equal(
    restoreRetry(
      reopened,
      { ...decided, revision: "different" },
      work,
      saved.feature,
    ),
    undefined,
  );
  writeFileSync(patchPath, patch.replaceAll("booking.mjs", "unapproved.mjs"));
  assert.throws(
    () => restoreRetry(reopened, decided, work, saved.feature),
    /approved files/,
  );
  assert.equal(git(work, "status", "--porcelain"), "");
  writeFileSync(patchPath, patch);
  await perform(store,assignment);
  const savedRetry=store.events().findLast(e=>e.kind==="handoff_saved")!.data;
  const retried=await perform(store,{action:"adopt",target:savedRetry.session,reason:"Use the verified worker output"});
  assert.equal(retried.stage, "orchestrate", retried.blocked ?? "");
  assert.equal(
    (await step(reopened, decided.version)).version,
    retried.version,
  );
  assert.equal(outcomes, 2);
  assert.equal(implementationCalls, 1);
  assert.equal(
    reopened.events().filter((e) => e.kind === "retry_restored").length,
    1,
  );
  const acceptedTests = git(join(home, "repo.git"), "show", retried.head + ":test/booking.test.mjs");
  if (fullTestFile) {
    assert.match(acceptedTests, /a booking displays confirmation/);
    assert.doesNotMatch(acceptedTests, /the saved booking retains the supplied name/);
    assert.equal(reopened.events().filter(e => e.kind === "retry_tests_reused").length, 1);
  } else {
    assert.match(acceptedTests, /the saved booking retains the supplied name/);
  }
  assert.deepEqual(
    retried.handoffs[0].commands.map((c) => c.exitCode),
    [0, 1, 0],
  );
  assert.equal(retried.handoffs.length, 1);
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
    ["retry"],
  );
  assert.equal(item.findings[1].decisions.length, 1);
}

test("delegated handoff decisions survive reopening and link exactly one follow-up assignment", async (t) => {
  const { store, home, m } = setup(t);
  m.client = { project: "booking", reviewerProfile: "independent" };
  m.routing = { project: "booking", primary: { provider: "chatgpt-plan", model: "fixture" },
    reviewer: { profile: "independent", model: "fixture", url: "http://localhost", keyEnv: "UNUSED" } };
  m.revision = proposalDigest(m);
  m.approved = m.revision;
  m.stage = "triage";
  m.triageReturn = "worker";
  const h: Handoff = { mission: m.id, feature, base: m.head, candidate: m.head, session: "previous-worker",
    attempt: "original-assignment", revision: m.revision, milestone: m.milestone,
    outcome: "partial", completed: "Input displayed", remaining: ["Implement submission", "Verify persistence"],
    issues: [{ severity: "suggestion", description: "Exercise reload" }],
    tests: [], commands: [], skillFeedback: { followed: true, deviations: [], suggestions: [] } };
  handoffFindings(m, h, false);
  store.persist(m, "incomplete_handoff", h);
  await assert.rejects(advanceDelegatedMission(store), /No delegation/);
  enableDelegation(store, m);
  const model=t.mock.method(Agent.prototype,"ask",async (prompt:string)=>{
    assert.match(prompt,/Implement submission/);
    return {choice:{action:"work",feature:feature.id,instruction:"Implement the booking action",reason:"Check submission and reload"}};
  });
  const decided=await advanceDelegatedMission(store);
  assert.equal(decided.order?.choice.action,"work");
  const reopened=new Store(home); t.after(()=>reopened.close());
  const next=reopened.read();
  assert.equal(next.assignment?.id,decided.order?.id);
  assert.equal(next.assignment?.feature,feature.id);
  assert.equal(reopened.events().filter(e=>e.kind==="workflow_order").length,1);
  assert.equal(reopened.events().filter(e=>e.kind==="agent_assigned").length,1);
  assert.equal(model.mock.callCount(),1);
  const stale = { ...next, revision: "new-revision" };
  assert.throws(() => enableDelegation(store, stale), /approved/);
});

test("a fresh worker replays the saved assertion before its first model request", async (t) => {
  if (spawnSync("bwrap", ["--unshare-user", "--ro-bind", "/", "/", "--", "/bin/true"]).status !== 0)
    return t.skip("requires a working Bubblewrap sandbox");
  const { store, home, m } = setup(t);
  const path = "test/saved.test.mjs";
  m.project.testFiles = [path];
  const attempt = "interrupted-booking";
  let replay = false;
  let designs = 0;
  t.mock.method(Agent.prototype, "ask", async (prompt: string) => {
    if (prompt.includes("Design ONE")) {
      assert.equal(replay, false);
      designs++;
      return {
        path, title: "a booking displays confirmation",
        imports: [{ module: "booking.mjs", names: ["book"] }], setup: [],
        assertions: [{ actualExpression: "book([], 'Sam')", expectedExpression: "'Booking confirmed'" }],
      };
    }
    assert.ok(replay);
    if (prompt.includes("Implement the smallest")) {
      assert.match(prompt, /Show confirmation/);
      return {
        expectedBehavior: "Confirm the booking",
        files: [{ path: "booking.mjs", content: "export function book() { return 'Booking confirmed'; }" }],
      };
    }
    assert.match(prompt, /Hand back/);
    return { outcome: "success", completed: "Confirmed booking", remaining: [], issues: [],
      skillFeedback: { followed: true, deviations: [], suggestions: [] } };
  });
  const event = store.event.bind(store);
  t.mock.method(store, "event", (kind: string, data: Record<string, unknown>) => {
    event(kind, data);
    if (kind === "worker_check" && data.regression) throw new Error("deliberate disconnect");
  });
  await assert.rejects(workFeature(store, m, checkout(home, m.head), feature, attempt), /deliberate disconnect/);
  const original = readFileSync(join(home, "work", path));
  const fresh = new Store(home);
  t.after(() => fresh.close());
  const work = checkout(home, m.head);
  assert.equal(restoreRegression(fresh, m, work, feature, "another-assignment"), undefined);
  assert.equal(restoreRegression(fresh, { ...m, head: "different" }, work, feature, attempt), undefined);
  assert.equal(restoreRegression(fresh, { ...m, revision: "different" }, work, feature, attempt), undefined);
  assert.equal(restoreRegression(fresh, m, work, { ...feature, id: "other" }, attempt), undefined);
  replay = true;
  const handoff = await workFeature(fresh, m, work, feature, attempt);
  assert.equal(designs, 1);
  assert.deepEqual(handoff.commands.map(c => c.exitCode), [0, 1, 0]);
  assert.deepEqual(readFileSync(join(work, path)), original);
  assert.deepEqual(handoff.tests, [path]);
});

test("an incomplete worker and coverage suggestion survive reopening and dispatch redelivery",
  t => exerciseWorkerRetry(t, false));
test("a full retry test file reuses the saved assertion only after reproducing it on the base",
  t => exerciseWorkerRetry(t, true));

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
    sourceVersion: sourceVersion(m),
    results: [{ id: "CONFIRM", verdict, observed: session, claims:[testClaim(store,m)] }],
  });
  const failed = report("browser", "fail", "missing-notice");
  m.reports = [report("scrutiny", "pass", "scrutiny-1"), failed];
  reportFindings(m, failed);
  store.persist(m,"validation",failed);
  assert.throws(()=>verifyEvidence(m),/failed|unresolved/);
  await assert.rejects(control(store,"resolve",["F-1","dismiss","works locally"]),/unanswered/);
  assert.equal((await control(store,"resume",[])).findings![0].decisions.length,0);
  m.reports.push({...report("browser","pass","different-revision"),revision:"stale"});
  assert.throws(()=>verifyEvidence(m),/failed|unresolved/);
  m.reports.push(report("browser","pass","browser-only-rerun"));
  assert.throws(()=>verifyEvidence(m),/predates/);
  m.reports.push(report("scrutiny","pass","scrutiny-2"));
  verifyEvidence(m);
  assert.equal(m.findings![0].decisions.length,0);

});

test("repeated partial handoffs preserve the orchestrator’s decision to retry or ask for help", async (t) => {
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
  const retry=await perform(store,{action:"finding",finding:"F-1",disposition:"retry",reason:"Reproduce the failure"});
  handoffFindings(retry,partial("second"),false);
  store.persist(retry,"incomplete_handoff",partial("second"));
  assert.equal(store.read().blocked,null);
  const stopped=await perform(store,{action:"ask_operator",reason:"Please supply the required fixture"});
  assert.equal(stopped.blocked,"Please supply the required fixture");
  assert.equal((await control(store,"resume",[])).blocked,null);
  const resolved=await perform(store,{action:"finding",finding:"F-2",disposition:"retry",reason:"The fixture is available"});
  assert.equal(resolved.findings![1].decisions.at(-1)?.by,"fixture-orchestrator");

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
    sourceVersion: sourceVersion(m),
    results: [{ id: "CONFIRM", verdict: "pass", observed: "passed checks", claims:[testClaim(store,m)] }],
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
  verifyEvidence(m);
  store.persist(m, "validation", browser);
  const decided=await perform(store,{action:"finding",finding:"F-1",disposition:"dismiss",reason:"Both independent receipts cover the suggestion"});
  assert.equal(decided.corrections.length,0);
  assert.equal(decided.findings![0].origins.length,2);
  assert.equal(decided.findings![0].decisions[0].by,"fixture-orchestrator");
  assert.equal(decided.reports.length,2);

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
  const decided=await perform(store,{action:"repair",reason:"Both visitors must keep their records",feature:{...feature,id:"repair-booking",dependsOn:[feature.id]}});
  const [follow]=decided.corrections;
  assert.deepEqual(follow.files,feature.files);
  assert.deepEqual(follow.fulfills,["CONFIRM"]);
  assert.deepEqual(follow.dependsOn,[feature.id]);
  assert.equal((await step(store,m.version)).corrections.length,1);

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
      seen.map((e) => e.kind),
      ["watch_fixture_ready", "approval_baseline_passed", "approve", "fixture_completed"],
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


test("the orchestrator can review a legacy partial in parallel before adoption and recover duplicate orders", async t=>{
  if(spawnSync("bwrap",["--unshare-user","--ro-bind","/","/","--","/bin/true"]).status!==0) return t.skip("requires Bubblewrap");
  const {store,m,home}=setup(t);
  m.project.start=["node","-e","console.log('OK')"];
  m.project.cliCases={CONFIRM:{args:[],stdin:"",exitCode:0,stdout:"OK\n",records:[]}};
  m.contract={assertions:[{id:"CONFIRM",outcome:"A diagnostic outputs the requested evidence",evidenceCase:"CONFIRM"}]};
  m.approved=m.revision=proposalDigest(m);
  m.stage="triage";
  const session=randomUUID(),attempt=randomUUID(),path="evidence/"+session+"/attempt.patch";
  const work=checkout(home,m.base);
  writeFileSync(join(work,"booking.mjs"),readFileSync(join(work,"booking.mjs"),"utf8")+"\n// saved checkpoint\n");
  mkdirSync(join(home,"evidence",session),{recursive:true});
  writeFileSync(join(home,path),git(work,"diff","HEAD")+"\n");
  const h:Handoff={mission:m.id,revision:m.revision,feature,milestone:0,base:m.base,candidate:m.base,session,attempt,patchEvidence:path,outcome:"partial",remaining:["Obtain independent review"],completed:"Saved the evidence",issues:[],skillFeedback:{followed:true,deviations:[],suggestions:[]},commands:[],tests:[]};
  store.persist(m,"incomplete_handoff",h);
  const baseOrder={id:randomUUID(),by:"mission-control",version:m.version,revision:m.revision};
  const assignment={action:"work",feature:feature.id,instruction:"Test it",reason:"Verify"} as const;
  await assert.rejects(submitOrder(store,{...baseOrder,choice:{action:"parallel",tasks:[assignment,assignment],reason:"Test conflicts"}}),/overlapping/);
  assert.equal(store.read().order,undefined);
  const review={action:"review",target:session,role:"scrutiny",reason:"Review original evidence"} as const;
  const order={...baseOrder,choice:{action:"parallel" as const,tasks:[review,{...review,role:"cli" as const}],reason:"Two independent checks"}};
  await submitOrder(store,order);
  const reopened=new Store(home);
  t.after(()=>reopened.close());
  assert.equal((await submitOrder(reopened,order)).id,baseOrder.id);
  t.mock.method(Agent.prototype,"ask",async (prompt:string)=>{
    assert.match(prompt,/saved checkpoint/);
    return {summary:"Reviewed the saved patch",defects:[],coverageNotes:[],claims:[{assertion:"CONFIRM",claim:"The candidate contains the saved checkpoint",method:"inspection",source:"candidate_diff",quote:"// saved checkpoint",verdict:"pass",observation:"The saved line appears in the candidate diff."}]};
  });
  await advanceWorkflow(reopened);
  const checked=store.read(),sha=checked.reports[0].candidate;
  assert.deepEqual(checked.reports.map(r=>[r.role,r.candidate,r.results[0].verdict]),[["scrutiny",sha,"pass"],["cli",sha,"pass"]]);
  assert.notEqual(sha,m.head);
  assert.equal(checked.head,m.head);
  assert.equal(checked.handoffs.length,0);
  assert.equal(checked.order,undefined);
  const refused=await perform(store,{action:"finish",reason:"Check premature signoff"});
  assert.notEqual(refused.stage,"complete");
  assert.equal(refused.blocked,null);
  assert.match(store.events().findLast(e=>e.kind==="workflow_error")!.data.reason,/unadopted/);
  const adopted=await perform(store,{action:"adopt",target:session,reason:"The independent checks passed"});
  assert.equal(adopted.head,sha);
  assert.equal(adopted.handoffs[0].outcome,"partial");
  assert.equal((await perform(store,{action:"finish",reason:"Both proofs match"})).stage,"complete");
  assert.equal((await submitOrder(reopened,order)).id,baseOrder.id);
  assert.equal(store.events().filter(e=>e.kind==="assignment_receipt").length,2);
});

test("source receipts survive restart, reject changed input and invalidate stale scrutiny", async t => {
  const {store, m, home} = setup(t);
  m.approved = m.revision;
  m.stage = "orchestrate";
  const checked = testClaim(store, m);
  const report: Report = {
    role: "scrutiny", session: "s", revision: m.revision, candidate: m.head, milestone: 0,
    sourceVersion: sourceVersion(m),
    results: [{id: "CONFIRM", verdict: "pass", observed: "verified", claims: [checked]}],
  };
  m.reports = [report, {...report, role:"browser", session:"b"}];
  store.persist(m, "test_reports");
  verifyEvidence(m);
  const input = {name:"observer", origin:"independent sensor export", json:' [1,2] \n'};
  const source = await attachSource(store, m.revision, input);
  const fresh = new Store(home);
  t.after(() => fresh.close());
  assert.deepEqual(await attachSource(fresh, m.revision, input), source);
  await assert.rejects(attachSource(fresh, m.revision, {...input,json:"[]"}), /immutable/);
  await assert.rejects(attachSource(fresh, "old", input), /revision/);
  assert.equal(fresh.events().filter(e=>e.kind==="review_source_attached").length, 1);
  assert.throws(()=>verifyEvidence(fresh.read()), /source-backed/);
  const viewed = await perform(store, {action:"inspect_source",name:"observer",offset:0,reason:"Audit raw bytes"});
  assert.equal(viewed.head, m.head);
  const page = store.events().findLast(e=>e.kind==="workflow_result")!.data;
  assert.deepEqual([page.digest,page.excerpt,page.nextOffset], [source.digest,input.json,null]);
});

test("scrutiny recomputes across records and leaves missing evidence or coverage inconclusive", async t => {
  if (spawnSync("bwrap",["--unshare-user","--ro-bind","/","/","--","/bin/true"]).status!==0)
    return t.skip("requires Bubblewrap");
  const {store,m} = setup(t);
  m.approved=m.revision;
  m.stage="orchestrate";
  store.persist(m,"approved");
  const local={candidate_diff:"+three unmatched",project_check:"exit 0"};
  const check={assertion:"CONFIRM",claim:"Three orders had no receipt",method:"records" as const,sources:["orders","receipts"],
    expected:3,compute:"const seen=new Set(sources.receipts); sources.orders.filter(o=>!o.ids.some(id=>seen.has(id))).length"};
  await attachSource(store,m.revision,{name:"orders",origin:"client ledger",json:JSON.stringify([{ids:["a","b"]},{ids:["a"]},{ids:[]}])});
  assert.equal(checkClaim(store,store.read(),"q",check,local).verdict,"inconclusive");
  await attachSource(store,m.revision,{name:"receipts",origin:"server ledger",json:'["a","b"]'});
  const current=store.read();
  const wrong=checkClaim(store,current,"q",check,local);
  assert.equal(wrong.verdict,"fail",wrong.observed);
  assert.equal(wrong.sources.length,2);
  assert.match(wrong.observed,/Observed 1, claimed 3/);
  const right=checkClaim(store,current,"q",{...check,expected:1,compute:check.compute.replace("; sources.orders","; return sources.orders")},local);
  assert.equal(right.verdict,"pass");
  const unused=checkClaim(store,current,"q",{...check,compute:"return 3"},local);
  assert.equal(unused.verdict,"inconclusive");
  const absent=checkClaim(store,current,"q",{assertion:"CONFIRM",claim:"Test succeeded",method:"inspection",source:"project_check",quote:"test succeeded",verdict:"pass",observation:"OK"},local);
  assert.equal(absent.verdict,"inconclusive");
  const results: Report["results"] = [{id:"none",verdict:"pass",observed:"exit 0"},{id:"mixed",verdict:"pass",observed:"exit 0",claims:[wrong,absent]}];
  summarizeClaims(results);
  assert.deepEqual(results.map(r=>r.verdict),["inconclusive","fail"]);
});

test("worker Bash reads the repository and restores only assignment edits after a restart", (t) => {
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
  const { store, m, home } = setup(t);
  const work = checkout(home, m.head);
  const shell = (attempt: string) =>
    new WorkerShell(store, m, work, feature, attempt, randomUUID());
  const original = readFileSync(join(work, "booking.mjs"), "utf8");
  const first = shell("assignment");
  assert.equal(first.run("git rev-parse HEAD").output.trim(), m.head);
  const write = first.run(
    "cat booking.mjs && echo '// resumed edit' >> booking.mjs && touch scratch.txt && git diff -- booking.mjs",
  );
  assert.equal(write.exitCode, 0);
  assert.ok(write.output.includes(original.trim()));
  assert.match(write.output, /\+\/\/ resumed edit/);
  assert.deepEqual(write.changed, ["booking.mjs"]);
  assert.equal(
    first.run("test ! -e scratch.txt && git diff --exit-code -- booking.mjs")
      .exitCode,
    1,
  );
  checkout(home, m.head);
  shell("other assignment").restore();
  assert.equal(readFileSync(join(work, "booking.mjs"), "utf8"), original);
  const fresh = shell("assignment");
  fresh.restore();
  assert.match(readFileSync(join(work, "booking.mjs"), "utf8"), /resumed edit/);
  assert.equal(
    fresh.run("test ! -e scratch.txt && grep -q 'resumed edit' booking.mjs")
      .exitCode,
    0,
  );
});

test("both model routes associate Bash output with its original tool call", () => {
  const call = {
    id: "call_worker",
    name: "bash",
    arguments: JSON.stringify({ command: "git status" }),
  };
  const content = JSON.stringify({ exitCode: 0, output: "clean" });
  const tool = { role: "tool" as const, call, content };
  assert.deepEqual(responseInput([tool]), [
    {
      type: "function_call",
      call_id: call.id,
      name: call.name,
      arguments: call.arguments,
    },
    { type: "function_call_output", call_id: call.id, output: content },
  ]);
  assert.deepEqual(chatMessages([tool]), [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        },
      ],
    },
    { role: "tool", tool_call_id: call.id, content },
  ]);
});
