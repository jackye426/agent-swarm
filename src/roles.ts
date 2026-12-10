import { checkClaim, claimCheck, claimInstructions, sourcesFor, sourceVersion, summarizeClaims } from "./review-evidence.ts";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Agent } from "./agent.ts";
import { activeWorker } from "./mission-messages.ts";
import { WorkerShell } from "./worker-shell.ts";
import { WorkerConversation } from "./worker-conversation.ts";
import { git, gitRaw, readText, safePath, writeText } from "./git.ts";
import { checkRetryBase, reproducedRegression, restoreRegression, restoreRetry } from "./retry.ts";
import {
  placeNodeTests,
  repairTestSetup,
  TestCapacityError,
  fixtureTestSchema,
  nodeTestSchema,
  observeFixture,
  testFromFixture,
} from "./node-test.ts";
import { browserProbe, runProjectCheck } from "./sandbox.ts";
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
} from "./types.ts";
import type { Store } from "./store.ts";

const edit = z.union([
  z.object({ path: z.string(), content: z.string().min(1) }),
  z.object({
    path: z.string(),
    from: z.enum(["current", "accepted"]),
    replacements: z.array(
      z.object({ before: z.string().min(1), after: z.string() }),
    ),
  }),
]);
export class IncompleteWork extends Error {
  handoff: Handoff;
  constructor(handoff: Handoff) {
    super(handoff.remaining.join(", ") || handoff.completed);
    this.handoff = handoff;
  }
}
const edits = z.object({
  expectedBehavior: z.string().min(1),
  files: z.array(edit).max(6),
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
  accepted: Record<string, string>,
) {
  if (
    changes.some((x) => !allowed.includes(x.path)) ||
    new Set(changes.map((x) => x.path)).size !== changes.length
  )
    throw new Error("Agent proposed an edit outside its approved file list");
  const resolved = changes.map((change) => {
    if ("content" in change) return change;
    let content =
      change.from === "accepted"
        ? accepted[change.path]
        : readText(work, change.path, true);
    for (const { before, after } of change.replacements) {
      const pos = content.indexOf(before);
      if (pos === -1 || pos !== content.lastIndexOf(before))
        throw new Error(
          "Replacement needs a unique exact match in " +
            change.path +
            ": " +
            before.slice(0, 180),
        );
      content =
        content.slice(0, pos) + after + content.slice(pos + before.length);
    }
    return { path: change.path, content };
  });
  for (const change of resolved) writeText(work, change.path, change.content);
}
export async function workFeature(
  store: Store,
  m: Mission,
  work: string,
  feature: Feature,
  attempt: string,
  instruction?: string,
): Promise<Handoff> {
  const p = m.project;
  const fixture = featureTestFixture(feature, p);
  const observed =
    fixture && feature.fixFor ? observeFixture(work, fixture) : undefined;
  const agent = new Agent(
    store,
    m,
    "worker",
    "You are the implementation worker. The mission brief describes the orchestrator’s objective; your feature and assignment describe your work. Write tests first and preserve passing behaviors. Return your handoff with the edits in your checkout. The runner then creates the candidate commit, and the orchestrator arranges independent review.",
  );
  if (instruction) agent.messages[0].content += "\nMission Control assignment: " + instruction;
  if (m.approved && activeWorker(store,attempt)?.id === attempt) {
    agent.channel = new WorkerConversation(store, m, feature, attempt, agent.id);
    agent.messages[0].content += " You can contact the orchestrator at any step using send_mission_message. Ask for context or direction when needed, report observations or reply to messages. Use request_reply when you need an answer to continue.";
  }
  const readableModules = [
    ...new Set([
      ...feature.files,
      ...m.handoffs
        .filter((h) => h.revision === m.revision)
        .flatMap((h) => h.feature.files),
    ]),
  ];
  const check = (dir = work, saveRegression = false) => {
    const result = runProjectCheck(dir, p);
    // The test bytes and their failed command commit in the same SQLite row.
    const regression = saveRegression && result.exitCode !== 0 && result.output.includes("ERR_ASSERTION")
      ? { attempt, base: m.head, revision: m.revision, tests: files(dir, [...testPaths]), expected }
      : undefined;
    store.event("worker_check", {
      session: agent.id,
      feature: feature.id,
      regression,
      ...result,
    });
    return result;
  };
  const baseline = check();
  if (baseline.exitCode !== 0)
    throw new Error(
      "Worker baseline check failed: " + baseline.output.slice(-600),
    );
  const retry = restoreRetry(store, m, work, feature);
  const checkpoint = restoreRegression(store, m, work, feature, attempt);
  if (agent.channel) {
    agent.shell = new WorkerShell(store, m, work, feature, attempt, agent.id);
    agent.shell.restore();
    let prompt =
      "Use Bash to complete this assignment in the checkout. Search and read any repository files, write a regression test and implement the assigned change, run focused checks and inspect the diff. Work in the Bash working directory. Changes to assigned product and test paths persist after every command; other scratch files are temporary. Mission Control receives your messages directly. Send questions or updates whenever useful. The factory will commit your actual files and independently review them. Return your handoff when ready, or return handoff:null to select the structured test/edit interface." +
      "\n" +
      JSON.stringify({
        brief: m.brief,
        feature,
        assignment: instruction,
        contract: m.contract,
        testFiles: p.testFiles,
        check: p.check,
        cliCases: p.cliCases,
        skillFile: p.skills[feature.skill],
        priorAttempt: retry?.remaining,
        findings: feature.fixFor
          ? m.reports
              .filter((r) => r.candidate === feature.fixFor)
              .map((r) => r.results)
          : undefined,
      });
    const commands = [baseline];
    for (;;) {
      const { handoff } = await agent.ask(
        prompt,
        z.object({ handoff: handoffSchema.nullable() }),
      );
      if (!handoff) break;
      const checked = runProjectCheck(work, p);
      commands.push(checked);
      store.event("worker_check", {
        session: agent.id,
        feature: feature.id,
        ...checked,
      });
      const paths = [...new Set([...feature.files, ...p.testFiles])].filter(
        (path) =>
          existsSync(safePath(work, path)) ||
          !!git(work, "ls-files", "--", path),
      );
      if (paths.length) git(work, "add", "-A", "--", ...paths);
      const changed = git(work, "diff", "--cached", "--name-only", "-z")
        .split("\0")
        .filter(Boolean);
      const result = {
        ...handoff,
        mission: m.id,
        feature,
        milestone: m.milestone,
        revision: m.revision,
        base: m.head,
        candidate: m.head,
        session: agent.id,
        attempt,
        commands,
        tests: changed.filter((path) => p.testFiles.includes(path)),
      };
      if (
        handoff.outcome !== "success" ||
        handoff.remaining.length ||
        handoff.issues.some((i) => i.severity === "blocking")
      ) {
        if (paths.length) git(work, "reset", "-q", "HEAD", "--", ...paths);
        throw new IncompleteWork(result);
      }
      if (checked.exitCode || !changed.length) {
        prompt =
          "Your checkout is not ready for handoff. Use Bash to finish the assignment or report incomplete work. " +
          JSON.stringify({ changed, checked });
        continue;
      }
      if (!agent.channel.finish()) {
        prompt = "Read the new mission conversation before handing off.";
        continue;
      }
      git(
        work,
        "commit",
        "-qm",
        feature.id + ": " + feature.description.slice(0, 100),
      );
      result.candidate = git(work, "rev-parse", "HEAD");
      return result;
    }
  }
  // Retry and shell checkpoints may already have modified this checkout.
  // Structured replacements must still resolve against the accepted commit.
  const acceptedFiles = (paths: string[]) => {
    const tracked = new Set(
      gitRaw(
        work,
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        m.head,
        "--",
        ...paths,
      ).split("\0"),
    );
    return Object.fromEntries(
      paths.map((path) => [
        path,
        tracked.has(path) ? gitRaw(work, "show", m.head + ":" + path) : "",
      ]),
    );
  };
  const accepted = acceptedFiles(feature.files);
  const acceptedTests = acceptedFiles(p.testFiles);
  const existing = files(work, [
    ...readableModules,
    ...p.testFiles,
    ...p.contextFiles,
    p.skills[feature.skill],
    ...(fixture ? [fixture.module] : []),
  ]);
  const data = {
    orchestratorReply: m.delegation?.revision === m.revision && m.delegation.decision?.assignmentId === attempt
      ? m.delegation.decision : undefined,
    savedAttempt: retry && {
      completed: retry.completed,
      remaining: retry.remaining,
      issues: retry.issues,
      tests: retry.tests,
    },
    operatorGuidance: operatorNote(store, m, "resume"),
    observedExamples: observed,
    feature,
    previousDecisions: (m.findings ?? []).filter(
      (f) =>
        f.revision === m.revision &&
        (f.feature === feature.id || f.id === feature.findingId),
    ),
    contract: m.contract,
    files: existing,
    priorWork: m.handoffs.slice(-3).map((h) => ({
      completed: h.completed,
      issues: h.issues,
      skillFeedback: h.skillFeedback,
    })),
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
  let red;
  let testPath = "";
  const testPaths = new Set(
    checkpoint ? Object.keys(checkpoint.regression.tests) : retry?.tests.filter((path) => p.testFiles.includes(path)),
  );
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
      tests: [...testPaths],
    });
  }
  let expected: Record<string, string | number | boolean> = checkpoint?.regression.expected ?? {};
  const checkRegression = () => retry
    ? checkRetryBase(work, m.head, [...testPaths], dir => check(dir, !checkpoint))
    : check(work, !checkpoint);
  if (checkpoint) {
    red = checkRegression();
    commands.push(red);
    if (!reproducedRegression(checkpoint, red))
      incomplete("The restored regression did not reproduce its recorded assertion");
  }
  const unusedTestFiles = p.testFiles.filter((path) => !existing[path]);
  const initialTestFiles = new Set(
    p.testFiles.filter((path) => existsSync(safePath(work, path))),
  );
  const writableTests = p.cliCases
    ? p.testFiles
    : testPaths.size
      ? [...testPaths]
      : unusedTestFiles.length
        ? unusedTestFiles
        : p.testFiles;
  const schema = nodeTestSchema(writableTests, readableModules, !!p.cliCases);
  const mayRepairSetup = !!(
    p.cliCases &&
    retry?.tests.length &&
    retry.commands.at(-1)?.exitCode
  );
  const testInstructions = fixture
    ? "The approved fixture in " +
      fixture.module +
      " prepares fresh data and exercises the real product. Give the expected value of each observed field for a correct implementation. Choose the test title and path. The runner will execute the fixture and assert your expectations."
    : p.cliCases
      ? "Exercise the real command from the repository root using (await import('node:child_process')).spawnSync, with fixture input, an isolated temporary directory and UTF-8 output. For this CLI test use imports: [] and assert actual exit status, stdout or output records. Adapt /app paths to the working checkout. Command and approved cases: " +
        JSON.stringify({ start: p.start, cases: p.cliCases })
      : "Choose real named exports. Use previously implemented exports to prepare valid inputs when the project provides them. Supply JavaScript expressions for setup variables, the actual value and the expected value. Each setup expression becomes a const initializer. Use native objects and arrays for records. For example, create items with [], then call add(items, 2). String literal expressions need JavaScript quotes, for example \"'saved'\". The runner emits Node imports and native strict assertions.";
  let testPrompt =
    (p.cliCases && !fixture
      ? "Design focused offline regression cases for the assigned feature and each verification step. Append them to its most relevant approved test file. Prefer existing feature suites for repairs and unused feature-specific paths for new workflows. "
      : "Design ONE focused failing regression test for your assignment. ") +
    (retry
      ? "Continue the restored implementation. Append distinct cases for each remaining finding, including compatibility checks, using the actual adapter signatures in files. Keep earlier tests. The runner verifies the expanded suite against the original base and the restored implementation. "
      : "") +
    testInstructions +
    (mayRepairSetup
      ? " A saved worker test is failing. Use setupEdits only to repair demonstrably incorrect fixture wiring in the saved attempt. Preserve assertions, expected values, accepted tests and product behavior. Return no additional cases if existing cases fully exercise the requested behavior."
      : "") +
    "\n" +
    JSON.stringify(data);
  for (let i = 0; !checkpoint && i < 3; i++) {
    let tests;
    const amended = new Map<string, string>();
    if (fixture) {
      const proposal = await agent.ask(
        testPrompt,
        fixtureTestSchema(writableTests, fixture),
      );
      expected = proposal.expected;
      tests = [testFromFixture(fixture, proposal)];
    } else if (mayRepairSetup) {
      const batch = await agent.ask(
        testPrompt,
        z.object({
          cases: z.array(schema).max(12),
          setupEdits: z
            .array(
              z.object({
                path: z.enum([...testPaths]),
                before: z.string().min(1),
                after: z.string(),
              }),
            )
            .max(6),
        }),
      );
      try {
        for (const change of batch.setupEdits)
          amended.set(
            change.path,
            repairTestSetup(
              acceptedTests[change.path],
              amended.get(change.path) ?? existing[change.path],
              change.before,
              change.after,
            ),
          );
      } catch (e) {
        testPrompt = "Correct the fixture edit. " + String(e);
        continue;
      }
      tests = batch.cases;
    } else if (p.cliCases) {
      const batch = await agent.ask(
        testPrompt,
        z.object({ cases: z.array(schema).min(1).max(12) }),
      );
      tests = batch.cases;
    } else {
      tests = [await agent.ask(testPrompt, schema)];
    }
    const path = tests[0]?.path ?? retry!.tests[0];
    if ((testPath && testPath !== path) || tests.some((t) => t.path !== path)) {
      testPrompt =
        "Use one test path for all cases: " +
        (testPath || path) +
        ". " +
        testInstructions;
      continue;
    }
    let outputs;
    try {
      const additions = placeNodeTests(
        { ...existing, ...Object.fromEntries(amended) },
        tests,
        unusedTestFiles,
      );
      outputs = new Map([...amended, ...additions]);
    } catch (e) {
      // A restored test may already reproduce the regression even if no approved
      // file can fit the new case. Verify its original assertions on the base.
      if (e instanceof TestCapacityError && retry && i === 0 && testPaths.size && !amended.size) {
        red = checkRegression();
        commands.push(red);
        if (red.exitCode !== 0 && red.output.includes("ERR_ASSERTION")) {
          store.event("retry_tests_reused", {
            session: agent.id,
            feature: feature.id,
            base: m.head,
            tests: [...testPaths],
          });
          break;
        }
      }
      if (!(e instanceof SyntaxError || e instanceof RangeError)) throw e;
      testPrompt =
        e.message +
        ". Correct the test using one expression per field. " +
        testInstructions;
      continue;
    }
    for (const prior of testPaths) {
      if (outputs.has(prior) || retry?.tests.includes(prior)) continue;
      if (initialTestFiles.has(prior)) writeText(work, prior, existing[prior]);
      else unlinkSync(safePath(work, prior));
      testPaths.delete(prior);
    }
    for (const [file, content] of outputs) {
      writeText(work, file, content);
      testPaths.add(file);
    }
    testPath = path;
    red = checkRegression();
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
    "Implement the smallest change that passes the new assertions, prior tests and feature requirements. For existing files use exact, unique before/after replacements to preserve unrelated code. Use from=accepted to discard an unfinished attempt's unrelated edits before making scoped replacements. New files may use complete content. If the restored implementation and added tests fully resolve all findings, return an empty files array. " +
    (examples
      ? "Use executedExamples as the source of truth for each call's arguments and expected result. Trace those exact values through your proposed code. "
      : "") +
    JSON.stringify({
      orchestratorReply: data.orchestratorReply,
      resumedAssignment: checkpoint ? { ...data, files: files(work, [
        ...readableModules.filter(path => !feature.files.includes(path)),
        ...p.contextFiles, p.skills[feature.skill],
      ]) } : undefined,
      executedExamples: examples,
      acceptedSource: accepted,
      current: retry ? files(work, feature.files) : undefined,
      remaining: retry?.remaining,
      tests: checks,
      failingCheck: red.output.slice(-1300),
    });
  if (retry) commands.push(check());
  for (let i = 0; i < 3; i++) {
    const result = await agent.ask(prompt, edits);
    if (!result.files.length && !commands.at(-1)!.exitCode) break;
    try {
      apply(work, feature.files, result.files, accepted);
    } catch (e) {
      if (i === 2) incomplete(String(e));
      prompt =
        "Correct the edit using exact, unique text from the source. " +
        String(e);
      continue;
    }
    const checked = check();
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
    "All runner tests pass. Hand back your actual completed work, unfinished work, discovered issues and skill adherence. Empty arrays/string are appropriate for no issues or remaining work. Report only this assigned feature. Verification via recorded adapters is sufficient wherever the contract calls for offline checks. Final check output: " +
      commands.at(-1)!.output.slice(-3200),
    handoffSchema,
    true,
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
      tests: [...testPaths],
    });
  }
  git(
    work,
    "add",
    "--",
    ...feature.files.filter((x) => readText(work, x, true) || existing[x]),
    ...testPaths,
  );
  git(
    work,
    "commit",
    "-qm",
    feature.id + ": " + feature.description.slice(0, 100),
  );
  return {
    ...summary,
    mission: m.id,
    feature,
    milestone: m.milestone,
    revision: m.revision,
    base: m.head,
    candidate: git(work, "rev-parse", "HEAD"),
    session: agent.id,
    attempt,
    commands,
    tests: [...testPaths],
  };
}
// Prefer complete files, then complete lines. Never drop an oversized hunk or line.
export function reviewSections(diff: string, limit = 48_000) {
  const sections: { source: string; file: string }[] = [];
  let start = 0;
  let file = "";
  do {
    let end = Math.min(start + limit, diff.length);
    if (end < diff.length) {
      const boundary = diff.lastIndexOf("\ndiff --git ", end - 1);
      const newline =
        boundary >= start ? boundary : diff.lastIndexOf("\n", end - 1);
      if (newline >= start) end = newline + 1;
    }
    const source = diff.slice(start, end);
    const headers = [...source.matchAll(/^diff --git ([^\n]+)/gm)];
    sections.push({
      source,
      file: source.startsWith("diff --git ") ? headers[0]?.[1] || file : file,
    });
    file = headers.at(-1)?.[1] || file;
    start = end;
  } while (start < diff.length);
  return sections;
}

