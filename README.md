# TaskGraph Missions

TaskGraph Missions builds and tests local Node.js web apps and command-line tools. You approve a contract describing observable behavior and a plan for delivering it. Fresh model sessions implement the features. Before advancing each milestone, the runner checks the accepted Git commit through the user interface named in the contract. [Booking demo](#run-the-booking-test) · [Importer demo](#run-the-importer-test) · [Mission Control](#mission-control) · [Rewrite plan](plans/taskgraph-factory-clean-rewrite.md)

## How a mission runs

The orchestrator turns the brief into observable assertions and groups the features that fulfill them into milestones. Approval pins the brief, contract, feature plan, project manifest and starting commit to one revision. The runner dispatches one role at a time within a mission.

```mermaid
flowchart TD
    accTitle: Mission lifecycle
    accDescr: After approval, workers implement one feature at a time. Scrutiny and an independent browser or CLI check validate each milestone. A failure triggers a correction and fresh validation. An inconclusive check waits for resolution.
    subgraph plan["Plan the mission"]
        direction LR
        draft["Orchestrator drafts<br/>contract and milestones"] --> approve["Operator approves<br/>the revision"]
    end
    plan --> work["Fresh worker per feature"]
    work -->|Milestone ready| checks
    subgraph checks["Validate the candidate commit"]
        direction LR
        scrutiny["Scrutiny reruns tests<br/>and reviews diffs"] --> browser["Browser or CLI exercises<br/>approved user flows"]
    end
    checks -->|Both pass| advance["Start next milestone<br/>or complete mission"]
    checks -->|Failed assertion| fix["Assign a correction<br/>and repeat both checks"]
    checks -.->|Inconclusive| blocked["Resolve blocker<br/>and retry current check"]
```

Both validators check the same candidate commit and approved revision. Each checks every assertion due through the current milestone, including behavior delivered earlier.

- **Scrutiny** reruns the project suite. A fresh reviewer inspects each feature in the milestone alongside its handoff and the cumulative diff from the mission's starting commit.
- **Browser validation** gives a separate session the assertions, user guide and rendered controls. It chooses actions for each assertion. Chromium runs them against a fresh app, checks the exact visible text after any required reload and saves a screenshot.
- **CLI validation** runs each approved command in a fresh writable directory inside the sandbox. It supplies the specified arguments and stdin, captures the exit code and stdout, then opens the output files and compares the parsed JSON. Each assertion gets a JSON evidence file.

The orchestrator groups the failed assertion IDs into one corrective feature tied to the failing commit. A fresh worker takes that assignment. An unavailable browser or an inconclusive observation blocks the current stage. `control DIR` shows the reason. After resolving it, use `resume DIR` followed by `run DIR` to retry. [Mission stages](src/mission.ts) · [Workers and validators](src/roles.ts)

## Worker handoff and recovery

Each worker starts from the last accepted commit in a detached worktree. Model calls run on the host. The runner applies the proposed edits and executes the tests and app in Bubblewrap, with a read-only checkout, an empty home and isolated loopback networking.

```mermaid
sequenceDiagram
    accTitle: Accepting a worker's commit
    accDescr: The runner requires a passing baseline, a failing regression assertion and a passing full suite. It prepares the handoff in SQLite, advances the Git branch and records the next stage.
    participant W as Worker session
    participant R as Runner
    participant G as Mission Git
    participant D as SQLite
    R->>W: Assign feature after baseline passes
    W-->>R: Test or fixture expectations
    R->>W: Failing assertion and test output
    W-->>R: Edits to approved files
    R->>W: Suite passes, request handoff
    W-->>R: Report completed work and issues
    R->>G: Create candidate commit
    R->>D: Prepare candidate and handoff
    R->>G: Advance mission branch
    R->>D: Accept handoff and next stage
```

`DIR/repo.git` holds the mission branch. `DIR/mission.sqlite` stores the revision, handoffs, validation reports and event log. Browser reports link to screenshots under `DIR/evidence/`.

An incomplete handoff records the attempted patch, checks and remaining work. Its first retry starts at the accepted commit. Repeated failure asks the operator for a decision. Worker suggestions can become scoped follow-ups. The runner records a reason whenever it dismisses an advisory. Additional coverage suggested by scrutiny can be deferred once both validators have passed the named assertions. A required failure stays open until fresh evidence passes both checks or the operator approves a revision removing that assertion.

After an interruption, run `npm run mission -- run DIR` again. The runner reconciles any prepared handoff with the Git branch before dispatching the saved stage. If it stops just after accepting the milestone's last feature, its next dispatch starts scrutiny on that commit. [Recovery logic](src/mission.ts) · [SQLite store](src/store.ts)

### Markdown records

The repository keeps short agent guidance, the reusable scrutiny skill and three record templates. Each mission keeps its generated records beside `mission.sqlite`, outside the product checkout.

| Run path | Owner and trigger |
| --- | --- |
| `records/contracts/REVISION.md` | The orchestrator writes the contract when it proposes a scope revision. |
| `records/tasks/TASK/attempts/ATTEMPT/handoff.md` | The builder records changes, actual checks and constraints before handing off its attempt. |
| `records/reviews/ROLE/ATTEMPT/verification.md` | The independent validator records each assertion's verdict and evidence after checking the candidate. |
| `records/decisions.md` | The orchestrator records scope decisions, milestone advancement and stops with reasons and evidence. |

SQLite holds the accepted commits, attempts and assertion verdicts. The runner checks each Markdown record's identities, structured payload and saved hash. Review requires the matching builder handoff. Advancement requires both current verification reports, complete assertion coverage, the required check command and intact evidence. A failure names the file, assertion or command blocking progress. Attempts retain separate paths and a review leaves the builder's file intact.

For an older mission, or to restore a missing record from saved role output, run `npm run mission -- records ID --restore`. Restoration retains rejected files under `records/superseded/` and preserves the structured verdicts. Changed evidence requires fresh validation. A subsequent `resume ID` and `run ID` retries the saved stage.

`npm run demo:records` runs a small live CLI mission, proves missing and stale handoffs block review, restores the original builder handoff and starts fresh scrutiny. A new worker process then recovers an ID constraint using only the saved artifacts. The test prints its files under the ignored `.taskgraph-runs/` directory. Configure the model endpoint as described below. [Scrutiny skill](skills/scrutiny/SKILL.md) · [Templates](templates) · [Acceptance test](tests/records.e2e.test.ts)

Worker checks record their baseline, regression and implementation phases. Scrutiny distinguishes current defects from resolved history in structured fields. Set `TASKGRAPH_RECORDS_RESUME` to a printed run directory to continue the proof from saved state while retaining prior review attempts. A completed mission verifies its persisted gate evidence and repeats constraint recovery.

## Run the booking test

In the recorded booking mission, adding cancellation passed the unit tests and code review. Chromium confirmed that cancellation survived a reload, but found that making a new booking no longer displayed `Booking confirmed`. A corrective worker restored the message, and both validators passed the repaired commit. [Run evidence and screenshots](examples/booking/verified-run/README.md)

The unattended run completed the same milestones and repair after one approval. Replay its three commits with `npm run replay:booking -- examples/booking/unattended-run`. [Unattended run, approval audit and screenshots](examples/booking/unattended-run/README.md)

The Mission Control export also traces the failed confirmation to the cancellation commit, the repair assignment, the corrective worker and the final screenshot. Use `npm run replay:booking -- examples/booking/findings-run` to replay that run. [Booking findings and evidence](examples/booking/findings-run/README.md)

### Replay the recorded run

Use Node.js 24+, Git, Linux with working unprivileged Bubblewrap (`bwrap`), and system Chromium under `/usr`. From the repository root, replay the saved browser interactions against each captured commit.

```sh
npm ci
npm run replay:booking
```

Replay uses the local tools, the bundled Git history and the saved browser actions. To replay a new live run, use `npm run replay:booking -- DIR` with its printed mission directory.

### Run with fresh model sessions

Use the same prerequisites and supply an OpenAI-compatible chat completions endpoint with JSON Schema support. A local llama.cpp server with an instruction-tuned model works.

```sh
export TASKGRAPH_MODEL_URL=http://127.0.0.1:18941/v1
export TASKGRAPH_MODEL=booking-qwen
```

| Command | What the live test verifies |
| --- | --- |
| `npm run test:booking:unattended` | Creates a fresh mission, approves the revision and calls `run` once. Success requires both validators to pass the repair with zero post-approval operator actions, blockers or interrupted dispatches. The test writes `unattended.json` in the mission directory. |
| `npm run test:booking` | Exercises recovery. The test withholds Chromium for one check and resumes it, then kills the runner after the cancellation commit and reopens the pending validation. Both validators must pass the repair. |

Set `TASKGRAPH_MODEL_KEY` when the configured endpoint needs authentication. The default Chromium path is the Debian system binary or wrapper. `TASKGRAPH_CHROMIUM` can select a different system installation. The test prints its evidence directory. Set `TASKGRAPH_DEMO_ROOT` to an existing directory to choose where it creates the disposable repository and mission.

If a recovery test stops for operator input, inspect it with `npm run mission -- control DIR`. After resolving the cause, run `npm run mission -- resume DIR`. Set `TASKGRAPH_BOOKING_RESUME=DIR` and rerun `npm run test:booking`. The unattended test requires a fresh mission and an unset `TASKGRAPH_BOOKING_RESUME`.

The reference run used llama.cpp build `b13043` and Qwen3-4B-Instruct-2507 at `Q4_K_M` quantization. The GGUF file's SHA-256 is `3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597`. To serve that model locally, start the following command in a separate terminal with the downloaded file path. [Model weights](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF) · [llama.cpp build](https://github.com/ggml-org/llama.cpp/releases/tag/b13043)

```sh
llama-server -m /path/to/model.gguf --alias booking-qwen --host 127.0.0.1 --port 18941 -c 24576 -t 4 --parallel 1
```

## Run a mission

Configure the local tools and model endpoint, then choose a new private mission directory outside a trusted, credential-free local Git project. Supply a brief and a project manifest listing editable source and test files, project instructions, skills, the Node test command, and a start command. Web apps listen on `127.0.0.1:$PORT`. CLI projects declare `cliCases`, keyed by approved assertion ID. Each case names arguments, stdin, expected exit code, exact stdout and any JSON files to inspect. [Live setup](#run-with-fresh-model-sessions) · [Booking manifest](examples/booking/project.json) · [Importer manifest](examples/importer/project.json)

The optional `initialFileScopes` field sets the source files each initial assertion may change. Corrective work can use the broader approved source list. `maxModelCalls` caps requests across the mission, and `maxCorrections` caps corrective features per milestone.

For an initial feature with a single assertion, `initialTestFixtures` can name a module that exports `observe()` and declare its result fields. The fixture calls the code under test with fresh data. The worker supplies the expected values. For cancellation, the fixture books a guest, passes the same array to `cancel` and returns both the result and the guest's status in booking history. [Cancellation fixture](examples/booking/app/fixtures/cancel-existing.mjs)

For a corrective feature with a single failed assertion, `correctiveTestFixtures` uses the same format. A fixture can return an `inputs` object keyed by observation name. The runner executes it on the failing commit and pairs the observed arguments and result with the worker's expected value. The booking example records the input notice and the app's active cancellation setting. [Confirmation fixture](examples/booking/app/fixtures/confirmation-flow.mjs)

```sh
npm run mission -- plan /tmp/my-mission /path/to/local/repo brief.md project.json
npm run mission -- control /tmp/my-mission
# Review the assertions and milestones in the plan output, then copy its revision.
npm run mission -- approve /tmp/my-mission PROPOSAL_DIGEST
npm run mission -- run /tmp/my-mission
```

- Planning opens the browser fixture or runs the CLI preflight. The default CLI preflight uses `--help` and the manifest can supply `cliPreflightArgs`. The planner selects tracked files from the manifest and optional read-only `discoveryRoots`. The event log records its inventory, selection and commit. `answer DIR "…"` records a requested clarification. Use `step DIR` to continue planning. `decline DIR REVISION` rejects a proposal. `revise DIR NEW_BRIEF.md` returns to planning and requires fresh approval.
- `step DIR [VERSION]` dispatches one role. An optional snapshot version makes a redelivered dispatch idempotent. `pause DIR` requests a stop at the next durable boundary. `resume DIR` clears a pause or blocker, then `run DIR` continues pending work. Exit status 2 reports a blocked run.
- `resume DIR "guidance"` supplies a note to a retrying worker on the same approved revision and candidate. Its file permissions and tests still apply.
- `revalidate DIR "reason"` requests fresh scrutiny and browser sessions on the current candidate. Mission history retains the earlier verdicts and the operator's reason.
- `status DIR` outputs the machine-readable mission. `control DIR` shows operator progress. `events DIR` includes timestamped model sessions, observed commands, review findings and usage reported by the provider. `model DIR ROLE MODEL [EFFORT]` changes a future dispatch. The roles are `orchestrator`, `worker`, `scrutiny` and `browser`. Role-specific `TASKGRAPH_<ROLE>_MODEL_URL`, `_MODEL` and `_MODEL_KEY` override the shared adapter settings.
- Inspect the returned `mission/…` branch with `git --git-dir=DIR/repo.git log --oneline --all`. The runner reads the original repository at setup and writes mission commits to its private clone.

## Run the importer test

With the model endpoint configured, `npm run test:importer:unattended` creates a fresh Git repository, approves the proposal and runs the mission by ID. The importer has separate single-record and batch commands. The test requires independent evidence that adding batch support made the single-record command print `Imported 1` and exit zero while saving the wrong ID. Completion requires a corrective commit and passing evidence for both commands. [Brief](examples/importer/brief.md) · [Live acceptance test](tests/importer.e2e.test.ts)

Use `npm run replay:importer` to run the saved commands against the exported Git commits and compare the exit codes, stdout and JSON files to the recorded observations. [Importer findings and evidence](examples/importer/unattended-run/README.md)

## Mission Control

```sh
npm run mission -- list
npm run mission -- watch MISSION_ID --after 120
npm run mission -- review MISSION_ID --assertion SINGLE
npm run mission -- review MISSION_ID --export /tmp/importer-review
```

Every command that opens a mission accepts its ID or directory. Open an older mission by directory once to register its ID. The local registry uses `TASKGRAPH_HOME`, defaulting to the TaskGraph directory under `XDG_STATE_HOME` or `~/.local/state`. Watch streams JSON events until completion. Use `--once` for the current events and `--after` with the last sequence number to reconnect.

Review traces an assertion from its approved revision through worker attempts, corrective commits, findings, decisions and evidence. Export writes the review, event log, evidence files and a Git bundle into a new directory. To answer a pending finding, use `resolve ID FINDING retry|follow_up|dismiss "reason"`, then `run ID`. An unfinished feature accepts a retry. An advisory accepts a scoped follow-up or a reasoned dismissal.

## Current scope

The coding adapter supports Node's test runner. Browser contracts support labelled form inputs, button clicks, reloads and exact visible text. CLI contracts support process results and persisted JSON. Each mission owns one local Git repository.

`npm run typecheck` checks TypeScript. `npm test` runs the fast tests for the runner's gates and recovery boundaries. The previous TaskGraph runtime is on `main`. Historical plans, task evidence and SQL are retained for reference.
