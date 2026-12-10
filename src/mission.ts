import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Agent } from "./agent.ts";
import { ConversationPaused } from "./worker-conversation.ts";
import { z } from "zod";
import { checkout, git, gitRaw, makeRepo, readText, safePath } from "./git.ts";
import { IncompleteWork, scrutinize, userTest, workFeature } from "./roles.ts";
import { decideHandoff, remainingDelegatedCorrections } from "./handoff-decision.ts";
import { browserProbe, isolated, runProjectCheck } from "./sandbox.ts";
import { validateCli } from "./cli-validation.ts";
import {
  approveScope,
  decision,
  handoffFindings,
  reportFindings,
  resolveFinding,
  triage,
  validateGate,
  validationRole,
  waitingReason,
} from "./findings.ts";
import { Store } from "./store.ts";
import { observeFixture } from "./node-test.ts";
import {
  assertionSchema,
  cliAssertionSchema,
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
  type DispatchRole,
  type Feature,
  type Mission,
  type MissionState,
  type Project,
  type MissionRouting,
  type Milestone,
  type Role,
} from "./types.ts";

export function validateProjectCheckout(work: string, project: Project) {
  if (project.cliCases) {
    if (!Object.keys(project.cliCases).length)
      throw new Error("Specify at least one CLI case");
    for (const test of Object.values(project.cliCases)) {
      unique(
        test.records.map((r) => r.path),
        "CLI witness path",
      );
    }
  }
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
  for (const path of [
    ...project.contextFiles,
    ...Object.values(project.skills),
    ...fixtureModules,
  ])
    readText(work, path);
}

export function initialize(
  dir: string,
  source: string,
  briefFile: string | { text: string },
  config: string | undefined,
  routing?: MissionRouting,
  client?: Mission["client"],
) {
  if (!config && !client)
    throw new Error(
      "This project needs a mission scope. Use open_mission and scope_mission, or configure an operator manifest for unattended runs.",
    );
  const project = config
    ? projectSchema.parse(JSON.parse(readFileSync(config, "utf8")))
    : null;
  const brief = (
    typeof briefFile === "string"
      ? readFileSync(briefFile, "utf8")
      : briefFile.text
  ).trim();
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
    if (project) validateProjectCheckout(work, project);
    store = new Store(dir, true);
    const m: MissionState = {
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
      routing,
      client: client && !config ? { ...client, perMissionScope: true } : client,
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
        routing: m.routing,
        client: m.client,
      }),
    )
    .digest("hex");
}
function checkApprovalBaseline(store: Store, m: Mission, work: string) {
  const command = m.project.check;
  let exitCode: number | null = null;
  let output: string;
  try {
    ({ exitCode, output } = runProjectCheck(work, m.project));
  } catch (error) {
    output = error instanceof Error ? error.message : String(error);
  }
  const evidence = { candidate: m.head, command, exitCode, output };
  if (exitCode === 0) {
    store.event("approval_baseline_passed", evidence);
    return;
  }

  const status = exitCode === null ? "could not finish" : `exit ${exitCode}`;
  const reason = [
    `Worker baseline failed on ${m.head} (${status})`,
    `Command: ${JSON.stringify(command)}`,
    output.trim() || "(no output)",
  ].join("\n");
  m.stage = "draft";
  m.revision = "";
  delete m.baselineRevision;
  m.milestones = [];
  m.blocked = reason;
  store.persist(m, "approval_baseline_failed", evidence);
  throw new Error(reason);
}

