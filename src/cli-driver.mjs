import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const request = JSON.parse(readFileSync(0, "utf8"));
const cwd = mkdtempSync("/tmp/mission-cli-");
const start = request.start.map((arg, index) => {
  if (
    isAbsolute(arg) ||
    arg.startsWith("-") ||
    (index === 0 && !arg.includes("/"))
  )
    return arg;
  const source = join("/app", arg);
  return lstatSync(source, { throwIfNoEntry: false })?.isFile() ? source : arg;
});
const child = spawnSync(start[0], [...start.slice(1), ...request.args], {
  cwd,
  input: request.stdin,
  encoding: "utf8",
  timeout: 20_000,
  maxBuffer: 64 * 1024,
  killSignal: "SIGKILL",
});
if (child.error || child.signal)
  throw new Error(child.error?.message || child.signal);
const records = request.paths.map((path) => {
  let file = cwd;
  try {
    for (const part of path.split("/")) {
      if (!part || part.startsWith("."))
        throw new Error("invalid witness path");
      file = join(file, part);
      if (lstatSync(file).isSymbolicLink())
        throw new Error("witness is a symlink");
    }
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024)
      throw new Error("expected a JSON file of at most 64 KiB");
    return { path, value: JSON.parse(readFileSync(file, "utf8")) };
  } catch (e) {
    return { path, error: e.code === "ENOENT" ? "file missing" : e.message };
  }
});
console.log(
  JSON.stringify({
    exitCode: child.status,
    stdout: child.stdout,
    stderr: child.stderr,
    records,
  }),
);
