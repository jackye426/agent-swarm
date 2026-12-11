import { saveSource, readSource, sourcesFor, sourceVersion } from "./review-evidence.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { mainOrchestrator } from "./main-orchestrator.ts";
import { checkout, git, gitRaw } from "./git.ts";
import { applySavedPatch } from "./retry.ts";
import {
  collectWorker,
  eligibleFeatures,
  proposalDigest,
  recoverPrepared,
  repositoryInventory,
} from "./mission.ts";
import { scrutinize, userTest } from "./roles.ts";
import { validateCli } from "./cli-validation.ts";
import {
  decision,
  handoffFindings,
  reportFindings,
  validationRole,
} from "./findings.ts";
import {
  currentReport,
  dueAssertions,
  featureSchema,
  validateResults,
  type Handoff,
  type Mission,
} from "./types.ts";
import { Store } from "./store.ts";
import { missionMessages } from "./mission-messages.ts";
import { ConversationPaused } from "./worker-conversation.ts";

const text = z.string().trim().min(1);
const reason = { reason: text };
const workOrder = z.object({
  action: z.literal("work"),
  feature: text,
  instruction: text,
  ...reason,
});
const reviewOrder = z.object({
  action: z.literal("review"),
  target: text,
  role: z.enum(["scrutiny", "cli", "browser"]),
  ...reason,
});
const taskChoice = z.discriminatedUnion("action", [workOrder, reviewOrder]);
type TaskChoice = z.infer<typeof taskChoice>;
export const workflowChoice = z.discriminatedUnion("action", [
  workOrder,
  reviewOrder,
  z.object({
    action: z.literal("parallel"),
    tasks: z.array(taskChoice).min(2),
    ...reason,
  }),
  z.object({ action: z.literal("integrate"), target: text, ...reason }),
  z.object({
    action: z.literal("inspect"),
    target: text,
    path: text,
    start_line: z.number().int().positive(),
    ...reason,
  }),
  z.object({ action: z.literal("attach_source"), path: text, name: text, ...reason }),
  z.object({ action: z.literal("inspect_source"), name: text, offset: z.number().int().nonnegative(), ...reason }),
  z.object({ action: z.literal("adopt"), target: text, ...reason }),
  z.object({ action: z.literal("repair"), feature: featureSchema, ...reason }),
  z.object({
    action: z.literal("finding"),
    finding: text,
    disposition: z.enum(["retry", "dismiss", "supersede"]),
    ...reason,
  }),
  z.object({ action: z.literal("advance"), ...reason }),
  z.object({ action: z.literal("finish"), ...reason }),
  z.object({ action: z.literal("ask_operator"), ...reason }),
]);
export type WorkflowChoice = z.infer<typeof workflowChoice>;
export type Order = {
  id: string;
  version: number;
  revision: string;
  by: string;
  choice: WorkflowChoice;
  assignments?: import("./types.ts").Assignment[];
};

