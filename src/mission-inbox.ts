import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { Store } from "./store.ts";
import {
  messagingAssignments,
  missionMessages,
  openQuestions,
  postMessage,
  messageBody,
} from "./mission-messages.ts";
import { mainOrchestrator } from "./main-orchestrator.ts";
import { workflowView } from "./workflow.ts";
import { gitRaw } from "./git.ts";
import { repositoryInventory } from "./mission.ts";
import type { Assignment, Mission } from "./types.ts";

function pending(store: Store, m: Mission, a: Assignment) {
  const row = store.db
    .prepare(
      "SELECT max(seq) AS seq FROM events WHERE (kind='dispatch_started' AND json_extract(data,'$.id')=?) OR (kind='mission_message' AND json_extract(data,'$.assignment')=? AND json_extract(data,'$.sender')='worker')",
    )
    .get(a.id, a.id);
  const through = Number(row?.seq ?? 0);
  const ack = store.db
    .prepare(
      "SELECT max(json_extract(data,'$.through')) AS seq FROM events WHERE kind='conversation_reviewed' AND json_extract(data,'$.assignment')=?",
    )
    .get(a.id);
  const closed = store.db
    .prepare(
      "SELECT kind FROM events WHERE (kind='worker_conversation_closed' AND json_extract(data,'$.assignment')=?) OR (kind='dispatch_started' AND json_extract(data,'$.id')=?) ORDER BY seq DESC LIMIT 1",
    )
    .get(a.id, a.id);
  return closed?.kind !== "worker_conversation_closed" &&
    through > Number(ack?.seq ?? 0)
    ? through
    : 0;
}
export function wakeMain(store: Store, m: Mission) {
  if (m.client && m.delegation?.revision !== m.revision) return;
  const child = spawn(process.execPath, [import.meta.filename, store.dir], {
    stdio: "ignore",
    detached: true,
  });
  child.on("error", (e) =>
    console.error("Could not wake mission orchestrator", e.message),
  );
  child.unref();
}

async function deliver(
  store: Store,
  m: Mission,
  a: Assignment,
  through: number,
) {
  const main = mainOrchestrator(store, m),
    history = missionMessages(store, m.revision).filter(
      (x) => !x.assignment || x.assignment === a.id,
    );
  const waiting = openQuestions(history).filter((x) => x.sender === "worker");
  main.messages[0].content +=
    " This is a conversation turn with the assigned agent. Address its latest message using the mission record, then resume other mission work on a workflow turn. Your response to a direct question is delivered to the sender and linked to the original message.";
  const view = workflowView(store, m);
  const feature = [
    ...m.milestones[m.milestone].features,
    ...m.corrections,
  ].find((f) => f.id === a.feature);
  let prompt = JSON.stringify({
    ...view,
    feature,
    assignment: a,
    conversation: history,
    replyRequired: waiting.map((x) => x.id),
    instruction: waiting.length
      ? "Reply directly to the following open questions. If the requested information is already in the assignment or history, send it now. " +
        JSON.stringify(waiting.map((q) => ({ id: q.id, text: q.text })))
      : "An active assignment or message woke you. You may initiate a message or ask the assigned agent a question. Choose continue if there is nothing to send.",
  });
  const currentQuestion = waiting[0];
  const lookup = (query: { path: string; needle: string }) => {
    const repo = join(store.dir, "repo.git");
    const allowed = repositoryInventory(repo, m, true);
    const source = allowed.includes(query.path)
      ? gitRaw(repo, "show", a.candidate + ":" + query.path)
      : "";
    const offset = source.indexOf(query.needle);
    const excerpt =
      source && offset >= 0
        ? source.slice(Math.max(0, offset - 1000), offset + 4000)
        : null;
    store.event("conversation_inspection", {
      assignment: a.id,
      revision: m.revision,
      session: main.id,
      candidate: a.candidate,
      ...query,
      excerpt,
    });
    return { path: query.path, excerpt };
  };
  if (currentQuestion) {
    main.inspectRepository = lookup;
    main.messages.push({ role: "user", content: prompt });
    prompt =
      "From the assigned " +
      a.role +
      ":\n" +
      currentQuestion.text +
      "\n\nWrite your reply to this message.";
  }
  const send = messageBody.extend({ action: z.literal("send") });
  const inspect = z.object({
    action: z.literal("inspect"),
    path: z.string(),
    needle: z.string(),
  });
  const schema = z.object({
    next: z.discriminatedUnion("action", [
      send,
      inspect,
      z.object({ action: z.literal("continue") }),
    ]),
  });
  for (;;) {
    const next = currentQuestion
      ? {
          action: "send" as const,
          reply_to: currentQuestion.id,
          ...(await main.ask(
            prompt,
            z.object({
              text: z.string().trim().min(1).max(12000),
              request_reply: z.boolean(),
            }),
          )),
        }
      : (await main.ask(prompt, schema)).next;
    store.event("conversation_decision", {
      revision: m.revision,
      assignment: a.id,
      session: main.id,
      through,
      next,
    });
    const current = store.read();
    if (
      !messagingAssignments(current).some((worker) => worker.id === a.id) ||
      pending(store, current, a) !== through
    )
      return;
    if (next.action === "inspect") {
      prompt = JSON.stringify({
        ...lookup(next),
        replyRequired: waiting.map((q) => q.id),
      });
      continue;
    }
    if (next.action === "send") {
      const parent =
        next.reply_to ?? (waiting.length === 1 ? waiting[0].id : null);
      if (
        parent &&
        !history.some((x) => x.id === parent && x.sender === "worker")
      ) {
        prompt =
          "Choose the actual worker message ID to reply: " +
          JSON.stringify(history);
        continue;
      }
      postMessage(
        store,
        m.revision,
        a.id,
        "orchestrator",
        main.id,
        randomUUID(),
        { ...next, reply_to: parent },
        waiting.some((q) => q.id !== parent) ? undefined : through,
      );
    } else
      store.event("conversation_reviewed", {
        assignment: a.id,
        through,
        session: main.id,
      });
    return;
  }
}
async function drain(store: Store) {
  for (;;) {
    const lock = new DatabaseSync(join(store.dir, "inbox.sqlite"));
    try {
      try {
        lock.exec("BEGIN IMMEDIATE");
      } catch (e) {
        if ((e as { errcode?: number }).errcode === 5) return;
        throw e;
      }
      let m = store.read();
      for (const a of messagingAssignments(m)) {
        const through = pending(store, m, a);
        if (through) {
          try {
            await deliver(store, m, a, through);
          } catch (error) {
            if (pending(store, store.read(), a))
              store.event("inbox_error", {
                assignment: a.id,
                through,
                reason: String(error),
              });
            return;
          }
        }
        m = store.read();
      }
    } finally {
      lock.close();
    }
    const state = store.read();
    if (!messagingAssignments(state).some((a) => pending(store, state, a)))
      return;
  }
}
if (import.meta.main) {
  const store = new Store(process.argv[2]);
  try {
    await drain(store);
  } finally {
    store.close();
  }
}
