import { mkdtempSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { git, gitRaw, readText, safePath, writeText } from "./git.ts";
import type { Store } from "./store.ts";
import type { Feature, Handoff, Mission } from "./types.ts";

export function restoreRetry(
  store: Store,
  m: Mission,
  work: string,
  feature: Feature,
) {
  const source = store
    .events()
    .findLast(
      ({ kind, data }) =>
        kind === "incomplete_handoff" &&
        data.mission === m.id &&
        data.revision === m.revision &&
        data.base === m.head &&
        data.milestone === m.milestone &&
        data.feature.id === feature.id,
    )?.data as Handoff | undefined;
  if (
    !source?.patchEvidence ||
    !m.findings?.some(
      (f) =>
        f.kind === "unfinished" &&
        f.revision === m.revision &&
        f.feature === feature.id &&
        f.decisions.at(-1)?.action === "retry" &&
        f.origins.some((o) => o.session === source.session),
    )
  )
    return;
  if (
    !/^[a-zA-Z0-9-]+$/.test(source.session) ||
    source.patchEvidence !== "evidence/" + source.session + "/attempt.patch"
  )
    throw new Error("Invalid retry evidence path");
  const patch = safePath(store.dir, source.patchEvidence);
  // Worker edits can only create or modify regular text files.
  if (
    /^(?:old mode |new mode |deleted file mode |rename |copy |GIT binary patch|new file mode (?!100644$))/m.test(
      readFileSync(patch, "utf8"),
    )
  )
    throw new Error("Unsupported retry patch metadata");
  const allowed = new Set([
    ...feature.files,
    ...source.tests.filter((p) => m.project.testFiles.includes(p)),
  ]);
  const paths = gitRaw(work, "apply", "--numstat", "-z", patch)
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const [, path] = /^\d+\t\d+\t(.+)$/.exec(row) ?? [];
      if (!path || !allowed.has(path))
        throw new Error("Retry patch exceeds approved files");
      safePath(work, path);
      return path;
    });
  if (!paths.length) throw new Error("Empty retry patch");
  git(work, "apply", "--check", patch);
  git(work, "apply", patch);
  store.event("retry_restored", {
    feature: feature.id,
    base: m.head,
    revision: m.revision,
    source: source.attempt,
    paths,
  });
  return source;
}

// Replay the expanded suite against the accepted commit while the saved implementation stays intact.
export function checkRetryBase<T>(
  work: string,
  base: string,
  testFiles: string[],
  check: (dir: string) => T,
) {
  const dir = mkdtempSync(join(work, "..", "retry-baseline-"));
  try {
    git(work, "worktree", "add", "--quiet", "--detach", dir, base);
  } catch (error) {
    rmdirSync(dir);
    throw error;
  }
  try {
    for (const path of testFiles) {
      const content = readText(work, path, true);
      if (content) writeText(dir, path, content);
    }
    return check(dir);
  } finally {
    git(work, "worktree", "remove", "--force", dir);
  }
}