export async function scrutinize(
  store: Store,
  m: Mission,
  work: string,
): Promise<Report> {
  const due = dueAssertions(m),
    check = runProjectCheck(work, m.project);
  const session = randomUUID();
  const notes: NonNullable<Report["notes"]> = [];
  store.event("scrutiny_check", { session, candidate: m.head, ...check });
  const outcomes: Result[] = due.map((a) => ({
    id: a.id,
    verdict: check.exitCode ? "fail" : "pass",
    observed: "Independent check exited " + check.exitCode,
  }));
  const projectCheck = JSON.stringify(check.command) + "\nexit " + check.exitCode + "\n" + check.output.slice(-2500);
  const cumulative = git(work, "diff", m.base, m.head, "--");
  const sections = reviewSections(cumulative);
  for (const h of m.handoffs.filter(
    (h) => h.revision === m.revision && h.milestone === m.milestone,
  )) {
    const fixture = featureTestFixture(h.feature, m.project);
    const changes = git(work, "diff", h.base, h.candidate);
    for (const [index, part] of sections.entries()) {
      const reviewer = new Agent(
        store,
        m,
        "scrutiny",
        "Independently review the feature and the cumulative change on the current candidate. A defect requires concrete code evidence that the product behaves incorrectly. Include the affected file and input. Record suggestions for additional tests in coverageNotes. An independent black-box validator exercises end-user flows. The worker suite need not duplicate that validator. Historical issues fixed later are resolved. " + claimInstructions,
      );
      const review = await reviewer.ask(
        JSON.stringify({
          assertions: due,
          operatorQuestion: operatorNote(store, m, "revalidate"),
          feature: h.feature,
          changes:
            sections.length === 1 && changes.length <= 48_000
              ? changes
              : undefined,
          candidate_diff: part.source,
          scope:
            sections.length > 1
              ? {
                  part: index + 1,
                  total: sections.length,
                  firstFile: part.file,
                  changedFiles: git(
                    work,
                    "diff",
                    "--name-only",
                    m.base,
                    m.head,
                  ),
                  instructions:
                    "Each section receives independent scrutiny. Only report defects evidenced in this section. Other sections contain the remaining implementation and tests.",
                }
              : undefined,
          workerSummary: h.completed,
          workerChecks: h.commands.map((c) => ({
            command: c.command,
            exit: c.exitCode,
          })),
          tests: h.tests,
          fixture: fixture ? files(work, [fixture.module]) : undefined,
          skillFeedback: h.skillFeedback,
          project_check: projectCheck,
          independentSources: sourcesFor(m),
        }),
        z.object({
          summary: z.string(),
          claims: z.array(claimCheck),
          coverageNotes: z.array(z.string()),
          defects: z.array(
            z.object({ id: z.string(), finding: z.string().min(1) }),
          ),
        }),
      );
      const local = { candidate_diff: part.source, project_check: projectCheck };
      const receipts = review.claims.map(check => {
        if (!outcomes.some(out => out.id === check.assertion))
          throw Error("Reviewer cited an unknown claim assertion");
        return checkClaim(store, m, reviewer.id, check, local);
      });
      const broken = receipts.filter(r => r.verdict === "inconclusive" && r.check.method !== "unverified");
      if (broken.length) {
        store.event("claim_checks_inconclusive", {session, reviewer:reviewer.id, receipts:broken});
        try {
          const retry = await reviewer.ask(
            "These independent checks could not run as written. For each listed claim, keep the same assertion and claim text. Correct the check using the available primary sources or explicitly name the missing evidence using method unverified. Never assume that the worker's conclusion is accurate. " +
              JSON.stringify(broken), z.object({claims:z.array(claimCheck)}));
          for (const original of broken) {
            const replacement = retry.claims.find(c => c.assertion === original.check.assertion && c.claim === original.claim);
            if (replacement && (original.check.method !== "records" || replacement.method !== "inspection"))
              receipts[receipts.indexOf(original)] = checkClaim(store, m, reviewer.id, replacement, local);
          }
        } catch (error) {
          store.event("claim_check_retry_unavailable", {session, reviewer:reviewer.id, reason:String(error)});
        }
      }
      for (const receipt of receipts) {
        const out = outcomes.find(x => x.id === receipt.check.assertion)!;
        (out.claims ??= []).push(receipt);
      }
      for (const defect of review.defects) {
        const out = outcomes.find((x) => x.id === defect.id);
        if (!out) throw new Error("Reviewer cited an unknown assertion");
        out.verdict = "fail";
        out.observed += ". " + defect.finding;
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
        part: index + 1,
        total: sections.length,
        ...review,
      });
    }
  }
  summarizeClaims(outcomes);
  return {
    role: "scrutiny",
    sourceVersion: sourceVersion(m),
    notes,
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
