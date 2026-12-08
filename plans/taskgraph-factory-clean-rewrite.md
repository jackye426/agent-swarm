# TaskGraph: clean Factory Missions rewrite

**Supersedes the earlier “add a mission layer” plan.** TaskGraph is not working today. Its historical run notes are useful for regression cases, not a foundation to build on. Replace the runtime in the same repo on a clean rewrite branch. Keep the current default branch and its history intact until the replacement passes. This is a plan only.

## What “copy Factory” means

Use Factory's public behavior and SDK protocol as the spec. Its public repository points to the packaged CLI and SDKs. Factory publishes source for mission features, handoffs, progress events, and a client example that proposes and starts a mission. The production scheduler and its exact prompts remain unverified. The target is the whole operator workflow. [Factory repository][factory-repo] · [Python SDK schemas][schema] · [TypeScript mission example][example]

**Describe the goal → clarify and write the validation contract → decompose into features and milestones → approve → run serial feature workers → independently validate each milestone → create corrective features → revalidate → inspect the finished result.**

The reference for this rewrite is the loop Luke Alvoeiro demonstrated. His talk specifies one active worker or validator per mission. Factory's product page also advertises parallel Droids and multi-repo changes, without specifying their scheduling or merge rules. Use the demonstrated serial behavior for the first run. Revisit broader concurrency and Nicky's blind debate, model cross-confirmation and delete pass after that run. [Factory talk][talk] · [Architecture write-up][architecture] · [Product description][product]

## Replace, don't carry forward

- **Drop as runtime dependencies:** old Supabase queues and state, LangGraph cell graph, legacy task approval and verdict machinery, Telegram/GitHub intake, and deployment or auto-integration paths.
- **Keep as references only:** the old repo history and lessons, especially the run where fixing AC-3 broke AC-5 and the verifier missed the cumulative change. No old database, credentials or migration is required to start the rewrite.
- **New architecture:** a local CLI and Mission Control view; one durable mission store with readable artifacts; runner-controlled Git; one real coding-agent adapter and one browser-testing path for the first full run. Proposed implementation is TypeScript with a lightweight local transactional store; the exact storage engine is our choice, not a claim about Factory.

## Source audit of the original plan

The December 6, 2026 audit compares revision `800b810` with Factory's five Missions guides, the engineering write-up, the talk, release notes and the public SDKs. The gates below describe what an implementation must demonstrate.

| Area | Already covered in the [pushed plan][baseline] | What the Factory sources added |
|---|---|---|
| Planning and approval | Contract before features, milestones, assertion coverage, human approval | Observable evidence per assertion, feature prerequisites, a run estimate, and distinct proposal and execution decisions. [Planning][planning] · [SDK example][example] |
| Workers and shared state | Fresh sessions, serial writes, Git handoffs | Tests before implementation, mission-specific skills, shared research and operating instructions, and typed partial or failed handoffs. [Architecture][architecture] · [SDK schemas][schema] |
| Validation and correction | Two validators, pinned candidate, corrective features and regression checks | Independent review of each feature and its execution record, a scriptable QA environment, skill feedback, and a recorded disposition for unfinished work and findings. [Architecture][architecture] · [QA guide][planning] · [SDK handoffs][handoffs] |
| Operator control and recovery | Terminal progress, intervention, resume and final review | Role-specific models, inspectable worker attempts, live events and usage, and recovery in the gap between the last feature and milestone validation. [App guide][app] · [SDK snapshot][snapshot] · [Release notes][releases] |
| Other product surfaces | Local CLI and browser exercise | Headless execution, configurable validators, inherited integrations, visual and remote operation, and organization policy each need their own acceptance check. [Configuration reference][reference] · [App guide][app] |

## Build sequence and parity gates

### 1. Plan and approve

