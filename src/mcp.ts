#!/usr/bin/env node
import { sourceInput } from "./review-evidence.ts";
import { questionDefinition,workflowDefinition,workflowEvent } from "./question-events.ts";
import { workflowChoice } from "./workflow.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { PluginRunner } from "./plugin-runner.ts";
import {
  clientPlanSchema,
  decideFinding,
  decisionSchema,
  repairSchema,
  submitCorrection,
} from "./client-orchestration.ts";
import { dispatchRoles, projectSchema } from "./types.ts";
import { githubRepository, projectName } from "./project-catalog.ts";
import { messageBody } from "./mission-messages.ts";

function response(data: Record<string, unknown>) {
  return {
    structuredContent: data,
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}
export function missionServer(runner: PluginRunner) {
  const server = new McpServer(
    { name: "taskgraph-missions", version: "0.2.0" },
    {
      instructions:
        "Orchestrate new missions in this chat. Start with open_mission, author and submit the plan, and obtain the operator's approval of its exact revision. Use mission_decision to choose assignments, review saved checkpoints, adopt work and sign off. Use plan_mission only for an explicitly unattended mission.",
    },
  );
  const write = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };
  // The current SDK predates MCP Events but preserves additional capabilities on the wire.
  const eventCapabilities: ServerCapabilities & {events: Record<string, never>} = {events:{}};
  server.server.registerCapabilities(eventCapabilities);
  server.server.fallbackRequestHandler = async request => {
    if(request.method==="events/list") return {events:[questionDefinition,workflowDefinition]};
    const service=request.params?.name===workflowEvent?runner.observations:runner.questions;
    return service.handle(request.method,request.params);
  };
  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  };
  const id = z
    .uuid()
    .describe("Mission ID returned when opening or planning the mission");
  const revision = z.string().regex(/^[a-f0-9]{64}$/);
  const version = z
    .number()
    .int()
    .nonnegative()
    .describe("Current mission version from get_mission");
  const create = {
    request_id: z.uuid(),
    project: projectName.describe(
      "Project name from list_projects or register_project",
    ),
    brief: z.string().trim().min(1).max(24_000),
    reviewer_profile: z.enum(Object.keys(runner.config.reviewers)),
  };
  server.registerTool(
    "list_projects",
    {
      description:
        "List the current registered projects and GitHub owners enabled for registration.",
      annotations: read,
      inputSchema: {},
    },
    () => response(runner.catalog.list()),
  );
  server.registerTool(
    "register_project",
    {
      description:
        "Register a GitHub repository for chat-led missions. Use a unique project name and an enabled GitHub owner. Repeating the same registration returns the existing project.",
      annotations: write,
      inputSchema: { project: projectName, repository: githubRepository },
    },
    async ({ project, repository }) =>
      response(await runner.catalog.register(project, repository)),
  );
  server.registerTool(
    "scope_mission",
    {
      description:
        "Set the file scope, project skill, start command and checks for a draft that requires scope_mission. Use get_mission with repository directories to see more names. Submit the plan separately for approval.",
      annotations: { ...write, idempotentHint: false },
      inputSchema: { mission_id: id, version, manifest: projectSchema },
    },
    async ({ mission_id, version, manifest }) =>
      response(await runner.scope(mission_id, version, manifest)),
  );
  server.registerTool(
    "open_mission",
    {
      description:
        "Start a chat-led mission. Returns the pinned repository, manifest and planning context. You author the contract and choose every agent. Reuse request_id on retry.",
      annotations: write,
      inputSchema: create,
    },
    ({ request_id, project, brief, reviewer_profile }) =>
      response(
        runner.plan(request_id, project, brief, reviewer_profile, "client"),
      ),
  );
  server.registerTool(
    "submit_plan",
    {
      description:
        "Submit the contract and milestones for an open mission. The runner checks the scope and runs the worker baseline on the pinned commit before returning a revision for approval. A failed baseline returns the command, commit and failure output.",
      annotations: write,
      inputSchema: { mission_id: id, version, ...clientPlanSchema.shape },
    },
    async ({ mission_id, version, ...proposal }) =>
      response(await runner.submit(mission_id, version, proposal)),
  );
  server.registerTool(
    "plan_mission",
    {
      description:
        "Explicitly unattended mode only. Delegate planning and all subsequent agent assignments to the runner. For chat orchestration use open_mission.",
      annotations: write,
      inputSchema: create,
    },
    ({ request_id, project, brief, reviewer_profile }) =>
      response(runner.plan(request_id, project, brief, reviewer_profile)),
  );
  server.registerTool(
    "approve_and_start",
    {
      description:
        "Record explicit human approval for this exact revision. A chat-led mission then waits for your dispatch_agent call. An unattended mission starts its background run.",
      annotations: write,
      inputSchema: {
        mission_id: id,
        revision,
      },
    },
    async ({ mission_id, revision }) =>
      response(await runner.approve(mission_id, revision)),
  );
  const approved = { mission_id: id, version, revision };
  server.registerTool("mission_decision", {
    description: "Record Mission Control's next decision. Read get_mission.workflow for saved worker sessions, exact candidates, independent reports and earlier orders. A review can address a partial handoff before adopting it. Use the same request_id on a transport retry.",
    annotations: write, inputSchema: {...approved, request_id:z.uuid(), choice:workflowChoice},
  }, async ({mission_id,version,revision,request_id,choice}) =>
    response(await runner.workflow(mission_id,version,revision,request_id,choice)));
  server.registerTool("attach_review_source", {
    description: "Attach independently collected primary JSON records for scrutiny on an approved revision. Supply the observer or artifact origin and the exact JSON. Use immutable names. Attach before dispatching review.",
    annotations: write, inputSchema: { mission_id: id, revision, ...sourceInput.shape },
  }, async ({mission_id, revision, ...input}) => response(await runner.attachReviewSource(mission_id, revision, input)));
  server.registerTool("send_mission_message", {
    description: "Start a conversation with a worker or reply while it runs. Use assignment_id to address the active worker, or omit it for mission-wide guidance. Set reply_to to the question ID when answering. Reuse request_id on a transport retry.",
    annotations: write,
    inputSchema: { mission_id: id, revision, assignment_id: z.uuid().optional(), request_id: z.uuid(), ...messageBody.shape },
  }, ({ mission_id, revision, assignment_id, request_id, ...body }) =>
    response(runner.sendMessage(mission_id, revision, assignment_id ?? null, request_id, body)));
  server.registerTool("read_mission_messages", {
    description: "Read the timestamped conversation in order. Pass the last seq as after to read the next page.",
    annotations: read,
    inputSchema: { mission_id: id, revision, after: z.number().int().nonnegative().default(0) },
  }, ({ mission_id, revision, after }) => response(runner.readMessages(mission_id, revision, after)));
  server.registerTool(
    "delegate_mission",
    {
      description: "Authorize the hosted model orchestrator to own the remaining workflow decisions for this revision. Read progress in get_mission.",
      annotations: write,
      inputSchema: approved,
    },
    async ({ mission_id, version, revision }) => response(await runner.delegate(mission_id, version, revision)),
  );
  server.registerTool(
    "dispatch_agent",
    {
      description:
        "Assign one fresh agent on the approved commit. Choose an available role and, for a worker, an eligible feature_id. Either validator may go first. The assignment continues if you disconnect. Retry with identical arguments to recover the same receipt.",
      annotations: write,
      inputSchema: {
        ...approved,
        role: z.enum(dispatchRoles),
        feature_id: z.string().min(1).optional(),
      },
    },
    async ({ mission_id, version, revision, role, feature_id }) =>
      response(
        await runner.dispatch(mission_id, version, revision, role, feature_id),
      ),
  );
  server.registerTool(
    "submit_correction",
    {
      description:
        "Author a scoped repair after failed milestone validation. The runner binds it to the failed assertions and current commit. Dispatch its worker separately.",
      annotations: write,
      inputSchema: { ...approved, feature: repairSchema },
    },
    async ({ mission_id, version, revision, feature }) =>
      response(
        await runner.editClient(mission_id, version, revision, (store, m) =>
          submitCorrection(store, m, feature),
        ),
      ),
  );
  server.registerTool(
    "decide_finding",
    {
      description:
        "Decide an open triage finding with a reason. Retry unfinished work, follow up or dismiss an advisory, or ask the operator. Required failures need a repair and independent verification.",
      annotations: write,
      inputSchema: { ...approved, ...decisionSchema.shape },
    },
    async ({ mission_id, version, revision, ...input }) =>
      response(
        await runner.editClient(mission_id, version, revision, (store, m) =>
          decideFinding(store, m, input),
        ),
      ),
  );
  server.registerTool(
    "resume_mission",
    {
      description:
        "Clear an operational blocker after its cause is addressed and record the reason. Read the available roles and assign a fresh agent separately.",
      annotations: write,
      inputSchema: { ...approved, reason: z.string().trim().min(1).max(4000) },
    },
    async ({ mission_id, version, revision, reason }) =>
      response(
        await runner.editClient(mission_id, version, revision, (store, m) => {
          if (!m.blocked)
            throw new Error(
              "No pending operational blocker",
            );
          m.blocked = null;
          store.persist(m, "resume", {
            revision,
            candidate: m.head,
            stage: m.stage,
            args: [reason],
          });
        }),
      ),
  );
  server.registerTool(
    "get_mission",
    {
      description:
        "Read progress, eligible agents, open findings and the latest assignment result. Supply assignment_id for an older handoff or validator report. To inspect planning or repair context request up to four paths from the inventory.",
      annotations: read,
      inputSchema: {
        mission_id: id,
        assignment_id: z.uuid().optional(),
        paths: z.array(z.string().min(1)).max(4).optional(),
      },
    },
    ({ mission_id, assignment_id, paths }) =>
      response(runner.status(mission_id, assignment_id, paths)),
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
  const chatOrigins = new Set(["https://chatgpt.com", "https://claude.ai"]);
  return createServer(async (req, res) => {
    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.origin && !chatOrigins.has(req.headers.origin)) {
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
