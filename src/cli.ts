import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Store } from "./store.ts";
import { control, initialize, step } from "./mission.ts";
import { controlView } from "./control.ts";
import { listMissions, openMission, registerMission } from "./registry.ts";
import { exportReview, missionReview } from "./review.ts";
import type { MissionState } from "./types.ts";

const usage =
  "mission plan DIR LOCAL_REPO BRIEF.md PROJECT.json | list | watch ID [--after SEQ] [--once] | review ID [--assertion ID | --export DIR] | status/control/events ID | answer ID TEXT | approve/decline ID REVISION | step ID [VERSION] | run/pause/resume ID | revalidate ID REASON | resolve ID FINDING retry/dismiss/follow_up REASON | revise ID BRIEF.md | model ID ROLE MODEL [EFFORT]. A directory can also identify a mission.";
function stateLine(m: MissionState) {
  return {
    id: m.id,
    stage: m.stage,
    milestone: m.milestones[m.milestone]?.title ?? null,
    head: m.head,
    version: m.version,
    paused: m.paused,
    blocked: m.blocked,
  };
}
function print(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}
async function watch(store: Store, args: string[]) {
  let cursor = 0,
    once = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--once") once = true;
    else if (
      args[i] === "--after" &&
      /^\d+$/.test(args[i + 1]) &&
      Number.isSafeInteger(Number(args[i + 1]))
    )
      cursor = Number(args[++i]);
    else throw new Error(usage);
  }
  for (;;) {
    const m = store.readState();
    for (const e of store.events(cursor)) {
      console.log(JSON.stringify(e));
      cursor = e.seq;
    }
    if (once || m.stage === "complete") return;
    await delay(300);
  }
}
async function main() {
  const [action, path, ...args] = process.argv.slice(2);
  if (action === "list" && !path) return print(listMissions());
  if (!path || !action || (action === "plan" && args.length !== 3))
    throw new Error(usage);
  const store =
    action === "plan"
      ? initialize(
          resolve(path),
          resolve(args[0]),
          resolve(args[1]),
          resolve(args[2]),
        )
      : openMission(path);
  try {
    if (action === "watch") return await watch(store, args);
    if (action === "status") return print(store.readState());
    if (action === "events") return print(store.events());
    if (action === "control")
      return console.log(controlView(store.readState(), store.events()));
    let m = store.read();
    if (action === "review") {
      if (
        args.length &&
        (args.length !== 2 || !["--assertion", "--export"].includes(args[0]))
      )
        throw new Error(usage);
      return print(
        args[0] === "--export"
          ? exportReview(store, args[1])
          : missionReview(store, args[1]),
      );
    }
    if (action === "plan") {
      registerMission(store);
      m = await step(store);
    } else if (action === "step") {
      if (args[0] && !/^\d+$/.test(args[0]))
        throw new Error("Expected a numeric dispatch version");
      m = await step(
        store,
        args[0] === undefined ? undefined : Number(args[0]),
      );
    } else if (action === "run") {
      for (;;) {
        console.log(JSON.stringify({ checkpoint: stateLine(m) }));
        if (
          m.stage === "complete" ||
          m.stage === "approval" ||
          m.blocked ||
          m.paused
        )
          break;
        m = await step(store, m.version);
      }
    } else m = await control(store, action, args);
    print(m);
    if (m.blocked && ["run", "step", "plan"].includes(action))
      process.exitCode = 2;
  } finally {
    store.close();
  }
}
try {
  await main();
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
}
