import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { safePath } from "./git.ts";
import {
  currentReport,
  dueAssertions,
  handoffSchema,
  featureSchema,
  validateResults,
  type CommandResult,
  type Handoff,
  type Mission,
  type RecordRef,
  type Report,
} from "./types.ts";
import type { Store } from "./store.ts";

const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const envelope = z
  .object({
    kind: z.enum(["mission-contract", "worker-handoff", "verification-report"]),
    owner: z.enum(["orchestrator", "worker", "scrutiny", "browser", "cli"]),
    mission: token,
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    candidate: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
    session: token,
    attempt: token,
    task: token,
    milestone: z.number().int().min(0),
    payload: z.json(),
  })
  .strict();
type Envelope = z.infer<typeof envelope>;
const templates = resolve(import.meta.dirname, "../templates");
const checkSchema = z.object({
  command: z.array(z.string()).min(1),
  exitCode: z.number().int(),
  output: z.string(),
  phase: z
    .enum(["baseline", "regression", "implementation", "independent"])
    .optional(),
});
const digest = (text: string | Buffer) =>
  createHash("sha256").update(text).digest("hex");
const list = (items: string[]) =>
  items.length ? items.map((s) => "- " + s).join("\n") : "None recorded.";
const code = (value: unknown) =>
  "\n```json\n" + JSON.stringify(value, null, 2) + "\n```\n";
