import { assignAgent } from "./client-orchestration.ts";
import { availableRoles, eligibleFeatures, proposalDigest, step } from "./mission.ts";
import type { Store } from "./store.ts";
import type { Mission } from "./types.ts";

export function enableDelegation(store: Store, m: Mission) {
  if (!m.client || !m.routing || !m.approved || m.approved !== m.revision ||
      proposalDigest(m) !== m.revision || m.paused || m.blocked || m.stage === "complete")
    throw new Error("Delegation requires a runnable approved chat-led mission");
  if (m.delegation?.revision === m.revision) return;
  m.delegation = { revision: m.revision };
  store.persist(m, "delegation_enabled", { revision: m.revision, candidate: m.head });
}

export async function advanceDelegatedMission(store: Store) {
  const m = store.read();
  if (!m.approved || m.delegation?.revision !== m.approved || m.revision !== m.approved)
    throw new Error("No delegation for the approved mission revision");
  if (m.paused || m.blocked || m.stage === "complete") return m;
  if (m.assignment || m.stage === "triage" || m.stage === "correct")
    return step(store, m.version, m.assignment?.id);
  const roles = availableRoles(m);
  const role = roles.find(r => r === m.stage) ?? roles[0];
  if (!role) throw new Error("No eligible assignment for the delegated mission");
  let feature: string | undefined;
  if (role === "worker") {
    const eligible = eligibleFeatures(m);
    const reply = m.delegation.decision;
    feature = reply && !reply.assignmentId ? reply.feature : eligible[0]?.id;
    if (!eligible.some(f => f.id === feature)) throw new Error("No eligible worker for the decision");
  }
  await assignAgent(store, m.version, m.revision, role, feature, "runner");
  return store.read();
}
