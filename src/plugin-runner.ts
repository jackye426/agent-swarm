import { attachSource } from "./review-evidence.ts";
import { submitOrder, type WorkflowChoice } from "./workflow.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { modelEndpoint } from "./agent.ts";
import {
  assignAgent,
  checkClientVersion,
  clientPlanSchema,
  clientView,
  submitPlan,
} from "./client-orchestration.ts";
import { checkout, safePath } from "./git.ts";
import { draftTree, projectName, ProjectCatalog } from "./project-catalog.ts";
import {
  control,
  initialize,
  proposalDigest,
  recoverPrepared,
  validateProjectCheckout,
} from "./mission.ts";
import { ensureJob } from "./plugin-job.ts";
import { enableDelegation } from "./delegation.ts";
import { activeWorker, missionMessages, openQuestions, postMessage, type MessageBody } from "./mission-messages.ts";
import { registerMission } from "./registry.ts";
import { missionReview } from "./review.ts";
import { Store } from "./store.ts";
import { QuestionEvents, workflowEvent } from "./question-events.ts";
import type {
  DispatchRole,
  Mission,
  MissionRouting,
  Project,
} from "./types.ts";

const label = projectName;
const model = z.string().trim().min(1);
const configSchema = z.strictObject({
  stateDir: z.string().min(1),
  githubOwners: z.array(z.string().regex(/^[A-Za-z0-9-]+$/)).default([]),
  projects: z.record(
    label,
    z.strictObject({
      repo: z.string().min(1),
      manifest: z.string().min(1).optional(),
    }),
  ),
  primary: z.discriminatedUnion("provider", [
    z.strictObject({
      provider: z.literal("chatgpt-plan"),
      model: model.optional(),
    }),
    z.strictObject({
      provider: z.literal("local"),
      model,
      url: z.string().url(),
    }),
  ]),
  reviewers: z.record(
    label,
    z.strictObject({
      model: model.optional(),
      url: z.string().url().optional(),
      keyEnv: z
        .string()
        .regex(/^[A-Z_][A-Z0-9_]*$/)
        .default("TASKGRAPH_SCRUTINY_MODEL_KEY"),
    }),
  ),
});
function view(store: Store, assignmentId?: string, paths?: string[]) {
  store.db.exec("BEGIN");
  try {
    const m = store.readState();
    const messages = m.approved ? missionMessages(store, m.approved) : [];
    const worker = m.project && m.approved ? activeWorker(store) : undefined;
    const parallelWorkers=m.order?.assignments?.filter(a=>a.role==="worker").map(a=>a.id)??[];
    const planning = !m.project
      ? {
          brief: m.brief,
          project_manifest: null,
          available_roles: [],
          requires: "scope_mission",
          inventory: draftTree(join(store.dir, "repo.git"), m.head, paths),
        }
      : m.client
        ? clientView(store, m, assignmentId, paths)
        : {};
    return {
      mission_id: m.id,
      version: m.version,
      conversation: { latest: messages.slice(-5), open_questions: openQuestions(messages)
        .filter(q => q.assignment === null || q.assignment === worker?.id || parallelWorkers.includes(q.assignment)).map(q =>
        ({ id: q.id, assignment: q.assignment, sender: q.sender, text: q.text })) },
      orchestration: m.client && !("delegation" in m && m.delegation?.revision === m.revision) ? "client" : "hosted-orchestrator",
      ...planning,
      project: m.routing?.project ?? m.client?.project,
      stage: m.stage,
      revision: m.revision || null,
      approved: m.approved,
      commit: m.head,
      milestone: m.milestones[m.milestone]?.title ?? null,
      paused: m.paused,
      blocked: m.blocked,
      reviewer_profile:
        m.routing?.reviewer.profile ?? m.client?.reviewerProfile,
      reviewer_model: m.routing?.reviewer.model,
      primary_model: m.routing?.primary.model,
      primary_provider: m.routing?.primary.provider,
      proposal:
        m.stage === "approval"
          ? {
              brief: m.brief,
              starting_commit: m.proposalBase,
              contract: m.contract,
              milestones: m.milestones,
              project_manifest: m.project,
            }
          : undefined,
    };
  } finally {
    store.db.exec("COMMIT");
  }
}

