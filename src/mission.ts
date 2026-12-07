import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Agent } from "./agent.ts";
import { z } from "zod";
import { checkout, git, makeRepo, readText } from "./git.ts";
import { scrutinize, userTest, workFeature } from "./roles.ts";
import { browserProbe } from "./sandbox.ts";
import { Store } from "./store.ts";
import { observeFixture } from "./node-test.ts";
import {
  assertionSchema,
  contractSchema,
  currentReport,
  decompositionSchema,
  dueAssertions,
  featureSchema,
  featureTestFixture,
  initialScope,
  projectSchema,
  unique,
  validatePlan,
  validateResults,
  type Feature,
  type Mission,
  type Role,
} from "./types.ts";

export function initialize(
  dir: string,
  source: string,
  briefFile: string,
  config: string,
) {
  const project = projectSchema.parse(JSON.parse(readFileSync(config, "utf8")));
  const fixtureModules = [
    ...new Set(
      [
        ...Object.values(project.initialTestFixtures ?? {}),
        ...Object.values(project.correctiveTestFixtures ?? {}),
      ].map((fixture) => fixture.module),
    ),
  ];
  unique(
    [
      ...project.productFiles,
      ...project.testFiles,
      ...project.contextFiles,
      ...Object.values(project.skills),
      ...fixtureModules,
    ],
    "project path",
  );
  if (
    Object.values(project.initialFileScopes ?? {})
      .flat()
      .some((p) => !project.productFiles.includes(p))
  )
    throw new Error("Initial file scope exceeds the project manifest");
  const brief = readFileSync(briefFile, "utf8").trim();
  if (!brief || brief.length > 24_000)
    throw new Error("Expected a brief of 1–24000 characters");
  const src = realpathSync(source);
  dir = join(realpathSync(dirname(resolve(dir))), basename(resolve(dir)));
  if (dir === src || dir.startsWith(src + sep))
    throw new Error("Store the mission outside the source checkout");
  mkdirSync(dir, { mode: 0o700 });
  let store: Store | undefined;
  try {
    const id = randomUUID(),
      branch = "mission/" + id;
    const head = makeRepo(dir, src, branch);
    const work = checkout(dir, head);
    for (const path of [
      ...project.contextFiles,
      ...Object.values(project.skills),
      ...fixtureModules,
    ])
      readText(work, path);
    store = new Store(dir, true);
    const m: Mission = {
      id,
      branch,
      base: head,
      proposalBase: head,
      head,
      version: 0,
      brief,
      project,
      stage: "draft",
      blocked: null,
      paused: false,
      revision: "",
      approved: null,
      contract: { assertions: [] },
      milestones: [],
      milestone: 0,
      corrections: [],
      handoffs: [],
      reports: [],
      models: {},
    };
    store.persist(m, "created", { head, branch });
    return store;
  } catch (e) {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
export function proposalDigest(m: Mission) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        brief: m.brief,
        contract: m.contract,
        milestones: m.milestones,
        project: m.project,
        proposalBase: m.proposalBase,
      }),
    )
    .digest("hex");
}
async function draft(store: Store, m: Mission) {
  const planner = new Agent(
    store,
    m,
    "orchestrator",
    "Collaborate on the user's bounded goal. Define an independently observable contract before decomposing the work. Use supplied names and exact expected visible text.",
  );
  if (!m.contract.assertions.length) {
    const scope = await planner.ask(
      "If an essential product decision is missing, return concise questions. If the brief is specific, return an empty questions array and draft behavioral assertions. Each outcome must describe a user's action and its observable result in a complete sentence. Use the requested IDs and EXACT visible text. Set afterReload to true only when persistence is requested. Do not decompose features yet.\n" +
        m.brief,
      z.object({
        questions: z.array(z.string()),
        assertions: z.array(assertionSchema),
      }),
    );
    if (scope.questions.length) {
      m.blocked = "Operator clarification: " + scope.questions.join(" ");
      store.persist(m, "clarification_requested", scope.questions);
      return;
    }
    m.contract = contractSchema.parse({ assertions: scope.assertions });
    unique(
      m.contract.assertions.map((a) => a.id),
      "assertion ID",
    );
    store.persist(m, "contract_drafted", m.contract);
  }
  const work = checkout(store.dir, m.head);
  const preview = browserProbe(work, m.project.start, [], "", false);
  store.event("qa_preflight", {
    candidate: m.head,
    command: m.project.start,
    page: preview.page,
  });
  const context = Object.fromEntries(
    m.project.contextFiles.map((p) => [p, readText(work, p)]),
  );
  const plan = await planner.ask(
    "Decompose this already written contract in the requested milestone order. Each feature gets a unique ID, an available skill, at least one existing assertion ID and only earlier feature IDs in dependsOn. Choose only the specific allowed files needed for that feature.\n" +
      JSON.stringify({
        brief: m.brief,
        contract: m.contract,
        availableSkills: Object.keys(m.project.skills),
        availableProductFiles: m.project.productFiles,
        initialFileScopes: m.project.initialFileScopes,
        context,
      }),
    decompositionSchema,
  );
  for (const feature of plan.milestones.flatMap((s) => s.features)) {
    const scope = initialScope(feature, m.project);
    const proposed = feature.files;
    feature.files = proposed.filter((p) => scope.has(p));
    if (feature.files.length !== proposed.length)
      store.event("proposal_file_scope", {
        feature: feature.id,
        proposed,
        effective: feature.files,
      });
  }
  validatePlan(m.contract, plan.milestones, m.project);
  m.milestones = plan.milestones;
  m.stage = "approval";
  m.revision = proposalDigest(m);
  store.saveProposal(m);
}
export function recoverPrepared(store: Store) {
  const next = store.prepared();
  if (!next) return;
  const previous = store.read(),
    bare = join(store.dir, "repo.git"),
    ref = "refs/heads/" + previous.branch;
  const observed = git(bare, "rev-parse", ref);
  if (observed === previous.head)
    git(bare, "update-ref", ref, next.head, previous.head);
  else if (observed !== next.head)
    throw new Error("Mission branch diverged during recovery");
  store.accept(next);
}
function currentFeatures(m: Mission): Feature[] {
  return [
    ...m.milestones[m.milestone].features,
    ...m.corrections.filter((f) => f.milestoneIndex === m.milestone),
  ];
}
function pending(m: Mission) {
  const done = new Set(
    m.handoffs
      .filter((h) => h.revision === m.revision)
      .map((h) => h.feature.id),
  );
  return currentFeatures(m).filter((f) => !done.has(f.id));
}
async function runWorker(store: Store, m: Mission) {
  const feature = pending(m)[0];
  if (!feature) throw new Error("No eligible feature");
  const completed = new Set(
    m.handoffs
      .filter((h) => h.revision === m.revision)
      .map((h) => h.feature.id),
  );
  if (!feature.dependsOn.every((d) => completed.has(d)))
    throw new Error("Feature preconditions are unsatisfied for " + feature.id);
  const handoff = await workFeature(
    store,
    m,
    checkout(store.dir, m.head),
    feature,
  );
  m.handoffs.push(handoff);
  m.head = handoff.candidate;
  if (!pending(m).length) m.stage = "scrutiny";
  store.prepare(m, handoff);
  recoverPrepared(store);
}
async function correct(store: Store, m: Mission) {
  const fixes = m.corrections.filter((f) => f.milestoneIndex === m.milestone);
  if (fixes.length >= m.project.maxCorrections)
    throw new Error("Correction limit reached; operator decision required");
  const findings = [
    currentReport(m, "scrutiny"),
    currentReport(m, "browser"),
  ].flatMap((r) => r?.results.filter((x) => x.verdict === "fail") || []);
  if (!findings.length) throw new Error("No actionable findings");
  const required = [...new Set(findings.map((x) => x.id))];
  const fixture = featureTestFixture(
    { fulfills: required, fixFor: m.head },
    m.project,
  );
  const planner = new Agent(
    store,
    m,
    "orchestrator",
    "Turn independent findings into one narrowly scoped corrective feature. Keep the original contract and all earlier behavior.",
  );
  const work = checkout(store.dir, m.head);
  const product = Object.fromEntries(
    m.project.productFiles.map((p) => [p, readText(work, p, true)]),
  );
  const completed = m.handoffs
    .filter((h) => h.revision === m.revision)
    .map((h) => h.feature.id);
  const proposal = await planner.ask(
    "Design a uniquely named corrective feature that resolves the supplied findings. Describe the behavior at the actual inputs observed on this candidate. Choose the responsible product files and describe how to verify the change. The runner attaches the failed assertion IDs and candidate commit. Use only completed features as dependencies.\n" +
      JSON.stringify({
        contract: m.contract,
        failedAssertionIds: required,
        findings,
        observedExamples: fixture ? observeFixture(work, fixture) : undefined,
        product,
        completed,
        skills: Object.keys(m.project.skills),
      }),
    featureSchema.omit({ fulfills: true }).extend({
      skill: z.enum(Object.keys(m.project.skills)),
      files: z.array(z.enum(m.project.productFiles)).min(1),
      dependsOn: z.array(z.enum(completed)),
    }),
  );
  const feature = { ...proposal, fulfills: required };
  const all = [...m.milestones.flatMap((s) => s.features), ...m.corrections];
  if (
    all.some((f) => f.id === feature.id) ||
    feature.dependsOn.some(
      (id) =>
        !m.handoffs.some(
          (h) => h.feature.id === id && h.revision === m.revision,
        ),
    )
  )
    throw new Error("Invalid corrective feature ID or dependency");
  m.corrections.push({
    ...feature,
    fixFor: m.head,
    milestoneIndex: m.milestone,
  });
  m.stage = "worker";
  store.persist(m, "corrective_feature", m.corrections.at(-1));
}
export async function step(store: Store, expectedVersion?: number) {
  return store.exclusive(async () => {
    recoverPrepared(store);
    const m = store.read();
    if (expectedVersion !== undefined && expectedVersion !== m.version)
      return m;
    if (
      store.db.prepare("SELECT 1 FROM signal WHERE name='pause'").get() &&
      !m.paused
    ) {
      m.paused = true;
      store.persist(m, "paused");
    }
    if (
      m.paused ||
      m.blocked ||
      m.stage === "approval" ||
      m.stage === "complete"
    )
      return m;
    const previous = store.db
      .prepare(
        "SELECT kind,data FROM events WHERE kind IN ('dispatch_started','dispatch_finished','dispatch_interrupted') ORDER BY seq DESC LIMIT 1",
      )
      .get();
    if (previous?.kind === "dispatch_started")
      store.event("dispatch_interrupted", JSON.parse(String(previous.data)));
    const dispatch = {
      id: randomUUID(),
      stage: m.stage,
      candidate: m.head,
      revision: m.revision,
    };
    store.event("dispatch_started", dispatch);
    const heartbeat = setInterval(
      () => store.event("heartbeat", dispatch),
      15_000,
    ).unref();
    try {
      if (m.stage === "draft") {
        await draft(store, m);
        return m;
      }
      if (
        !m.approved ||
        m.approved !== m.revision ||
        proposalDigest(m) !== m.revision
      )
        throw new Error("An approved proposal revision is required");
      if (
        git(
          join(store.dir, "repo.git"),
          "rev-parse",
          "refs/heads/" + m.branch,
        ) !== m.head
      )
        throw new Error("Mission branch differs from the accepted commit");
      if (m.stage === "worker") await runWorker(store, m);
      else if (m.stage === "correct") await correct(store, m);
      else {
        const role = m.stage,
          work = checkout(store.dir, m.head);
        const report =
          role === "scrutiny"
            ? await scrutinize(store, m, work)
            : await userTest(store, m, work);
        const ids = dueAssertions(m).map((a) => a.id);
        validateResults(ids, report.results);
        m.reports.push(report);
        if (report.results.some((r) => r.verdict === "inconclusive"))
          m.blocked =
            "Validation was inconclusive. Inspect the assertion observations and resume after resolving the blocker.";
        else if (role === "scrutiny") m.stage = "browser";
        else {
          const scrutiny = currentReport(m, "scrutiny");
          if (!scrutiny)
            throw new Error("Missing scrutiny for this candidate and contract");
          validateResults(ids, scrutiny.results);
          if (
            [...scrutiny.results, ...report.results].some(
              (r) => r.verdict !== "pass",
            )
          )
            m.stage = "correct";
          else if (m.milestone + 1 === m.milestones.length)
            m.stage = "complete";
          else {
            m.milestone++;
            m.stage = "worker";
          }
        }
        store.persist(m, "validation", report);
      }
      return store.read();
    } catch (e) {
      // Resume from the latest durable checkpoint, including a contract drafted before decomposition.
      const durable = store.read();
      durable.blocked = e instanceof Error ? e.message : String(e);
      store.persist(durable, "blocked", {
        stage: durable.stage,
        candidate: durable.head,
        reason: durable.blocked,
      });
      return durable;
    } finally {
      clearInterval(heartbeat);
      store.event("dispatch_finished", dispatch);
    }
  });
}
export async function control(store: Store, action: string, args: string[]) {
  if (action === "pause") {
    store.transaction(() => {
      store.db.prepare("INSERT OR IGNORE INTO signal VALUES ('pause')").run();
      store.event("pause_requested", {});
    });
    return stepIfIdle();
  }
  async function stepIfIdle() {
    try {
      return await store.exclusive(async () => {
        const m = store.read();
        m.paused = true;
        store.persist(m, "paused");
        return m;
      });
    } catch (e) {
      if (String(e).includes("already active")) return store.read();
      throw e;
    }
  }
  return store.exclusive(async () => {
    recoverPrepared(store);
    const m = store.read();
    if (action === "approve") {
      if (
        m.stage !== "approval" ||
        !args[0] ||
        args[0] !== m.revision ||
        proposalDigest(m) !== m.revision
      )
        throw new Error("Specify the exact pending proposal revision");
      m.approved = m.revision;
      m.stage = "worker";
    } else if (action === "resume") {
      store.db.prepare("DELETE FROM signal WHERE name='pause'").run();
      m.paused = false;
      m.blocked = null;
    } else if (action === "revalidate") {
      if (
        !["scrutiny", "browser", "correct"].includes(m.stage) ||
        !args.join(" ").trim()
      )
        throw new Error(
          "Specify a reason while a milestone is under validation or correction",
        );
      m.stage = "scrutiny";
      m.blocked = null;
    } else if (action === "answer") {
      if (
        m.stage !== "draft" ||
        !m.blocked?.startsWith("Operator clarification:") ||
        !args.join(" ").trim()
      )
        throw new Error("No pending planning question or missing answer");
      m.brief += "\nOperator clarification: " + args.join(" ");
      m.blocked = null;
    } else if (action === "decline") {
      if (m.stage !== "approval" || m.revision !== args[0])
        throw new Error("Specify the exact pending proposal revision");
      m.blocked =
        "Proposal declined. Revise the brief or resume planning to request a new proposal.";
      m.stage = "draft";
      m.revision = "";
      m.contract = { assertions: [] };
      m.milestones = [];
    } else if (action === "revise") {
      const brief = readFileSync(resolve(args[0]), "utf8").trim();
      if (!brief || brief.length > 24_000)
        throw new Error("Invalid revised brief");
      m.brief = brief;
      m.proposalBase = m.head;
      m.stage = "draft";
      m.approved = null;
      m.revision = "";
      m.contract = { assertions: [] };
      m.milestones = [];
      m.milestone = 0;
      m.corrections = [];
      m.blocked = null;
    } else if (action === "model") {
      const [role, model, effort] = args;
      if (
        !["worker", "browser", "scrutiny", "orchestrator"].includes(role) ||
        !model
      )
        throw new Error("Specify role, model and optional reasoning effort");
      m.models[role as Role] = { model, effort };
    } else throw new Error("Unknown operator action " + action);
    store.persist(m, action, {
      candidate: m.head,
      stage: m.stage,
      revision: m.revision,
      args: action === "revise" ? [] : args,
    });
    return m;
  });
}
