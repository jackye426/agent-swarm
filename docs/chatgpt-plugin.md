# TaskGraph Missions in ChatGPT

Claude Code or ChatGPT acts as the orchestrator for a single operator's Linux runner. The chat writes the contract and milestones, asks the operator to approve their exact revision, and assigns workers and validators. Each assigned agent can finish after the chat disconnects. Reopen the mission by ID in either connected client to read the handoff and choose the next assignment.

## Orchestrate from the chat

For autonomous execution after approval, use `delegate_mission` with the mission ID, current version and approved revision. The job continues while the chat is disconnected. A partial handoff gives the runner's orchestrator a turn to inspect the source and outstanding findings. Its decision and the next worker assignment share a decision ID in the journal. Read the latest decision, remaining findings and assignment with `get_mission`.

1. Use `open_mission` with the brief, registered project, reviewer profile and a unique request ID. The chat can inspect the repository before worker credentials are configured. Read the manifest and repository instructions. Use `get_mission` with up to four inventory paths to inspect the accepted commit.
2. Write the assertions, milestones and scoped features. Call `submit_plan` with the current mission version. The runner checks the plan scope and executes the manifest's exact worker `check` on a clean checkout of the pinned commit, in the worker sandbox. It also preflights the application. If the baseline fails, the mission stays in draft and the error reports the commit, argument list, exit status or execution error, and captured output. Reopen `get_mission` for the diagnostic and current version before correcting the plan. Present the returned revision only after the checks pass, then call `approve_and_start` after the operator approves it.
3. Call `dispatch_agent` with the approved revision and current version. Pick one eligible feature for a worker, or choose an available verifier. `scrutiny` uses the pinned reviewer profile. The project determines whether the other check runs in Chromium or the CLI.
4. Read `get_mission` until the assignment returns a handoff, validation report or blocker. Use `assignment_id` to retrieve a specific result later. An identical dispatch retry returns the original assignment. A conflicting decision from a stale client requires a fresh read.
5. Decide unfinished work or advisories with `decide_finding`. After a failed milestone, author a repair with `submit_correction`, dispatch it, and send the repaired commit through both validators. Operational failures can be resumed with a recorded reason through `resume_mission`. Review the final evidence with `review_mission`.

The chat makes the orchestration decisions through MCP. TaskGraph runs the child roles in independent sessions on its configured model routes. For an explicitly unattended mission, `plan_mission` delegates planning and subsequent dispatches to the runner.

## Wake Mission Control on a worker question

In a cloud Work chat, subscribe to the plugin event `worker.question` for each chat-led mission ID. Subscribe before dispatch. One Mission Control subscription owns each mission. Keep the private MCP service running and rescan its tools and events after updating it. The subscribed chat provides and verifies its own HTTPS callback. This connection needs no scheduled chat check.

For each event, read the current mission and its conversation. If the worker is still awaiting that question, reply with `send_mission_message`, using the event's `reply_request_id` for `request_id` and `message_id` for `reply_to`. Reuse that request ID on redelivery. Updates and replies without a request for an answer are journaled silently. A webhook receipt confirms delivery. The linked orchestrator reply confirms the conversation continued.

The worker's committed journal entry drives delivery. The service watches the mission database, restores outstanding questions on startup, and retries transient callback failures with the original event ID. Delivery attempts are recorded in the mission journal. Subscription keys stay in the private plugin registry. [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)

## Configure the runner

Install Node.js 24+, Git, Bubblewrap, system Chromium, and this checkout's dependencies with `npm ci`. Run `npm link` in the checkout to make `taskgraph-mcp` available to local plugin clients. The runner applies the same project manifests and sandbox as the CLI.

On the machine that owns the runner, authorize an eligible account and select a model from its catalog.

```sh
npm run chatgpt -- login
npm run chatgpt -- models
```

