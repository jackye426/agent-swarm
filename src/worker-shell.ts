import {
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { isolated } from "./sandbox.ts";
import { safePath } from "./git.ts";
import type { Store } from "./store.ts";
import type { Mission, Feature } from "./types.ts";

export const bashInput = z.object({ command: z.string().min(1) });
const files = z.array(
  z.object({ path: z.string(), content: z.string().nullable() }),
);
export class WorkerShell {
  constructor(
    readonlyStore: Store,
    mission: Mission,
    work: string,
    feature: Feature,
    attempt: string,
    session: string,
  ) {
    this.store = readonlyStore;
    this.work = work;
    this.attempt = attempt;
    this.session = session;
    this.allowed = [
      ...new Set([...feature.files, ...mission.project.testFiles]),
    ];
    this.head = mission.head;
    this.revision = mission.revision;
  }
  private store: Store;
  private work: string;
  private attempt: string;
  private session: string;
  private allowed: string[];
  private head: string;
  private revision: string;
  private apply(changes: z.infer<typeof files>) {
    for (const f of changes) {
      if (!this.allowed.includes(f.path))
        throw Error("Shell edit outside assignment: " + f.path);
      safePath(this.work, f.path);
    }
    for (const f of changes) {
      const dest = safePath(this.work, f.path);
      if (f.content === null) {
        if (existsSync(dest)) unlinkSync(dest);
      } else {
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, Buffer.from(f.content, "base64"));
      }
    }
  }
  restore() {
    const saved = this.store.db
      .prepare(
        "SELECT data FROM events WHERE kind='worker_bash' AND json_extract(data,'$.attempt')=? AND json_extract(data,'$.head')=? AND json_extract(data,'$.revision')=? ORDER BY seq",
      )
      .all(this.attempt, this.head, this.revision);
    for (const row of saved)
      this.apply(files.parse(JSON.parse(String(row.data)).changes));
  }
  private snapshot?: string;
  private packBase() {
    const git = (args: string[], input?: string) =>
      execFileSync("git", ["-C", this.work, ...args], {
        input,
        maxBuffer: 128 * 1024 * 1024,
      });
    const tree = git(["rev-parse", this.head + "^{tree}"])
      .toString()
      .trim();
    const entries = git([
      "ls-tree",
      "-rt",
      "--format=%(objecttype) %(objectname)",
      this.head,
    ])
      .toString()
      .trim()
      .split("\n");
    const objects = [
      this.head,
      tree,
      ...entries
        .filter((entry) => entry && !entry.startsWith("commit "))
        .map((entry) => entry.split(" ")[1]),
    ];
    return git(
      ["pack-objects", "--stdout"],
      [...new Set(objects)].join("\n") + "\n",
    ).toString("base64");
  }
  run(command: string) {
    this.snapshot ??= this.packBase();
    const driver = readFileSync(
      new URL("./worker-bash.cjs", import.meta.url),
      "utf8",
    );
    const result = isolated(this.work, ["node", "-e", driver], {
      shell: true,
      cli: true,
      input: JSON.stringify({
        command,
        allowed: this.allowed,
        head: this.head,
        snapshot: this.snapshot,
      }),
    });
    if (result.exitCode)
      throw Error("Shell sandbox failed: " + result.output.slice(-900));
    const r = z
      .object({
        exitCode: z.number().int(),
        output: z.string(),
        changes: files,
      })
      .parse(JSON.parse(result.output));
    for (const f of r.changes) {
      if (!this.allowed.includes(f.path))
        throw Error("Unapproved shell result");
      safePath(this.work, f.path);
    }
    this.store.event("worker_bash", {
      attempt: this.attempt,
      session: this.session,
      head: this.head,
      revision: this.revision,
      command,
      ...r,
    });
    this.apply(r.changes);
    return {
      exitCode: r.exitCode,
      output: r.output,
      changed: r.changes.map((f) => f.path),
    };
  }
}
