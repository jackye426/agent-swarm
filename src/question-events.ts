import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  callbackUrl,
  postWebhook,
  signedPost,
  verifyCallback,
  webhookKey,
  type WebhookPost,
} from "./event-webhook.ts";
import type { Store } from "./store.ts";

export const questionEvent = "worker.question";
export const workflowEvent = "mission.observation";
const filter = z.strictObject({ mission_id: z.uuid() });
const destination = z.object({
  mode: z.literal("webhook"),
  url: z.string().max(4096),
});
const subscription = z.object({
  name: z.enum([questionEvent, workflowEvent]),
  arguments: filter,
  delivery: destination,
});
const subscribe = subscription.extend({
  delivery: destination.extend({ secret: z.string().max(100) }),
  ttlMs: z.number().int().positive().nullable().optional(),
  cursor: z.null().optional(),
});
const payload = z.strictObject({
  mission_id: z.uuid(),
  revision: z.string(),
  assignment_id: z.uuid(),
  worker_session: z.string(),
  message_id: z.uuid(),
  reply_request_id: z.uuid(),
  question: z.string(),
});
const schema = (s: z.ZodType) => z.toJSONSchema(s, { target: "draft-7" });
export const questionDefinition = {
  name: questionEvent,
  description:
    "A worker in this chat-led mission has a question that requires its orchestrator's reply.",
  delivery: ["webhook"],
  inputSchema: schema(filter),
  payloadSchema: schema(payload),
};

export const workflowDefinition = {
  name: workflowEvent, description: "A worker handoff, validation, failed order or milestone receipt is ready for Mission Control.",
  delivery: ["webhook"], inputSchema: schema(filter),
  payloadSchema: schema(z.object({mission_id:z.uuid(), revision:z.string(), sequence:z.number().int(), observation:z.string(), candidate:z.string().nullable()}))
};

type Subscription = {
  id: string;
  mission: string;
  url: string;
  secret: string;
  previous: string | null;
  rotated: number;
  expires: number;
  verified: number;
  cursor: number;
  pending: number;
  attempts: number;
  ready: number;
  claim: string | null;
};
type Listener = {
  watcher: FSWatcher;
  timer?: NodeJS.Timeout;
  at: number;
  busy: boolean;
  dirty: boolean;
};
const day = 86_400_000;
function replyKey(id: string) {
  const h = createHash("sha256")
    .update("taskgraph-answer:" + id)
    .digest("hex");
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    "8" + h.slice(13, 16),
    "a" + h.slice(17, 20),
    h.slice(20, 32),
  ].join("-");
}