function assertApproved(m: Mission) {
  if (
    !m.approved ||
    m.revision !== m.approved ||
    proposalDigest(m) !== m.revision
  )
    throw Error("The exact mission revision must be approved");
}
function handoffs(store: Store, m: Mission): Handoff[] {
  return store.db
    .prepare(
      "SELECT data FROM events WHERE kind IN ('handoff_saved','incomplete_handoff','worker_accepted') AND json_extract(data,'$.revision')=? AND json_extract(data,'$.milestone')=? ORDER BY seq",
    )
    .all(m.revision, m.milestone)
    .map((row) => JSON.parse(String(row.data)));
}
function ref(h: Handoff) {
  if (!/^[a-zA-Z0-9-]+$/.test(h.session))
    throw Error("Invalid handoff session");
  return "refs/taskgraph/handoffs/" + h.session;
}
function snapshot(store: Store, m: Mission, h: Handoff, slot?: string) {
  const bare = join(store.dir, "repo.git");
  const name = ref(h);
  const known = git(bare, "for-each-ref", "--format=%(objectname)", name);
  if (known) return known;
  let sha = h.candidate;
  if (h.patchEvidence && sha === h.base) {
    const feature = [
      ...m.milestones[m.milestone].features,
      ...m.corrections,
    ].find((f) => f.id === h.feature.id);
    if (!feature || h.mission !== m.id)
      throw Error("Handoff feature is outside the approved mission");
    const work = checkout(store.dir, h.base, slot);
    const paths = applySavedPatch(store, m, work, feature, h);
    git(work, "add", "--", ...paths);
    git(work, "commit", "-qm", "Worker checkpoint " + h.session);
    sha = git(work, "rev-parse", "HEAD");
  }
  git(bare, "update-ref", name, sha, "0".repeat(sha.length));
  return sha;
}
function candidates(store: Store, m: Mission) {
  const map = new Map<string, Handoff>();
  for (const h of handoffs(store, m)) map.set(h.session, h);
  return [...map.values()];
}
function resolveTarget(store: Store, m: Mission, target: string) {
  const items = candidates(store, m);
  const h = items.findLast(
    (h) =>
      h.session === target ||
      h.attempt === target ||
      (h.candidate === target && h.candidate !== h.base) ||
      git(
        join(store.dir, "repo.git"),
        "for-each-ref",
        "--format=%(objectname)",
        ref(h),
      ) === target,
  );
  if (h) return { ...h, candidate: snapshot(store, m, h) };
  if (target !== m.head)
    throw Error(
      "Unknown candidate. Use the handoff session or an advertised commit.",
    );
}
export function workflowView(store: Store, m: Mission) {
  const metering = store.db
    .prepare(
      "SELECT kind,json_extract(data,'$.role') AS role,json_extract(data,'$.model') AS model,json_extract(data,'$.usage') AS usage FROM events WHERE kind IN ('model_request','model_response') ORDER BY seq",
    )
    .all();
  const usage: Record<
    string,
    {
      models: Set<string>;
      calls: number;
      reported: number;
      input: number;
      cached: number;
      output: number;
    }
  > = {};
  for (const row of metering) {
    const role = String(row.role);
    const u = (usage[role] ??= {
      models: new Set(),
      calls: 0,
      reported: 0,
      input: 0,
      cached: 0,
      output: 0,
    });
    if (row.kind === "model_request") {
      u.calls++;
      u.models.add(String(row.model));
    } else if (row.usage) {
      const r = JSON.parse(String(row.usage));
      u.reported++;
      u.input += r.input_tokens ?? r.prompt_tokens ?? 0;
      u.cached +=
        r.input_tokens_details?.cached_tokens ??
        r.prompt_tokens_details?.cached_tokens ??
        0;
      u.output += r.output_tokens ?? r.completion_tokens ?? 0;
    }
  }
  return {
    metering: Object.entries(usage).map(([role, u]) => ({
      role,
      ...u,
      models: [...u.models],
      unreported: u.calls - u.reported,
    })),
    brief: m.brief,
    revision: m.revision,
    head: m.head,
    milestone: m.milestone,
    contract: m.contract,
    milestones: m.milestones,
    corrections: m.corrections,
    validator: validationRole(m),
    features: eligibleFeatures(m).map((f) => f.id),
    handoffs: candidates(store, m).map((h) => ({
      session: h.session,
      attempt: h.attempt,
      feature: h.feature.id,
      base: h.base,
      candidate:
        git(
          join(store.dir, "repo.git"),
          "for-each-ref",
          "--format=%(objectname)",
          ref(h),
        ) || (h.patchEvidence ? null : h.candidate),
      savedPatch: !!h.patchEvidence,
      outcome: h.outcome,
      completed: h.completed,
      remaining: h.remaining,
      issues: h.issues,
      checks: h.commands.map((c) => ({
        command: c.command,
        exitCode: c.exitCode,
      })),
    })),
    independentSources: sourcesFor(m),
    reports: m.reports.filter(
      (r) => r.revision === m.revision && r.milestone === m.milestone,
    ),
    findings: (m.findings ?? []).filter(
      (f) => f.revision === m.revision && f.milestone === m.milestone,
    ),
    messageInspections: store.db
      .prepare(
        "SELECT data FROM events WHERE kind='conversation_inspection' AND json_extract(data,'$.revision')=? ORDER BY seq DESC LIMIT 8",
      )
      .all(m.revision)
      .reverse()
      .map((r) => JSON.parse(String(r.data))),
    conversation: missionMessages(store, m.revision).slice(-20),
    pending: m.order,
    history: store.db
      .prepare(
        "SELECT kind,data FROM events WHERE kind IN ('workflow_order','workflow_error','workflow_result','workflow_rejected') AND json_extract(data,'$.revision')=? ORDER BY seq DESC LIMIT 24",
      )
      .all(m.revision)
      .reverse()
      .map((row) => ({ kind: row.kind, ...JSON.parse(String(row.data)) })),
  };
}
function queue(store: Store, m: Mission, order: Order) {
  assertApproved(m);
  if (
    m.version !== order.version ||
    m.revision !== order.revision ||
    m.order ||
    m.assignment ||
    m.paused ||
    m.blocked ||
    m.stage === "complete"
  )
    throw Error("Mission changed, paused, or already has an assignment");
  const c = order.choice;
  const tasks =
    c.action === "parallel"
      ? c.tasks
      : c.action === "work" || c.action === "review"
        ? [c]
        : [];
  const writes = new Set<string>(),
    reads = new Set<string>();
  order.assignments = tasks.map((t) => {
    const h =
      t.action === "review" ? resolveTarget(store, m, t.target) : undefined;
    if (t.action === "work") {
      const f = [
        ...m.milestones[m.milestone].features,
        ...m.corrections.filter((f) => f.milestoneIndex === m.milestone),
      ].find((f) => f.id === t.feature);
      if (!f) throw Error("Unknown feature");
      if (f.files.some((p) => writes.has(p)))
        throw Error("Parallel workers have overlapping product files");
      for (const p of f.files) writes.add(p);
    } else {
      const key = t.role + ":" + (h?.candidate ?? m.head);
      if (reads.has(key))
        throw Error("Duplicate validator on the same checkpoint");
      reads.add(key);
    }
    return {
      id: c.action === "parallel" ? randomUUID() : order.id,
      role: t.action === "review" ? t.role : "worker",
      feature: t.action === "work" ? t.feature : undefined,
      version: m.version,
      revision: m.revision,
      candidate: h?.candidate ?? m.head,
    };
  });
  if (order.assignments.length === 1) m.assignment = order.assignments[0];
  m.order = order;
  store.persist(
    m,
    "workflow_order",
    order,
    order.assignments.map((data) => ({ kind: "agent_assigned", data })),
  );
}
export async function submitOrder(store: Store, order: Order) {
  function previous() {
    const old = store.db
      .prepare(
        "SELECT data FROM events WHERE kind='workflow_order' AND json_extract(data,'$.id')=?",
      )
      .get(order.id);
    if (old) {
      const saved: Order = JSON.parse(String(old.data));
      if (
        saved.revision !== order.revision ||
        saved.version !== order.version ||
        JSON.stringify(saved.choice) !== JSON.stringify(order.choice)
      )
        throw Error("Request ID already used for a different decision");
      return saved;
    }
    return undefined;
  }
  return (
    previous() ??
    store.exclusive(async () => {
      recoverPrepared(store);
      const old = previous();
      if (old) return old;
      const m = store.read();
      if (m.delegation?.revision === order.revision)
        throw Error("The hosted orchestrator owns this revision");
      try {
        queue(store, m, order);
      } catch (error) {
        store.event("workflow_rejected", {
          id: order.id,
          revision: order.revision,
          by: order.by,
          choice: order.choice,
          reason: String(error),
        });
        throw error;
      }
      return order;
    })
  );
}
function verifyMilestone(m: Mission) {
  if (
    [
      ...m.milestones[m.milestone].features,
      ...m.corrections.filter((f) => f.milestoneIndex === m.milestone),
    ].some(
      (f) =>
        !m.handoffs.some(
          (h) => h.feature.id === f.id && h.revision === m.revision,
        ),
    )
  )
    throw Error("Milestone has unadopted work");
  verifyEvidence(m);
}
export function verifyEvidence(m: Mission) {
  for (const role of ["scrutiny", validationRole(m)] as const) {
    const r = currentReport(m, role);
    if (!r) throw Error("Missing " + role + " on " + m.head);
    if (role === "scrutiny" && (r.sourceVersion !== sourceVersion(m) ||
        r.results.some(x => !x.claims?.length || x.claims.some(c => c.verdict !== "pass"))))
      throw Error("Current source-backed scrutiny is required for sign-off");
    const lastFailure = m.reports.findLastIndex(
      (prior) =>
        prior.revision === m.revision &&
        prior.milestone === m.milestone &&
        prior.candidate === m.head &&
        prior.results.some((x) => x.verdict === "fail"),
    );
    if (m.reports.indexOf(r) <= lastFailure)
      throw Error(
        "Independent proof predates the last failed check on this candidate",
      );
    validateResults(
      dueAssertions(m).map((a) => a.id),
      r.results,
    );
    if (r.results.some((x) => x.verdict !== "pass"))
      throw Error(role + " has unresolved verification results");
  }
}
type TaskReceipt =
  | { kind: "worker"; handoff: Handoff }
  | { kind: "review"; report: import("./types.ts").Report }
  | { kind: "error"; reason: string };

