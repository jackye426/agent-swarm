# TaskGraph guidance

Read [the rewrite plan](plans/taskgraph-factory-clean-rewrite.md) before changing the mission lifecycle. Reuse the existing orchestrator, worker and validator roles and the SQLite store.

Use [the scrutiny skill](skills/scrutiny/SKILL.md) for independent review. Record templates live in [templates](templates). The runner keeps each mission's contract, attempt handoffs, verification reports and decision log under its run directory. Keep routine run output out of Git.

Workflow status, assertion verdicts and commit IDs belong in structured state. The runner checks record identity and evidence before review or advancement. Run `npm run typecheck` and `npm test` for lifecycle changes.