// Subscription secrets live in the private single-operator plugin registry. Mission
// histories and exports contain only the question and its public delivery receipt.
export class QuestionEvents {
  private db: DatabaseSync;
  private open: (id: string) => Store;
  private post: WebhookPost;
  private listeners = new Map<string, Listener>();
  private closed = false;
  private topic: typeof questionEvent | typeof workflowEvent;
  constructor(
    db: DatabaseSync,
    open: (id: string) => Store,
    post: WebhookPost = postWebhook,
    topic: typeof questionEvent | typeof workflowEvent = questionEvent,
  ) {
    this.topic = topic;
    this.db = db;
    this.open = open;
    this.post = post;
    db.exec(`CREATE TABLE IF NOT EXISTS question_subscriptions (
      id TEXT PRIMARY KEY, mission TEXT UNIQUE NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL,
      previous TEXT, rotated INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL, verified INTEGER NOT NULL,
      cursor INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
      ready INTEGER NOT NULL DEFAULT 0, claim TEXT
    )`);
  }
  private get(id: string) {
    return this.db
      .prepare("SELECT * FROM question_subscriptions WHERE id=?")
      .get(id) as Subscription | undefined;
  }
  async handle(method: string, params: unknown) {
    if (method === "events/list") return { events: [this.topic === questionEvent ? questionDefinition : workflowDefinition] };
    if (method !== "events/subscribe" && method !== "events/unsubscribe")
      throw new McpError(-32601, "Unknown method");
    const parsed = (
      method === "events/subscribe" ? subscribe : subscription
    ).safeParse(params);
    if (!parsed.success || parsed.data.name !== this.topic)
      throw new McpError(-32602, "Invalid worker-question subscription");
    const mission = parsed.data.arguments.mission_id;
    let url: URL;
    try {
      url = callbackUrl(parsed.data.delivery.url);
    } catch {
      throw new McpError(-32602, "Invalid webhook URL");
    }
    const id = createHash("sha256")
      .update(JSON.stringify([this.topic, mission, url.href]))
      .digest("hex");
    const store = this.open(mission);
    try {
      if (method === "events/unsubscribe") {
        this.remove(id);
        return {};
      }
      const m = store.readState();
      if (
        !m.client ||
        m.stage === "complete" ||
        (m.approved && m.delegation?.revision === m.approved)
      )
        throw new McpError(-32602, "Choose a chat-led mission");
      const {
        delivery: { secret },
        ttlMs,
      } = subscribe.parse(params);
      try {
        webhookKey(secret);
      } catch {
        throw new McpError(-32602, "Invalid webhook signing key");
      }
      const now = Date.now(),
        known = this.get(id);
      let verified = known?.verified ?? 0;
      if (!known || known.secret !== secret || verified < now - 300_000) {
        try {
          await verifyCallback(this.post, url, id, secret);
        } catch {
          throw new McpError(-32015, "Callback verification failed", {
            reason: "challenge_failed",
          });
        }
        verified = Date.now();
      }
      const expires = Date.now() + Math.min(ttlMs ?? 7 * day, 7 * day);
      this.db
        .prepare(
          "DELETE FROM question_subscriptions WHERE mission=? AND id<>? AND expires<=?",
        )
        .run(mission, id, Date.now());
      const other = this.db
        .prepare(
          "SELECT 1 FROM question_subscriptions WHERE mission=? AND id<>?",
        )
        .get(mission, id);
      if (other)
        throw new McpError(
          -32602,
          "This mission already has an active Mission Control subscription",
        );
      this.db
        .prepare(
          `INSERT INTO question_subscriptions (id,mission,url,secret,expires,verified) VALUES (?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET expires=excluded.expires,verified=excluded.verified,
        previous=CASE WHEN secret<>excluded.secret THEN secret ELSE previous END,
        rotated=CASE WHEN secret<>excluded.secret THEN excluded.verified ELSE rotated END,secret=excluded.secret`,
        )
        .run(id, mission, url.href, secret, expires, verified);
      this.listen(id, store.dir);
      this.signal(id);
      return {
        id,
        refreshBefore: new Date(expires).toISOString(),
        cursor: null,
        truncated: false,
      };
    } finally {
      store.close();
    }
  }
  recover() {
    this.db
      .prepare(
        "UPDATE question_subscriptions SET previous=NULL WHERE previous IS NOT NULL AND rotated<=?",
      )
      .run(Date.now() - 300_000);
    for (const row of this.db
      .prepare("SELECT id,mission,expires FROM question_subscriptions")
      .all()) {
      const id = String(row.id);
      if (Number(row.expires) <= Date.now()) {
        this.remove(id);
        continue;
      }
      if (!this.listeners.has(id)) {
        try {
          const store = this.open(String(row.mission));
          try {
            this.listen(id, store.dir);
            this.signal(id);
          } finally {
            store.close();
          }
        } catch {
          console.error(
            "Unable to restore worker-question subscription for mission",
            row.mission,
          );
        }
      }
    }
  }
  private listen(id: string, dir: string) {
    if (this.listeners.has(id)) return;
    const watcher = watch(dir, { persistent: false }, (_, name) => {
      if (!name || name.startsWith("mission.sqlite")) this.signal(id);
    });
    this.listeners.set(id, { watcher, at: 0, busy: false, dirty: false });
    watcher.on("error", () => this.detach(id));
  }
  private detach(id: string) {
    const entry = this.listeners.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      entry.watcher.close();
      this.listeners.delete(id);
    }
  }
  private remove(id: string) {
    this.db.prepare("DELETE FROM question_subscriptions WHERE id=?").run(id);
    this.detach(id);
  }
  private signal(id: string, at = Date.now()) {
    const entry = this.listeners.get(id);
    if (!entry || this.closed) return;
    if (entry.busy) {
      entry.dirty = true;
      return;
    }
    if (entry.timer && entry.at <= at) return;
    clearTimeout(entry.timer);
    entry.at = at;
    entry.timer = setTimeout(
      async () => {
        entry.timer = undefined;
        entry.busy = true;
        entry.dirty = false;
        let next: number | undefined;
        try {
          next = await this.deliver(id);
        } catch {
          next = Date.now() + 10_000;
        }
        entry.busy = false;
        if (entry.dirty || next !== undefined)
          this.signal(id, entry.dirty ? Date.now() : next);
      },
      Math.max(0, at - Date.now()),
    ).unref();
  }
  private async deliver(id: string): Promise<number | undefined> {
    const sub = this.get(id);
    if (!sub) {
      this.detach(id);
      return;
    }
    const now = Date.now();
    if (sub.expires <= now) {
      this.remove(id);
      return;
    }
    if (sub.ready > now) return Math.min(sub.ready, sub.expires);
    const store = this.open(sub.mission);
    try {
      const m = store.readState();
      if (!m.client || (m.approved && m.delegation?.revision === m.approved)) {
        this.remove(id);
        return;
      }
      if (!m.approved) return sub.expires;
      const observation = this.topic === workflowEvent;
      const workers=m.assignment?.role==="worker"?[m.assignment.id]:m.order?.assignments?.filter(a=>a.role==="worker").map(a=>a.id)??[];
      const row = observation ? store.db.prepare(`
        SELECT seq,at,kind,data FROM events WHERE seq>? AND json_extract(data,'$.revision')=?
        AND (kind IN ('handoff_saved','incomplete_handoff','worker_accepted','validation','workflow_error','workflow_result') OR (kind='mission_message' AND json_extract(data,'$.sender')='worker' AND json_extract(data,'$.request_reply')=0))
        ORDER BY seq LIMIT 1`).get(sub.cursor,m.approved) : workers.length ?
        store.db.prepare(`SELECT q.seq,q.at,q.kind,q.data FROM events q
        WHERE q.kind='mission_message' AND q.seq>? AND json_extract(q.data,'$.sender')='worker'
        AND json_extract(q.data,'$.request_reply')=1 AND json_extract(q.data,'$.revision')=?
        AND json_extract(q.data,'$.assignment') IN (SELECT value FROM json_each(?)) AND NOT EXISTS (
          SELECT 1 FROM events r WHERE r.seq>q.seq AND r.kind='mission_message'
          AND json_extract(r.data,'$.reply_to')=json_extract(q.data,'$.id'))
        ORDER BY q.seq LIMIT 1`).get(sub.cursor,m.approved,JSON.stringify(workers)) : undefined;
      if (!row) {
        if(m.stage==="complete") { this.remove(id); return; }
        return sub.expires;
      }
      const seq=Number(row.seq), event=JSON.parse(String(row.data)),claim=randomUUID();
      const eventId=observation ? replyKey(m.id+":"+seq) : event.id;
      const exhausted = sub.pending === seq && sub.attempts >= 8;
      const attempts = sub.pending === seq ? Math.min(sub.attempts + 1, 8) : 1;
      const acquired = this.db
        .prepare(
          `UPDATE question_subscriptions SET pending=?,attempts=?,ready=?,claim=?
        WHERE id=? AND cursor=? AND ready<=? AND expires>? AND secret=?`,
        )
        .run(
          seq,
          attempts,
          now + 30_000,
          claim,
          id,
          sub.cursor,
          now,
          now,
          sub.secret,
        );
      if (!acquired.changes) return Date.now() + 100;
      const data = observation ? {
        mission_id:m.id,revision:m.approved,sequence:seq,observation:String(row.kind),candidate:event.candidate??null
      } : {
        mission_id:m.id,revision:m.approved,assignment_id:event.assignment,worker_session:event.session,
        message_id:event.id,reply_request_id:replyKey(event.id),question:event.text
      };
      let status = 0;
      if (!exhausted) {
        const keys = [sub.secret];
        if (sub.previous && sub.rotated + 300_000 > now)
          keys.push(sub.previous);
        try {
          status = (
            await signedPost(
              this.post,
              callbackUrl(sub.url),
              id,
              keys,
              eventId,
              {
                eventId,
                name: this.topic,
                timestamp: row.at,
                data,
                cursor: null,
              },
            )
          ).status;
        } catch {
          /* A transport failure is retryable with the same event ID. */
        }
      }
      if (this.closed || this.get(id)?.claim !== claim) return;
      const accepted = status >= 200 && status < 300;
      const transient =
        status === 0 ||
        status === 408 ||
        status === 425 ||
        status === 429 ||
        status >= 500;
      store.event(observation ? "observation_delivery" : "question_delivery", {
        message: eventId, sequence:seq,
        assignment: event.assignment??event.attempt??null,
        revision: m.approved,
        attempt: attempts,
        status,
        accepted,
        ...(exhausted ? { reason: "receipt_unknown_after_restart" } : {}),
      });
      if (status === 410) {
        this.remove(id);
        return;
      }
      if (transient && attempts < 8) {
        const retry = Date.now() + 1000 * 2 ** (attempts - 1);
        this.db
          .prepare(
            "UPDATE question_subscriptions SET ready=?,claim=NULL WHERE id=? AND claim=?",
          )
          .run(retry, id, claim);
        return retry;
      }
      this.db
        .prepare(
          "UPDATE question_subscriptions SET cursor=?,ready=0,claim=NULL WHERE id=? AND claim=?",
        )
        .run(seq, id, claim);
      return Date.now();
    } finally {
      store.close();
    }
  }
  close() {
    this.closed = true;
    for (const id of this.listeners.keys()) this.detach(id);
  }
}
