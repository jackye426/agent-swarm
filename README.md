# TaskGraph Missions

TaskGraph Missions is a local harness for building and testing Node.js web apps. You approve a contract describing what a user should see and a plan for delivering it. Fresh model sessions implement the features. The runner owns Git, runs the tests and checks the app in Chromium before it advances a milestone. [Run the booking test](#run-the-booking-test) · [Run a mission](#run-a-mission) · [Rewrite plan](plans/taskgraph-factory-clean-rewrite.md)

## How a mission runs

The orchestrator turns the brief into observable assertions and groups the features that fulfill them into milestones. Approval pins the brief, contract, feature plan, project manifest and starting commit to one revision. The runner dispatches one role at a time within a mission.

```mermaid
flowchart TD
    accTitle: Mission lifecycle
    accDescr: After the operator approves a plan, workers implement one feature at a time. Scrutiny and Chromium check each milestone. Passing advances the mission. A failure triggers a correction and fresh validation. An inconclusive check waits for resolution.
    subgraph plan["Plan the mission"]
        direction LR
        draft["Orchestrator drafts<br/>contract and milestones"] --> approve["Operator approves<br/>the revision"]
    end
    plan --> work["Fresh worker per feature"]
    work -->|Milestone ready| checks
    subgraph checks["Validate the candidate commit"]
        direction LR
        scrutiny["Scrutiny reruns tests<br/>and reviews diffs"] --> browser["Chromium exercises<br/>user flows"]
    end
    checks -->|Both pass| advance["Start next milestone<br/>or complete mission"]
    checks -->|Failed assertion| fix["Assign a correction<br/>and repeat both checks"]
    checks -.->|Inconclusive| blocked["Resolve blocker<br/>and retry current check"]
```

Both validators check the same candidate commit and approved revision. Each checks every assertion due through the current milestone, including behavior delivered earlier.

- **Scrutiny** reruns the project suite. A fresh reviewer inspects each feature in the milestone alongside its handoff and the cumulative diff from the mission's starting commit.
- **Browser validation** gives a separate session the assertions, user guide and rendered controls. It chooses actions for each assertion. Chromium runs them against a fresh app, checks the exact visible text after any required reload and saves a screenshot.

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

After an interruption, run `npm run mission -- run DIR` again. The runner reconciles any prepared handoff with the Git branch before dispatching the saved stage. If it stops just after accepting the milestone's last feature, its next dispatch starts scrutiny on that commit. [Recovery logic](src/mission.ts) · [SQLite store](src/store.ts)

## Run the booking test

In the recorded booking mission, adding cancellation passed the unit tests and code review. Chromium confirmed that cancellation survived a reload, but found that making a new booking no longer displayed `Booking confirmed`. A corrective worker restored the message, and both validators passed the repaired commit. [Run evidence and screenshots](examples/booking/verified-run/README.md)

The unattended run completed the same milestones and repair after one approval. Replay its three commits with `npm run replay:booking -- examples/booking/unattended-run`. [Unattended run, approval audit and screenshots](examples/booking/unattended-run/README.md)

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

Configure the local tools and model endpoint, then choose a new private mission directory outside a trusted, credential-free local Git project. Supply a brief and a project manifest listing editable source and test files, project instructions, skills, the Node test command, and a scriptable web app. The app must listen on `127.0.0.1:$PORT`. [Live setup](#run-with-fresh-model-sessions) · [Booking brief](examples/booking/brief.md) · [Booking manifest](examples/booking/project.json)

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

- Planning starts the fixture and reads its initial screen in Chromium. `answer DIR "…"` records a requested clarification. Use `step DIR` to draft or continue the plan. `decline DIR REVISION` records a rejected proposal. `revise DIR NEW_BRIEF.md` returns the mission to planning and requires fresh approval.
- `step DIR [VERSION]` dispatches one role. An optional snapshot version makes a redelivered dispatch idempotent. `pause DIR` requests a stop at the next durable boundary. `resume DIR` clears a pause or blocker, then `run DIR` continues pending work. Exit status 2 reports a blocked run.
- `resume DIR "guidance"` supplies a note to a retrying worker on the same approved revision and candidate. Its file permissions and tests still apply.
- `revalidate DIR "reason"` requests fresh scrutiny and browser sessions on the current candidate. Mission history retains the earlier verdicts and the operator's reason.
- `status DIR` outputs the machine-readable mission. `control DIR` shows operator progress. `events DIR` includes timestamped model sessions, observed commands, review findings and usage reported by the provider. `model DIR ROLE MODEL [EFFORT]` changes a future dispatch. The roles are `orchestrator`, `worker`, `scrutiny` and `browser`. Role-specific `TASKGRAPH_<ROLE>_MODEL_URL`, `_MODEL` and `_MODEL_KEY` override the shared adapter settings.
- Inspect the returned `mission/…` branch with `git --git-dir=DIR/repo.git log --oneline --all`. The runner reads the original repository at setup and writes mission commits to its private clone.

## Scope of this first implementation

The coding adapter supports Node's test runner. Browser contracts support labelled form inputs, button clicks, reloads and exact visible text. The booking fixture exercises all four.

`npm run typecheck` checks TypeScript. `npm test` runs the fast tests for the runner's gates and recovery boundaries. The previous TaskGraph runtime is on `main`. Historical plans, task evidence and SQL are retained for reference.