const clean = <T extends { record?: RecordRef }>(value: T) => {
  const { record, ...data } = value;
  return JSON.parse(JSON.stringify(data));
};
function commands(checks: CommandResult[]) {
  return checks.length
    ? checks
        .map(
          (c, i) =>
            "### Check " +
            (i + 1) +
            (c.phase ? " — " + c.phase : "") +
            "\n" +
            code(c),
        )
        .join("\n")
    : "No command was completed in this attempt.";
}
function render(
  template: Envelope["kind"],
  data: Envelope,
  values: Record<string, string>,
) {
  envelope.parse(data);
  const source = readFileSync(join(templates, template + ".md"), "utf8");
  return source.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
    if (name === "identity")
      return "<!-- taskgraph-record-v1 -->\n" + code(data);
    if (!Object.hasOwn(values, name))
      throw new Error("Missing template field " + name);
    return values[name];
  });
}
function immutable(
  root: string,
  path: string,
  content: string,
  restore = false,
): RecordRef {
  const target = safePath(root, path);
  mkdirSync(dirname(target), { recursive: true });
  if (existsSync(target)) {
    if (readFileSync(target, "utf8") === content)
      return { path, sha256: digest(content) };
    if (!restore)
      throw new Error("Record already exists with different content: " + path);
    const backup = safePath(
      root,
      "records/superseded/" +
        randomUUID() +
        "/" +
        path.slice("records/".length),
    );
    mkdirSync(dirname(backup), { recursive: true });
    renameSync(target, backup);
  }
  const temp = target + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    linkSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  return { path, sha256: digest(content) };
}
function verify(
  root: string,
  ref: RecordRef | undefined,
  expected: Envelope,
  path: string,
) {
  if (!ref)
    throw new Error(
      "Missing registered " +
        expected.kind +
        " for " +
        expected.task +
        " attempt " +
        expected.attempt +
        ". Expected " +
        path,
    );
  if (ref.path !== path)
    throw new Error(
      "Unexpected record path " + ref.path + ". Expected " + path,
    );
  const file = safePath(root, path);
  if (!existsSync(file))
    throw new Error(
      "Missing " +
        expected.kind +
        " at " +
        path +
        ". Restore this attempt's saved record before continuing.",
    );
  const content = readFileSync(file, "utf8");
  let data: Envelope;
  try {
    const match =
      /^# [^\n]+\n\n<!-- taskgraph-record-v1 -->\n\n```json\n([\s\S]+?)\n```/.exec(
        content,
      );
    if (!match) throw new Error("expected a versioned record header");
    data = envelope.parse(JSON.parse(match[1]));
  } catch (e) {
    throw new Error(
      "Malformed " +
        expected.kind +
        " at " +
        path +
        ": " +
        String(e).slice(0, 450),
    );
  }
  for (const key of [
    "kind",
    "owner",
    "mission",
    "revision",
    "candidate",
    "session",
    "attempt",
    "task",
    "milestone",
  ] as const)
    if (data[key] !== expected[key])
      throw new Error(
        "Stale " +
          expected.kind +
          " at " +
          path +
          ": " +
          key +
          " is " +
          data[key] +
          ", expected " +
          expected[key],
      );
  if (!isDeepStrictEqual(data.payload, expected.payload))
    throw new Error(
      "Record at " +
        path +
        " disagrees with the saved structured " +
        expected.kind +
        ".",
    );
  if (digest(content) !== ref.sha256)
    throw new Error(
      "Record content changed at " +
        path +
        ". Restore the saved attempt record.",
    );
  return content;
}
function contract(m: Mission) {
  const data: Envelope = {
    kind: "mission-contract",
    owner: "orchestrator",
    mission: m.id,
    revision: m.revision,
    candidate: m.proposalBase ?? m.base,
    session: "orchestrator",
    attempt: m.revision,
    task: "mission",
    milestone: 0,
    payload: JSON.parse(
      JSON.stringify({
        brief: m.brief,
        contract: m.contract,
        milestones: m.milestones,
        project: m.project,
      }),
    ),
  };
  const content = render(data.kind, data, {
    brief: m.brief,
    assertions: m.contract.assertions
      .map((a) => "### " + a.id + "\n\n" + a.outcome + "\n" + code(a))
      .join("\n"),
    checks:
      "Required scrutiny command\n" +
      code(m.project.check) +
      "\nRequired independent user validator " +
      (m.project.cliCases ? "cli" : "browser") +
      ".\n" +
      code(
        m.project.cliCases ?? {
          start: m.project.start,
          guide: m.project.userGuide,
        },
      ),
    milestones: m.milestones
      .map(
        (s, i) =>
          "### Milestone " +
          (i + 1) +
          " — " +
          s.title +
          "\n" +
          s.features.map((f) => code(f)).join("\n"),
      )
      .join("\n"),
  });
  return { data, content, path: "records/contracts/" + m.revision + ".md" };
}
export function writeContract(store: Store, m: Mission, restore = false) {
  const c = contract(m);
  return immutable(store.dir, c.path, c.content, restore);
}
export function requireContract(store: Store, m: Mission) {
  const c = contract(m);
  return verify(
    store.dir,
    { path: c.path, sha256: digest(c.content) },
    c.data,
    c.path,
  );
}
export function handoffPath(
  h: Pick<Handoff, "feature" | "attempt" | "session">,
) {
  return (
    "records/tasks/" +
    token.parse(h.feature.id) +
    "/attempts/" +
    token.parse(h.attempt ?? h.session) +
    "/handoff.md"
  );
}
function handoffData(h: Handoff): Envelope {
  handoffSchema
    .extend({
      feature: featureSchema,
      commands: z.array(checkSchema),
      tests: z.array(z.string()),
      base: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
    })
    .parse(h);
  return {
    kind: "worker-handoff",
    owner: "worker",
    mission: h.mission,
    revision: h.revision,
    candidate: h.candidate,
    session: h.session,
    attempt: h.attempt ?? h.session,
    task: h.feature.id,
    milestone: h.milestone,
    payload: clean(h),
  };
}
export function writeHandoff(
  store: Store,
  h: Handoff,
  restore = false,
): Handoff {
  const data = handoffData(h);
  const content = render(data.kind, data, {
    completed:
      h.completed +
      "\n\nChanged files\n\n" +
      list(h.changedFiles ?? [...h.feature.files, ...h.tests]),
    checks: commands(h.commands),
    tests:
      list(h.tests) +
      "\n\nAssertions covered by this task: " +
      h.feature.fulfills.join(", "),
    remaining: list(h.remaining),
    constraints: list([
      ...(h.constraints ?? []),
      ...h.issues.map((x) => x.severity + " — " + x.description),
    ]),
    skill: code(h.skillFeedback),
  });
  return {
    ...h,
    record: immutable(store.dir, handoffPath(h), content, restore),
  };
}
export function requireHandoff(store: Store, h: Handoff) {
  return verify(store.dir, h.record, handoffData(h), handoffPath(h));
}
export function requireReviewHandoffs(store: Store, m: Mission) {
  requireContract(store, m);
  const handoffs = m.handoffs.filter((h) => h.revision === m.revision);
  if (!handoffs.length || handoffs.at(-1)!.candidate !== m.head)
    throw new Error(
      "Review blocked. No accepted worker handoff for current candidate " +
        m.head,
    );
  for (const h of handoffs) requireHandoff(store, h);
  return handoffs;
}
export function verificationPath(r: Report) {
  return (
    "records/reviews/" +
    token.parse(r.role) +
    "/" +
    token.parse(r.attempt ?? r.session) +
    "/verification.md"
  );
}
function reportData(m: Mission, r: Report): Envelope {
  z.object({
    results: z.array(
      z.object({
        id: token,
        verdict: z.enum(["pass", "fail", "inconclusive"]),
        observed: z.string().min(1),
        evidence: z.string().optional(),
      }),
    ),
    checks: z.array(checkSchema).optional(),
  }).parse(r);
  return {
    kind: "verification-report",
    owner: r.role,
    mission: m.id,
    revision: r.revision,
    candidate: r.candidate,
    session: r.session,
    attempt: r.attempt ?? r.session,
    task: "milestone-" + r.milestone,
    milestone: r.milestone,
    payload: clean(r),
  };
}
export function writeVerification(
  store: Store,
  m: Mission,
  r: Report,
  restore = false,
): Report {
  const hashes = Object.fromEntries(
    r.results
      .filter((x) => x.evidence)
      .map((x) => [
        x.evidence!,
        digest(readFileSync(safePath(store.dir, x.evidence!))),
      ]),
  );
  if (r.evidenceHashes && !isDeepStrictEqual(r.evidenceHashes, hashes))
    throw new Error(
      "Evidence changed for " +
        r.role +
        " verification attempt " +
        (r.attempt ?? r.session) +
        ". Run fresh validation.",
    );
  r = { ...r, evidenceHashes: hashes };
  const data = reportData(m, r);
  const content = render(data.kind, data, {
    checks: commands(r.checks ?? []),
    assertions: r.results
      .map(
        (x) =>
          "### " +
          x.id +
          " — " +
          (x.verdict === "inconclusive" ? "couldn't verify" : x.verdict) +
          "\n\n" +
          x.observed +
          "\n\nEvidence " +
          (x.evidence ?? "missing") +
          "\n",
      )
      .join("\n"),
    reviews:
      r.reviews
        ?.map((x) => "### " + x.feature + "\n\n" + x.summary + "\n" + code(x))
        .join("\n") || list((r.notes ?? []).map((x) => x.text)),
    handoffs: list(
      m.handoffs
        .filter((h) => h.revision === r.revision)
        .map((h) => handoffPath(h) + " at " + h.candidate),
    ),
  });
  return {
    ...r,
    record: immutable(store.dir, verificationPath(r), content, restore),
  };
}
export function requireVerification(store: Store, m: Mission, r: Report) {
  if (
    r.candidate !== m.head ||
    r.revision !== m.revision ||
    r.milestone !== m.milestone
  )
    throw new Error(
      "Stale " +
        r.role +
        " structured verification. Expected candidate " +
        m.head +
        ", revision " +
        m.revision +
        ", milestone " +
        m.milestone,
    );
  validateResults(
    dueAssertions(m).map((a) => a.id),
    r.results,
  );
  if (
    m.handoffs.some(
      (h) =>
        h.session === r.session ||
        r.reviews?.some((review) => review.session === h.session),
    )
  )
    throw new Error(
      "Review must use a fresh session independent of the builder.",
    );
  const content = verify(
    store.dir,
    r.record,
    reportData(m, r),
    verificationPath(r),
  );
  for (const x of r.results) {
    if (!x.evidence)
      throw new Error("Missing " + r.role + " evidence for assertion " + x.id);
    const file = safePath(store.dir, x.evidence);
    if (!x.evidence.startsWith("evidence/") || !existsSync(file))
      throw new Error(
        "Missing evidence for assertion " + x.id + " at " + x.evidence,
      );
    if (r.evidenceHashes?.[x.evidence] !== digest(readFileSync(file)))
      throw new Error(
        "Changed evidence for " +
          x.id +
          " at " +
          x.evidence +
          ". Run fresh validation.",
      );
  }
  if (r.role === "scrutiny") {
    const check = r.checks?.find((c) =>
      isDeepStrictEqual(c.command, m.project.check),
    );
    if (!check && !r.results.every((x) => x.verdict === "inconclusive"))
      throw new Error(
        "Scrutiny report did not run the required command " +
          JSON.stringify(m.project.check),
      );
    if (check?.exitCode && r.results.some((x) => x.verdict === "pass"))
      throw new Error(
        "Scrutiny claimed pass while its required command failed.",
      );
  }
  return content;
}
export function requireAdvancement(store: Store, m: Mission) {
  requireReviewHandoffs(store, m);
  for (const role of [
    "scrutiny",
    m.project.cliCases ? "cli" : "browser",
  ] as const) {
    const r = currentReport(m, role);
    if (!r)
      throw new Error(
        "Missing " +
          role +
          " verification for candidate " +
          m.head +
          " and revision " +
          m.revision,
      );
    requireVerification(store, m, r);
    const open = r.results.filter((x) => x.verdict !== "pass");
    if (open.length)
      throw new Error(
        role +
          " blocks advancement: " +
          open
            .map((x) => x.id + " " + x.verdict + " — " + x.observed)
            .join("\n"),
      );
  }
}
export function unverifiedReport(
  store: Store,
  m: Mission,
  role: Report["role"],
  attempt: string,
  reason: string,
): Report {
  const session = randomUUID();
  const evidence = "evidence/" + session + "/error.json";
  immutable(
    store.dir,
    evidence,
    JSON.stringify(
      {
        role,
        attempt,
        session,
        candidate: m.head,
        revision: m.revision,
        reason,
      },
      null,
      2,
    ) + "\n",
  );
  const activity = store.events();
  const start = activity.findLastIndex(
    (e) => e.kind === "dispatch_started" && e.data.id === attempt,
  );
  const check = activity
    .slice(start)
    .findLast((e) => e.kind === "scrutiny_check")?.data;
  return {
    role,
    session,
    attempt,
    revision: m.revision,
    candidate: m.head,
    milestone: m.milestone,
    checks:
      role === "scrutiny" && check
        ? [
            {
              command: check.command,
              exitCode: check.exitCode,
              output: check.output,
            },
          ]
        : [],
    results: dueAssertions(m).map((a) => ({
      id: a.id,
      verdict: "inconclusive",
      observed: reason,
      evidence,
    })),
  };
}
export function savedContext(store: Store, m: Mission) {
  const records: { path: string; content: string }[] = [
    { path: contract(m).path, content: requireContract(store, m) },
  ];
  for (const h of m.handoffs.filter((h) => h.revision === m.revision).slice(-3))
    records.push({ path: handoffPath(h), content: requireHandoff(store, h) });
  const events = store.events();
  for (const event of events
    .filter(
      (e) =>
        ["incomplete_handoff", "worker_failed"].includes(e.kind) &&
        e.data.revision === m.revision,
    )
    .slice(-2)) {
    const h =
      events.findLast(
        (e) =>
          e.kind === "handoff_record_restored" &&
          e.data.originalEvent === event.seq,
      )?.data.handoff ?? event.data;
    records.push({ path: handoffPath(h), content: requireHandoff(store, h) });
  }
  for (const r of m.reports.filter((r) => r.revision === m.revision).slice(-2))
    records.push({
      path: verificationPath(r),
      content: verify(
        store.dir,
        r.record,
        reportData(m, r),
        verificationPath(r),
      ),
    });
  const decisions = safePath(store.dir, "records/decisions.md");
  if (existsSync(decisions))
    records.push({
      path: "records/decisions.md",
      content: readFileSync(decisions, "utf8"),
    });
  return records.map(({ path, content }) => {
    // The full record stays on disk. Sessions get its identity and readable sections once.
    const marker = /<!-- taskgraph-record-v1 -->\n\n```json\n([\s\S]+?)\n```/;
    const match = marker.exec(content);
    if (match) {
      const { payload, ...identity } = envelope.parse(JSON.parse(match[1]));
      content = content.replace(marker, code(identity));
    }
    if (content.length > 16_000)
      content =
        content.slice(0, 8_000) +
        "\n\nAdditional text is retained in " +
        path +
        ".\n\n" +
        content.slice(-8_000);
    return { path, content };
  });
}

