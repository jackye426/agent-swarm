import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkout, git } from "../src/git.ts";
import { browserProbe, isolated, type BrowserAction } from "../src/sandbox.ts";
import {
  contractSchema,
  projectSchema,
  type Mission,
  type Report,
} from "../src/types.ts";
import type { missionReview } from "../src/review.ts";

const proof = resolve(
  process.argv[2] ??
    join(import.meta.dirname, "../examples/booking/verified-run"),
);
function recording() {
  const saved: Mission | ReturnType<typeof missionReview> = JSON.parse(
    readFileSync(join(proof, "review.json"), "utf8"),
  );
  if ("contract" in saved) return { ...saved, bundle: "booking.bundle" };
  const proposal = saved.proposals.find((p) => p.revision === saved.approved);
  assert.ok(proposal?.approvals.length);
  const reports = new Map<string, Report>();
  for (const trace of saved.traces.filter(
    (t) => t.revision === saved.approved,
  )) {
    for (const v of trace.validation.filter((v) => v.role === "browser")) {
      const report = reports.get(v.session) ?? {
        role: v.role,
        session: v.session,
        revision: trace.revision,
        candidate: v.candidate,
        milestone: v.milestone,
        results: [],
      };
      report.results.push({
        id: v.id,
        observed: v.observed,
        verdict: v.verdict,
        evidence: v.evidence,
      });
      reports.set(v.session, report);
    }
  }
  return {
    ...saved,
    ...proposal,
    reports: [...reports.values()],
    bundle: "mission.bundle",
  };
}
const mission = recording();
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
    join(proof, mission.bundle),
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
