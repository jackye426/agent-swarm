import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { Handoff, Mission } from "./types.ts";
import {
  lifecycleDecision,
  requireHandoff,
  syncDecisions,
  writeContract,
} from "./records.ts";

export class Store {
  db: DatabaseSync;
  dir: string;
  constructor(dir: string, create = false) {
    this.dir = dir;
    const file = join(dir, "mission.sqlite");
    if (!create && !existsSync(file))
      throw new Error("Mission database does not exist: " + dir);
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000");
    if (create)
      this.db.exec(`
      CREATE TABLE state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
      CREATE TABLE events (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE prepared (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
      CREATE TABLE revisions (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE signal (name TEXT PRIMARY KEY);
    `);
  }
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    // Separate database: the exclusive dispatch lease survives intermediate evidence commits.
    // The kernel releases the SQLite lock if the runner dies.
    const lock = new DatabaseSync(join(this.dir, "dispatch.sqlite"));
    try {
      try {
        lock.exec("BEGIN IMMEDIATE");
      } catch {
        throw new Error("A runner is already active for this mission");
      }
      return await fn();
    } finally {
      lock.close();
    }
  }
  transaction(fn: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  read(): Mission {
    const row = this.db.prepare("SELECT body FROM state WHERE id=1").get();
    if (!row) throw new Error("Missing mission state");
    return JSON.parse(String(row.body));
  }
  event(kind: string, data: unknown) {
    this.db
      .prepare("INSERT INTO events(at, kind, data) VALUES (?, ?, ?)")
      .run(new Date().toISOString(), kind, JSON.stringify(data));
  }
  persist(m: Mission, kind: string, data: unknown = {}) {
    const previous = this.db.prepare("SELECT body FROM state WHERE id=1").get();
    m.version++;
    this.transaction(() => {
      this.db
        .prepare("INSERT OR REPLACE INTO state(id, body) VALUES (1, ?)")
        .run(JSON.stringify(m));
      this.event(kind, data);
      const seq = Number(
        this.db.prepare("SELECT max(seq) AS seq FROM events").get()!.seq,
      );
      const decision = lifecycleDecision(
        previous ? JSON.parse(String(previous.body)) : undefined,
        m,
        kind,
        data,
        seq,
      );
      if (decision) this.event("orchestrator_decision", decision);
    });
    syncDecisions(this);
  }
  events(after = 0) {
    return this.db
      .prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq")
      .all(after)
      .map((r) => ({
        seq: Number(r.seq),
        at: String(r.at),
        kind: String(r.kind),
        data: JSON.parse(String(r.data)),
      }));
  }
  saveProposal(m: Mission) {
    writeContract(this, m);
    this.db.prepare("INSERT OR IGNORE INTO revisions VALUES (?, ?)").run(
      m.revision,
      JSON.stringify({
        brief: m.brief,
        proposalBase: m.proposalBase,
        contract: m.contract,
        milestones: m.milestones,
        project: m.project,
      }),
    );
    this.persist(m, "proposal", { revision: m.revision });
  }
  prepare(m: Mission, handoff: Handoff) {
    if (
      handoff.candidate !== m.head ||
      handoff.revision !== m.revision ||
      handoff.mission !== m.id ||
      m.handoffs.at(-1)?.session !== handoff.session
    )
      throw new Error(
        "Worker handoff does not match the candidate being prepared.",
      );
    requireHandoff(this, handoff);
    this.transaction(() => {
      this.db
        .prepare("INSERT INTO prepared VALUES (1, ?)")
        .run(JSON.stringify(m));
      this.event("worker_prepared", handoff);
    });
  }
  prepared(): Mission | undefined {
    const row = this.db.prepare("SELECT body FROM prepared WHERE id=1").get();
    return row ? JSON.parse(String(row.body)) : undefined;
  }
  accept(m: Mission) {
    m.version++;
    this.transaction(() => {
      this.db
        .prepare("UPDATE state SET body=? WHERE id=1")
        .run(JSON.stringify(m));
      this.db.exec("DELETE FROM prepared");
      this.event("worker_accepted", m.handoffs.at(-1));
    });
  }
  close() {
    this.db.close();
  }
}
