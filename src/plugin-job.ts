import { spawn } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { step } from "./mission.ts";
import { advanceDelegatedMission } from "./delegation.ts";
import { Store } from "./store.ts";
import type { Mission } from "./types.ts";

function runnable(m: Mission) {
  return (
    (!m.client || !!m.order || !!m.assignment || m.delegation?.revision === m.approved) &&
    !m.paused &&
    !m.blocked &&
    m.stage !== "approval" &&
    m.stage !== "complete" &&
    (m.stage === "draft" || (m.approved && m.approved === m.revision))
  );
}
// This process owns the whole run. The existing per-dispatch lease still protects CLI callers.
function jobLease(dir: string) {
  const db = new DatabaseSync(join(dir, "job.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (e) {
    db.close();
    if ((e as { errcode?: number }).errcode !== 5) throw e;
  }
}
export function ensureJob(store: Store) {
  const mission = store.readState();
  if (!mission.project || !runnable(mission)) return;
  const available = jobLease(store.dir);
  if (!available) return;
  available.close();
  const env = { ...process.env };
  delete env.TASKGRAPH_MCP_TOKEN;
  delete env.TASKGRAPH_GITHUB_READ_TOKEN;
  const child = spawn(process.execPath, [import.meta.filename, store.dir], {
    env,
    detached: true,
    stdio: "ignore",
  });
  child.on("error", () =>
    console.error("Could not launch TaskGraph job for " + store.dir),
  );
  child.unref();
}
if (import.meta.main) {
  const dir = process.argv[2];
  const store = new Store(dir);
  try {
    do {
      const lease = jobLease(dir);
      if (!lease) break;
      try {
        let state = store.read();
        while (runnable(state)) {
          try {
            state = state.delegation?.revision === state.revision
              ? await advanceDelegatedMission(store)
              : await step(store, state.version, state.assignment?.id);
          } catch (e) {
            if (!(e instanceof Error) || !e.message.includes("already active"))
              throw e;
            await delay(300);
            state = store.read();
          }
        }
      } finally {
        lease.close();
      }
      // An approval may have arrived between the final snapshot and releasing the lease.
    } while (runnable(store.read()));
  } finally {
    store.close();
  }
}