export class PluginRunner {
  config: z.infer<typeof configSchema>;
  state: string;
  index: DatabaseSync;
  catalog: ProjectCatalog;
  questions: QuestionEvents;
  observations: QuestionEvents;
  private observationDb: DatabaseSync;
  constructor(configPath: string) {
    const base = dirname(resolve(configPath));
    this.config = configSchema.parse(
      JSON.parse(readFileSync(configPath, "utf8")),
    );
    for (const p of Object.values(this.config.projects)) {
      p.repo = resolve(base, p.repo);
      if (p.manifest) p.manifest = resolve(base, p.manifest);
    }
    if (
      (!Object.keys(this.config.projects).length &&
        !this.config.githubOwners.length) ||
      !Object.keys(this.config.reviewers).length
    )
      throw new Error("Configure at least one project and one reviewer");
    if (this.config.primary.provider === "local")
      modelEndpoint(this.config.primary.url, true);
    for (const reviewer of Object.values(this.config.reviewers))
      if (reviewer.url) modelEndpoint(reviewer.url);
    this.state = resolve(base, this.config.stateDir);
    mkdirSync(this.state, { recursive: true, mode: 0o700 });
    this.index = new DatabaseSync(join(this.state, "plugin.sqlite"));
    this.index.exec(
      "PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS requests (request TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, mission TEXT UNIQUE NOT NULL, directory TEXT UNIQUE NOT NULL)",
    );
    this.catalog = new ProjectCatalog(
      this.config.projects,
      this.config.githubOwners,
      this.state,
      this.index,
    );
    this.observationDb = new DatabaseSync(join(this.state,"observation-events.sqlite"));
    this.observations = new QuestionEvents(this.observationDb,id=>this.open(id),undefined,workflowEvent);
    this.questions = new QuestionEvents(this.index, id => this.open(id));
  }
  open(id: string) {
    const row = this.index
      .prepare("SELECT directory FROM requests WHERE mission=?")
      .get(id);
    if (!row) throw new Error("Unknown plugin mission");
    const store = new Store(String(row.directory));
    if (store.readState().id === id) return store;
    store.close();
    throw new Error("Mission directory identity changed");
  }
  recover() {
    this.questions.recover();
    this.observations.recover();
    for (const row of this.index
      .prepare("SELECT mission FROM requests")
      .all()) {
      let store: Store | undefined;
      try {
        store = this.open(String(row.mission));
        ensureJob(store);
      } catch (e) {
        console.error(
          "Unable to reopen mission " +
            row.mission +
            ": " +
            (e as Error).message,
        );
      } finally {
        store?.close();
      }
    }
  }
  private routes(project: string, profile: string): MissionRouting {
    const selected = this.config.primary;
    const reviewer = this.config.reviewers[profile];
    if (!reviewer)
      throw new Error("The registered reviewer profile is unavailable");
    const primaryModel = selected.model || process.env.TASKGRAPH_MODEL;
    const reviewModel = reviewer.model || process.env.TASKGRAPH_SCRUTINY_MODEL;
    const reviewUrl = reviewer.url || process.env.TASKGRAPH_SCRUTINY_MODEL_URL;
    if (!primaryModel)
      throw new Error(
        "Select a primary model in runner.json or TASKGRAPH_MODEL",
      );
    if (!reviewModel || !reviewUrl)
      throw new Error(
        "Configure this reviewer or set TASKGRAPH_SCRUTINY_MODEL and TASKGRAPH_SCRUTINY_MODEL_URL on the runner",
      );
    modelEndpoint(reviewUrl);
    return {
      project,
      primary: { ...selected, model: primaryModel },
      reviewer: {
        profile,
        model: reviewModel,
        url: reviewUrl,
        keyEnv: reviewer.keyEnv,
      },
    };
  }
  plan(
    request: string,
    project: string,
    brief: string,
    profile: string,
    mode?: "client",
  ) {
    if (!Object.hasOwn(this.config.reviewers, profile))
      throw new Error("Unknown registered project or reviewer profile");
    const source = this.catalog.source(project);
    brief = brief.trim();
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify(
          mode ? [project, brief, profile, mode] : [project, brief, profile],
        ),
      )
      .digest("hex");
    let store: Store | undefined;
    this.index.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.index
        .prepare("SELECT mission,fingerprint FROM requests WHERE request=?")
        .get(request);
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new Error(
            "This request ID already belongs to a different brief, project, reviewer or orchestration mode",
          );
        store = this.open(String(previous.mission));
      } else {
        const routing = mode ? undefined : this.routes(project, profile);
        if (routing && !process.env[routing.reviewer.keyEnv])
          throw new Error("The configured reviewer key is unavailable");
        store = initialize(
          join(this.state, randomUUID()),
          source.repo,
          { text: brief },
          source.manifest,
          routing,
          mode ? { project, reviewerProfile: profile } : undefined,
        );
        this.index
          .prepare("INSERT INTO requests VALUES (?,?,?,?)")
          .run(request, fingerprint, store.readState().id, store.dir);
        registerMission(store);
      }
      this.index.exec("COMMIT");
    } catch (e) {
      this.index.exec("ROLLBACK");
      store?.close();
      throw e;
    }
    try {
      ensureJob(store);
      return view(store);
    } finally {
      store.close();
    }
  }
  async approve(id: string, revision: string) {
    const store = this.open(id);
    try {
      const current = store.read();
      if (current.revision !== revision)
        throw new Error("The requested revision is stale");
      if (current.approved !== revision) {
        try {
          await control(store, "approve", [revision]);
        } catch (e) {
          if (store.read().approved !== revision) throw e;
        }
      }
      ensureJob(store);
      return view(store);
    } finally {
      store.close();
    }
  }
  status(id: string, assignmentId?: string, paths?: string[]) {
    const store = this.open(id);
    try {
      return view(store, assignmentId, paths);
    } finally {
      store.close();
    }
  }
  async scope(id: string, version: number, project: Project) {
    const store = this.open(id);
    try {
      return await store.exclusive(async () => {
        const draft = store.readState();
        if (
          !draft.client?.perMissionScope ||
          draft.stage !== "draft" ||
          draft.version !== version
        )
          throw new Error(
            "Only the current draft of a project with per-mission scope can accept a manifest",
          );
        validateProjectCheckout(checkout(store.dir, draft.head), project);
        store.persist({ ...draft, project }, "project_scoped", {
          commit: draft.head,
        });
        return view(store);
      });
    } finally {
      store.close();
    }
  }
  submit(
    id: string,
    version: number,
    proposal: z.infer<typeof clientPlanSchema>,
  ) {
    return this.editClient(id, version, undefined, (store, m) => {
      const client = m.client!;
      m.routing = this.routes(client.project, client.reviewerProfile);
      submitPlan(store, m, proposal);
    });
  }
  async editClient(
    id: string,
    version: number,
    revision: string | undefined,
    edit: (store: Store, m: Mission) => void,
  ) {
    const store = this.open(id);
    try {
      return await store.exclusive(async () => {
        recoverPrepared(store);
        const m = store.read();
        checkClientVersion(m, version);
        if (
          revision !== undefined &&
          (revision !== m.approved || proposalDigest(m) !== revision)
        )
          throw new Error("The requested revision is stale or unapproved");
        edit(store, m);
        return view(store);
      });
    } finally {
      store.close();
    }
  }
  async workflow(id: string, version: number, revision: string, request: string, choice: WorkflowChoice) {
    const store = this.open(id);
    try {
      const order = await submitOrder(store, {id:request, version, revision, by:"mission-control", choice});
      ensureJob(store);
      return order;
    } finally { store.close(); }
  }
  async delegate(id: string, version: number, revision: string) {
    const store = this.open(id);
    try {
      await store.exclusive(async () => {
        const m = store.read();
        if (m.revision !== revision || !m.approved || m.approved !== revision)
          throw new Error("The requested delegation revision is stale");
        if (m.delegation?.revision === revision) return;
        checkClientVersion(m, version);
        enableDelegation(store, m);
      });
      ensureJob(store);
      return view(store);
    } finally { store.close(); }
  }
  async attachReviewSource(id: string, revision: string, input: Parameters<typeof attachSource>[2]) {
    const store = this.open(id);
    try { return await attachSource(store, revision, input); }
    finally { store.close(); }
  }
  sendMessage(id: string, revision: string, assignment: string | null, request: string, body: MessageBody) {
    const store = this.open(id);
    try {
      return postMessage(store, revision, assignment, "orchestrator", "active-chat", request, body);
    } finally { store.close(); }
  }
  readMessages(id: string, revision: string, after: number) {
    const store = this.open(id);
    try {
      return { messages: missionMessages(store, revision, after, 100) };
    } finally { store.close(); }
  }
  async dispatch(
    id: string,
    version: number,
    revision: string,
    role: DispatchRole,
    feature?: string,
  ) {
    const store = this.open(id);
    try {
      const assigned = await assignAgent(
        store,
        version,
        revision,
        role,
        feature,
      );
      ensureJob(store);
      return view(store, assigned.id);
    } finally {
      store.close();
    }
  }
  review(id: string, assertion?: string) {
    const store = this.open(id);
    try {
      const report = missionReview(store, assertion);
      const traces = report.traces.map((t) => ({
        assertion: t.assertion,
        revision: t.revision,
        approvals: t.approvals,
        features: t.features,
        findings: t.findings,
        validation: t.validation,
        attempts: t.attempts.map((a) => ({
          feature: a.feature,
          session: a.session,
          status: a.status,
          candidate: a.candidate,
        })),
      }));
      const usage = store.db
        .prepare(
          "SELECT json_extract(data,'$.role') AS role, json_extract(data,'$.provider') AS provider, json_extract(data,'$.model') AS model, count(*) AS calls FROM events WHERE kind='model_request' GROUP BY role,provider,model",
        )
        .all();
      const images: { type: "image"; mimeType: "image/png"; data: string }[] =
        [];
      if (assertion) {
        const browser = traces
          .flatMap((t) => t.validation)
          .filter((v) => v.role === "browser" && v.evidence);
        for (const observation of new Set([
          browser.findLast((v) => v.verdict === "fail"),
          browser.at(-1),
        ])) {
          if (
            !observation?.evidence?.startsWith("evidence/") ||
            !observation.evidence.endsWith(".png")
          )
            continue;
          images.push({
            type: "image",
            mimeType: "image/png",
            data: readFileSync(
              safePath(store.dir, observation.evidence),
            ).toString("base64"),
          });
        }
      }
      return {
        result: {
          mission_id: id,
          stage: report.stage,
          commit: report.head,
          approved: report.approved,
          through_event: report.throughEvent,
          model_calls: usage,
          workflow_orders: store.db.prepare("SELECT seq,at,kind,data FROM events WHERE kind IN ('workflow_order','workflow_result','workflow_error','workflow_rejected') ORDER BY seq").all().map(r=>({...r,data:JSON.parse(String(r.data))})),
          handoff_decisions: store.db.prepare(
            "SELECT seq,at,data FROM events WHERE kind='orchestrator_decision' ORDER BY seq",
          ).all().map(row => ({ seq: row.seq, at: row.at, ...JSON.parse(String(row.data)) })),
          traces,
        },
        images,
      };
    } finally {
      store.close();
    }
  }
  close() {
    this.questions.close();
    this.observations.close();
    this.observationDb.close();
    this.index.close();
  }
}