async function runTask(
  store: Store,
  m: Mission,
  c: TaskChoice,
  a: import("./types.ts").Assignment,
  slot?: string,
): Promise<TaskReceipt> {
  if (c.action === "work") {
    const f = [
      ...m.milestones[m.milestone].features,
      ...m.corrections.filter((f) => f.milestoneIndex === m.milestone),
    ].find((f) => f.id === c.feature);
    if (
      !f ||
      f.dependsOn.some(
        (id) =>
          !m.handoffs.some(
            (h) => h.revision === m.revision && h.feature.id === id,
          ),
      )
    )
      throw Error(
        "Feature is outside the milestone or lacks an approved dependency",
      );
    const h = await collectWorker(
      store,
      m,
      a.id,
      c.feature,
      c.instruction,
      slot,
    );
    h.candidate = snapshot(store, m, h, slot);
    return { kind: "worker", handoff: h };
  }
  if (c.role !== "scrutiny" && c.role !== validationRole(m))
    throw Error("Unconfigured validator");
  const h = resolveTarget(store, m, c.target);
  const subject = {
    ...m,
    assignment: a,
    head: h?.candidate ?? m.head,
    handoffs: [...m.handoffs],
  };
  if (subject.head !== a.candidate) throw Error("Review candidate changed");
  if (h && !subject.handoffs.some((prior) => prior.session === h.session))
    subject.handoffs.push(h);
  if (
    c.role === "scrutiny" &&
    !subject.handoffs.some(
      (prior) =>
        prior.revision === m.revision && prior.milestone === m.milestone,
    )
  )
    throw Error("Scrutiny requires a worker artifact");
  const work = checkout(store.dir, subject.head, slot);
  const r =
    c.role === "scrutiny"
      ? await scrutinize(store, subject, work, c.reason)
      : c.role === "cli"
        ? validateCli(store, subject, work)
        : await userTest(store, subject, work, c.reason);
  validateResults(
    dueAssertions(m).map((a) => a.id),
    r.results,
  );
  r.assignment = a.id;
  return { kind: "review", report: r };
}
function applyReceipt(m: Mission, r: TaskReceipt, id: string) {
  if (r.kind === "error")
    return {
      kind: "workflow_error",
      data: { revision: m.revision, id, reason: r.reason },
    };
  if (r.kind === "review") {
    m.reports.push(r.report);
    reportFindings(m, r.report);
    return { kind: "validation", data: r.report };
  }
  handoffFindings(m, r.handoff, r.handoff.outcome === "success");
  return {
    kind:
      r.handoff.outcome === "success" ? "handoff_saved" : "incomplete_handoff",
    data: r.handoff,
  };
}
function activeOrderState(store: Store, order: Order) {
  const m = store.read();
  if (m.order?.id !== order.id || m.revision !== order.revision)
    throw Error("Assignment was superseded");
  return m;
}
async function execute(store: Store, m: Mission, order: Order) {
  const c = order.choice;
  if (c.action === "work" || c.action === "review") {
    const r = await runTask(store, m, c, m.assignment!);
    store.transaction(() => {
      m = activeOrderState(store,order);
      const event = applyReceipt(m, r, order.id);
      delete m.order;
      delete m.assignment;
      store.persist(m, event.kind, event.data);
    });
    return;
  }
  if (c.action === "parallel") {
    if (order.assignments?.length !== c.tasks.length)
      throw Error("Missing assignments for group");
    const receipts = await Promise.allSettled(
      c.tasks.map(async (task, i) => {
        const a = order.assignments![i];
        const old = store.db
          .prepare(
            "SELECT data FROM events WHERE kind='assignment_receipt' AND json_extract(data,'$.id')=?",
          )
          .get(a.id);
        if (old) return JSON.parse(String(old.data)).receipt as TaskReceipt;
        let receipt: TaskReceipt;
        store.event("dispatch_started", {
          id: a.id,
          revision: m.revision,
          candidate: a.candidate,
          feature: a.feature,
          stage: a.role,
        });
        try {
          receipt = await runTask(
            store,
            { ...m, assignment: a },
            task,
            a,
            "assignment-" + a.id,
          );
        } catch (error) {
          if (error instanceof ConversationPaused) throw error;
          receipt = { kind: "error", reason: String(error) };
        }
        store.transaction(() => {
          store.event("assignment_receipt", {
            id: a.id,
            revision: m.revision,
            receipt,
          });
          store.event("dispatch_finished", { id: a.id, revision: m.revision });
        });
        return receipt;
      }),
    );
    store.transaction(() => {
      m = activeOrderState(store,order);
      const events = receipts.map((r, i) => {
        if (r.status === "rejected") throw r.reason;
        return applyReceipt(m, r.value, order.assignments![i].id);
      });
      delete m.order;
      store.persist(
        m,
        "workflow_result",
        { id: order.id, revision: m.revision, action: c.action },
        events,
      );
    });
    return;
  }
  if (c.action === "adopt" || c.action === "integrate") {
    const h = resolveTarget(store, m, c.target);
    if (!h || h.candidate === m.head || h.candidate === h.base)
      throw Error("Choose a changed worker checkpoint");
    if (h.base !== m.head && c.action === "adopt")
      throw Error(
        "Checkpoint diverged. Inspect both heads before explicitly integrating.",
      );
    let head = h.candidate;
    if (h.base !== m.head) {
      const bare = join(store.dir, "repo.git");
      if (git(bare, "merge-base", m.head, h.candidate) !== h.base)
        throw Error("Candidate is not a sibling based on its recorded parent");
      const tree = git(bare, "merge-tree", "--write-tree", m.head, h.candidate);
      head = git(
        bare,
        "commit-tree",
        tree,
        "-p",
        m.head,
        "-p",
        h.candidate,
        "-m",
        c.reason,
      );
    }
    m.handoffs.push(h);
    m.head = head;
    delete m.order;
    delete m.assignment;
    store.prepare(m, h);
    recoverPrepared(store);
    return;
  }
  if (c.action === "attach_source") {
    const bare = join(store.dir, "repo.git");
    if (
      [...m.project.productFiles, ...m.project.testFiles].includes(c.path) ||
      !repositoryInventory(bare, { ...m, head: m.base }, true).includes(c.path)
    )
      throw Error("Source must be in the approved base inventory");
    const json = gitRaw(bare, "show", m.base + ":" + c.path);
    const proof = saveSource(store, m, m.revision, {
      name: c.name,
      origin: m.base + ":" + c.path,
      json,
    });
    delete m.order;
    store.persist(m, "workflow_result", {
      id: order.id,
      revision: m.revision,
      action: c.action,
      name: c.name,
      path: c.path,
      digest: proof.digest,
    });
    return;
  }
  if (c.action === "inspect_source") {
    const source = sourcesFor(m).find(s => s.name === c.name);
    if (!source) throw Error("Unknown independent source");
    const data = readSource(store, source);
    const excerpt = data.slice(c.offset, c.offset + 8000);
    delete m.order;
    store.persist(m, "workflow_result", {id: order.id, revision: m.revision, action: c.action,
      name: source.name, digest: source.digest, offset: c.offset, excerpt,
      nextOffset: c.offset + excerpt.length < data.length ? c.offset + excerpt.length : null});
    return;
  }
  if (c.action === "inspect") {
    const h = resolveTarget(store, m, c.target),
      candidate = h?.candidate ?? m.head;
    const bare = join(store.dir, "repo.git");
    if (
      !repositoryInventory(bare, { ...m, head: candidate }, true).includes(
        c.path,
      )
    )
      throw Error("Path outside approved inventory");
    const excerpt = gitRaw(bare, "show", candidate + ":" + c.path)
      .split("\n")
      .slice(c.start_line - 1, c.start_line + 99)
      .join("\n")
      .slice(0, 10000);
    delete m.order;
    store.persist(m, "workflow_result", {
      id: order.id,
      revision: m.revision,
      action: c.action,
      candidate,
      path: c.path,
      excerpt,
    });
    return;
  }
  if (c.action === "repair") {
    if (
      m.corrections.filter((f) => f.milestoneIndex === m.milestone).length >=
      m.project.maxCorrections
    )
      throw Error("Approved correction budget exhausted");
    const f = c.feature,
      all = [...m.milestones.flatMap((s) => s.features), ...m.corrections];
    if (
      all.some((x) => x.id === f.id) ||
      !f.files.length ||
      f.files.some((p) => !m.project.productFiles.includes(p)) ||
      !Object.hasOwn(m.project.skills, f.skill) ||
      !f.fulfills.length ||
      f.fulfills.some((id) => !dueAssertions(m).some((a) => a.id === id)) ||
      f.dependsOn.some(
        (id) =>
          !m.handoffs.some(
            (h) => h.revision === m.revision && h.feature.id === id,
          ),
      )
    )
      throw Error("Invalid repair scope, dependency, or feature ID");
    m.corrections.push({ ...f, fixFor: m.head, milestoneIndex: m.milestone });
  }
  if (c.action === "finding") {
    const f = m.findings?.find(
      (x) => x.id === c.finding && x.revision === m.revision,
    );
    if (!f) throw Error("Unknown finding");
    decision(f, m, c.disposition, c.reason, order.by, f.feature);
  }
  if (c.action === "advance" || c.action === "finish") {
    verifyMilestone(m);
    if ((c.action === "finish") !== (m.milestone === m.milestones.length - 1))
      throw Error("Milestone index does not match the requested action");
    if (c.action === "finish") m.stage = "complete";
    else m.milestone++;
  }
  if (c.action === "ask_operator") m.blocked = c.reason;
  delete m.order;
  delete m.assignment;
  store.persist(m, "workflow_result", {
    id: order.id,
    revision: m.revision,
    action: c.action,
    reason: c.reason,
    candidate: m.head,
  });
}

