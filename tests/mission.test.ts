import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import {
  cpSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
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
  currentReport,
  dueAssertions,
  featureTestFixture,
  validatePlan,
  validateResults,
  type Feature,
  type Handoff,
  type Mission,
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
    key: "initialTestFixtures" | "correctiveTestFixtures" = "initialTestFixtures",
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