Start a fresh mission. Factory's `/missions` command (alias `/mission`) targets bounded efforts and its guide suggests splitting work above roughly 500 features. The orchestrator clarifies the goal, constraints and boundaries with the operator and delegates detailed research. Write the validation contract first. Give each assertion a stable ID, an observable outcome, the tool that can exercise it, and the evidence that would demonstrate it. Include behavior that crosses feature or milestone boundaries. Then order features by precondition. Give each its skill, expected behavior, verification steps, milestone and assertion IDs. Every product feature claims an assertion and every required assertion has an owner. [Overview][overview] · [Architecture and sample artifacts][architecture] · [SDK feature schema][schema]

Show the proposal, validation cadence, run limits and estimate before starting. With both validators enabled, the first-pass estimate is one worker run per feature plus two validator runs per milestone. Fixes and revalidation add runs. The SDK example handles `ProposeMission` and `StartMissionRun` separately. TaskGraph binds the operator's approval to a saved revision. **Decline a proposal and verify that zero workers start.** Revise the scope of an approved mission and show the changed assertions for approval before another write. [Planning][planning] · [SDK example][example]

### 2. Run a feature and hand it off

Give each worker the accepted Git tip, its feature, relevant assertions, project conventions and applicable skills. Factory illustrates the shared state with `validation-contract.md`, `features.json`, `services.yaml` and `AGENTS.md`. Make research notes, operating procedures, service commands and an evolving knowledge library readable across sessions. Reuse project skills, create missing mission-specific skills during planning, and validate assigned skills at startup. A worker can suggest improvements and scrutiny can record knowledge the next worker will need. [Architecture][architecture] · [Missions launch][launch] · [Release notes][releases]

Allow one top-level worker **or** validator at a time per mission. Read-only research and review can run in parallel within that assignment. For a behavior change, the worker writes a test first, observes it fail, implements the change and reruns the checks. Tie the handoff to its mission, feature, worker session, attempt, base and candidate commits, and approved contract revision. Record success, partial completion or failure. The handoff carries completed and unfinished work, commands with exit codes and observations, interactive actions and results, tests added or updated and what they cover, issues by severity, and any skill deviations, reasons and suggested changes. [Factory talk][talk] · [SDK handoff][handoffs] · [SDK outcomes][outcomes]

**Run two dependent features.** Inspect the failing and passing test for the first change. The second worker starts a fresh session on the first accepted commit and can use a finding left in shared state. Re-deliver a dispatch and interrupt an attempt. Recovery must preserve at most one active assignment and apply each accepted result once.

### 3. Validate a milestone

When its last feature finishes, the runner schedules fresh scrutiny and user-testing sessions in sequence against the same candidate. Scrutiny independently runs the applicable build, lint, type and test checks. It delegates a read-only review of each completed feature, including its diff and recorded tool activity, and reviews the cumulative change against the contract. User testing drives the running product as a black box. Give both validators read-only access to product code, disposable test data, and a separate writable location for evidence. [Architecture][architecture] · [Factory talk][talk]

Factory recommends Agent Readiness Level 4 for existing apps. Dry-run the QA setup while planning. Provide one command to start or mock the stack, resettable fixtures, a way to drive real inputs, and redacted logs on disk. Use the browser for the booking app. Record the action, expected and observed state, and a screenshot, request result or other artifact against each exercised assertion. **Present passing worker tests and a broken user flow.** The browser finding blocks advancement. Each assertion due at this milestone needs passing evidence from the approved contract revision and candidate commit. Missing fixtures, stale results and inconclusive observations leave the milestone open. [Overview][overview] · [Planning and QA][planning] · [Release notes][releases]

### 4. Resolve findings and revalidate

Return findings to the orchestrator. Preserve blocking issues, non-blocking issues, suggestions, critical context and incomplete work. Give each item a disposition. Create a corrective feature for an actionable defect, with its failed assertion IDs and earlier behavior to preserve. Record the source feature, summary and justification when dismissing an item. A failed required assertion still needs passing evidence or an operator-approved scope change. The orchestrator reviews partial and failed attempts. When implementation or validation is blocked, or an operator-set limit is exhausted, pause and present the operator with the evidence and the decision needed. [SDK dismissal record][dismissals] · [SDK outcomes][outcomes] · [Architecture][architecture]

