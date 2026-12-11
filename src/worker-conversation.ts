import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { wakeMain } from "./mission-inbox.ts";
import { type WorkerChannel } from "./agent.ts";
import {
  missionMessages,
  openQuestions,
  postMessage,
  type MessageBody,
} from "./mission-messages.ts";
import type { Store } from "./store.ts";
import type { Mission } from "./types.ts";

export class ConversationPaused extends Error {}

// The active chat writes to the same journal while the worker holds the dispatch lease.
// A restarted worker starts with a new cursor and rehydrates this feature's conversation.
export class WorkerConversation implements WorkerChannel {
  private cursor = 0;
  private scanned = 0;
  private visible = new Set<string>();
  private transcript: ReturnType<typeof missionMessages> = [];
  private awake = false;
  private store: Store;
  private mission: Mission;
  private feature: string | undefined;
  private attempt: string;
  private session: string;
  constructor(
    store: Store,
    mission: Mission,
    feature: string | undefined,
    attempt: string,
    session: string,
  ) {
    this.store = store;
    this.mission = mission;
    this.feature = feature;
    this.attempt = attempt;
    this.session = session;
  }
  private history() {
    // Include the replies to mission-wide questions even if a different feature answered.
    for (const m of missionMessages(
      this.store,
      this.mission.revision,
      this.scanned,
    )) {
      this.scanned = m.seq;
      if (
        m.assignment !== null &&
        m.assignment !== this.attempt &&
        (!this.feature || m.feature !== this.feature) &&
        !(m.reply_to && this.visible.has(m.reply_to))
      )
        continue;
      this.visible.add(m.id);
      this.transcript.push(m);
    }
    return this.transcript;
  }
  private pending(messages: ReturnType<typeof missionMessages>) {
    return openQuestions(messages).filter(
      (m) => m.assignment === null || m.assignment === this.attempt,
    );
  }
  send(body: MessageBody) {
    postMessage(
      this.store,
      this.mission.revision,
      this.attempt,
      "worker",
      this.session,
      randomUUID(),
      body,
    );
    wakeMain(this.store, this.mission);
  }
  needsAttention() {
    const history = this.history();
    return (
      history.some((m) => m.seq > this.cursor && m.sender === "orchestrator") ||
      this.pending(history).length > 0
    );
  }
  finish() {
    let closed = false;
    this.store.transaction(() => {
      if (this.needsAttention()) return;
      this.store.event("worker_conversation_closed", {
        assignment: this.attempt,
        session: this.session,
        through: this.cursor,
        revision: this.mission.revision,
      });
      closed = true;
    });
    return closed;
  }
  async observe() {
    if (this.awake) return;
    this.awake = true;
    wakeMain(this.store, this.mission);
  }
  async sync() {
    await this.observe();
    for (;;) {
      if (
        this.store.db.prepare("SELECT 1 FROM signal WHERE name='pause'").get()
      )
        throw new ConversationPaused();
      const history = this.history();
      const pending = this.pending(history);
      const updates = history.filter((m) => m.seq > this.cursor);
      if (
        !pending.some((m) => m.sender === "worker") ||
        pending.some((m) => m.sender === "orchestrator") ||
        updates.some(
          (m) => m.sender === "orchestrator" && m.assignment === this.attempt,
        )
      ) {
        if (!updates.length) return;
        this.cursor = updates.at(-1)!.seq;
        return (
          "Shared mission conversation. Reply to open questions with send_mission_message. Continue the current task using the original response schema.\n" +
          JSON.stringify(updates)
        );
      }
      const error = this.store.db
        .prepare(
          "SELECT data FROM events WHERE kind='inbox_error' AND json_extract(data,'$.assignment')=? AND json_extract(data,'$.through')>=? ORDER BY seq DESC LIMIT 1",
        )
        .get(this.attempt, pending[0].seq);
      if (error) throw Error(JSON.parse(String(error.data)).reason);
      // Subscribe before rechecking the durable cursor. The timeout also notices
      // pauses or a filesystem notification lost across a process restart.
      const cursor = this.scanned;
      await new Promise<void>((resolve) => {
        const watcher = watch(this.store.dir, (_event, name) => {
          if (name?.startsWith("mission.sqlite")) done();
        });
        const timer = setTimeout(done, 1000);
        function done() {
          clearTimeout(timer);
          watcher.close();
          resolve();
        }
        this.history();
        if (this.scanned !== cursor) done();
      });
    }
  }
}