function preflight(store: Store, m: Mission, work: string) {
  const preview = m.project.cliCases
    ? isolated(work, [
        ...m.project.start,
        ...(m.project.cliPreflightArgs ?? ["--help"]),
      ])
    : browserProbe(work, m.project.start, [], "", false);
  if ("exitCode" in preview && preview.exitCode)
    throw new Error("CLI preflight failed: " + preview.output);
  store.event("qa_preflight", {
    candidate: m.head,
    command: m.project.start,
    observation: "page" in preview ? preview.page : preview.output,
  });
}
export function savePlan(store: Store, m: Mission, milestones: Milestone[]) {
  if (m.client && !m.routing)
    throw new Error("Pin the worker and reviewer routes before approval");
  validatePlan(m.contract, milestones, m.project);
  const work = checkout(store.dir, m.head);
  checkApprovalBaseline(store, m, work);
  if (m.client) preflight(store, m, work);
  m.milestones = milestones;
  m.stage = "approval";
  m.blocked = null;
  m.revision = proposalDigest(m);
  m.baselineRevision = m.revision;
  store.saveProposal(m);
}
export function repositoryInventory(repo: string, m: Mission, forExcerpts = false) {
  const allowed = [
    ...m.project.productFiles,
    ...m.project.contextFiles,
    ...m.project.testFiles,
    ...(m.client ? Object.values(m.project.skills) : []),
    ...(m.project.discoveryRoots ?? []),
  ];
  return git(repo, "ls-tree", "-rzl", m.head, "--", ...allowed)
    .split("\0")
    .flatMap((entry) => {
      const match = /^100(?:644|755) blob [0-9a-f]+\s+(\d+)\t([^\0]+)$/.exec(
        entry,
      );
      if (
        !match ||
        Number(match[1]) > (forExcerpts ? 1024 * 1024 : 32_000) ||
        match[2].split("/").some((part) => part.startsWith("."))
      )
        return [];
      return [match[2]];
    })
    .slice(0, forExcerpts ? undefined : 128);
}
async function draft(store: Store, m: Mission) {
  const planner = new Agent(
    store,
    m,
    "orchestrator",
    "Collaborate on the user's bounded goal. Define an independently observable contract before decomposing the work. Use supplied names and exact expected visible text.",
  );
  if (!m.contract.assertions.length) {
    const witnessInstructions = m.project.cliCases
      ? "For each supplied CLI case use its key as both id and evidenceCase. Cover its exit, output and stored records. Cases: " +
        JSON.stringify(m.project.cliCases)
      : "Use the requested IDs and EXACT visible text. Set afterReload to true only when persistence is requested.";
    const scope = await planner.ask(
      "If an essential product decision is missing, return concise questions. If the brief is specific, return an empty questions array and draft behavioral assertions. Each outcome must describe a user's action and its observable result in a complete sentence. " +
        witnessInstructions +
        " Do not decompose features yet.\n" +
        m.brief,
      z.object({
        questions: z.array(z.string()),
        assertions: z.array(
          m.project.cliCases ? cliAssertionSchema : assertionSchema,
        ),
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
  preflight(store, m, work);
  const context = Object.fromEntries(
    m.project.contextFiles.map((p) => [p, readText(work, p)]),
  );
  const tree = repositoryInventory(work, m);
  let discovered: Record<string, string> = {};
  if (tree.length) {
    const scout = new Agent(
      store,
      m,
      "orchestrator",
      "Inspect the committed repository for the planner. Choose up to four relevant tracked files from the read-only inventory.",
    );
    const selected = await scout.ask(
      JSON.stringify({ brief: m.brief, inventory: tree }),
      z.object({ paths: z.array(z.enum(tree)).max(4) }),
    );
    discovered = Object.fromEntries(
      [...new Set(selected.paths)].map((p) => [
        p,
        readText(work, p).slice(0, 5000),
      ]),
    );
    store.event("repository_discovery", {
      session: scout.id,
      candidate: m.head,
      inventory: tree,
      read: Object.keys(discovered),
    });
  }
  const plan = await planner.ask(
    "Decompose this already written contract in the requested milestone order. Each feature gets a unique ID, an available skill, at least one existing assertion ID and only earlier feature IDs in dependsOn. Choose only the specific allowed files needed for that feature.\n" +
      JSON.stringify({
        brief: m.brief,
        contract: m.contract,
        availableSkills: Object.keys(m.project.skills),
        availableProductFiles: m.project.productFiles,
        initialFileScopes: m.project.initialFileScopes,
        context,
        discovered,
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
  savePlan(store, m, plan.milestones);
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
export function eligibleFeatures(m: Mission) {
  const done = new Set(
    m.handoffs
      .filter((h) => h.revision === m.revision)
      .map((h) => h.feature.id),
  );
  return currentFeatures(m).filter(
    (f) => !done.has(f.id) && f.dependsOn.every((id) => done.has(id)),
  );
}
export function availableRoles(m: Mission): DispatchRole[] {
  if (
    m.paused ||
    m.blocked ||
    m.assignment ||
    !m.approved ||
    m.approved !== m.revision
  )
    return [];
  if (m.stage === "worker") return ["worker"];
  if (m.stage === "scrutiny" || m.stage === "browser" || m.stage === "cli") {
    const validators = ["scrutiny", validationRole(m)] as const;
    return validators.filter((role) => role !== m.firstValidator);
  }
  return [];
}
async function runWorker(
  store: Store,
  m: Mission,
  attempt: string,
  featureId?: string,
) {
  const ready = eligibleFeatures(m);
  const feature = featureId ? ready.find((f) => f.id === featureId) : ready[0];
  if (!feature) throw new Error("No eligible feature for this assignment");
  let handoff;
  const work = checkout(store.dir, m.head);
  try {
    handoff = await workFeature(store, m, work, feature, attempt);
  } catch (error) {
    if (!(error instanceof IncompleteWork)) throw error;
    const attempted = [...feature.files, ...error.handoff.tests].filter((p) =>
      existsSync(safePath(work, p)),
    );
    if (attempted.length) {
      git(work, "add", "-N", "--", ...attempted);
      const patch = gitRaw(
        work,
        "diff",
        "--no-ext-diff",
        "--binary",
        "HEAD",
        "--",
        ...attempted,
      );
      if (patch) {
        const path = "evidence/" + error.handoff.session + "/attempt.patch";
        mkdirSync(dirname(join(store.dir, path)), { recursive: true });
        writeFileSync(join(store.dir, path), patch);
        error.handoff.patchEvidence = path;
      }
    }
    handoffFindings(m, error.handoff, false);
    m.stage = "triage";
    m.triageReturn = "worker";
    store.persist(m, "incomplete_handoff", {
      ...error.handoff,
      nextOwner: m.delegation?.revision === m.revision ? "orchestrator" : undefined,
    });
    return;
  }
  m.handoffs.push(handoff);
  m.head = handoff.candidate;
  handoffFindings(m, handoff, true);
  if (!eligibleFeatures(m).length) m.stage = "scrutiny";
  store.prepare(m, handoff);
  recoverPrepared(store);
}
export function failedResults(m: Mission) {
  const fixes = m.corrections.filter((f) => f.milestoneIndex === m.milestone);
  if (fixes.length >= m.project.maxCorrections)
    throw new Error("Correction limit reached; operator decision required");
  const findings = [
    currentReport(m, "scrutiny"),
    currentReport(m, validationRole(m)),
  ].flatMap((r) => r?.results.filter((x) => x.verdict === "fail") || []);
  if (!findings.length) throw new Error("No actionable findings");
  return findings;
}
async function correct(store: Store, m: Mission) {
  if (m.delegation?.revision === m.revision && remainingDelegatedCorrections(store, m) <= 0)
    throw new Error("Delegated milestone correction budget exhausted");
  const findings = failedResults(m);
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
  saveCorrection(store, m, proposal, required, planner.id);
}
export function saveCorrection(
  store: Store,
  m: Mission,
  proposal: Omit<Feature, "fulfills">,
  required: string[],
  author: string,
) {
  const feature = { ...proposal, fulfills: required };
  if (
    !Object.hasOwn(m.project.skills, feature.skill) ||
    feature.files.some((path) => !m.project.productFiles.includes(path))
  )
    throw new Error(
      "Corrective feature exceeds the approved project or skill scope",
    );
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
  for (const f of m.findings ?? [])
    if (
      f.revision === m.revision &&
      f.kind === "required" &&
      required.includes(f.assertions[0]) &&
      f.decisions.at(-1)?.action !== "verified"
    )
      decision(
        f,
        m,
        "follow_up",
        "Implement the corrective feature and re-run both validators.",
        author,
        feature.id,
      );
  m.stage = "worker";
  store.persist(m, "corrective_feature", {
    ...m.corrections.at(-1),
    revision: m.revision,
  });
}
export async function step(
  store: Store,
  expectedVersion?: number,
  assignmentId?: string,
) {
  return store.exclusive(async () => {
    recoverPrepared(store);
    const m = store.read();
    if (expectedVersion !== undefined && expectedVersion !== m.version)
      return m;
    const assignment = m.assignment;
    const delegatedReview = m.client && m.delegation?.revision === m.revision &&
      !assignment && !assignmentId && (m.stage === "triage" || m.stage === "correct");
    if (m.client && !delegatedReview && (!assignment || assignment.id !== assignmentId))
      throw new Error(
        "The active chat must dispatch an assignment for this mission",
      );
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
    const interrupted = previous && previous.kind !== "dispatch_finished"
      ? JSON.parse(String(previous.data)) : undefined;
    if (previous?.kind === "dispatch_started")
      store.event("dispatch_interrupted", interrupted);
    const dispatch = {
      id: assignment?.id ?? randomUUID(),
      stage: assignment?.role ?? m.stage,
      candidate: m.head,
      revision: m.revision,
      feature:
        assignment?.feature ??
        (m.stage === "worker" ? eligibleFeatures(m)[0]?.id : undefined),
    };
    if (!assignment && dispatch.stage === "worker" &&
      interrupted?.stage === dispatch.stage && interrupted.candidate === dispatch.candidate &&
      interrupted.revision === dispatch.revision && interrupted.feature === dispatch.feature) {
      dispatch.id = interrupted.id;
    }
    store.event("dispatch_started", dispatch);
    const heartbeat = setInterval(
      () => store.event("heartbeat", dispatch),
      15_000,
    ).unref();
    let suspended = false;
    try {
      // The outcome and removal of its assignment share the same durable checkpoint.
      // A process lost before that checkpoint can recover only this assignment.
      delete m.assignment;
      if (
        assignment &&
        (assignment.candidate !== m.head ||
          assignment.revision !== m.revision ||
          !availableRoles(m).includes(assignment.role))
      )
        throw new Error("The assigned role, revision or candidate is stale");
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
      if (m.stage === "worker")
        await runWorker(store, m, dispatch.id, assignment?.feature);
      else if (m.stage === "correct") await correct(store, m);
      else if (m.stage === "triage" && delegatedReview && m.triageReturn === "worker")
        await decideHandoff(store, m, repositoryInventory(join(store.dir, "repo.git"), m, true));
      else if (m.stage === "triage") await triage(store, m);
      else {
        const role = assignment?.role ?? m.stage,
          work = checkout(store.dir, m.head);
        const report =
          role === "scrutiny"
            ? await scrutinize(store, m, work)
            : role === "cli"
              ? validateCli(store, m, work)
              : await userTest(store, m, work);
        const ids = dueAssertions(m).map((a) => a.id);
        if (assignment) report.assignment = assignment.id;
        validateResults(ids, report.results);
        m.reports.push(report);
        reportFindings(m, report);
        if (report.results.some((r) => r.verdict === "inconclusive")) {
          if (assignment) m.stage = report.role;
          m.blocked =
            "Validation was inconclusive. Inspect the assertion observations and resume after resolving the blocker.";
        } else if (assignment) {
          if (m.firstValidator) {
            delete m.firstValidator;
            validateGate(m);
          } else {
            m.firstValidator = report.role;
            m.stage = role === "scrutiny" ? validationRole(m) : "scrutiny";
          }
        } else if (role === "scrutiny") m.stage = validationRole(m);
        else validateGate(m);
        store.persist(m, "validation", report);
      }
      return store.read();
    } catch (e) {
      // Resume from the latest durable checkpoint, including a contract drafted before decomposition.
      const durable = store.read();
      if (e instanceof ConversationPaused) {
        suspended = true;
        durable.paused = true;
        store.persist(durable, "paused", { assignment: dispatch.id });
        return durable;
      }
      delete durable.assignment;
      if (assignment) durable.stage = assignment.role;
      durable.blocked = e instanceof Error ? e.message : String(e);
      store.persist(durable, "blocked", {
        assignment: assignment?.id,
        stage: durable.stage,
        candidate: durable.head,
        reason: durable.blocked,
      });
      return durable;
    } finally {
      clearInterval(heartbeat);
      store.event(suspended ? "dispatch_interrupted" : "dispatch_finished", dispatch);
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
    if (m.assignment && ["revise", "revalidate"].includes(action))
      throw new Error(
        "Wait for the assigned agent before changing its revision or validation stage",
      );
    if (action === "approve") {
      if (
        m.stage !== "approval" ||
        !args[0] ||
        args[0] !== m.revision ||
        proposalDigest(m) !== m.revision
      )
        throw new Error("Specify the exact pending proposal revision");
      // Pending proposals saved by older runners have no baseline receipt.
      if (m.baselineRevision !== m.revision) {
        checkApprovalBaseline(store, m, checkout(store.dir, m.head));
        m.baselineRevision = m.revision;
      }
      m.approved = m.revision;
      approveScope(m);
      m.stage = "worker";
    } else if (action === "resume") {
      store.db.prepare("DELETE FROM signal WHERE name='pause'").run();
      m.paused = false;
      m.blocked = waitingReason(m);
    } else if (action === "resolve") {
      resolveFinding(m, args[0], args[1], args.slice(2).join(" "));
    } else if (action === "revalidate") {
      if (
        !["scrutiny", "browser", "cli", "correct"].includes(m.stage) ||
        !args.join(" ").trim()
      )
        throw new Error(
          "Specify a reason while a milestone is under validation or correction",
        );
      m.stage = "scrutiny";
      delete m.firstValidator;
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
      delete m.firstValidator;
      delete m.assignment;
      delete m.triageReturn;
      m.blocked = null;
    } else if (action === "model") {
      if (m.routing)
        throw new Error("The plugin proposal pins its model routing");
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
      feature:
        action === "resolve"
          ? m.corrections.find((f) => f.findingId === args[0])
          : undefined,
    });
    return m;
  });
}
