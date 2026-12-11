import { randomUUID } from "node:crypto";
import { Agent } from "./agent.ts";
import type { Store } from "./store.ts";
import type { Mission } from "./types.ts";

// Both workflow decisions and incoming messages resume this mission's owner.
// The durable mission view is its context, including after a process restart.
export function mainOrchestrator(store: Store, m: Mission) {
  let id: string = "";
  store.transaction(() => {
    const row = store.db
      .prepare(
        "SELECT json_extract(data,'$.session') AS session FROM events WHERE kind='orchestrator_thread' AND json_extract(data,'$.revision')=? ORDER BY seq LIMIT 1",
      )
      .get(m.revision);
    if (row) id = String(row.session);
    else {
      id = randomUUID();
      store.event("orchestrator_thread", { revision: m.revision, session: id });
    }
  });
  return new Agent(
    store,
    m,
    "orchestrator",
    "You own this mission. Make decisions from the brief, your decision history, worker messages, artifacts and independent evidence. You can message any assigned agent directly, including the independent reviewer. Review assignments deliver your reason as guidance. The reviewer independently determines its verdict. Implementation workers have Bash for discovery, edits and checks. A review can target a saved checkpoint before adoption. Attach relevant immutable primary JSON from the approved base with attach_source so independent scrutiny can reproduce external claims. Inspect sources or scoped files as useful. Adopt the delivered commit and sign off once both validators pass. Ask the operator only when human input is necessary.",
    id,
  );
}
