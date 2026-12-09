import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "./store.ts";

function registry() {
  const home =
    process.env.TASKGRAPH_HOME ||
    join(
      process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
      "taskgraph",
    );
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, "missions.sqlite"));
  db.exec(
    "PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS missions(id TEXT PRIMARY KEY, dir TEXT UNIQUE NOT NULL)",
  );
  return db;
}
export function registerMission(store: Store) {
  const db = registry();
  try {
    db.prepare("INSERT OR REPLACE INTO missions(id,dir) VALUES (?,?)").run(
      store.readState().id,
      realpathSync(store.dir),
    );
  } finally {
    db.close();
  }
}
export function openMission(input: string) {
  if (existsSync(join(resolve(input), "mission.sqlite"))) {
    const store = new Store(resolve(input));
    try {
      registerMission(store);
      return store;
    } catch (e) {
      store.close();
      throw e;
    }
  }
  const db = registry();
  try {
    const row = db.prepare("SELECT dir FROM missions WHERE id=?").get(input);
    if (!row) throw new Error("Unknown mission ID or directory: " + input);
    const store = new Store(String(row.dir));
    if (store.readState().id === input) return store;
    store.close();
    throw new Error("Registered directory now belongs to a different mission");
  } finally {
    db.close();
  }
}
export function listMissions() {
  const db = registry();
  try {
    return db
      .prepare("SELECT id,dir FROM missions ORDER BY dir")
      .all()
      .map((row) => {
        let store: Store | undefined;
        try {
          store = new Store(String(row.dir));
          const m = store.readState();
          if (m.id !== row.id) throw new Error("directory reassigned");
          return {
            id: m.id,
            directory: row.dir,
            stage: m.stage,
            milestone: m.milestones[m.milestone]?.title,
            head: m.head,
            paused: m.paused,
            blocked: m.blocked,
          };
        } catch (e) {
          return { id: row.id, directory: row.dir, unavailable: String(e) };
        } finally {
          store?.close();
        }
      });
  } finally {
    db.close();
  }
}
