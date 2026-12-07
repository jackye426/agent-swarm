import { resolve } from "node:path";
import { Store } from "./store.ts";
import { control, initialize, step } from "./mission.ts";
import { controlView } from "./control.ts";
import type { Mission } from "./types.ts";

const [action, path, ...args] = process.argv.slice(2);
const usage =
  "mission plan DIR LOCAL_REPO BRIEF.md PROJECT.json | status/control/events DIR | answer DIR TEXT | approve/decline DIR REVISION | step DIR [VERSION] | run/pause/resume DIR | revalidate DIR REASON | revise DIR BRIEF.md | model DIR ROLE MODEL [EFFORT]";
function stateLine(m: Mission) {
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
let store: Store | undefined;
try {
  if (!path || !action) throw new Error(usage);
  const dir = resolve(path);
  if (action === "plan" && args.length !== 3) throw new Error(usage);
  store =
    action === "plan"
      ? initialize(
          dir,
          ...(args.map((a) => resolve(a)) as [string, string, string]),
        )
      : new Store(dir);
  let m = store.read();
  if (action === "plan") m = await step(store);
  else if (action === "step") {
    if (args[0] && !/^\d+$/.test(args[0]))
      throw new Error("Expected a numeric dispatch version");
    m = await step(store, args[0] === undefined ? undefined : Number(args[0]));
  } else if (action === "run") {
    do {
      console.log(JSON.stringify({ checkpoint: stateLine(m) }));
      if (
        m.stage === "complete" ||
        m.stage === "approval" ||
        m.blocked ||
        m.paused
      )
        break;
      m = await step(store, m.version);
    } while (true);
  } else if (action === "events")
    console.log(JSON.stringify(store.events(), null, 2));
  else if (action === "control") console.log(controlView(m, store.events()));
  else if (action !== "status") m = await control(store, action, args);
  if (!["events", "control"].includes(action))
    console.log(JSON.stringify(m, null, 2));
  if (m.blocked && ["run", "step", "plan"].includes(action))
    process.exitCode = 2;
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
} finally {
  store?.close();
}