**Exercise a fix that can break an earlier feature.** Give the corrective worker the current candidate and relevant contract. Rerun both validators on the fix, including previously passing flows it could affect. From the final review, trace the original failure to its corrective commit and fresh evidence. An unresolved blocker must remain visible after a restart.

### 5. Steer, recover and review

Mission Control should list and reopen missions from a saved snapshot and a timestamped event log. Show initialization, running, the orchestrator's turn, waiting for operator input, pause and completion. Use worker start/exit events and mission heartbeats to investigate a stalled run. Drill from the approved plan into feature criteria and commits, then into worker attempts, terminal output, subtasks, handoffs and evidence. Let the operator pause, explain a blocker, reorder work, revise scope and resume. Factory documents moving past a stuck item. Record that decision and keep outstanding assertions visible until satisfied or explicitly re-scoped. [CLI guide][cli] · [Troubleshooting][overview] · [App guide][app] · [SDK snapshot][snapshot] · [SDK notifications][notifications]

Configure model and reasoning effort independently for the orchestrator, workers and validators and allow different providers by role. Record effective settings per attempt. Apply operator changes on subsequent dispatches. One adapter is sufficient for the booking run. Show elapsed time, budget and reported usage per worker, including subagents. Allow provider prompt caching for shared instructions across fresh sessions. Preserve input, output and cache-read counts when supplied, and show unavailable costs as unknown. [Configuration][reference] · [App guide][app] · [Factory talk][talk] · [Release notes][releases]

**Interrupt immediately after the last feature commits and before validation starts.** Resume from durable state, reconcile the active session and trigger pending validation on that commit. Verify a role-setting change takes effect on the intended attempt. Close with the cumulative diff on the mission branch, assertion results, remaining decisions and runnable setup/test instructions. [App guide][app] · [Release notes][releases]

**TaskGraph implementation choices.** Agents propose plans, findings and fixes through prompts and skills. The local transactional store, runner-controlled Git, exact contract-revision and commit binding, idempotent dispatch, and operator-set caps make those decisions enforceable in this rewrite. Factory's SDK allows optional assertion mappings on features and optional commits and handoffs on completion events. TaskGraph requires the mapping for product features and a complete, revision-bound handoff before accepting a code change. Validate artifacts on creation and edits. An invalid update must preserve the last accepted state. [SDK schemas][schema] · [Factory talk][talk] · [Release notes][releases]

## First full reproduction

Use a disposable local booking app, fictional data, a real orchestrator and coding worker, and two fresh validator sessions. Keep the mission record, commits and browser artifacts so a reviewer can replay the checks.

1. Approve assertions for booking confirmation and cancellation history. Book through the UI and retain the first milestone's passing confirmation evidence.
2. Introduce the planned regression in the second milestone candidate. Cancellation must work while a new booking loses its confirmation. Restart at the feature-to-validation boundary. Give the browser validator the contract and fixtures and let it discover which assertion fails.
3. Follow the failure into an orchestrator-created fix feature. On the corrected commit, both validators must pass, including a fresh booking confirmation and the cancellation history check.
4. In a separate attempt, make a required QA dependency unavailable. The result must identify the blocked check and request an operator decision. Restore the fixture and verify that resume runs the outstanding check. Use actual worker starts, observed commands and browser results to demonstrate execution. [SDK example][example] · [TaskGraph regression notes][history]

Run in an isolated, credential-free application workspace with only explicitly scoped model access outside it. No default-branch writes, auto-merge, deployment, or old-data deletion in this pass. Keep the legacy branch usable as a reference until the new runtime passes and the user approves switching over.

## Markdown records in the local runner

