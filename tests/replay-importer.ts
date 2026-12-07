import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cliProbe } from "../src/cli-validation.ts";
import { checkout, git, safePath } from "../src/git.ts";
import type { missionReview } from "../src/review.ts";
import { projectSchema } from "../src/types.ts";

const proof = resolve(
  process.argv[2] ??
    join(import.meta.dirname, "../examples/importer/unattended-run"),
);
const review: ReturnType<typeof missionReview> = JSON.parse(
  readFileSync(join(proof, "review.json"), "utf8"),
);
const directory = mkdtempSync(join(tmpdir(), "importer-replay-"));
try {
  assert.equal(review.stage, "complete");
  git(
    directory,
    "clone",
    "--bare",
    "--",
    join(proof, "mission.bundle"),
    "repo.git",
  );
  assert.equal(
    git(
      join(directory, "repo.git"),
      "rev-parse",
      "refs/heads/" + review.branch,
    ),
    review.head,
  );
  const proposal = review.proposals.find((p) => p.revision === review.approved);
  assert.ok(proposal?.approvals.length);
  const project = projectSchema.parse(proposal.project);
  let cases = 0;
  for (const trace of review.traces.filter(
    (t) => t.revision === review.approved,
  )) {
    const test = project.cliCases?.[trace.assertion.evidenceCase ?? ""];
    assert.ok(test);
    for (const r of trace.validation.filter((r) => r.role === "cli")) {
      assert.ok(
        r.evidence && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(r.candidate),
      );
      const saved = JSON.parse(
        readFileSync(safePath(proof, r.evidence), "utf8"),
      );
      assert.equal(saved.candidate, r.candidate);
      assert.equal(saved.revision, trace.revision);
      assert.equal(saved.session, r.session);
      assert.equal(saved.assertion, trace.assertion.id);
      assert.deepEqual(saved.expected, test);
      const observed = cliProbe(
        checkout(directory, r.candidate),
        project.start,
        test,
      );
      assert.deepEqual(observed.actual, saved.actual);
      assert.equal(observed.pass ? "pass" : "fail", r.verdict);
      console.log(r.candidate.slice(0, 10), trace.assertion.id, r.verdict);
      cases++;
    }
  }
  assert.ok(cases > 0, "missing CLI witnesses");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
