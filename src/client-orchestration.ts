import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { decision } from "./findings.ts";
import { workflowView } from "./workflow.ts";
import { gitRaw } from "./git.ts";
import {
  availableRoles,
  eligibleFeatures,
  failedResults,
  proposalDigest,
  recoverPrepared,
  repositoryInventory,
  saveCorrection,
  savePlan,
} from "./mission.ts";
import type { Store } from "./store.ts";
import {
  contractSchema,
  decompositionSchema,
  featureSchema,
  type Assignment,
  type DispatchRole,
  type Mission,
} from "./types.ts";

export const clientPlanSchema = decompositionSchema.extend({
  contract: contractSchema,
});
export const repairSchema = featureSchema.omit({ fulfills: true });
export const decisionSchema = z.object({
  finding_id: z.string().min(1),
  action: z.enum(["retry", "dismiss", "follow_up", "ask"]),
  reason: z.string().trim().min(1).max(4000),
});

export function checkClientVersion(m: Mission, version: number) {
  if (!m.client) throw new Error("This mission uses the unattended runner");
  if (m.version !== version || m.assignment || m.order)
    throw new Error(
      "The mission has changed or an agent is assigned. Reopen get_mission.",
    );
  if (m.paused) throw new Error("The operator paused this mission");
}

export function submitPlan(
  store: Store,
  m: Mission,
  proposal: z.infer<typeof clientPlanSchema>,
) {
  if (m.approved || !["draft", "approval"].includes(m.stage))
    throw new Error("Only an unapproved plan can be submitted");
  m.contract = proposal.contract;
  savePlan(store, m, proposal.milestones);
}
export function submitCorrection(
  store: Store,
  m: Mission,
  feature: z.infer<typeof repairSchema>,
) {
  if (!m.approved || m.blocked)
    throw new Error(
      "A repair requires failed validation on the approved candidate",
    );
  const assertions = [...new Set(failedResults(m).map((x) => x.id))];
  saveCorrection(store, m, feature, assertions, "client");
}
export function decideFinding(
  store: Store,
  m: Mission,
  input: z.infer<typeof decisionSchema>,
) {
  const f=m.findings?.find(f=>f.id===input.finding_id && f.revision===m.revision);
  if(!f) throw Error("Unknown finding");
  decision(f,m,input.action,input.reason,"mission-control",f.feature);
  if(input.action==="ask") m.blocked=input.reason;
  store.persist(m, "findings_decided", [
    {
      id: f.id,
      decision: f.decisions.at(-1),
      feature: m.corrections.find((x) => x.findingId === f.id),
    },
  ]);
}

// The observed version identifies a single choice. A retry can recover its receipt
// even while another process holds the dispatch lease or after the mission advances.
export async function assignAgent(
  store: Store,
  version: number,
  revision: string,
  role: DispatchRole,
  feature?: string,
  owner: "client" | "runner" = "client",
) {
  function previous() {
    const row = store.db
      .prepare(
        "SELECT data FROM events WHERE kind='agent_assigned' AND json_extract(data,'$.version')=?",
      )
      .get(version);
    if (!row) return;
    const assignment: Assignment = JSON.parse(String(row.data));
    if (
      assignment.revision !== revision ||
      assignment.role !== role ||
      assignment.feature !== feature
    )
      throw new Error("A different agent assignment already used this version");
    return assignment;
  }
  return (
    previous() ??
    (await store.exclusive(async () => {
      recoverPrepared(store);
      const known = previous();
      if (known) return known;
      const m = store.read();
      checkClientVersion(m, version);
      if (m.delegation?.revision === revision && owner !== "runner")
        throw new Error("The runner owns dispatch for this delegated revision");
      if (
        !m.approved ||
        revision !== m.approved ||
        proposalDigest(m) !== revision ||
        !availableRoles(m).includes(role)
      )
        throw new Error(
          "This role is unavailable at the current approved revision and stage",
        );
      if (
        role === "worker"
          ? !eligibleFeatures(m).some((f) => f.id === feature)
          : feature !== undefined
      )
        throw new Error(
          "Choose an eligible feature for a worker; validators take the whole milestone",
        );
      m.assignment = {
        id: randomUUID(),
        version,
        revision,
        candidate: m.head,
        role,
        feature,
      };
      const reply = m.delegation?.decision;
      if (reply && m.delegation?.revision === revision && !reply.assignmentId &&
        role === "worker" && reply.feature === feature && reply.candidate === m.head) {
        m.assignment.decisionId = reply.id;
        reply.assignmentId = m.assignment.id;
      }
      store.persist(m, "agent_assigned", m.assignment);
      return m.assignment;
    }))
  );
}

export function clientView(
  store: Store,
  m: Mission,
  assignmentId?: string,
  paths?: string[],
) {
  const repo = join(store.dir, "repo.git");
  const inventory =
    m.stage === "draft" || paths ? repositoryInventory(repo, m) : undefined;
  const selected =
    paths ??
    (m.stage === "draft"
      ? m.project.contextFiles
          .filter((path) => inventory?.includes(path))
          .slice(0, 4)
      : []);
  if (selected.some((path) => !inventory?.includes(path)))
    throw new Error("Choose a file from the scoped repository inventory");
  const row = assignmentId
    ? store.db
        .prepare(
          "SELECT data FROM events WHERE kind='agent_assigned' AND json_extract(data,'$.id')=?",
        )
        .get(assignmentId)
    : store.db
        .prepare(
          "SELECT data FROM events WHERE kind='agent_assigned' ORDER BY seq DESC LIMIT 1",
        )
        .get();
  if (assignmentId && !row)
    throw new Error("Unknown assignment for this mission");
  const assignment: Assignment | undefined =
    row && JSON.parse(String(row.data));
  let result;
  if (assignment) {
    const outcome = store.db
      .prepare(
        `
      SELECT kind,data FROM events WHERE
        (kind IN ('worker_accepted','incomplete_handoff','handoff_saved') AND json_extract(data,'$.attempt')=?)
        OR (kind='workflow_error' AND json_extract(data,'$.id')=?)
        OR (kind IN ('validation','blocked') AND json_extract(data,'$.assignment')=?)
      ORDER BY seq DESC LIMIT 1
    `,
      )
      .get(assignment.id, assignment.id,assignment.id);
    result = outcome
      ? { kind: outcome.kind, ...JSON.parse(String(outcome.data)) }
      : null;
  }
  const roles = availableRoles(m);
  return {
    workflow: m.approved === m.revision && m.approved ? workflowView(store, m) : undefined,
    brief: m.brief,
    contract: m.contract,
    milestones: m.milestones,
    corrections: m.corrections,
    project_manifest: m.project,
    inventory,
    files: selected.length
      ? Object.fromEntries(
          selected.map((path) => [
            path,
            gitRaw(repo, "show", m.head + ":" + path),
          ]),
        )
      : undefined,
    available_roles: roles,
    eligible_features: roles.includes("worker") ? eligibleFeatures(m) : [],
    active_assignment: m.assignment?.id ?? null,
    next_owner: m.paused || m.blocked || m.stage === "approval" ? "operator"
      : m.stage === "complete" ? null : m.assignment?.role ?? "orchestrator",
    delegation: m.delegation?.revision === m.revision ? m.delegation : undefined,
    assignment,
    result,
    findings: (m.findings ?? []).filter(
      (f) =>
        f.revision === m.revision &&
        !["verified", "dismiss", "supersede"].includes(
          f.decisions.at(-1)?.action ?? "",
        ),
    ),
  };
}
