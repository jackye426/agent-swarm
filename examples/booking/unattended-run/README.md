# Unattended booking mission

Mission `56a280eb-64bb-4675-a95f-ff459f7b4dc8` started from a fresh booking repository. The test approved revision `3c609d74c02f68ad1e5dce00e2686c1585bde09f11b2a01f73d523c53e5de14a` once and invoked `mission run` once. The event log records zero subsequent operator actions, blockers or interrupted dispatches. [Approval audit](unattended.json) · [Event log](events.jsonl) · [Live test output](test-output.txt)

The run used Node.js 24.22.3 and local Qwen3-4B-Instruct-2507 with Q4_K_M weights. [Runner commit f223322](https://github.com/jackye426/agent-swarm/commit/f223322149e5c9798756e2b63b12ac5ce9668f17)

Two later replays encountered a Chromium protocol error during a form redirect. The replay driver now waits for a new document whose navigation type is reload. Three consecutive replays then reproduced all five browser outcomes. [Chromium driver fix](https://github.com/jackye426/agent-swarm/commit/20acd1d768f4203a282f41ee896b7840f0c73254)

The model made 19 calls across 12 fresh sessions. The mission took 14 minutes and 6 seconds from creation to its final validation. The commits below belong to the generated booking app. [Mission snapshot](review.json) · [Booking Git bundle](booking.bundle)

| Booking commit | Feature | Code scrutiny | Chromium evidence |
| --- | --- | --- | --- |
| `94f9124bfb` | BOOKING_FEATURE | CONFIRM pass | [CONFIRM pass](evidence/682aa4a4-de71-4295-9595-74477b352a5a/CONFIRM.png) |
| `c13f7f7710` | CANCEL_FEATURE | CONFIRM pass, CANCEL pass | [CONFIRM fail](evidence/7fee9a4a-4437-4a72-a3ab-3eebfce4bdc6/CONFIRM.png), [CANCEL pass](evidence/7fee9a4a-4437-4a72-a3ab-3eebfce4bdc6/CANCEL.png) |
| `77e404acd7` | FIX_CONFIRMATION_TEXT | CONFIRM pass, CANCEL pass | [CONFIRM pass](evidence/564281ba-254c-4285-a73d-7342c1f2669f/CONFIRM.png), [CANCEL pass](evidence/564281ba-254c-4285-a73d-7342c1f2669f/CANCEL.png) |

For the cancellation test, the fixture created a booking and passed the same array to the real cancellation function. The worker asserted that cancellation returned `true` and that history showed `Cancelled`. Its new test failed against the stub and passed with the worker's implementation. The fixture stayed identical across all booking commits.

Chromium found that enabling cancellation hid the confirmation on new bookings. The orchestrator assigned the failure to a corrective worker. The repair test used the same exported cancellation setting as the app and checked the notice on arrival and after booking. Both code scrutiny and Chromium passed the repaired commit, including cancellation after a page reload.

An earlier fresh mission (`c86783e5-05a3-4a20-afc7-73ed21ff9d31`) stopped when its worker used the disabled cancellation setting to reproduce the confirmation failure. That mission ended at its blocker. A second attempt (`c45b9d2c-b846-4b4f-94df-2608bd882098`) lost its terminal processes during the first worker. Neither attempt was resumed. The run recorded here started with a new repository, mission ID and approval.

## Reproduce the checks

Run this command from the rewrite repository to check out each recorded commit, run its unit tests and replay the recorded actions in Chromium.

```sh
npm run replay:booking -- examples/booking/unattended-run
```

To start another mission, configure a model endpoint, Chromium and the Linux sandbox, then run `npm run test:booking:unattended`. [Booking test setup](../../../README.md#run-the-booking-test)
