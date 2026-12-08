# TaskGraph Missions in ChatGPT

The plugin uses a single operator's Linux runner. ChatGPT collects the brief and displays the contract. The operator approves its exact revision. The runner continues if the chat disconnects and stores the Git history, findings and evidence locally. Reopen a mission with its ID.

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

Inject the verifier key into the runner environment under the configured name. The endpoint must support Chat Completions with strict JSON Schema. The reviewer receives the approved assertions, scoped and cumulative diffs, and check evidence. The orchestrator, worker and browser-planning sessions use the selected primary model. Chromium and the CLI validation driver produce the observations. Only the scrutiny adapter reads the verifier key. An explicitly configured loopback model can be used for local testing with `{"provider":"local","model":"booking-qwen","url":"http://127.0.0.1:18941/v1"}`. Each mission pins its route when planned.

For an environment-managed installation, `{"provider":"chatgpt-plan"}` reads the model from `TASKGRAPH_MODEL`. A reviewer profile defined as `{}` reads `TASKGRAPH_SCRUTINY_MODEL`, `TASKGRAPH_SCRUTINY_MODEL_URL`, and `TASKGRAPH_SCRUTINY_MODEL_KEY`. The server can reopen existing missions before these are supplied. New missions require a configured route.

## Connect the plugin

For ChatGPT web, run the private endpoint on a persistent Linux host. Use one of these connection methods.

- **Secure MCP Tunnel.** Configure a dedicated tunnel for the intended workspace and operator. Point its stdio upstream at `taskgraph-mcp --stdio`. The tunnel client needs its own Platform runtime credential. Provide the worker's configuration and reviewer environment to the upstream process. [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
- **Authenticated HTTPS.** Inject a separate random bearer token of at least 32 bytes as `TASKGRAPH_MCP_TOKEN`. Run `taskgraph-mcp --http`. Forward HTTPS traffic for `/mcp` to `127.0.0.1:4318/mcp`, preserving Authorization. Set `TASKGRAPH_MCP_PORT` to select another local port. Choose bearer API-key authentication when connecting. Each person with this connection can operate the missions under its configured runner identity. Give another operator a separate runner, state directory and credentials.

In ChatGPT Plugins choose **+ → Add custom MCP server**, select the tunnel or HTTPS endpoint, and choose **Create as a plugin**. Verify the four tools below. Attach the bundled `run-mission` skill to that private connection. When importing an account package bound to an existing connection, package its verified **app** ID with `npm run plugin:package -- /path/to/new-release.zip --app VERIFIED_APP_ID`. The default package uses local stdio for a desktop client that can run the installed executable. [Connect and test in ChatGPT](https://developers.openai.com/plugins/deploy/connect-chatgpt)

## Use the same runner from Claude

In Claude Code, run these commands from the project where you want TaskGraph available. The default runner configuration is shared with the local ChatGPT plugin. Both clients can reopen the same mission ID.

```sh
claude mcp add --scope local --transport stdio taskgraph -- taskgraph-mcp --stdio
claude mcp get taskgraph
```

Once Claude reports **Connected**, ask it to call `get_mission` with the ID. For screenshots, ask it to call `review_mission` with the mission ID and `CONFIRM`. The same revision approval controls apply from either client. Using Claude as the chat client leaves the mission's primary and reviewer routes pinned to the approved configuration.

For Claude Desktop on a machine with the runner installed, add a `taskgraph` entry under `mcpServers` in its desktop configuration with the absolute path to `taskgraph-mcp` as `command` and `["--stdio"]` as `args`. A remote Claude client requires its own reachable connection to the runner. An OpenAI Secure MCP Tunnel is scoped to OpenAI products. [Claude Code MCP](https://code.claude.com/docs/en/mcp) · [Desktop client configuration](https://modelcontextprotocol.io/docs/develop/connect-local-servers)

## Run and review booking

Ask TaskGraph to plan the booking brief with the `independent` reviewer. `plan_mission` returns an ID immediately. The skill uses a stable request ID for retries. `get_mission` returns the proposed contract and revision after planning. Review the file scope, models and milestones, then explicitly approve. `approve_and_start` launches that revision once. The runner recovers unfinished work from disk when the service restarts.

`review_mission` returns the worker attempts, findings, commit IDs, assertion verdicts and model call counts. Ask for the `CONFIRM` assertion to see the last failed screenshot and the latest observation. If a dispatch is blocked, `get_mission` gives the reason. The existing Mission Control CLI supports clarification, resolution and resume for the registered ID. Use the same runner environment for these commands. [Operator controls](../README.md#run-a-mission)

Run `npm test` for the transport, credential and workflow checks. With a configured primary model and funded or local keyed verifier, the following acceptance test makes fresh model calls. It creates its own booking repository and mission, approves once, closes the MCP client, and waits for the runner to finish before reconnecting. It checks both final browser verdicts and the intermediate failure, then exports the screenshots and Git bundle to the printed directory.

```sh
TASKGRAPH_RUNNER_CONFIG=/path/to/runner.json TASKGRAPH_TEST_REVIEWER=independent npm run test:plugin:booking
```
