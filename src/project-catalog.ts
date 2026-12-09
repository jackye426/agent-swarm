import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { z } from "zod";
import { gitRaw } from "./git.ts";

const run = promisify(execFile);
export const projectName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const githubRepository = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/)
  .max(140)
  .describe("GitHub owner/repository, for example acme/widget");
type Source = { repo: string; manifest?: string };

export class ProjectCatalog {
  readonly configured: Record<string, Source>;
  readonly owners: string[];
  readonly state: string;
  readonly db: DatabaseSync;
  constructor(
    configured: Record<string, Source>,
    owners: string[],
    state: string,
    db: DatabaseSync,
  ) {
    this.configured = configured;
    this.owners = owners;
    this.state = state;
    this.db = db;
    db.exec(
      "CREATE TABLE IF NOT EXISTS registered_projects(name TEXT PRIMARY KEY, repository TEXT NOT NULL, repo TEXT NOT NULL)",
    );
  }
  list() {
    const configured = Object.entries(this.configured).map(
      ([name, source]) => ({
        name,
        scope: source.manifest ? "configured" : "per_mission",
      }),
    );
    const added = this.db
      .prepare("SELECT name, repository FROM registered_projects ORDER BY name")
      .all()
      .filter((row) => !Object.hasOwn(this.configured, String(row.name)))
      .map((row) => ({
        name: String(row.name),
        repository: String(row.repository),
        scope: "per_mission",
      }));
    return { projects: [...configured, ...added], github_owners: this.owners };
  }
  source(name: string): Source {
    if (Object.hasOwn(this.configured, name)) return this.configured[name];
    const row = this.db
      .prepare("SELECT repo FROM registered_projects WHERE name=?")
      .get(name);
    if (!row)
      throw new Error(
        "Unknown registered project. Call list_projects or register_project.",
      );
    return { repo: String(row.repo) };
  }
  async register(name: string, repository: string) {
    projectName.parse(name);
    githubRepository.parse(repository);
    const [owner] = repository.split("/");
    if (
      !this.owners.some(
        (allowed) => allowed.toLowerCase() === owner.toLowerCase(),
      )
    )
      throw new Error(
        "This GitHub owner is outside the runner's configured githubOwners",
      );
    if (Object.hasOwn(this.configured, name))
      throw new Error("Project name is configured by the operator");
    const receipt = () => {
      const row = this.db
        .prepare("SELECT repository FROM registered_projects WHERE name=?")
        .get(name);
      if (!row) return;
      if (String(row.repository).toLowerCase() !== repository.toLowerCase())
        throw new Error(
          "Project name already belongs to a different repository",
        );
      return {
        project: name,
        repository: String(row.repository),
        scope: "per_mission",
      };
    };
    const previous = receipt();
    if (previous) return previous;
    const root = join(this.state, "registered-sources");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const repo = mkdtempSync(join(root, name + "-"));
    let retained = false;
    try {
      await run(
        "git",
        [
          "-c",
          "credential.helper=",
          "-c",
          "core.hooksPath=/dev/null",
          "clone",
          "--quiet",
          "--bare",
          "--depth=1",
          "--single-branch",
          "--",
          "https://github.com/" + repository + ".git",
          repo,
        ],
        {
          timeout: 120_000,
          env: {
            PATH: process.env.PATH,
            LANG: "C",
            GIT_TERMINAL_PROMPT: "0",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            HTTPS_PROXY: process.env.HTTPS_PROXY,
            https_proxy: process.env.https_proxy,
            SSL_CERT_FILE: process.env.SSL_CERT_FILE,
            GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO,
          },
        },
      );
      gitRaw(repo, "rev-parse", "--verify", "HEAD^{commit}");
      const insert = this.db
        .prepare("INSERT OR IGNORE INTO registered_projects VALUES(?,?,?)")
        .run(name, repository, repo);
      retained = Number(insert.changes) === 1;
      return receipt()!;
    } finally {
      if (!retained) rmSync(repo, { recursive: true, force: true });
    }
  }
}

// Discovery returns names at the pinned commit. The scoped view reads the approved files.
export function draftTree(
  repo: string,
  commit: string,
  directories: string[] = [],
) {
  const trees = directories.length ? directories : [""];
  return trees.flatMap((directory) => {
    if (
      directory &&
      !directory
        .split("/")
        .every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_. -]*$/.test(part))
    )
      throw new Error("Choose a repository directory from the draft inventory");
    const tree = directory ? commit + ":" + directory : commit;
    if (directory && gitRaw(repo, "cat-file", "-t", tree).trim() !== "tree")
      throw new Error(
        "Choose a directory for discovery. File contents become available after scope_mission.",
      );
    const entries = gitRaw(repo, "ls-tree", "-z", tree)
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.split("\t")[1])
      .filter((name) => name && !name.startsWith("."));
    return entries
      .slice(0, 128)
      .map((name) => (directory ? directory + "/" + name : name));
  });
}