Keep reusable repository guidance in a short `AGENTS.md`, a scrutiny `SKILL.md` and templates for the contract, handoff and verification report. Each mission stores its generated Markdown under `records/` beside its SQLite database. Contract revisions, worker attempts and review attempts have separate predictable paths. Routine run output stays outside Git. [Repository guidance](../AGENTS.md) · [Scrutiny skill](../skills/scrutiny/SKILL.md) · [Templates](../templates)

The orchestrator owns contract revisions and the decision log. The builder records its own attempt before review. A fresh reviewer writes a separate report on the candidate it independently checked. Structured state owns status, commits and assertion verdicts. The runner checks record identities, content hashes, coverage, actual commands and evidence before review or advancement. Scope changes, milestone advances and stops produce durable decisions with reasons and evidence. The decision log is rebuilt from those events after a restart. [Record handling](../src/records.ts) · [Lifecycle gates](../src/mission.ts)

The records acceptance run withholds a handoff and supplies a stale copy before attaching the original. Review must stay blocked until the valid file is present. Fresh scrutiny checks that commit and records its results. A new worker process receives only saved records and must recover an important constraint with an exact supporting quote and a correct example. The run prints its records and test output in the ignored run workspace. [Acceptance run](../tests/records.e2e.test.ts)

## Product parity beyond the booking run

The rewrite now records a disposition for unfinished work, worker suggestions and scrutiny coverage notes. A retry starts from the accepted commit and preserves the attempted patch. A failed required assertion stays open across restarts and revalidation until both validators pass on the current revision and commit. The restart test reopens a partial attempt that also reported an advisory, redelivers the dispatch and checks that only one retry ran. [Decision handling](../src/findings.ts) · [Restart and approval tests](../tests/mission.test.ts)

The headless client can reopen a mission by ID, stream events from a saved sequence and export its Git history and evidence. An assertion review connects approval, worker attempts, decisions, corrective commits and validation sessions. The second application exercises a CLI process and its persisted JSON. Its acceptance test requires a visible success message alongside a wrong saved record, followed by an unattended repair. [Mission Control](../README.md#mission-control) · [Importer acceptance test](../tests/importer.e2e.test.ts)

The booking and importer demos exercise local, single-repository missions. The remaining acceptance checks below cover additional capabilities documented by Factory.

Both reference missions completed from the same runner commit after one approval each, with zero subsequent operator actions. Each export includes the original failure, the worker that produced that candidate, the corrective commit and the passing evidence. [Booking export](../examples/booking/findings-run/README.md) · [Importer export](../examples/importer/unattended-run/README.md)

| Capability | Follow-up acceptance check |
|---|---|
| Headless missions and SDK clients | The CLI starts from files, reopens by ID and streams worker and state events. Exercise the same path through a public SDK client. Factory documents `droid exec --mission` with high autonomy and per-role overrides. TaskGraph's headless path must still obtain authorization for the exact revision or return an awaiting-approval result. [Headless guide][headless] · [SDK example][example] |
| Validation settings and other app types | The CLI importer exercises terminal validation and persisted output. Factory exposes independent `skipScrutiny` and `skipUserTesting` settings. On a suitable non-browser project, exercise the two options independently and show which checks were skipped. Keep both validators required for the booking proof. Use a scriptable terminal, Electron or custom driver for the corresponding user flow. [Configuration][reference] · [QA guide][planning] |
| Project configuration | Exercise inherited `AGENTS.md`, an existing skill, a mission-authored skill, a scoped MCP tool, a lifecycle hook and a custom subagent. Confirm each is available to its intended role within the approved workspace permissions. [Configuration][reference] |
| Visual Mission Control and persistent compute | Reopen a past mission in a visual client, inspect its activity, evidence and usage, change a role model, and resume the same run. On a remote worker, disconnect the client and reconnect to the running mission. Exercise the local keep-awake setting separately. [App guide][app] · [Mission compute][compute] · [Configuration][reference] |
| Organization and operational controls | Test allowed and denied mission launches using `missionPolicy`. Check that a project can override a role default within organization model/tool restrictions. For an enterprise target, verify that a synthetic secret is screened before model access and that command decisions appear in audit logs and OpenTelemetry. Cloud, hybrid and air-gapped operation each need evidence from the corresponding environment. [Configuration][reference] · [Enterprise defaults][enterprise] · [Launch description][launch] |
| Concurrent missions and multi-repo delivery | TaskGraph listed the independent booking and importer missions while both were running. Factory's SDK also identifies other runs at start confirmation. The product page advertises multi-repo work and multiple PRs. Proving that behavior requires a multi-repo mission with clear ownership, conflict handling and validation of the combined result. The scheduler rules for that product description remain unverified. [Active local missions](../examples/importer/unattended-run/active-missions.json) · [SDK start confirmation][start] · [Product description][product] · [Factory's account of the talk][recap] |

