# TaskGraph Missions

This branch implements a local mission runner for Node.js projects. A mission starts with a behavioral contract, a feature plan and operator approval. Fresh model sessions implement features and review each milestone. The runner owns Git, executes the checks, and records what Chromium actually rendered. The first acceptance test is a two-milestone booking app. [Rewrite plan](plans/taskgraph-factory-clean-rewrite.md)

## Run the booking test

Use Node.js 24+, Git, Linux with working unprivileged Bubblewrap (`bwrap`), and system Chromium under `/usr`. Install the Node dependencies with `npm ci`. Supply an OpenAI-compatible chat completions endpoint with JSON Schema support. A local llama.cpp server with an instruction-tuned model works. Model calls run on the host. The example application and its test commands run with an empty home, a read-only checkout, temporary storage and isolated loopback networking.

```sh
export TASKGRAPH_MODEL_URL=http://127.0.0.1:18941/v1
export TASKGRAPH_MODEL=booking-qwen
npm run test:booking
```

Set `TASKGRAPH_MODEL_KEY` when the configured endpoint needs authentication. The default Chromium path is the Debian system binary or wrapper. `TASKGRAPH_CHROMIUM` can select a different system installation. The test prints its evidence directory. Set `TASKGRAPH_DEMO_ROOT` to an existing directory to choose where it creates the disposable repository and mission.

If a run stops for operator input, inspect it with `npm run mission -- control DIR`. After resolving the blocker, set `TASKGRAPH_BOOKING_RESUME=DIR` and rerun the live test. It checks approval, the original repository, recorded interruptions and the full validation history before accepting the result.

The reference run used llama.cpp build `b13043` and Qwen3-4B-Instruct-2507 at `Q4_K_M` quantization. The GGUF file's SHA-256 is `3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597`. To serve that model locally, start the following command in a separate terminal with the downloaded file path. [Model weights](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF) · [llama.cpp build](https://github.com/ggml-org/llama.cpp/releases/tag/b13043)

```sh
llama-server -m /path/to/model.gguf --alias booking-qwen --host 127.0.0.1 --port 18941 -c 24576 -t 4 --parallel 1
```

The test acts as the operator for this fictional project. It inspects the proposed contract, approves the exact revision and starts real workers. It withholds Chromium for one validation attempt and restores it before resuming. Later, it kills the runner immediately after the cancellation commit and reopens the pending validation. The cancellation feature activates a latent presentation defect in the starter app. The browser validator receives the contract, user guide and rendered controls. It independently chooses browser actions to check both milestones. The test requires a failed confirmation, an orchestrator-created corrective feature and fresh passes from both validators on the final commit.

To replay the recorded run, install the Node dependencies, Chromium and Bubblewrap and run `npm run replay:booking`. The replay uses local tools to check out each captured booking commit, run its tests and repeat the recorded browser interactions. After a new live test passes, use `npm run replay:booking -- DIR` with its printed mission directory. [Run evidence and screenshots](examples/booking/verified-run/README.md)

## Run a mission

Choose a new private mission directory outside a trusted, credential-free local Git project. Supply a brief and a project manifest listing editable source and test files, project instructions, skills, the Node test command, and a scriptable web app. The app must listen on `127.0.0.1:$PORT`. The optional `initialFileScopes` field sets the source files each initial assertion may change. Corrective work can use the broader approved source list. Set `maxModelCalls` or `maxCorrections` to cap a run. [Booking manifest](examples/booking/project.json)

```sh
npm run mission -- plan /tmp/my-mission /path/to/local/repo brief.md project.json
npm run mission -- control /tmp/my-mission
npm run mission -- approve /tmp/my-mission PROPOSAL_DIGEST
npm run mission -- run /tmp/my-mission
```

- Planning starts the fixture and reads its initial screen in Chromium. `answer DIR "…"` records a requested clarification. Use `step DIR` to draft or continue the plan. `decline DIR REVISION` records a rejected proposal. `revise DIR NEW_BRIEF.md` returns the mission to planning and requires fresh approval.
- `step DIR [VERSION]` dispatches one role. An optional snapshot version makes a redelivered dispatch idempotent. `pause DIR` requests a stop at the next durable boundary. `resume DIR` clears a pause or blocker, then `run DIR` continues pending work. Exit status 2 reports a blocked run.
- `resume DIR "guidance"` supplies a note to a retrying worker on the same approved revision and candidate. Its file permissions and tests still apply.
- `revalidate DIR "reason"` requests fresh scrutiny and browser sessions on the current candidate. Mission history retains the earlier verdicts and the operator's reason.
- `status DIR` outputs the machine-readable mission. `control DIR` shows operator progress. `events DIR` includes timestamped model sessions, observed commands, review findings and usage reported by the provider. `model DIR ROLE MODEL [EFFORT]` changes a future dispatch. The roles are `orchestrator`, `worker`, `scrutiny` and `browser`. Role-specific `TASKGRAPH_<ROLE>_MODEL_URL`, `_MODEL` and `_MODEL_KEY` override the shared adapter settings.
- Each mission has a local bare Git repository (`DIR/repo.git`), SQLite state and a directory of browser screenshots. Inspect the returned `mission/…` branch with `git --git-dir=DIR/repo.git log --oneline --all`. The original repository is read only during setup. The runner has no remote integration or deployment step.

## Scope of this first implementation

The coding adapter reads the explicitly scoped project files, writes a failing Node assertion, edits the approved feature files, then runs the suite before it can submit a handoff. Browser contracts currently check exact visible text after labelled form actions, button clicks and optional reloads. Each assertion boots a clean fixture. Scrutiny reviews the cumulative diff and each feature's handoff in a fresh session. Corrections must address the failed assertion IDs and stay within the approved project scope.

`npm run typecheck` and `npm test` exercise the runner's gates and recovery boundaries. The live booking test runs with `npm run test:booking`. Model access, a browser and a working Linux sandbox are required for that test. The previous TaskGraph runtime remains in Git history on `main`. Historical plans, task evidence and SQL are retained for reference.