export function lifecycleDecision(
  previous: Mission | undefined,
  m: Mission,
  trigger: string,
  data: unknown,
  event: number,
) {
  const evidence = [
    { event, trigger },
    ...m.handoffs
      .filter((h) => h.revision === m.revision)
      .slice(-1)
      .map((h) => ({ candidate: h.candidate, record: h.record })),
    ...m.reports
      .filter((r) => r.candidate === m.head && r.revision === m.revision)
      .map((r) => ({
        role: r.role,
        session: r.session,
        record: r.record,
        results: r.results,
      })),
  ];
  let decision: string | undefined,
    why = "";
  if (
    ["proposal", "approve", "revise", "decline", "answer"].includes(trigger)
  ) {
    decision =
      trigger === "approve"
        ? "Start the approved scope"
        : trigger === "proposal"
          ? "Propose a mission contract"
          : "Change mission scope";
    why =
      trigger === "approve"
        ? "The operator approved the exact contract revision."
        : trigger === "proposal"
          ? m.brief
          : "Operator action " + trigger + ". " + JSON.stringify(data);
  } else if (trigger === "incomplete_handoff" || trigger === "worker_failed") {
    decision = "Stop the worker attempt";
    why = JSON.stringify(data);
  } else if (m.blocked || m.paused) {
    decision = "Stop work at " + m.stage;
    why = m.blocked || "The operator requested a pause.";
  } else if (m.stage === "complete" && previous?.stage !== "complete") {
    decision = "Complete the mission";
    why =
      "All required assertions passed scrutiny and independent user validation on candidate " +
      m.head +
      ".";
  } else if (previous && m.milestone > previous.milestone) {
    decision = "Advance to milestone " + (m.milestone + 1);
    why =
      "Both required validators passed every assertion due at the previous milestone on candidate " +
      m.head +
      ".";
  } else if (
    trigger === "findings_decided" ||
    trigger === "corrective_feature" ||
    trigger === "resolve"
  ) {
    decision = "Resolve recorded findings";
    why = JSON.stringify(data);
  } else if (trigger === "records") {
    decision = "Restore explanatory records from saved role outputs";
    why =
      "The operator requested record restoration. Rejected files are retained under records/superseded. Structured verdicts and commits determine the next stage.";
  } else if (trigger === "resume") {
    decision = "Resume pending work";
    why = "The operator resumed the saved stage. " + JSON.stringify(data);
  }
  if (!decision) return;
  return {
    owner: "orchestrator",
    decision,
    why,
    trigger,
    revision: m.revision,
    candidate: m.head,
    milestone: m.milestone,
    stage: m.stage,
    evidence,
  };
}
export function decisionText(events: ReturnType<Store["events"]>) {
  const entries = events.filter((e) => e.kind === "orchestrator_decision");
  const content =
    "# Mission decisions\n\nOwner orchestrator. Entries are explanations of durable state transitions.\n\n" +
    entries
      .map(
        (e) =>
          "## Event " +
          e.seq +
          " — " +
          e.data.decision +
          "\n\nRecorded " +
          e.at +
          "\n\n" +
          e.data.why +
          "\n\nCandidate " +
          e.data.candidate +
          "\n\nRevision " +
          (e.data.revision || "draft") +
          "\n\nEvidence\n" +
          code(e.data.evidence),
      )
      .join("\n");
  return content;
}
export function syncDecisions(store: Store) {
  const content = decisionText(store.events());
  const target = safePath(store.dir, "records/decisions.md");
  mkdirSync(dirname(target), { recursive: true });
  const temp = target + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}
