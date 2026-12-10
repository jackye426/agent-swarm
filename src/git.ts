import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export function gitRaw(dir: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=TaskGraph",
      "-c",
      "user.email=missions@localhost",
      "-C",
      dir,
      ...args,
    ],
    {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        LANG: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
}
export function git(dir: string, ...args: string[]) {
  return gitRaw(dir, ...args).trimEnd();
}
export function makeRepo(dir: string, source: string, branch: string) {
  const repository = realpathSync(source);
  if (!lstatSync(repository).isDirectory())
    throw new Error("A local Git repository is required");
  const head = git(repository, "rev-parse", "HEAD^{commit}");
  git(dir, "clone", "--bare", "--no-local", "--", repository, "repo.git");
  const bare = join(dir, "repo.git");
  git(bare, "remote", "remove", "origin");
  git(
    bare,
    "update-ref",
    "refs/heads/" + branch,
    head,
    "0".repeat(head.length),
  );
  return head;
}
export function checkout(dir: string, sha: string, slot = "work") {
  if (!/^(?:work|assignment-[a-f0-9-]{36})$/.test(slot)) throw Error("Invalid checkout slot");
  const bare = join(dir, "repo.git"),
    work = join(dir, slot);
  if (existsSync(work)) git(bare, "worktree", "remove", "--force", work);
  git(bare, "worktree", "prune");
  git(bare, "worktree", "add", "--quiet", "--detach", work, sha);
  return work;
}
// An approved filename must resolve inside the checkout even when the candidate contains symlinks.
export function safePath(work: string, path: string) {
  const root = realpathSync(work);
  const target = resolve(root, path);
  const parts = relative(root, target).split(sep);
  if (
    parts.some((p) => !p || p.startsWith(".")) ||
    !target.startsWith(root + sep)
  )
    throw new Error("Invalid project path: " + path);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (
      info &&
      (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()))
    )
      throw new Error("Unsupported project path: " + path);
  }
  return target;
}
export const scopedFileLimit = 32_000;
export function readText(work: string, path: string, optional = false) {
  const file = safePath(work, path);
  if (optional && !existsSync(file)) return "";
  if (lstatSync(file).size > scopedFileLimit)
    throw new Error("Scoped file exceeds 32 KB: " + path);
  return readFileSync(file, "utf8");
}
export function writeText(work: string, path: string, content: string) {
  const file = safePath(work, path);
  const normalized = content.endsWith("\n") ? content : content + "\n";
  if (Buffer.byteLength(normalized) > scopedFileLimit)
    throw new Error("Edit exceeds 32 KB: " + path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, normalized);
}
