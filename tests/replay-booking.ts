import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkout, git } from "../src/git.ts";
import { browserProbe, isolated, type BrowserAction } from "../src/sandbox.ts";
import { contractSchema, projectSchema, type Mission } from "../src/types.ts";

const proof = resolve(
  process.argv[2] ??
    join(import.meta.dirname, "../examples/booking/verified-run"),
);
const mission: Mission = JSON.parse(
  readFileSync(join(proof, "review.json"), "utf8"),
);
const project = projectSchema.parse(mission.project);
const { assertions } = contractSchema.parse(mission.contract);
const directory = mkdtempSync(join(tmpdir(), "booking-replay-"));
try {
  assert.equal(mission.stage, "complete");
  assert.equal(mission.revision, mission.approved);
  git(
    directory,
    "clone",
    "--bare",
    "--",
    join(proof, "booking.bundle"),
    "repo.git",
  );
  assert.equal(
    git(
      join(directory, "repo.git"),
      "rev-parse",
      "refs/heads/" + mission.branch,
    ),
    mission.head,
  );
  const reports = mission.reports.filter((r) => r.role === "browser");
  assert.ok(
    reports.some((r) =>
      r.results.some((x) => x.id === "CONFIRM" && x.verdict === "fail"),
    ),
  );
  assert.ok(
    reports.some(
      (r) =>
        r.candidate === mission.head &&
        r.results.length === 2 &&
        r.results.every((x) => x.verdict === "pass"),
    ),
  );
  for (const report of reports) {
    assert.match(report.candidate, /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
    assert.equal(report.revision, mission.revision);
    const work = checkout(directory, report.candidate);
    const check = isolated(work, project.check);
    assert.equal(check.exitCode, 0, check.output);
    for (const result of report.results) {
      const requirement = assertions.find((a) => a.id === result.id);
      assert.ok(requirement && "visibleText" in requirement);
      const { steps }: { steps: BrowserAction[] } = JSON.parse(result.observed);
      assert.ok(Array.isArray(steps) && steps.length);
      const seen = browserProbe(
        work,
        project.start,
        steps,
        requirement.visibleText,
        requirement.afterReload,
      );
      assert.equal(seen.error, null);
      const verdict = seen.visible ? "pass" : "fail";
      assert.equal(verdict, result.verdict, report.candidate + " " + result.id);
      console.log(report.candidate.slice(0, 10), result.id, verdict);
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
