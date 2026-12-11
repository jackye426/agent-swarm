import { z } from "zod";
import type { Assignment, DispatchRole, MissionState } from "./types.ts";
import type { Store } from "./store.ts";

// The sender comes from the runner or the authenticated orchestrator endpoint.
export const messageBody = z.object({
  text: z.string().trim().min(1).max(12000),
  reply_to: z.uuid().nullable(),
  request_reply: z.boolean(),
});
export type MessageBody = z.infer<typeof messageBody>;
export type Sender = "worker" | "orchestrator";
type Entry = MessageBody & {
  id: string;
  revision: string;
  assignment: string | null;
  feature: string | null;
  sender: Sender;
  worker_role?: DispatchRole;
  session: string;
  seq: number;
  at: string;
};
type MessageRow = { seq: number | bigint; at: string; data: string };
function decode(row: MessageRow): Entry {
  return { ...JSON.parse(row.data), seq: Number(row.seq), at: row.at };
}
export function missionMessages(
  store: Store,
  revision: string,
  after = 0,
  limit = -1,
) {
  const rows = store.db
    .prepare(
      `SELECT seq,at,data FROM events WHERE kind='mission_message'
    AND json_extract(data,'$.revision')=? AND seq>? ORDER BY seq LIMIT ?`,
    )
    .all(revision, after, limit);
  return rows.map((row) => decode(row as MessageRow));
}
export function openQuestions(messages: Entry[]) {
  const answered = new Set(messages.map((m) => m.reply_to));
  return messages.filter((m) => m.request_reply && !answered.has(m.id));
}
// The CLI check is an executable. All model-backed assignment roles share one mailbox.
export function messagingAssignments(m: MissionState): Assignment[] {
  return (m.order?.assignments ?? (m.assignment ? [m.assignment] : [])).filter(
    (a) => a.role !== "cli",
  );
}
export function activeWorker(store: Store, id?: string | null) {
  const m = store.read();
  const assigned = messagingAssignments(m);
  if (m.order?.assignments?.length || m.assignment)
    return id
      ? assigned.find((a) => a.id === id)
      : assigned.length === 1
        ? assigned[0]
        : undefined;
  if (m.stage !== "worker") return;
  if (m.client) return;
  const row = store.db
    .prepare(
      `SELECT kind,data FROM events WHERE kind IN
    ('dispatch_started','dispatch_finished','dispatch_interrupted') ORDER BY seq DESC LIMIT 1`,
    )
    .get();
  if (row?.kind !== "dispatch_started") return;
  const d = JSON.parse(String(row.data));
  if (
    d.stage === "worker" &&
    (!id || id === d.id) &&
    d.revision === m.approved &&
    d.candidate === m.head
  )
    return {
      id: String(d.id),
      feature: String(d.feature),
      role: "worker" as const,
    };
}
export function postMessage(
  store: Store,
  revision: string,
  assignment: string | null,
  sender: Sender,
  session: string,
  id: string,
  input: MessageBody,
  reviewThrough?: number,
) {
  const body = messageBody.parse(input);
  let result!: Entry;
  store.transaction(() => {
    if (body.reply_to) {
      const parent = store.db
        .prepare(
          `SELECT data FROM events WHERE kind='mission_message'
        AND json_extract(data,'$.id')=?`,
        )
        .get(body.reply_to);
      const p: Entry | undefined = parent && JSON.parse(String(parent.data));
      assignment ??= p?.assignment ?? null;
      if (
        !p ||
        p.revision !== revision ||
        p.sender === sender ||
        (p.assignment !== null && p.assignment !== assignment)
      )
        throw new Error(
          "Reply to a message from the other participant in this conversation",
        );
    }
    const found = store.db
      .prepare(
        `SELECT seq,at,data FROM events WHERE kind='mission_message'
      AND json_extract(data,'$.id')=?`,
      )
      .get(id);
    if (found) {
      result = decode(found as MessageRow);
      if (
        result.revision !== revision ||
        result.sender !== sender ||
        result.session !== session ||
        result.assignment !== assignment ||
        result.text !== body.text ||
        result.reply_to !== body.reply_to ||
        result.request_reply !== body.request_reply
      )
        throw new Error("This message ID was used for a different message");
      return;
    }
    const m = store.read();
    if (
      !revision ||
      revision !== m.approved ||
      revision !== m.revision ||
      m.stage === "complete"
    )
      throw new Error(
        "Messaging requires the current approved mission revision",
      );
    const worker = activeWorker(store, assignment);
    if (
      (assignment !== null && worker?.id !== assignment) ||
      (sender === "worker" && !assignment)
    )
      throw new Error("This worker assignment is no longer active");
    if (assignment) {
      // Race the final handoff under the same SQLite write lock. A subsequent
      // dispatch_started for this assignment reopens delivery after a crash.
      const last = store.db
        .prepare(
          `SELECT kind FROM events WHERE
        (kind='worker_conversation_closed' AND json_extract(data,'$.assignment')=?) OR
        (kind='dispatch_started' AND json_extract(data,'$.id')=?) ORDER BY seq DESC LIMIT 1`,
        )
        .get(assignment, assignment);
      if (last?.kind === "worker_conversation_closed")
        throw new Error(
          "The worker has finished its conversation for this dispatch",
        );
    }
    const data = {
      ...body,
      id,
      revision,
      assignment,
      feature: assignment ? (worker?.feature ?? null) : null,
      sender,
      worker_role: assignment ? worker?.role : undefined,
      session,
    };
    store.event("mission_message", data);
    const row = store.db
      .prepare("SELECT seq,at,data FROM events WHERE seq=last_insert_rowid()")
      .get()!;
    result = decode(row as MessageRow);
    if (reviewThrough !== undefined)
      store.event("conversation_reviewed", {
        assignment,
        through: reviewThrough,
      });
  });
  return result;
}