export async function advanceWorkflow(
  store: Store,
  version?: number,
  assignmentId?: string,
) {
  const snapshot=store.read(), kind=snapshot.order?.choice.action;
  const executing=kind==="work"||kind==="review"||kind==="parallel"||(!kind && !!snapshot.assignment);
  const scheduled=snapshot.order?.id??snapshot.assignment?.id;
  // Keep assignment execution exclusive across retries without holding dispatch
  // or mailbox ownership while an agent works or waits for a reply.
  return store.exclusive(async () => {
    recoverPrepared(store);
    const m = store.read();
    if((m.order?.id??m.assignment?.id)!==scheduled)return m;
    if (
      (version !== undefined && version !== m.version) ||
      m.paused ||
      m.blocked ||
      m.stage === "complete"
    )
      return m;
    if (assignmentId && assignmentId !== (m.order?.id ?? m.assignment?.id))
      throw Error("Stale assignment");
    assertApproved(m);
    if (
      git(
        join(store.dir, "repo.git"),
        "rev-parse",
        "refs/heads/" + m.branch,
      ) !== m.head
    )
      throw Error("Mission branch differs from the accepted commit");
    if (store.db.prepare("SELECT 1 FROM signal WHERE name='pause'").get()) {
      m.paused = true;
      store.persist(m, "paused");
      return m;
    }
    if (!m.order && m.assignment) {
      const a = m.assignment;
      if (assignmentId && a.id !== assignmentId)
        throw Error("Stale assignment");
      if (a.revision !== m.revision || a.candidate !== m.head)
        throw Error("Stale assignment target");
      m.order = {
        id: a.id,
        version: a.version,
        revision: a.revision,
        by: "prior assignment",
        choice:
          a.role === "worker"
            ? {
                action: "work",
                feature: a.feature!,
                instruction: "Carry out the assigned feature.",
                reason: "Existing dispatch",
              }
            : {
                action: "review",
                role: a.role,
                target: a.candidate,
                reason: "Existing dispatch",
              },
      };
      store.persist(m, "workflow_order", m.order);
    }
    if (!m.order) {
      if (m.client && m.delegation?.revision !== m.revision)
        throw Error("Mission Control must supply its next decision");
      const agent = mainOrchestrator(store,m);
      let choice: WorkflowChoice;
      try {
        ({ choice } = await agent.ask(
          JSON.stringify(workflowView(store, m)),
          z.object({ choice: workflowChoice }),
        ));
      } catch (error) {
        m.blocked = "Orchestrator unavailable: " + String(error);
        store.persist(m, "orchestrator_unavailable", {
          revision: m.revision,
          session: agent.id,
          reason: m.blocked,
        });
        return m;
      }
      try {
        queue(store, m, {
          id: randomUUID(),
          version: m.version,
          revision: m.revision,
          by: agent.id,
          choice,
        });
      } catch (error) {
        store.persist(m, "workflow_error", {
          revision: m.revision,
          choice,
          by: agent.id,
          reason: String(error),
        });
      }
      return store.read();
    }
    m.stage = "orchestrate";
    const order = m.order;
    store.event("dispatch_started", {
      id: order.id,
      feature: m.assignment?.feature,
      stage: m.assignment?.role ?? order.choice.action,
      candidate: m.assignment?.candidate ?? m.head,
      revision: m.revision,
    });
    try {
      await execute(store, m, order);
    } catch (error) {
      const durable = store.read();
      if (error instanceof ConversationPaused) {
        durable.paused = true;
        store.persist(durable, "paused", { assignment: order.id });
        return durable;
      }
      delete durable.order;
      delete durable.assignment;
      store.persist(durable, "workflow_error", {
        id: order.id,
        revision: order.revision,
        choice: order.choice,
        reason: String(error),
      });
    } finally {
      store.event("dispatch_finished", {
        id: order.id,
        revision: order.revision,
      });
    }
    return store.read();
  },executing?"execution":"dispatch");
}
