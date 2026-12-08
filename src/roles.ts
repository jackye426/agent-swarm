import { z } from "zod";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Agent } from "./agent.ts";
import { git, readText, writeText } from "./git.ts";
import {
  appendNodeTest,
  fixtureTestSchema,
  nodeTestSchema,
  observeFixture,
  testFromFixture,
} from "./node-test.ts";
import { browserProbe, isolated } from "./sandbox.ts";
import {
  dueAssertions,
  featureTestFixture,
  handoffSchema,
  validateResults,
  type Feature,
  type Handoff,
  type Mission,
  type Report,
  type Result,
  type CommandResult,
} from "./types.ts";
import type { Store } from "./store.ts";
import {
  requireReviewHandoffs,
  savedContext,
  writeHandoff,
} from "./records.ts";

const edit = z.object({ path: z.string(), content: z.string().min(1) });
export class IncompleteWork extends Error {
  handoff: Handoff;
  constructor(handoff: Handoff) {
    super(handoff.remaining.join(", ") || handoff.completed);
    this.handoff = handoff;
  }
}
const edits = z.object({
  expectedBehavior: z.string().min(1),
  files: z.array(edit).min(1).max(6),
});
const actions = z.object({
  id: z.string(),
  steps: z
    .array(
      z.object({
        action: z.enum(["fill", "click", "reload"]),
        target: z.string(),
        value: z.string(),
      }),
    )
    .min(1)
    .max(12),
});
function files(work: string, paths: string[]) {
  return Object.fromEntries(
    paths.map((path) => [path, readText(work, path, true)]),
  );
}
function operatorNote(
  store: Store,
  m: Mission,
  action: "resume" | "revalidate",
) {
  const event = store
    .events()
    .findLast(
      (e) =>
        e.kind === action &&
        e.data.candidate === m.head &&
        e.data.revision === m.revision &&
        e.data.stage === m.stage,
    );
  return event?.data.args.join(" ") || undefined;
}
function apply(
  work: string,
  allowed: string[],
  changes: z.infer<typeof edit>[],
) {
  if (
    changes.some((x) => !allowed.includes(x.path)) ||
    new Set(changes.map((x) => x.path)).size !== changes.length
  )
    throw new Error("Agent proposed an edit outside its approved file list");
  for (const change of changes) writeText(work, change.path, change.content);
}
export async function workFeature(
  store: Store,
  m: Mission,
  work: string,
  feature: Feature,
  attempt: string,
): Promise<Handoff> {
  const records = savedContext(store, m);
  const p = m.project;
  const fixture = featureTestFixture(feature, p);
  const observed =
    fixture && feature.fixFor ? observeFixture(work, fixture) : undefined;
  const agent = new Agent(
    store,
    m,
    "worker",
    "Implement only your assigned feature using the provided file and check tools. Write tests first. Treat previously passing behaviors as obligations.",
  );
  const readableModules = [
    ...new Set([
      ...feature.files,
      ...m.handoffs
        .filter((h) => h.revision === m.revision)
        .flatMap((h) => h.feature.files),
    ]),
  ];
  const existing = files(work, [
    ...readableModules,
    ...p.testFiles,
    ...p.contextFiles,
    p.skills[feature.skill],
    ...(fixture ? [fixture.module] : []),
  ]);
  const data = {
    operatorGuidance: operatorNote(store, m, "resume"),
    observedExamples: observed,
    feature,
    previousDecisions: (m.findings ?? []).filter(
      (f) =>
        f.revision === m.revision &&
        (f.feature === feature.id || f.id === feature.findingId),
    ),
    contract: m.contract,
    savedRecords: records,
    files: existing,
    findings: feature.fixFor
      ? m.reports
          .filter(
            (r) =>
              r.candidate === feature.fixFor &&
              r.revision === m.revision &&
              r.milestone === m.milestone,
          )
          .flatMap((r) => r.results.filter((x) => x.verdict !== "pass"))
      : [],
  };
  const check = (phase: CommandResult["phase"]) => {
    const result = { ...isolated(work, p.check), phase };
    store.event("worker_check", {
      session: agent.id,
      feature: feature.id,
      ...result,
    });
    return result;
  };
  const baseline = check("baseline");
  if (baseline.exitCode !== 0)
    throw new Error(
      "Worker baseline check failed: " + baseline.output.slice(-600),
    );
  let red;
  let testPath = "";
  const commands = [baseline];
  function incomplete(reason: string): never {
    throw new IncompleteWork({
      outcome: "failure",
      completed: "The worker did not complete the feature.",
      remaining: [reason],
      issues: [],
      skillFeedback: { followed: false, deviations: [], suggestions: [] },
      mission: m.id,
      feature,
      milestone: m.milestone,
      revision: m.revision,
      base: m.head,
      candidate: m.head,
      session: agent.id,
      attempt,
      commands,
      tests: testPath ? [testPath] : [],
    });
  }
  let expected: Record<string, string | number | boolean> = {};
  const unusedTestFiles = p.testFiles.filter((path) => !existing[path]);
  const writableTests = unusedTestFiles.length ? unusedTestFiles : p.testFiles;
  const schema = nodeTestSchema(writableTests, readableModules);
  const testInstructions = fixture
    ? "The approved fixture in " +
      fixture.module +
      " prepares fresh data and exercises the real product. Give the expected value of each observed field for a correct implementation. Choose the test title and path. The runner will execute the fixture and assert your expectations."
    : "Choose real named exports. Use previously implemented exports to prepare valid inputs when the project provides them. Supply JavaScript expressions for setup variables, the actual value and the expected value. Each setup expression becomes a const initializer. Use native objects and arrays for records. For example, create items with [], then call add(items, 2). String literal expressions need JavaScript quotes, for example \"'saved'\". The runner emits Node imports and native strict assertions.";
  let testPrompt =
    "Design ONE focused failing regression test for your assignment. " +
    testInstructions +
    "\n" +
    JSON.stringify(data);
  for (let i = 0; i < 3; i++) {
    let test;
    if (fixture) {
      const proposal = await agent.ask(
        testPrompt,
        fixtureTestSchema(writableTests, fixture),
      );
      expected = proposal.expected;
      test = testFromFixture(fixture, proposal);
    } else {
      test = await agent.ask(testPrompt, schema);
    }
    if (testPath && testPath !== test.path)
      throw new Error("Test revision changed its path");
    let content: string;
    try {
      content = appendNodeTest(existing[test.path], test);
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      testPrompt =
        e.message +
        ". Correct the test using one expression per field. " +
        testInstructions;
      continue;
    }
    writeText(work, test.path, content);
    testPath = test.path;
    red = check("regression");
    commands.push(red);
    if (red.exitCode !== 0 && red.output.includes("ERR_ASSERTION")) break;
    testPrompt =
      "Correct the same test file. It must run and fail an assertion. " +
      testInstructions +
      " Last result: " +
      red.output.slice(-1800);
  }
  if (!red || red.exitCode === 0 || !red.output.includes("ERR_ASSERTION"))
    incomplete("Worker could not demonstrate a failing assertion");
  const examples = observed?.map((row) => ({
    ...row,
    expected: expected[row.field],
  }));
  if (examples)
    store.event("regression_examples", {
      session: agent.id,
      candidate: m.head,
      revision: m.revision,
      examples,
    });
  const checks = files(work, [
    ...p.testFiles,
    ...p.contextFiles.filter((path) => /\.(test|spec)\.[^/]+$/.test(path)),
    ...(fixture ? [fixture.module] : []),
  ]);
  let prompt =
    "Implement the smallest change that passes both the new assertion and all earlier tests. In expectedBehavior, summarize what happens on the existing and new example inputs. Preserve input-dependent values and existing behavior outside the failing case. Return complete changed product files. " +
    (examples
      ? "Use executedExamples as the source of truth for each call's arguments and expected result. Trace those exact values through your proposed code. "
      : "") +
    JSON.stringify({
      executedExamples: examples,
      acceptedSource: files(work, feature.files),
      tests: checks,
      failingCheck: red.output.slice(-1300),
    });
  for (let i = 0; i < 3; i++) {
    const result = await agent.ask(prompt, edits);
    apply(work, feature.files, result.files);
    const checked = check("implementation");
    commands.push(checked);
    if (!checked.exitCode) break;
    prompt =
      "Your last edit failed these unchanged tests. Compare the actual failing inputs and expected outputs to your current implementation. In expectedBehavior, trace which branch your replacement takes for each failing input and the value it returns. Preserve the baseline branches that already passed. Return a different edit that satisfies all examples. " +
      JSON.stringify({
        executedExamples: examples,
        baseline: Object.fromEntries(
          feature.files.map((p) => [p, existing[p]]),
        ),
        current: files(work, feature.files),
        tests: checks,
        failure: checked.output.slice(-2400),
      });
  }
  if (commands.at(-1)!.exitCode)
    incomplete(
      "Worker tests still fail: " + commands.at(-1)!.output.slice(-1000),
    );
  const summary = await agent.ask(
    "All runner tests pass. Hand back your actual completed work, unfinished work, issues and skill adherence. Write the handoff's constraints for the next worker to preserve, especially input and data invariants. Constraints remain important when implementation is complete. Empty arrays are appropriate when there are no items.",
    handoffSchema.extend({ constraints: z.array(z.string().min(1)) }),
  );
  if (
    summary.outcome !== "success" ||
    summary.remaining.length ||
    summary.issues.some((x) => x.severity === "blocking")
  ) {
    throw new IncompleteWork({
      ...summary,
      mission: m.id,
      feature,
      milestone: m.milestone,
      revision: m.revision,
      base: m.head,
      candidate: m.head,
      session: agent.id,
      attempt,
      commands,
      tests: [testPath],
    });
  }
  git(
    work,
    "add",
    "--",
    ...feature.files.filter((x) => readText(work, x, true) || existing[x]),
    testPath,
  );
  git(
    work,
    "commit",
    "-qm",
    feature.id + ": " + feature.description.slice(0, 100),
  );
  const candidate = git(work, "rev-parse", "HEAD");
  return writeHandoff(store, {
    ...summary,
    mission: m.id,
    feature,
    milestone: m.milestone,
    revision: m.revision,
    base: m.head,
    candidate,
    session: agent.id,
    attempt,
    commands,
    tests: [testPath],
    changedFiles: git(work, "diff", "--name-only", m.head, candidate, "--")
      .split("\n")
      .filter(Boolean),
  });
}
export async function scrutinize(
  store: Store,
  m: Mission,
  work: string,
): Promise<Report> {
  const handoffs = requireReviewHandoffs(store, m);
  const due = dueAssertions(m),
    check = isolated(work, m.project.check);
  const session = randomUUID();
  const notes: NonNullable<Report["notes"]> = [];
  const reviews: NonNullable<Report["reviews"]> = [];
  store.event("scrutiny_check", { session, candidate: m.head, ...check });
  const evidence = "evidence/" + session + "/check.json";
  mkdirSync(join(store.dir, "evidence", session), { recursive: true });
  writeFileSync(
    join(store.dir, evidence),
    JSON.stringify(
      { candidate: m.head, revision: m.revision, session, ...check },
      null,
      2,
    ) + "\n",
  );
  const outcomes: Result[] = due.map((a) => ({
    id: a.id,
    verdict: check.exitCode ? "fail" : "pass",
    observed: "Independent check exited " + check.exitCode,
    evidence,
  }));
  const cumulative = git(work, "diff", m.base, m.head, "--");
  if (cumulative.length > 48_000)
    throw new Error("Cumulative diff exceeds the local reviewer context limit");
  for (const h of m.handoffs.filter(
    (h) => h.revision === m.revision && h.milestone === m.milestone,
  )) {
    const fixture = featureTestFixture(h.feature, m.project);
    const reviewer = new Agent(
      store,
      m,
      "scrutiny",
      readFileSync(
        resolve(import.meta.dirname, "../skills/scrutiny/SKILL.md"),
        "utf8",
      ) +
        "\nIndependently review the assigned candidate. Worker checks are chronological: baseline, a failing regression test BEFORE implementation, then implementation checks. A red test followed by a green implementation check describes fixed history. Mark a finding current only when it is reproducible in this candidate's code. Mark fixed history resolved. An empty defects array is appropriate for a correct candidate.",
    );
    const review = await reviewer.ask(
      JSON.stringify({
        assertions: due,
        candidate: m.head,
        handoffs: handoffs.map((h) => ({
          task: h.feature.id,
          attempt: h.attempt ?? h.session,
          candidate: h.candidate,
          record: h.record,
        })),
        savedRecords: savedContext(store, m).filter(
          (record) =>
            record.path.includes("/contracts/") ||
            record.path.endsWith("/handoff.md"),
        ),
        operatorQuestion: operatorNote(store, m, "revalidate"),
        feature: h.feature,
        changes: git(work, "diff", h.base, h.candidate),
        cumulative,
        workerSummary: h.completed,
        workerChecks: h.commands.map((c) => ({
          command: c.command,
          exit: c.exitCode,
          phase: c.phase ?? "historical check before the accepted commit",
        })),
        tests: h.tests,
        fixture: fixture ? files(work, [fixture.module]) : undefined,
        skillFeedback: h.skillFeedback,
        checks: check.output.slice(-2500),
      }),
      z.object({
        summary: z.string(),
        coverageNotes: z.array(z.string()),
        defects: z.array(
          z.object({
            id: z.string(),
            finding: z.string().min(1),
            status: z.enum(["current", "resolved"]),
          }),
        ),
      }),
    );
    reviews.push({ feature: h.feature.id, session: reviewer.id, ...review });
    for (const defect of review.defects) {
      const out = outcomes.find((x) => x.id === defect.id);
      if (!out) throw new Error("Reviewer cited an unknown assertion");
      if (defect.status === "current") {
        out.verdict = "fail";
        out.observed += ". " + defect.finding;
      }
    }
    for (const text of review.coverageNotes.filter((s) => s.trim()))
      notes.push({
        feature: h.feature.id,
        assertions: h.feature.fulfills,
        session: reviewer.id,
        text,
      });
    store.event("feature_review", {
      session,
      reviewer: reviewer.id,
      feature: h.feature.id,
      ...review,
    });
  }
  return {
    role: "scrutiny",
    notes,
    reviews,
    checks: [check],
    session,
    revision: m.revision,
    candidate: m.head,
    milestone: m.milestone,
    results: outcomes,
  };
}
export async function userTest(
  store: Store,
  m: Mission,
  work: string,
): Promise<Report> {
  const due = dueAssertions(m);
  const initial = browserProbe(work, m.project.start, [], "", false);
  const qa = new Agent(
    store,
    m,
    "browser",
    "You are an independent black-box user tester. You only receive user-visible requirements, controls and observations. Design the interaction sequence to exercise each requested outcome.",
  );
  const plan = await qa.ask(
    "Every assertion starts in a new empty fixture. Include all prerequisite actions in each sequence, even when another case already exercised them. Use exact accessible labels for fill, exact button names for click, and fictional names. For click/reload set unused fields to empty strings. Do not click headings, status text, or submit a form without filling it. " +
      JSON.stringify({
        guide: m.project.userGuide,
        initialScreen: initial.page,
        assertions: due,
      }),
    z.object({ cases: z.array(actions).min(1) }),
  );
  validateResults(
    due.map((a) => a.id),
    plan.cases.map((c) => ({
      id: c.id,
      verdict: "inconclusive",
      observed: "",
    })),
  );
  const directory = join(store.dir, "evidence", qa.id);
  mkdirSync(directory, { recursive: true });
  const results: Result[] = [];
  for (const test of plan.cases) {
    const a = due.find((a) => a.id === test.id)!;
    if (!a.visibleText || typeof a.afterReload !== "boolean")
      throw new Error("Missing browser witness for " + a.id);
    let steps = test.steps;
    let result = browserProbe(
      work,
      m.project.start,
      steps,
      a.visibleText,
      a.afterReload,
    );
    for (let retry = 0; result.error && retry < 2; retry++) {
      const observation = {
        id: a.id,
        attempted: steps,
        executed: result.actions,
        page: result.page,
        error: result.error,
      };
      store.event("browser_action_error", {
        session: qa.id,
        candidate: m.head,
        ...observation,
      });
      const revised = await qa.ask(
        "An interaction could not be performed. Inspect the observed controls and the user guide, then return a corrected complete sequence for this assertion. It will start from the empty initial screen again. Include every prerequisite for reaching controls that appear later. " +
          JSON.stringify({
            assertion: a,
            initialScreen: initial.page,
            guide: m.project.userGuide,
            observation,
          }),
        actions,
      );
      if (revised.id !== a.id)
        throw new Error("Browser retry changed the assertion ID");
      steps = revised.steps;
      result = browserProbe(
        work,
        m.project.start,
        steps,
        a.visibleText,
        a.afterReload,
      );
    }
    const evidence = "evidence/" + qa.id + "/" + a.id + ".png";
    writeFileSync(
      join(store.dir, evidence),
      Buffer.from(result.screenshot, "base64"),
    );
    const verdict = result.error
      ? "inconclusive"
      : result.visible
        ? "pass"
        : "fail";
    const observed = JSON.stringify({
      steps,
      actions: result.actions,
      expected: a.visibleText,
      page: result.page,
      error: result.error,
    });
    results.push({ id: a.id, verdict, observed, evidence });
  }
  return {
    role: "browser",
    session: qa.id,
    candidate: m.head,
    revision: m.revision,
    milestone: m.milestone,
    results,
  };
}
