import { advanceWorkflow } from "./workflow.ts";
import { proposalDigest } from "./mission.ts";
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
  const m=store.read();
  if (!m.approved || m.delegation?.revision!==m.approved) throw Error("No delegation for the approved mission revision");
  return advanceWorkflow(store);
}
