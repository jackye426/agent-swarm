import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { Agent, type WorkerChannel } from "./agent.ts";
import { gitRaw } from "./git.ts";
import { repositoryInventory } from "./mission.ts";
import {
  messageBody,
  missionMessages,
  openQuestions,
  postMessage,
  type MessageBody,
} from "./mission-messages.ts";
import type { Store } from "./store.ts";
import type { Feature, Mission } from "./types.ts";

export class ConversationPaused extends Error {}

// The active chat writes to the same journal while the worker holds the dispatch lease.
// A restarted worker starts with a new cursor and rehydrates this feature's conversation.
export class WorkerConversation implements WorkerChannel {
  private cursor = 0;
  private scanned = 0;
  private visible = new Set<string>();
  private transcript: ReturnType<typeof missionMessages> = [];
  private supervisor?: Agent;
  private store: Store;
  private mission: Mission;
  private feature: Feature;
  private attempt: string;
  private session: string;
  constructor(
    store: Store,
    mission: Mission,
    feature: Feature,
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
        m.feature !== this.feature.id &&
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
    if (
      this.mission.client &&
      this.mission.delegation?.revision !== this.mission.revision
    )
      return;
    try {
      await this.consult();
    } catch (error) {
      if (this.pending(this.history()).some((m) => m.sender === "worker"))
        throw error;
      // An optional check-in can fail while the worker's own request succeeds.
      this.store.event("conversation_check_in_failed", {
        assignment: this.attempt,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  async sync() {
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
      // An explicitly blocking question waits for its linked reply. Waiting costs no model calls.
      if (
        this.mission.client &&
        this.mission.delegation?.revision !== this.mission.revision
      )
        await delay(300);
      else await this.consult();
    }
  }
  private async consult() {
    const db = this.store.db,
      history = this.history();
    const start = db
      .prepare(
        `SELECT min(seq) AS seq FROM events WHERE kind='dispatch_started'
      AND json_extract(data,'$.id')=?`,
      )
      .get(this.attempt);
    const check = db
      .prepare(
        `SELECT seq,data FROM events WHERE kind='worker_check'
      AND json_extract(data,'$.session')=? ORDER BY seq DESC LIMIT 1`,
      )
      .get(this.session);
    const through = Math.max(
      Number(start?.seq ?? 0),
      Number(check?.seq ?? 0),
      history.findLast(
        (m) => m.assignment === this.attempt && m.sender === "worker",
      )?.seq ?? 0,
    );
    const reviewed = db
      .prepare(
        `SELECT max(json_extract(data,'$.through')) AS n FROM events
      WHERE kind='conversation_reviewed' AND json_extract(data,'$.assignment')=?`,
      )
      .get(this.attempt);
    const waiting = this.pending(history).filter((m) => m.sender === "worker");
    if (through <= Number(reviewed?.n ?? 0) && !waiting.length) return;
    const first = !this.supervisor;
    const agent = (this.supervisor ??= new Agent(
      this.store,
      this.mission,
      "orchestrator",
      "Supervise this active worker. You may start a conversation, ask a question, give useful direction or respond to a worker. Stay quiet when work is on track. Give concrete answers to questions. Use inspect for scoped source evidence. Only existing approved permissions apply.",
    ));
    const result = check ? JSON.parse(String(check.data)) : undefined;
    let prompt = JSON.stringify({
      ...(first && {
        brief: this.mission.brief,
        feature: this.feature,
        contract: this.mission.contract,
        approvedFiles: this.feature.files,
        discoveryRoots: this.mission.project.discoveryRoots,
      }),
      conversation: first
        ? history
        : history.filter((m) => m.seq > Number(reviewed?.n ?? 0)),
      replyRequired: waiting.map((m) => m.id),
      latestCheck: result && {
        command: result.command,
        exitCode: result.exitCode,
        output: result.output.slice(-2000),
      },
    });
    const say = messageBody.extend({ action: z.literal("send") });
    const inspect = z.object({
      action: z.literal("inspect"),
      path: z.string(),
      needle: z.string().max(200),
    });
    const quiet = z.object({ action: z.literal("continue") });
    const schema = z.object({
      next: z.discriminatedUnion("action", [say, inspect, quiet]),
    });
    for (;;) {
      const { next } = await agent.ask(prompt, schema);
      if (next.action === "inspect") {
        const repo = join(this.store.dir, "repo.git");
        const allowed = repositoryInventory(repo, this.mission, true);
        if (!allowed.includes(next.path)) {
          prompt = JSON.stringify({
            error: "Outside the scoped inventory",
            permittedPaths: allowed,
          });
        } else {
          const source = gitRaw(
            repo,
            "show",
            this.mission.head + ":" + next.path,
          );
          const offset = source.indexOf(next.needle);
          prompt = JSON.stringify({
            path: next.path,
            excerpt:
              offset < 0
                ? null
                : source.slice(Math.max(0, offset - 1000), offset + 4000),
          });
        }
        this.store.event("conversation_inspection", {
          assignment: this.attempt,
          session: agent.id,
          candidate: this.mission.head,
          path: next.path,
          needle: next.needle,
        });
        continue;
      }
      if (
        waiting.length &&
        (next.action !== "send" || !waiting.some((q) => q.id === next.reply_to))
      ) {
        prompt =
          "Answer an outstanding worker question and use its ID as reply_to: " +
          JSON.stringify(waiting);
        continue;
      }
      if (next.action === "send") {
        if (
          next.reply_to &&
          !history.some(
            (m) =>
              m.id === next.reply_to &&
              m.sender === "worker" &&
              m.assignment === this.attempt,
          )
        ) {
          prompt =
            "Choose a worker message ID in this assignment, or null to start a topic.";
          continue;
        }
        postMessage(
          this.store,
          this.mission.revision,
          this.attempt,
          "orchestrator",
          agent.id,
          randomUUID(),
          next,
          through,
        );
      } else {
        this.store.event("conversation_reviewed", {
          assignment: this.attempt,
          through,
        });
      }
      return;
    }
  }
}
