import type { MissionState } from "./types.ts";
import type { Store } from "./store.ts";

export function controlView(
  m: MissionState,
  events: ReturnType<Store["events"]>,
) {
  if (!m.project)
    return "Mission " + m.id + " is waiting for scope_mission at " + m.head;
  const first = events[0]?.at;
  const last = events.at(-1)?.at;
  const elapsed =
    first && last
      ? Math.round(
          (Date.parse(
            m.stage === "complete" ? last : new Date().toISOString(),
          ) -
            Date.parse(first)) /
            1000,
        )
      : 0;
  const requested = events.filter((e) => e.kind === "model_request").length;
  const lines = [
    "Mission " +
      m.id +
      "  " +
      (m.blocked ? "awaiting operator" : m.paused ? "paused" : m.stage),
    "Branch " + m.branch + " @ " + m.head,
    "Contract " +
      (m.revision || "draft") +
      "  " +
      (m.approved ? "approved" : "awaiting approval"),
    "Elapsed " +
      elapsed +
      "s. Model calls " +
      requested +
      "/" +
      (m.project.maxModelCalls ?? 80) +
      ". Corrections " +
      m.corrections.length +
      " (" +
      m.project.maxCorrections +
      " allowed per milestone).",
    "Estimated first-pass runs: " +
      m.milestones.reduce((n, s) => n + s.features.length + 2, 0),
  ];
  for (const [i, milestone] of m.milestones.entries()) {
    lines.push((i === m.milestone ? "> " : "  ") + milestone.title);
    const features = [
      ...milestone.features,
      ...m.corrections.filter((f) => f.milestoneIndex === i),
    ];
    for (const feature of features) {
      const h = m.handoffs.find(
        (h) => h.feature.id === feature.id && h.revision === m.revision,
      );
      lines.push(
        "  " +
          feature.id +
          "  " +
          feature.fulfills.join(", ") +
          "  " +
          (h ? h.candidate.slice(0, 10) + "  " + h.completed : "pending"),
      );
    }
  }
  for (const report of m.reports) {
    lines.push(
      report.role +
        " @ " +
        report.candidate.slice(0, 10) +
        "  " +
        report.results.map((v) => v.id + "=" + v.verdict).join(", "),
    );
  }
  for (const f of m.findings ?? []) {
    if (f.revision !== m.revision) continue;
    const d = f.decisions.at(-1);
    lines.push(
      f.id +
        "  " +
        f.kind +
        "  " +
        f.assertions.join(", ") +
        "  " +
        (d ? d.action + " — " + d.reason : "awaiting decision"),
    );
  }
  const sessions = events.filter((e) => e.kind === "session_started");
  for (const session of sessions) {
    const replies = events.filter(
      (e) =>
        e.kind === "model_response" && e.data.session === session.data.session,
    );
    const usage = replies.map((e) => e.data.usage);
    const total =
      usage.length && usage.every((u) => typeof u?.total_tokens === "number")
        ? usage.reduce((n, u) => n + u.total_tokens, 0) + " tokens"
        : "usage unavailable";
    lines.push(
      session.data.role +
        " " +
        session.data.session.slice(0, 8) +
        "  " +
        session.data.model +
        "  " +
        total,
    );
  }
  const dispatch = events.findLast((e) =>
    ["dispatch_started", "dispatch_finished", "dispatch_interrupted"].includes(
      e.kind,
    ),
  );
  if (dispatch?.kind === "dispatch_started")
    lines.push(
      "Dispatch " +
        dispatch.data.stage +
        " started " +
        dispatch.at +
        "; last activity " +
        last,
    );
  if (m.blocked) lines.push("Operator input required: " + m.blocked);
  return lines.join("\n");
}
