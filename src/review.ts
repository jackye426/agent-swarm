import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { git, safePath } from "./git.ts";
import { decisionText } from "./records.ts";
import type { Store } from "./store.ts";
import type {
  Contract,
  Feature,
  Handoff,
  Milestone,
  Project,
} from "./types.ts";

type Events = ReturnType<Store["events"]>;
function workerAttempts(events: Events, handoffs: Handoff[]) {
  const dispatches: {
    start: Events[number];
    activity: Events;
    interrupted?: boolean;
  }[] = [];
  let active: (typeof dispatches)[number] | undefined;
  for (const e of events) {
    if (e.kind === "dispatch_started") {
      if (active) active.interrupted = true;
      active =
        e.data.stage === "worker" ? { start: e, activity: [] } : undefined;
      if (active) dispatches.push(active);
    } else if (
      e.kind === "dispatch_finished" ||
      e.kind === "dispatch_interrupted"
    ) {
      if (active) active.interrupted = e.kind === "dispatch_interrupted";
      active = undefined;
    } else if (active) active.activity.push(e);
  }
  return dispatches.map(({ start, activity, interrupted }) => {
    const session = activity.find(
      (e) => e.kind === "session_started" && e.data.role === "worker",
    )?.data.session;
    const accepted = handoffs.find((h) => h.session === session);
    const returned = activity.find((e) =>
      [
        "worker_accepted",
        "incomplete_handoff",
        "worker_prepared",
        "worker_failed",
      ].includes(e.kind),
    );
    const handoff = accepted ?? returned?.data;
    const checks = activity.filter((e) => e.kind === "worker_check");
    const feature =
      start.data.feature ??
      (typeof handoff?.feature === "string"
        ? handoff.feature
        : handoff?.feature?.id) ??
      checks[0]?.data.feature;
    let status = "running";
    if (accepted) status = "accepted";
    else if (returned?.kind === "incomplete_handoff") status = "incomplete";
    else if (interrupted) status = "interrupted";
    else if (activity.some((e) => e.kind === "blocked")) status = "blocked";
    return {
      dispatch: start.data.id,
      sequence: start.seq,
      revision: start.data.revision,
      base: start.data.candidate,
      feature,
      session,
      status,
      candidate: accepted?.candidate,
      handoff,
      checks: checks.map((e) => ({ seq: e.seq, exitCode: e.data.exitCode })),
    };
  });
}

