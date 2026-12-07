# TaskGraph: clean Factory Missions rewrite

**Supersedes the earlier “add a mission layer” plan.** TaskGraph is not working today. Its historical run notes are useful for regression cases, not a foundation to build on. Replace the runtime in the same repo on a clean rewrite branch. Keep the current default branch and its history intact until the replacement passes. This is a plan only.

## What “copy Factory” means

Use Factory's public behavior as the spec. Its Missions source and internal prompts were not found in a public release, so this is a behavioral reproduction, not an import. The target is the full workflow, including the operator interaction, not just a script that reviews a diff:

**Describe the goal → clarify and write the validation contract → decompose into features and milestones → approve → run serial feature workers → independently validate each milestone → create corrective features → revalidate → inspect the finished result.**

Use the talk to understand why the constraints exist and the official docs to specify the actual sequence. Don't add Nicky's blind debate, model cross-confirmation or delete pass until we can run the Factory loop end to end.

## Replace, don't carry forward

- **Drop as runtime dependencies:** old Supabase queues and state, LangGraph cell graph, legacy task approval and verdict machinery, Telegram/GitHub intake, and deployment or auto-integration paths.
- **Keep as references only:** the old repo history and lessons, especially the run where fixing AC-3 broke AC-5 and the verifier missed the cumulative change. No old database, credentials or migration is required to start the rewrite.
- **New architecture:** a local CLI and Mission Control view; one durable mission store with readable artifacts; runner-controlled Git; one real coding-agent adapter and one browser-testing path for the first full run. Proposed implementation is TypeScript with a lightweight local transactional store; the exact storage engine is our choice, not a claim about Factory.

## Build sequence and parity gates

| Slice | What to build | What proves it works |
|---|---|---|
| 1. Plan and approve | Interactive scoping and research. Draft the outcome assertions before feature decomposition, group features into milestones, assign skills and map every assertion to a feature. Show the contract and run limits for human approval. | No write can start without an approved revision. A scope change returns for approval rather than weakening the contract. |
| 2. Mission runner and worker | Start each feature with a fresh worker session at the latest approved mission-branch commit. Sequence writes; allow parallel read-only research. Worker runs feature checks, returns a commit and a structured handoff. | Two dependent features use the intended Git base. A duplicate dispatch or restart cannot start a second writer or apply the same result twice. |
| 3. Two validators | At a milestone, fresh scrutiny and user-testing agents examine the same pinned candidate. Scrutiny runs the repo checks and reviews the cumulative diff. A separate validator boots the app with resettable fixtures and independently checks the actual user flow. Neither validator edits product code or shares the writer's session. | A worker's green claim cannot override a failed browser outcome. Missing, stale or inconclusive evidence blocks advancement. |
| 4. Fix loop | Turn reproducible findings into small fix features tied to failed assertion IDs. Give the new worker the current candidate, full relevant contract, and previously passing behavior to preserve. Rerun affected checks and earlier regression checks. | A fix that breaks earlier behavior is caught. Repeated or blocked runs stop with evidence and a decision for the operator; they don't quietly advance. |
| 5. Mission Control and recovery | Terminal view for the approved plan, feature and milestone progress, active role, last handoff, validation evidence, elapsed time and available usage data. Support pause, continue, guided input, restart recovery and a final review summary. | Kill and restart a run mid-milestone. It resumes from durable state or explains the blocker, with no duplicate commits. The final result stays on the mission branch for review. |

**Boundary between prompts and code:** Let agents propose the plan, findings, and fixes. Let the runner enforce role order, approval, the one-writer rule, Git revision binding, evidence gates, caps and stop conditions. Each handoff includes the mission and feature IDs, approved contract revision, base and candidate commits, completed and remaining work, commands/results, and unresolved decisions. Validators only certify evidence for the exact revision they ran.

## First full reproduction

Use a disposable local booking app and fictional data. Give a real orchestrator a goal spanning two milestones: (1) book and verify confirmation; (2) cancel and verify history. Intentionally include a milestone candidate in which cancellation works but the earlier confirmation behavior regresses. The browser validator must discover the regression independently. The orchestrator must create a corrective feature; a fresh worker must fix it; both validators must pass on the final revision. Also prove one restart and one blocked validation. A scripted replay alone does not satisfy this gate.

Run in an isolated, credential-free application workspace with only explicitly scoped model access outside it. No default-branch writes, auto-merge, deployment, or old-data deletion in this pass. Keep the legacy branch usable as a reference until the new runtime passes and the user approves switching over.

## Sources

- [Factory Missions overview](https://docs.factory.com/missions/overview) and [Planning & Validation](https://docs.factory.com/missions/planning)
- [Factory: How Missions Work](https://factory.com/news/missions-architecture)
- [Luke Alvoeiro's AI Engineer talk](https://ai.engineer/talks/ow1we5PzK-o-production-multi-agent-architecture)
- [TaskGraph's historical failure notes](https://github.com/jackye426/agent-swarm/blob/main/plans/production-readiness.md)