// Explicit repair uses the saved role output. A bad file is retained under records/superseded.
export function restoreRecords(store: Store, m: Mission) {
  if (m.revision) writeContract(store, m, true);
  m.handoffs = m.handoffs.map((h) => writeHandoff(store, h, true));
  m.reports = m.reports.map((r) => {
    const oldCheck = store
      .events()
      .find((e) => e.kind === "scrutiny_check" && e.data.session === r.session);
    if (r.role === "scrutiny" && !r.checks && oldCheck) {
      const { command, exitCode, output } = oldCheck.data;
      r = { ...r, checks: [{ command, exitCode, output }] };
      const path = "evidence/" + r.session + "/check.json";
      immutable(
        store.dir,
        path,
        JSON.stringify(oldCheck.data, null, 2) + "\n",
        true,
      );
      r.results = r.results.map((x) => ({
        ...x,
        evidence: x.evidence ?? path,
      }));
    }
    return writeVerification(store, m, r, true);
  });
  for (const e of store
    .events()
    .filter((e) => ["incomplete_handoff", "worker_failed"].includes(e.kind))) {
    const handoff = writeHandoff(store, e.data, true);
    if (!e.data.record)
      store.event("handoff_record_restored", { originalEvent: e.seq, handoff });
  }
  const prepared = store.prepared();
  if (prepared) {
    prepared.handoffs = prepared.handoffs.map((h) =>
      writeHandoff(store, h, true),
    );
    store.db
      .prepare("UPDATE prepared SET body=? WHERE id=1")
      .run(JSON.stringify(prepared));
  }
  return m;
}