export function missionReview(store: Store, assertion?: string) {
  store.db.exec("BEGIN");
  try {
    const m = store.read(),
      events = store.events();
    const revisions = store.db
      .prepare("SELECT id,body FROM revisions ORDER BY rowid")
      .all()
      .map((r) => {
        const p = JSON.parse(String(r.body)) as {
          brief: string;
          proposalBase?: string;
          contract: Contract;
          milestones: Milestone[];
          project: Project;
        };
        return {
          revision: String(r.id),
          ...p,
          approvals: events
            .filter((e) => e.kind === "approve" && e.data.revision === r.id)
            .map((e) => e.seq),
        };
      });
    const attempts = workerAttempts(events, m.handoffs);
    const additions = new Map<string, Feature[]>();
    let activeRevision = "";
    for (const event of events) {
      if (event.kind === "dispatch_started")
        activeRevision = event.data.revision;
      let added: Feature[] = [];
      if (event.kind === "corrective_feature") added = [event.data];
      if (event.kind === "findings_decided")
        added = event.data.flatMap((x: { feature?: Feature }) =>
          x.feature ? [x.feature] : [],
        );
      if (event.kind === "resolve" && event.data.feature)
        added = [event.data.feature];
      if (added.length) {
        const revision = event.data.revision ?? activeRevision;
        additions.set(revision, [...(additions.get(revision) ?? []), ...added]);
      }
    }
    const traces = revisions.flatMap((p) =>
      p.contract.assertions
        .filter((a) => !assertion || a.id === assertion)
        .map((a) => {
          const reports = m.reports.filter(
            (r) =>
              r.revision === p.revision && r.results.some((x) => x.id === a.id),
          );
          const producers = new Map(
            m.handoffs
              .filter((h) => h.revision === p.revision)
              .map((h) => [h.candidate, h]),
          );
          const failedFeatures = new Set(
            reports
              .filter((r) =>
                r.results.some((x) => x.id === a.id && x.verdict === "fail"),
              )
              .map((r) => producers.get(r.candidate)?.feature.id),
          );
          const all = [
            ...p.milestones.flatMap((s) => s.features),
            ...(additions.get(p.revision) ?? []),
            ...m.handoffs
              .filter((h) => h.revision === p.revision)
              .map((h) => h.feature),
            ...(p.revision === m.revision ? m.corrections : []),
          ];
          const features = [
            ...new Map(
              all
                .filter(
                  (f) => f.fulfills.includes(a.id) || failedFeatures.has(f.id),
                )
                .map((f) => [f.id, f]),
            ).values(),
          ];
          const ids = new Set(features.map((f) => f.id));
          return {
            assertion: a,
            revision: p.revision,
            approvals: p.approvals,
            evidenceCase: a.evidenceCase
              ? p.project.cliCases?.[a.evidenceCase]
              : undefined,
            features,
            attempts: attempts.filter(
              (x) => x.revision === p.revision && ids.has(x.feature),
            ),
            findings: (m.findings ?? []).filter(
              (f) => f.revision === p.revision && f.assertions.includes(a.id),
            ),
            reviews: events
              .filter(
                (e) =>
                  e.kind === "feature_review" &&
                  ids.has(e.data.feature) &&
                  reports.some((r) => r.session === e.data.session),
              )
              .map((e) => ({ seq: e.seq, ...e.data })),
            validation: reports.map((r) => ({
              role: r.role,
              session: r.session,
              candidate: r.candidate,
              candidateFeature: producers.get(r.candidate)?.feature.id,
              workerSession: producers.get(r.candidate)?.session,
              milestone: r.milestone,
              ...r.results.find((x) => x.id === a.id)!,
            })),
          };
        }),
    );
    if (assertion && !traces.length)
      throw new Error("Unknown assertion: " + assertion);
    return {
      mission: m.id,
      branch: m.branch,
      head: m.head,
      stage: m.stage,
      approved: m.approved,
      throughEvent: events.at(-1)?.seq ?? 0,
      proposals: revisions.filter(
        (p) =>
          !assertion || p.contract.assertions.some((a) => a.id === assertion),
      ),
      records: {
        contracts: revisions
          .map((p) => "records/contracts/" + p.revision + ".md")
          .filter((path) => existsSync(safePath(store.dir, path))),
        handoffs: [
          ...m.handoffs,
          ...events
            .filter((e) =>
              ["incomplete_handoff", "worker_failed"].includes(e.kind),
            )
            .map((e) => e.data),
        ].flatMap((h) => (h.record ? [h.record] : [])),
        verification: m.reports.flatMap((r) => (r.record ? [r.record] : [])),
        decisions: "records/decisions.md",
      },
      traces,
    };
  } finally {
    store.db.exec("COMMIT");
  }
}

export function exportReview(store: Store, output: string) {
  const dest = resolve(output);
  if (existsSync(dest)) throw new Error("Export directory already exists");
  const temp = mkdtempSync(join(dirname(dest), ".mission-export-"));
  let reserved = false;
  try {
    const review = missionReview(store);
    const events = store.events().filter((e) => e.seq <= review.throughEvent);
    writeFileSync(
      join(temp, "review.json"),
      JSON.stringify(review, null, 2) + "\n",
    );
    writeFileSync(
      join(temp, "events.jsonl"),
      events.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    const paths = new Set(
      review.traces
        .flatMap((t) => t.validation.map((v) => v.evidence))
        .filter((p): p is string => !!p),
    );
    for (const ref of [
      ...review.records.handoffs,
      ...review.records.verification,
    ])
      paths.add(ref.path);
    for (const path of review.records.contracts) paths.add(path);
    for (const trace of review.traces)
      for (const attempt of trace.attempts)
        if (attempt.handoff?.patchEvidence)
          paths.add(attempt.handoff.patchEvidence);
    for (const path of paths) {
      if (!path.startsWith("evidence/") && !path.startsWith("records/"))
        throw new Error("Unexpected evidence path");
      const destination = safePath(temp, path);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(safePath(store.dir, path), destination);
    }
    mkdirSync(join(temp, "records"), { recursive: true });
    writeFileSync(join(temp, review.records.decisions), decisionText(events));
    const snapshot = join(temp, "git-snapshot");
    git(temp, "init", "--bare", "-q", snapshot);
    git(
      snapshot,
      "fetch",
      "--quiet",
      "--no-tags",
      join(store.dir, "repo.git"),
      review.head + ":refs/heads/" + review.branch,
    );
    git(
      snapshot,
      "bundle",
      "create",
      join(temp, "mission.bundle"),
      "refs/heads/" + review.branch,
    );
    rmSync(snapshot, { recursive: true });
    mkdirSync(dest, { mode: 0o700 });
    reserved = true;
    renameSync(temp, dest);
    reserved = false;
    return {
      directory: dest,
      mission: review.mission,
      head: review.head,
      throughEvent: review.throughEvent,
    };
  } finally {
    if (reserved) rmdirSync(dest);
    rmSync(temp, { recursive: true, force: true });
  }
}
