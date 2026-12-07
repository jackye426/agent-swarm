# Importer mission evidence

The single-record command still exited zero and printed `Imported 1` after batch support landed. Its JSON file held `pending` where the input specified `R-17`. Batch import saved both input records correctly. The corrective worker repaired single-record storage and both commands passed on the final commit. [Failed observation](evidence/78db3cc7-87bc-4a11-9c23-c772cc38078d/SINGLE.json) · [Repaired observation](evidence/4752dd58-005b-43a0-9d14-83fa95db7321/SINGLE.json)

| Recorded item | Value |
| --- | --- |
| Mission | `bed316e7-0cd2-41b1-a59e-ad0326c6c7e4` |
| Approved revision | `c1766290625e76869dec17e3c63cd59d741bf81f9fba2e3777ec8ed7e17eadf9` |
| First milestone commit | `b4790b2c0e5545d76cac900212475c42c1f31651` |
| Regression commit | `8e0aeaf9df57781e0f6346435327bd1b0cd5385f` |
| Corrective feature and commit | `fix-pending-id-logic` at `3bdc41e3bd826fafa44304ff634bec5f6437e2e9` |
| Required finding | `F-8` on `SINGLE` |
| Approvals | 1, event 34 |
| Post-approval operator actions | 0 |
| Blocked or interrupted dispatches | 0 |
| Accepted worker commits | 3 |
| Advisory findings with recorded decisions | 14 |
| Model calls | 17 |

The live test ran from TaskGraph commit `81a3be8` with Qwen3-4B-Instruct-2507 served by llama.cpp. The mission used its own Git repository. Mission Control exported the approved proposal, attempts, decisions and evidence by mission ID. [Assertion traces](review.json) · [Ordered events](events.jsonl) · [Mission Git history](mission.bundle)

Mission Control listed this importer and the independent booking mission while both were executing. The snapshot records the stage and commit for each mission. [Active missions](active-missions.json)

From the repository root, replay the observations against the actual candidate commits.

```sh
npm run replay:importer -- examples/importer/unattended-run
```
