import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isolated } from "./sandbox.ts";
import {
  dueAssertions,
  type CliCase,
  type CommandResult,
  type Mission,
  type Report,
} from "./types.ts";
import type { Store } from "./store.ts";

type Observation = {
  exitCode: number;
  stdout: string;
  stderr: string;
  records: { path: string; value?: unknown; error?: string }[];
};
export function cliProbe(work: string, start: string[], test: CliCase) {
  const result = isolated(work, ["node", "/qa/cli-driver.mjs"], {
    cli: true,
    input: JSON.stringify({
      start,
      args: test.args,
      stdin: test.stdin,
      paths: test.records.map((r) => r.path),
    }),
  });
  if (result.exitCode)
    throw new Error(
      "CLI validation unavailable: " + result.output.slice(-1200),
    );
  const actual: Observation = JSON.parse(result.output);
  const pass =
    actual.exitCode === test.exitCode &&
    actual.stdout === test.stdout &&
    test.records.every(
      (r, index) =>
        !actual.records[index]?.error &&
        isDeepStrictEqual(actual.records[index]?.value, r.json),
    );
  return { actual, pass };
}
export function validateCli(store: Store, m: Mission, work: string): Report {
  const session = randomUUID();
  const dir = join(store.dir, "evidence", session);
  const checks: CommandResult[] = [];
  mkdirSync(dir, { recursive: true });
  const results = dueAssertions(m).map((a) => {
    const test = m.project.cliCases?.[a.evidenceCase ?? ""];
    if (!test)
      throw new Error("Missing approved CLI evidence case for " + a.id);
    const evidence = "evidence/" + session + "/" + a.id + ".json";
    let actual: Observation | { error: string };
    let verdict: "pass" | "fail" | "inconclusive";
    try {
      const run = cliProbe(work, m.project.start, test);
      checks.push({
        command: [...m.project.start, ...test.args],
        exitCode: run.actual.exitCode,
        output: run.actual.stdout + run.actual.stderr,
      });
      actual = run.actual;
      verdict = run.pass ? "pass" : "fail";
    } catch (e) {
      actual = { error: e instanceof Error ? e.message : String(e) };
      verdict = "inconclusive";
    }
    writeFileSync(
      join(store.dir, evidence),
      JSON.stringify(
        {
          assertion: a.id,
          revision: m.revision,
          candidate: m.head,
          session,
          command: [...m.project.start, ...test.args],
          expected: test,
          actual,
          verdict,
        },
        null,
        2,
      ) + "\n",
    );
    return { id: a.id, verdict, observed: JSON.stringify(actual), evidence };
  });
  return {
    role: "cli",
    checks,
    session,
    revision: m.revision,
    candidate: m.head,
    milestone: m.milestone,
    results,
  };
}
