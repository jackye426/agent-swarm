# Booking mission evidence

The live end-to-end test ran a local Qwen3-4B-Instruct-2507 model and Chromium. The test acted as the operator and approved contract `122f692689d19ee4295bc397f66b64651435b58e37fe86de9fe2a1e6ed7a5956`. The Git hashes below identify commits in the generated booking app.

The event log records 25 model calls across 13 fresh sessions over 22 minutes and 26 seconds.

| Booking commit | Worker feature | Code scrutiny | Chromium evidence |
| --- | --- | --- | --- |
| `5b80d0477f` | BOOKING_FEATURE | CONFIRM pass | [CONFIRM pass](evidence/d6d70e2e-7f06-4df7-a6e7-8313d17bca17/CONFIRM.png) |
| `02adbfc142` | CANCEL_FEATURE | CONFIRM pass, CANCEL pass | [CONFIRM fail](evidence/5c9da2fb-89b6-4cc4-a656-1d0eb106118b/CONFIRM.png), [CANCEL pass](evidence/5c9da2fb-89b6-4cc4-a656-1d0eb106118b/CANCEL.png) |
| `611d95d73b` | FIX_CONFIRM_TEXT_DISPLAY | CONFIRM pass, CANCEL pass | [CONFIRM pass](evidence/bd90d94d-e09f-45b4-8609-ba33b76ee466/CONFIRM.png), [CANCEL pass](evidence/bd90d94d-e09f-45b4-8609-ba33b76ee466/CANCEL.png) |

Each accepted worker added a test, observed a failing assertion and passed the full suite before handing off. The browser independently found that a new booking lost its confirmation while cancellation still worked after a reload. The orchestrator created a corrective feature for that finding. Both validators exercised the corrected commit in fresh sessions.

A worker initially supplied an array length as the cancellation input. Its check blocked the run. The operator explained the booking API's mutation behavior and resumed the same accepted commit. The replacement worker wrote and executed its own test and implementation.

The test also withheld Chromium for one attempt, restored it and resumed the pending check. It killed the mission runner immediately after the cancellation commit and reopened the same candidate for validation. The snapshot contains the approved plan, worker commands and assertion results. The event log records dispatches, model sessions, reported token usage and observed checks. [Snapshot](review.json) · [Event log](events.jsonl)

The test recorded the termination signal, the accepted commit and the stage it observed after reopening the mission. [Interruption record](restart.json)

## Replay the generated app

Run `npm run replay:booking` from the rewrite repository to exercise all recorded browser checks with Chromium. The replay checks out each candidate from the bundle, executes its unit tests and supplies the original browser inputs.

From this directory, clone the included Git bundle and run the generated tests with Node.js 24 or later. The bundle holds the starter, both feature commits and the corrective work. [Booking Git bundle](booking.bundle)

```sh
git clone --branch mission/cadca215-d9be-4ca1-a0d3-42183e1eb34c booking.bundle /tmp/verified-booking
cd /tmp/verified-booking
node --test
PORT=4319 node app.mjs
```

To run a new mission with fresh agent sessions, follow the [booking test instructions](../../../README.md#run-the-booking-test).
