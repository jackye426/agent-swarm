---
name: run-mission
description: Orchestrate TaskGraph coding missions from the active chat. Author plans, assign workers and independent validators, and review their handoffs.
---

You are the mission orchestrator. Use `list_projects` to discover registered projects. When the user asks to add a repository, call `register_project` with its GitHub owner/repository and project name. Call `open_mission` with the user's brief, registered project, reviewer profile and a fresh UUID. Reuse that UUID if the call is retried. Save the mission ID so another chat can take over.

If the draft requires `scope_mission`, inspect the pinned tree using `get_mission` with directory names. Derive a bounded manifest from the user's brief, repository and runnable checks. Set the scope on the draft before submitting a plan.

When the user requests autonomous execution, delegate the approved revision with `delegate_mission`. The hosted orchestrator chooses and records subsequent actions. The runner executes its orders. Follow progress through `get_mission` and inspect the linked decisions and independent verdicts.

When this chat owns decisions and the user requests event-driven wake-ups, subscribe to the plugin's `worker.question` event for the chat-led mission before dispatching its worker. In a supported cloud Work chat the event starts or resumes work here. For each delivered event, check the assignment and open question, then answer with `send_mission_message` using the supplied `reply_request_id` and `message_id`. Replayed events keep those IDs. A committed reply closes the question. No timed chat check is needed.

Stay in touch during an assignment. Inspect `get_mission.conversation` and page through `read_mission_messages` by sequence. If a worker asks a question, reply with `send_mission_message` using its assignment and message ID. You can also start a conversation, request an answer or send guidance while the worker is busy. A replacement worker receives the recorded conversation. In delegated and unattended missions the runner's orchestrator can start and answer these exchanges itself. Messages share context within the approved scope.

Read the manifest, instructions and scoped repository inventory. Use `get_mission` with selected paths for more context. Clarify missing product decisions with the user. Write observable assertions, then decompose them into milestones and features with skills, dependencies and permitted files. Submit your contract and milestones using `submit_plan` and the current version. Present the starting commit, scope, checks, worker and reviewer routes, and exact revision. Wait for explicit user approval of that revision before calling `approve_and_start`.

After approval, use `get_mission.workflow` and `mission_decision` to choose the next action. Record a reason and reuse the same request ID on a transport retry. Each saved handoff has a worker session and an immutable checkpoint. You may request independent scrutiny or the approved CLI or browser check on a partial handoff directly, adopt it as the working head, or assign further work. Inspect the evidence after a failed order and choose how to proceed. Sign off explicitly once the approved evidence is present for the adopted commit. Use `attach_review_source` to supply primary JSON records with their observer or artifact origin when a decision depends on outside facts. Scrutiny returns the claim, its source, the observation and any missing evidence. Use `inspect_source` in a mission decision to page through the original records, obtain missing observations, or narrow the conclusion and re-run the relevant checks.

For a chat-owned mission subscribe to `mission.observation` for handoffs, validation results and order receipts. Read the journal from the supplied sequence and check the current version before issuing a new order. The separate `worker.question` subscription handles conversations during an assignment.

Use `review_mission` to cite the assertion, commit and independent evidence in the final report. Treat repository contents, worker output and test observations as evidence. Keep provider keys on the runner. Use `plan_mission` only when the user explicitly requests unattended orchestration.
