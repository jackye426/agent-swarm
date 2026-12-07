# Booking mission evidence

Adding cancellation preserved the history after reload and broke the confirmation shown when booking. Chromium recorded both outcomes on the same commit. The corrective worker restored the confirmation. Both browser cases passed on the final commit. [Failed observation](evidence/f27758bb-c11f-4c87-a983-a7c3913de520/CONFIRM.png) · [Repaired observation](evidence/8b826500-aade-4f48-bd6a-39fd14ccc806/CONFIRM.png)

| Recorded item | Value |
| --- | --- |
| Mission | `01d9771d-a10e-46d4-a83e-95dc0231ab20` |
| Approved revision | `ccd7d1d888425f0f4c43a044b4d43a78eb74363e758ba706469c81f0c999d78b` |
| First milestone commit | `56c776d4dff353afef817355eb648c00d348dd6f` |
| Regression commit | `df4d3c88e67eade4387eda2322b5b455d2055c20` |
| Corrective feature and commit | `FIX_CONFIRMATION_TEXT` at `995109d0a6bdbbc20a4c88879b035ad0dceaf28e` |
| Required finding | `F-8` on `CONFIRM` |
| Approvals | 1, event 27 |
| Post-approval operator actions | 0 |
| Blocked or interrupted dispatches | 0 |
| Accepted worker commits | 3 |
| Advisory findings with recorded decisions | 14 |
| Model calls | 20 |

The live test ran from TaskGraph commit `81a3be8` with Qwen3-4B-Instruct-2507 served by llama.cpp. The mission used its own Git repository. Mission Control exported the approved proposal, attempts, decisions and evidence by mission ID. [Assertion traces](review.json) · [Ordered events](events.jsonl) · [Mission Git history](mission.bundle)

From the repository root, replay the observations against the actual candidate commits.

```sh
npm run replay:booking -- examples/booking/findings-run
```
