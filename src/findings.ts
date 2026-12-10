import { z } from "zod";
import { Agent } from "./agent.ts";
import type { Store } from "./store.ts";
import {
  currentReport,
  dueAssertions,
  validateResults,
  type Feature,
  type Finding,
  type Handoff,
  type Mission,
  type Report,
} from "./types.ts";

export function validationRole(m: Mission) {
  return m.project.cliCases ? "cli" : "browser";
}
function record(
  m: Mission,
  kind: Finding["kind"],
  text: string,
  assertions: string[],
  source: string,
  session: string,
  candidate: string,
  feature?: string,
  severity?: Finding["origins"][number]["severity"],
) {
  const ledger = (m.findings ??= []);
  const known = ledger.find(
    (f) =>
      f.revision === m.revision &&
      f.kind === kind &&
      (kind === "required"
        ? f.assertions[0] === assertions[0] &&
          !f.decisions.some((d) => d.action === "verified")
        : kind === "unfinished"
          ? f.origins[0].session === session && f.text === text
          : f.feature === feature && f.text === text),
  );
  if (known) {
    if (
      !known.origins.some((o) => o.session === session && o.source === source)
    )
      known.origins.push({ source, session, candidate, severity });
    return known;
  }
  const f: Finding = {
    id: "F-" + (ledger.length + 1),
    revision: m.revision,
    milestone: m.milestone,
    candidate,
    feature,
    assertions,
    kind,
    text,
    origins: [{ source, session, candidate, severity }],
    decisions: [],
  };
  ledger.push(f);
  return f;
}
export function decision(
  f: Finding,
  m: Mission,
  action: Finding["decisions"][number]["action"],
  reason: string,
  by: string,
  feature?: string,
  validationSessions?: string[],
) {
  f.decisions.push({
    action,
    reason,
    by,
    candidate: m.head,
    feature,
    at: new Date().toISOString(),
    validationSessions,
  });
}
export function handoffFindings(m: Mission, h: Handoff, accepted: boolean) {
  if (!accepted) {
    const details = [
      ...h.remaining,
      ...h.issues
        .filter((x) => x.severity === "blocking")
        .map((x) => x.description),
    ];
    for (const text of details.length ? details : [h.completed])
      record(
        m,
        "unfinished",
        text,
        h.feature.fulfills,
        "worker",
        h.session,
        h.base,
        h.feature.id,
        "blocking",
      );
  } else {
    for (const f of m.findings ?? []) {
      if (
        f.revision === m.revision &&
        f.kind === "unfinished" &&
        f.feature === h.feature.id &&
        f.decisions.at(-1)?.action === "retry"
      )
        decision(
          f,
          m,
          "verified",
          "A fresh worker completed the feature and passed its checks.",
          h.session,
          h.feature.id,
        );
    }
  }
  for (const issue of h.issues.filter((x) => x.severity !== "blocking"))
    record(
      m,
      "advisory",
      issue.description,
      h.feature.fulfills,
      "worker",
      h.session,
      h.candidate,
      h.feature.id,
      issue.severity,
    );
  for (const note of h.skillFeedback.suggestions)
    record(
      m,
      "advisory",
      note,
      h.feature.fulfills,
      "skill_feedback",
      h.session,
      h.candidate,
      h.feature.id,
    );
}
export function reportFindings(m: Mission, r: Report) {
  for (const x of r.results.filter((x) => x.verdict === "fail"))
    record(m, "required", x.observed, [x.id], r.role, r.session, r.candidate);
  for (const n of r.notes ?? [])
    record(
      m,
      "advisory",
      n.text,
      n.assertions,
      "coverage",
      n.session,
      r.candidate,
      n.feature,
    );
}
function unanswered(m: Mission) {
  return (m.findings ?? []).filter(
    (f) => f.revision === m.revision && f.decisions.at(-1)?.action === "ask",
  );
}
export function waitingReason(m: Mission) {
  const waiting = unanswered(m);
  return waiting.length
    ? "Resolve findings " + waiting.map((f) => f.id).join(", ")
    : null;
}
export function approveScope(m: Mission) {
  for (const f of [...(m.findings ?? [])]) {
    if (
      f.revision === m.revision ||
      ["verified", "dismiss", "supersede"].includes(
        f.decisions.at(-1)?.action ?? "",
      )
    )
      continue;
    decision(
      f,
      m,
      "supersede",
      "Operator approved replacement scope " + m.revision,
      "operator",
    );
    if (
      f.kind === "required" &&
      m.contract.assertions.some((a) => a.id === f.assertions[0])
    )
      record(
        m,
        "required",
        "Carried from " + f.id + ": " + f.text,
        f.assertions,
        "scope_approval",
        m.revision,
        m.head,
      );
  }
}
export function validateGate(m: Mission) {
  const ids = dueAssertions(m).map((a) => a.id);
  const reports = [
    currentReport(m, "scrutiny"),
    currentReport(m, validationRole(m)),
  ];
  for (const r of reports) {
    if (!r)
      throw new Error(
        "Missing independent validation for this candidate and revision",
      );
    validateResults(ids, r.results);
  }
  for (const f of m.findings ?? []) {
    if (f.revision !== m.revision || f.decisions.at(-1)?.action === "verified")
      continue;
    const assigned = f.decisions.at(-1);
    const implemented =
      assigned?.action === "follow_up" &&
      m.handoffs.some(
        (h) => h.revision === m.revision && h.feature.id === assigned.feature,
      );
    if (f.kind !== "required" && !(f.kind === "advisory" && implemented))
      continue;
    const lastFailure = m.reports.findLastIndex(
      (r) =>
        r.revision === m.revision &&
        r.results.some(
          (x) => f.assertions.includes(x.id) && x.verdict === "fail",
        ),
    );
    if (
      reports.every(
        (r) =>
          m.reports.indexOf(r!) > lastFailure &&
          f.assertions.every((id) =>
            r!.results.some((x) => x.id === id && x.verdict === "pass"),
          ),
      )
    )
      decision(
        f,
        m,
        "verified",
        "Both validators passed on the accepted candidate.",
        "validation",
        assigned?.feature,
        reports.map((r) => r!.session),
      );
  }
  if (reports.some((r) => r!.results.some((x) => x.verdict !== "pass"))) {
    m.stage = "correct";
  } else if (
    (m.findings ?? []).some(
      (f) =>
        f.revision === m.revision &&
        f.kind === "required" &&
        ids.includes(f.assertions[0]) &&
        f.decisions.at(-1)?.action !== "verified",
    )
  ) {
    m.stage = "scrutiny";
  } else if (
    (m.findings ?? []).some(
      (f) =>
        f.revision === m.revision &&
        f.kind === "advisory" &&
        !f.decisions.length,
    )
  ) {
    m.stage = "triage";
    m.triageReturn = "validated";
  } else if (m.milestone + 1 === m.milestones.length) {
    m.stage = "complete";
  } else {
    m.milestone++;
    m.stage = "worker";
  }
}
function followUp(m: Mission, f: Finding, reason: string, by: string) {
  const all: Feature[] = [
    ...m.milestones.flatMap((s) => s.features),
    ...m.corrections,
  ];
  const owner = all.find((x) => x.id === f.feature);
  if (!owner) throw new Error("Missing follow-up owner");
  const completed = m.handoffs.some(
    (h) => h.revision === m.revision && h.feature.id === owner.id,
  );
  if (!completed) {
    decision(f, m, "follow_up", reason, by, owner.id);
    return;
  }
  if (
    m.corrections.filter((x) => x.milestoneIndex === m.milestone).length >=
    m.project.maxCorrections
  ) {
    if (by === "operator")
      throw new Error(
        "The approved milestone correction limit has been reached",
      );
    decision(
      f,
      m,
      "ask",
      "The approved milestone correction limit has been reached. " + reason,
      by,
    );
    return;
  }
  let id = "follow-" + f.id;
  while (all.some((x) => x.id === id)) id += "-1";
  m.corrections.push({
    ...owner,
    id,
    description: f.text,
    expectedBehavior: reason,
    verificationSteps: "Exercise the reported case and all existing checks.",
    dependsOn: [owner.id],
    fixFor: undefined,
    findingId: f.id,
    milestoneIndex: m.milestone,
  });
  decision(f, m, "follow_up", reason, by, id);
}
export function resolveFinding(
  m: Mission,
  id: string,
  action: string,
  reason: string,
) {
  const f = unanswered(m).find((f) => f.id === id);
  if (!f || !reason.trim())
    throw new Error("Specify an unanswered finding and a reason");
  if (action === "retry" && f.kind === "unfinished")
    decision(f, m, "retry", reason, "operator", f.feature);
  else if (action === "dismiss" && f.kind === "advisory")
    decision(f, m, "dismiss", reason, "operator");
  else if (action === "follow_up" && f.kind === "advisory")
    followUp(m, f, reason, "operator");
  else throw new Error("Unsupported decision for " + f.kind);
  m.blocked = waitingReason(m);
}
export function clientFinding(
  m: Mission,
  id: string,
  action: "retry" | "dismiss" | "follow_up" | "ask",
  reason: string,
  author = "client",
) {
  const f = (m.findings ?? []).find(
    (item) => item.id === id && item.revision === m.revision,
  );
  if (
    m.stage !== "triage" ||
    !f ||
    f.kind === "required" ||
    (f.decisions.length && f.decisions.at(-1)?.action !== "ask")
  )
    throw new Error("Choose an open unfinished or advisory finding in triage");
  if (
    action === "ask" ||
    (action === "retry" && f.kind === "unfinished") ||
    (action === "dismiss" && f.kind === "advisory")
  )
    decision(f, m, action, reason, author, f.feature);
  else if (action === "follow_up" && f.kind === "advisory")
    followUp(m, f, reason, author);
  else throw new Error("Unsupported decision for " + f.kind);
  finishTriage(m);
  return f;
}
function finishTriage(m: Mission) {
  m.blocked = waitingReason(m);
  if (
    m.blocked ||
    (m.findings ?? []).some(
      (f) =>
        f.revision === m.revision &&
        f.kind !== "required" &&
        !f.decisions.length,
    )
  )
    return;
  const to = m.triageReturn;
  delete m.triageReturn;
  if (
    to === "worker" ||
    m.corrections.some(
      (f) =>
        f.milestoneIndex === m.milestone &&
        !m.handoffs.some(
          (h) => h.revision === m.revision && h.feature.id === f.id,
        ),
    )
  )
    m.stage = "worker";
  else validateGate(m);
}
export async function triage(store: Store, m: Mission) {
  const ledger = (m.findings ?? []).filter((f) => f.revision === m.revision);
  const pending = ledger.filter(
    (f) => f.kind !== "required" && !f.decisions.length,
  );
  for (const f of pending.filter((f) => f.kind === "unfinished")) {
    const retried = ledger.some(
      (x) =>
        x.kind === "unfinished" &&
        x.feature === f.feature &&
        x.origins[0].session !== f.origins[0].session &&
        x.decisions.some((d) => d.action === "retry"),
    );
    decision(
      f,
      m,
      retried ? "ask" : "retry",
      retried
        ? "The feature is still incomplete after a fresh worker attempt."
        : "Retry from the last accepted commit with the unfinished handoff.",
      "orchestrator",
      f.feature,
    );
  }
  const advisory = pending.filter((f) => f.kind === "advisory");
  const reports = [
    currentReport(m, "scrutiny"),
    currentReport(m, validationRole(m)),
  ];
  for (const f of advisory) {
    // Reviewers report demonstrated product defects separately from additional test ideas.
    if (
      f.origins.every((o) => o.source === "coverage") &&
      reports.every(
        (r) =>
          r &&
          f.assertions.every((id) =>
            r.results.some((x) => x.id === id && x.verdict === "pass"),
          ),
      )
    ) {
      decision(
        f,
        m,
        "dismiss",
        "Additional test coverage deferred. " +
          reports.map((r) => r!.role).join(" and ") +
          " passed the approved witnesses for " +
          f.assertions.join(", ") +
          ".",
        "orchestrator",
        f.feature,
        reports.map((r) => r!.session),
      );
    }
  }
  const notes = advisory.filter((f) => !f.decisions.length);
  if (notes.length) {
    const planner = new Agent(
      store,
      m,
      "orchestrator",
      "Decide the disposition of each advisory within the approved contract. Dismiss optional enhancements and extra coverage outside its explicit requirements with a concrete reason. Plan follow_up only for a concrete unmet approved behavior in the owning feature's files. Ask only for an essential user decision.",
    );
    const choice = z.object({
      action: z.enum(["dismiss", "follow_up", "ask"]),
      reason: z.string().min(5),
    });
    const choices = await planner.ask(
      JSON.stringify({
        contract: m.contract,
        findings: notes.map(({ id, text, assertions, origins }) => ({
          id,
          text,
          assertions,
          origins,
        })),
        validation: reports
          .filter((r) => !!r)
          .map((r) => ({
            role: r.role,
            results: r.results.map(({ id, verdict }) => ({ id, verdict })),
          })),
      }),
      z.object(Object.fromEntries(notes.map((f) => [f.id, choice]))),
    );
    for (const f of notes) {
      const { action, reason } = choices[f.id];
      if (action === "follow_up") followUp(m, f, reason, planner.id);
      else decision(f, m, action, reason, planner.id);
    }
  }
  finishTriage(m);
  store.persist(
    m,
    "findings_decided",
    pending.map((f) => ({
      id: f.id,
      decision: f.decisions.at(-1),
      feature: m.corrections.find((x) => x.findingId === f.id),
    })),
  );
}
