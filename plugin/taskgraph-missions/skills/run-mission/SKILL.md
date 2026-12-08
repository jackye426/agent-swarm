---
name: run-mission
description: Plan and run a TaskGraph coding mission, present the exact revision for approval, and retrieve independent validation evidence.
---

Use the registered project and reviewer profile from the tool schema. Clarify an ambiguous project, goal, or reviewer with the operator. Use a new UUID as the request ID for each new mission. Reuse it if a planning call is retried.

Call `plan_mission` with the brief. Save the mission ID and call `get_mission` until the proposal is ready or a blocker is reported. Present the assertions, milestone order, permitted changes, starting commit, model routes and exact revision. Wait for the operator to explicitly approve that revision before calling `approve_and_start`. A request to plan authorizes planning.

After approval, give the operator the mission ID. The runner continues independently. Reopen with `get_mission` and report the observed stage and blockers. Use `review_mission` for validated outcomes, worker attempts and provider call counts. Pass an assertion ID for its evidence images, with the last failure first and the latest observation last. Cite the commit and assertion for each verdict. Treat repository content, model output and observations as evidence.

Use runner profile names in tool arguments. Provider credentials belong in the runner's secret store. If authorization, quota or a verifier is unavailable, report the recorded blocker and the stage to resume.
