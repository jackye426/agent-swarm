import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Agent } from "./agent.ts";
import { clientFinding } from "./findings.ts";
import { gitRaw, safePath } from "./git.ts";
import type { Store } from "./store.ts";
import type { Handoff, Mission } from "./types.ts";

export function remainingDelegatedCorrections(store: Store, m: Mission) {
  const decisions = store.db.prepare(`SELECT count(*) AS n FROM events WHERE kind='orchestrator_decision'
    AND json_extract(data,'$.revision')=? AND json_extract(data,'$.milestone')=?`)
    .get(m.revision, m.milestone)!;
  return m.project.maxCorrections - Number(decisions.n) -
    m.corrections.filter(f => f.milestoneIndex === m.milestone).length;
}

// Called under the native dispatch lease. Triage and the handoff row were saved together.
export async function decideHandoff(store: Store, m: Mission, inventory: string[]) {
  const row = store.db.prepare(`SELECT seq,data FROM events WHERE kind='incomplete_handoff'
    AND json_extract(data,'$.revision')=? AND json_extract(data,'$.base')=?
    AND json_extract(data,'$.milestone')=? ORDER BY seq DESC LIMIT 1`)
    .get(m.revision, m.head, m.milestone);
  if (!row || m.delegation?.revision !== m.revision)
    throw new Error("No delegated handoff for this revision and commit");
  const h: Handoff = JSON.parse(String(row.data));
  if (!h.attempt) throw new Error("Missing source assignment on handoff");
  const remaining = remainingDelegatedCorrections(store, m);
  if (remaining <= 0) throw new Error("Delegated milestone correction budget exhausted");
  const findings = (m.findings ?? []).filter(f =>
    f.revision === m.revision && f.kind !== "required" && !f.decisions.length);
  if (!findings.length) throw new Error("No open handoff findings");
  const agent = new Agent(store, m, "orchestrator",
    "Own the approved user outcome. Investigate the worker's partial handoff, group related findings into actionable work, and decide how to continue. Keep accepted checks, permissions and budgets intact.");
  const repo = join(store.dir, "repo.git");
  let patch: string | undefined;
  if (h.patchEvidence) {
    if (h.patchEvidence !== `evidence/${h.session}/attempt.patch` || !/^[\w-]+$/.test(h.session))
      throw new Error("Unexpected handoff patch reference");
    patch = readFileSync(safePath(store.dir, h.patchEvidence), "utf8");
  }
  const packet = {
    brief: m.brief, contract: m.contract, feature: h.feature, candidate: m.head,
    handoff: { completed: h.completed, remaining: h.remaining, issues: h.issues,
      commands: h.commands.map(c => ({ ...c, output: c.output.slice(-2300) })), tests: h.tests,
      patchEvidence: h.patchEvidence, patch: patch?.slice(0, 24000) },
    findings, priorDecision: m.delegation.decision,
    remainingCorrectionTurns: remaining, inventory,
  };
  const request = await agent.ask(
    "Select relevant source excerpts to inspect on the accepted commit. Use a literal needle to locate the relevant code in a large file. Empty needle reads the beginning.\n" +
      JSON.stringify(packet),
    z.object({ reads: z.array(z.object({ path: z.string(), needle: z.string().max(200) })).max(8) }),
  );
  const excerpts = request.reads.map(({ path, needle }) => {
    if (!inventory.includes(path)) return { path, error: "Outside the scoped inventory" };
    const content = gitRaw(repo, "show", m.head + ":" + path);
    const offset = content.indexOf(needle);
    if (offset < 0) return { path, needle, error: "Literal text not found" };
    const start = Math.max(0, offset - 1500);
    return { path, start, content: content.slice(start, start + 6000) };
  });
  store.event("orchestrator_inspection", { session: agent.id, attempt: h.attempt,
    candidate: m.head, reads: request.reads, results: excerpts.map(({content, ...ref}) => ref) });
  const choices = Object.fromEntries(findings.map(f => [f.id, z.object({
    action: f.kind === "unfinished" ? z.enum(["retry", "ask"]) : z.enum(["follow_up", "dismiss", "ask"]),
    reason: z.string().trim().min(1).max(2000),
  })]));
  const reply = await agent.ask(
    "Decide every open finding using the handoff and inspected code. Give the next worker one actionable assignment and a verification procedure. Use a retry for unfinished in-scope work. If evidence establishes an unavoidable blocker, record exactly what decision or access is needed. Do not assume a passing narrow test verifies a larger user outcome.\n" +
      JSON.stringify(excerpts), z.object({ instruction: z.string().trim().min(1).max(5000),
        verification: z.string().trim().min(1).max(3000), dispositions: z.object(choices) }),
  );
  for (const f of findings) {
    const d = reply.dispositions[f.id];
    clientFinding(m, f.id, d.action, d.reason, agent.id);
  }
  const decision = { id: `handoff-${row.seq}`, sourceEvent: Number(row.seq),
    attempt: h.attempt, session: agent.id, feature: h.feature.id, candidate: m.head,
    instruction: reply.instruction, verification: reply.verification, findings: findings.map(f => f.id) };
  m.delegation.decision = decision;
  store.persist(m, "orchestrator_decision", { ...decision, revision: m.revision,
    milestone: m.milestone, dispositions: reply.dispositions, nextStage: m.stage, blocked: m.blocked });
}