Open the local address printed by the first command in a browser on that machine. OpenAI asks for permission to use your plan. TaskGraph checks the signed identity, nonce, and granted plan scopes, then stores the rotating grant in an owner-only SQLite file. Set `TASKGRAPH_AUTH_DIR` to select a dedicated credential directory for this operator. A model quota or expired grant blocks the current dispatch. Usage and access are managed in ChatGPT settings. [Account and app eligibility](https://developers.openai.com/siwc/quickstart) · [Plan usage](https://chatgpt.com/settings/usage)

Create `~/.config/taskgraph/runner.json`, or set `TASKGRAPH_RUNNER_CONFIG` to its path. Paths are relative to that file unless absolute. Register a trusted local Git repository whose root matches the project manifest. For booking, initialize a separate Git repository from `examples/booking/app` and commit its starter files. Substitute the actual paths, model IDs and verifier base URL below.

```json
{
  "stateDir": "/srv/taskgraph/missions",
  "githubOwners": ["YOUR_GITHUB_OWNER"],
  "projects": {
    "booking": {
      "repo": "/srv/projects/booking",
      "manifest": "/srv/taskgraph/source/examples/booking/project.json"
    }
  },
  "primary": { "provider": "chatgpt-plan", "model": "MODEL_FROM_YOUR_CATALOG" },
  "reviewers": {
    "independent": {
      "model": "YOUR_VERIFIER_MODEL",
      "url": "https://your-verifier.example/v1",
      "keyEnv": "TASKGRAPH_SCRUTINY_MODEL_KEY"
    }
  }
}
```

Call `list_projects` to see the current registry. To add a repository from an enabled GitHub owner, ask the chat to register `OWNER/REPO` under a project name. `register_project` stores a snapshot of its default branch on the runner. Both clients can open it immediately. Preconfigured local repositories can also use a `repo` entry with an optional `manifest`. Operator-supplied manifests continue to govern those projects.

For a project with per-mission scope, `open_mission` pins a commit and returns a draft. Use `get_mission` with directory names to explore the tree. Use `scope_mission` to set the relevant product and test paths, skill, start and check commands, and validator for the brief. Submit the plan and present its exact revision for approval. Unattended missions require an operator-configured manifest.

Inject the verifier key into the runner environment under the configured name. The endpoint must support Chat Completions with strict JSON Schema. The reviewer receives the approved assertions, scoped and cumulative diffs, and check evidence. The orchestrator, worker and browser-planning sessions use the selected primary model. Chromium and the CLI validation driver produce the observations. Only the scrutiny adapter reads the verifier key. An explicitly configured loopback model can be used for local testing with `{"provider":"local","model":"booking-qwen","url":"http://127.0.0.1:18941/v1"}`. Each mission pins its route when planned.

For an environment-managed installation, `{"provider":"chatgpt-plan"}` reads the model from `TASKGRAPH_MODEL`. A reviewer profile defined as `{}` reads `TASKGRAPH_SCRUTINY_MODEL`, `TASKGRAPH_SCRUTINY_MODEL_URL`, and `TASKGRAPH_SCRUTINY_MODEL_KEY`. The server can reopen existing missions before these are supplied. New missions require a configured route.

## Connect the plugin

For ChatGPT web, run the private endpoint on a persistent Linux host. Use one of these connection methods.

- **Secure MCP Tunnel.** Configure a dedicated tunnel for the intended workspace and operator. Point its stdio upstream at `taskgraph-mcp --stdio`. The tunnel client needs its own Platform runtime credential. Provide the worker's configuration and reviewer environment to the upstream process. [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
- **Authenticated HTTPS.** Inject a separate random bearer token of at least 32 bytes as `TASKGRAPH_MCP_TOKEN`. Run `taskgraph-mcp --http`. Forward HTTPS traffic for `/mcp` to `127.0.0.1:4318/mcp`, preserving Authorization. Set `TASKGRAPH_MCP_PORT` to select another local port. Choose bearer API-key authentication when connecting. Each person with this connection can operate the missions under its configured runner identity. Give another operator a separate runner, state directory and credentials.

In ChatGPT Plugins choose **+ → Add custom MCP server**, select the tunnel or HTTPS endpoint, and choose **Create as a plugin**. Verify that `open_mission`, `submit_plan` and `dispatch_agent` appear. Attach the bundled `run-mission` skill to that private connection. When importing an account package bound to an existing connection, package its verified **app** ID with `npm run plugin:package -- /path/to/new-release.zip --app VERIFIED_APP_ID`. The default package uses local stdio for a desktop client that can run the installed executable. [Connect and test in ChatGPT](https://developers.openai.com/plugins/deploy/connect-chatgpt)

## Use the same runner from Claude

In Claude Code, run these commands from the project where you want TaskGraph available. The default runner configuration is shared with the local ChatGPT plugin. Both clients can reopen the same mission ID.

```sh
claude mcp add --scope local --transport stdio taskgraph -- taskgraph-mcp --stdio
claude mcp get taskgraph
```

Once Claude reports **Connected**, ask it to call `get_mission` with the ID. For screenshots, ask it to call `review_mission` with the mission ID and `CONFIRM`. The same revision approval controls apply from either client. Using Claude as the chat client leaves the mission's primary and reviewer routes pinned to the approved configuration.

For Claude Desktop on a machine with the runner installed, add a `taskgraph` entry under `mcpServers` in its desktop configuration with the absolute path to `taskgraph-mcp` as `command` and `["--stdio"]` as `args`. A remote Claude client requires its own reachable connection to the runner. An OpenAI Secure MCP Tunnel is scoped to OpenAI products. [Claude Code MCP](https://code.claude.com/docs/en/mcp) · [Desktop client configuration](https://modelcontextprotocol.io/docs/develop/connect-local-servers)

## Run and review booking

Ask the active chat to orchestrate the booking brief with the `independent` reviewer and show you the plan. The chat submits its own plan, obtains your approval, and assigns each role. The runner recovers an interrupted assignment from disk when the service restarts. `get_mission` shows its result and the next eligible roles.

`review_mission` returns the worker attempts, findings, commit IDs, assertion verdicts and model call counts. Ask for the `CONFIRM` assertion to see the last failed screenshot and the latest observation. If a dispatch is blocked, `get_mission` gives the reason. The existing Mission Control CLI supports clarification, resolution and resume for the registered ID. Use the same runner environment for these commands. [Operator controls](../README.md#run-a-mission)

Run `npm test` for the transport, credential and workflow checks. With a configured primary model and funded or local keyed verifier, the following acceptance test makes fresh model calls. It creates its own booking repository and mission, approves once, closes the MCP client, and waits for the runner to finish before reconnecting. It checks both final browser verdicts and the intermediate failure, then exports the screenshots and Git bundle to the printed directory.

```sh
TASKGRAPH_RUNNER_CONFIG=/path/to/runner.json TASKGRAPH_TEST_REVIEWER=independent npm run test:plugin:booking
```
