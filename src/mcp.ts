#!/usr/bin/env node
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { PluginRunner } from "./plugin-runner.ts";

function response(data: Record<string, unknown>) {
  return {
    structuredContent: data,
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}
export function missionServer(runner: PluginRunner) {
  const server = new McpServer({
    name: "taskgraph-missions",
    version: "0.1.0",
  });
  const write = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };
  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  };
  const id = z.uuid().describe("Mission ID returned by plan_mission");
  server.registerTool(
    "plan_mission",
    {
      description:
        "Queue a plan in a private Git clone. Reuse the same request_id when retrying. Poll get_mission for the exact proposal before asking the operator to approve.",
      annotations: write,
      inputSchema: {
        request_id: z.uuid(),
        project: z.enum(Object.keys(runner.config.projects)),
        brief: z.string().trim().min(1).max(24_000),
        reviewer_profile: z.enum(Object.keys(runner.config.reviewers)),
      },
    },
    ({ request_id, project, brief, reviewer_profile }) =>
      response(runner.plan(request_id, project, brief, reviewer_profile)),
  );
  server.registerTool(
    "approve_and_start",
    {
      description:
        "Launch this exact reviewed revision after explicit operator approval. Starts background model work, including calls to the selected external reviewer. Repeating an approved revision returns the same run.",
      annotations: write,
      inputSchema: {
        mission_id: id,
        revision: z.string().regex(/^[a-f0-9]{64}$/),
      },
    },
    async ({ mission_id, revision }) =>
      response(await runner.approve(mission_id, revision)),
  );
  server.registerTool(
    "get_mission",
    {
      description:
        "Read mission progress, approval state, pending proposal, and any operator blocker by mission ID.",
      annotations: read,
      inputSchema: { mission_id: id },
    },
    ({ mission_id }) => response(runner.status(mission_id)),
  );
  server.registerTool(
    "review_mission",
    {
      description:
        "Read assertion evidence, worker and repair commits, findings, and model call counts. Supply an assertion ID to see its last failed and latest browser screenshots.",
      annotations: read,
      inputSchema: {
        mission_id: id,
        assertion_id: z.string().min(1).max(64).optional(),
      },
    },
    ({ mission_id, assertion_id }) => {
      const { result, images } = runner.review(mission_id, assertion_id);
      const out = response(result);
      return { ...out, content: [...out.content, ...images] };
    },
  );
  return server;
}

export function missionHttp(runner: PluginRunner, token: string) {
  if (Buffer.byteLength(token) < 32)
    throw new Error(
      "Set TASKGRAPH_MCP_TOKEN to a private runner token of at least 32 bytes",
    );
  const digest = (text: string) => createHash("sha256").update(text).digest();
  const expected = digest("Bearer " + token);
  return createServer(async (req, res) => {
    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.origin && req.headers.origin !== "https://chatgpt.com") {
      res.writeHead(403).end();
      return;
    }
    if (!timingSafeEqual(digest(req.headers.authorization || ""), expected)) {
      res
        .writeHead(401, {
          "WWW-Authenticate": 'Bearer realm="TaskGraph Missions"',
        })
        .end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    const mcp = missionServer(runner);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.once("close", () => {
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}

if (import.meta.main) {
  try {
    const config =
      process.env.TASKGRAPH_RUNNER_CONFIG ||
      join(homedir(), ".config", "taskgraph", "runner.json");
    const runner = new PluginRunner(config);
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--stdio")
      await missionServer(runner).connect(new StdioServerTransport());
    else if (!args.length || (args.length === 1 && args[0] === "--http")) {
      const port = Number(process.env.TASKGRAPH_MCP_PORT ?? 4318);
      const server = missionHttp(runner, process.env.TASKGRAPH_MCP_TOKEN ?? "");
      server.listen(port, "127.0.0.1", () =>
        console.error("TaskGraph listening on 127.0.0.1:" + port + "/mcp"),
      );
    } else throw new Error("Use taskgraph-mcp --http or --stdio");
    runner.recover();
    setInterval(() => runner.recover(), 30_000).unref();
  } catch (e) {
    console.error(e instanceof Error ? e.message : "Runner startup failed");
    process.exitCode = 1;
  }
}
