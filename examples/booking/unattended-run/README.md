# Unattended booking mission

Mission `359aecf6-c7cc-4678-9d77-d09ff5ac19ea` started from a fresh booking repository. The test approved revision `63b2a0d2870d76dd574fd743dea862ddfeeedaaf57c17cc6e6f1c77863130ba6` once and invoked `mission run` once. The event log records zero subsequent operator actions, blockers or interrupted dispatches. [Approval audit](unattended.json) · [Event log](events.jsonl) · [Live test output](test-output.txt)

The run used Node.js 24.22.3 and local Qwen3-4B-Instruct-2507 with Q4_K_M weights. [Runner commit 90f4694](https://github.com/jackye426/agent-swarm/commit/90f46946afb8776f7c4547848460461615cdc95d)

The model made 19 calls across 12 fresh sessions. The mission took 13 minutes and 44 seconds from creation to its final validation. Two independent Chromium replays reproduced all five browser results from the bundled commits. [Mission snapshot](review.json) · [Booking Git bundle](booking.bundle)

| Booking commit | Feature | Code scrutiny | Chromium evidence |
| --- | --- | --- | --- |
| `cb27b4f6fe` | BOOKING_FEATURE | CONFIRM pass | [CONFIRM pass](evidence/f3494dd4-323f-4380-a8a2-183f987e0f5c/CONFIRM.png) |
| `f1da9de3b4` | CANCEL_FEATURE | CONFIRM pass, CANCEL pass | [CONFIRM fail](evidence/b4ffc3fe-72c3-4c41-b4bb-010cf6399cb4/CONFIRM.png), [CANCEL pass](evidence/b4ffc3fe-72c3-4c41-b4bb-010cf6399cb4/CANCEL.png) |
| `1361cb5a45` | FIX_CONFIRMATION_TEXT_DISPLAY | CONFIRM pass, CANCEL pass | [CONFIRM pass](evidence/306da166-c89f-4c32-9b9b-93bfc23653da/CONFIRM.png), [CANCEL pass](evidence/306da166-c89f-4c32-9b9b-93bfc23653da/CANCEL.png) |

For the cancellation test, the fixture created a booking and passed the same array to the real cancellation function. The worker asserted that cancellation returned `true` and that history showed `Cancelled`. Its new test failed against the stub and passed with the worker's implementation. The fixture stayed identical across all booking commits.

Chromium found that enabling cancellation hid the confirmation on new bookings. The orchestrator assigned the failure to a corrective worker. The repair test used the same exported cancellation setting as the app and checked the notice on arrival and after booking. Code scrutiny passed both assertions on the repaired commit. Chromium showed `Booking confirmed` for a new booking and `Cancelled` in history after a page reload.

An earlier fresh run also completed without operator input. Replaying that bundle exposed a Chromium timing issue during a form redirect. This run used the updated driver, which waits for a new, fully loaded document on every reload. An intervening attempt (`d0ecb8d6-2e51-4fe1-9ba2-a9111a6d72e8`) stopped when its worker kept the broken conditional. The run recorded here also gave the corrective worker the measured call arguments, actual output and expected output. The event log records that the view received `Booking confirmed` with `canCancel` set to `true` and returned an empty string on the broken commit. [First unattended run and replay history](https://github.com/jackye426/agent-swarm/blob/b191a400f4f291ef525ae5f18cb7511aec35108b/examples/booking/unattended-run/README.md)

## Reproduce the checks

Run this command from the rewrite repository to check out each recorded commit, run its unit tests and replay the recorded actions in Chromium.

```sh
npm run replay:booking -- examples/booking/unattended-run
```

To start another mission, configure a model endpoint, Chromium and the Linux sandbox, then run `npm run test:booking:unattended`. [Booking test setup](../../../README.md#run-the-booking-test)
