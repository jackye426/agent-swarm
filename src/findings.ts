import {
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
    decision(f,m,"follow_up",reason,"operator",f.feature);
  else throw new Error("Unsupported decision for " + f.kind);
  m.blocked = waitingReason(m);
}