[baseline]: https://github.com/jackye426/agent-swarm/blob/800b810b3564d2610e1b9c72575b5ff85eebad87/plans/taskgraph-factory-clean-rewrite.md
[history]: https://github.com/jackye426/agent-swarm/blob/d85f18ce77d4170c7e4de6ca6f10894dfce21635/plans/production-readiness.md#L51
[overview]: https://docs.factory.com/missions/overview
[planning]: https://docs.factory.com/missions/planning
[cli]: https://docs.factory.com/missions/running-cli
[app]: https://docs.factory.com/missions/running-app
[reference]: https://docs.factory.com/missions/reference
[architecture]: https://factory.com/news/missions-architecture
[launch]: https://factory.com/news/missions
[talk]: https://ai.engineer/talks/ow1we5PzK-o-production-multi-agent-architecture
[recap]: https://factory.com/articles/multi-agent-architecture-missions
[product]: https://factory.com/product/missions
[headless]: https://docs.factory.com/droid-exec/overview
[compute]: https://docs.factory.com/environments/run-droids
[enterprise]: https://docs.factory.com/enterprise/hierarchical-settings-and-org-control
[releases]: https://docs.factory.com/changelog/release-notes
[factory-repo]: https://github.com/Factory-AI/factory/blob/ddd7d36e2577929ad1a2c1dc5b9ee04580325c3b/README.md
[schema]: https://github.com/Factory-AI/droid-sdk-python/blob/aa6fd945e3c487f9bbfb39bf8fbffb061070886a/src/droid_sdk/schemas/mission.py
[handoffs]: https://github.com/Factory-AI/droid-sdk-python/blob/aa6fd945e3c487f9bbfb39bf8fbffb061070886a/src/droid_sdk/schemas/mission.py#L233
[dismissals]: https://github.com/Factory-AI/droid-sdk-python/blob/aa6fd945e3c487f9bbfb39bf8fbffb061070886a/src/droid_sdk/schemas/mission.py#L263
[outcomes]: https://github.com/Factory-AI/droid-sdk-python/blob/aa6fd945e3c487f9bbfb39bf8fbffb061070886a/src/droid_sdk/schemas/enums.py
[snapshot]: https://github.com/Factory-AI/droid-sdk-python/blob/aa6fd945e3c487f9bbfb39bf8fbffb061070886a/src/droid_sdk/schemas/client.py#L1817
[notifications]: https://github.com/Factory-AI/droid-sdk-python/blob/aa6fd945e3c487f9bbfb39bf8fbffb061070886a/src/droid_sdk/schemas/cli.py#L566
[start]: https://github.com/Factory-AI/droid-sdk-python/blob/aa6fd945e3c487f9bbfb39bf8fbffb061070886a/src/droid_sdk/schemas/cli.py#L1020
[example]: https://github.com/Factory-AI/droid-sdk-typescript/blob/e0da5fa758a20a4030cae385f8cb5d2c3cf6b49d/examples/node/mission.ts
