import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const text = z.string().min(1);
const path = z
  .string()
  .regex(/^(?!.*(?:^|\/)\.)[A-Za-z0-9_-][A-Za-z0-9_.\/-]*$/)
  .refine((p) => !p.includes("//") && !p.endsWith("/"));
const testFixtureSchema = z
  .object({
    module: path,
    observations: z
      .record(id, z.enum(["boolean", "number", "string"]))
      .refine(
        (fields) => Object.keys(fields).length > 0,
        "A fixture needs observable fields",
      ),
  })
  .strict();
export type TestFixture = z.infer<typeof testFixtureSchema>;
const cliCaseSchema = z
  .object({
    args: z.array(z.string()),
    stdin: z.string(),
    exitCode: z.number().int(),
    stdout: z.string(),
    records: z.array(z.object({ path, json: z.json() })),
  })
  .strict();
export type CliCase = z.infer<typeof cliCaseSchema>;
export const projectSchema = z
  .object({
    productFiles: z.array(path).min(1),
    testFiles: z.array(path).min(1),
    contextFiles: z.array(path),
    discoveryRoots: z.array(path).max(32).optional(),
    initialFileScopes: z.record(id, z.array(path).min(1)).optional(),
    initialTestFixtures: z.record(id, testFixtureSchema).optional(),
    correctiveTestFixtures: z.record(id, testFixtureSchema).optional(),
    skills: z.record(id, path),
    check: z.array(text).min(1),
    start: z.array(text).min(1),
    cliCases: z.record(id, cliCaseSchema).optional(),
    cliPreflightArgs: z.array(z.string()).optional(),
    userGuide: text,
    maxCorrections: z.number().int().min(0).max(20),
    maxModelCalls: z.number().int().min(1).max(1000).default(80),
  })
  .strict();
export type Project = z.infer<typeof projectSchema>;
export const assertionSchema = z.object({
  id,
  outcome: z.string().min(12),
  visibleText: text,
  afterReload: z.boolean(),
});
export const cliAssertionSchema = assertionSchema
  .omit({ visibleText: true, afterReload: true })
  .extend({ evidenceCase: id });
export const contractSchema = z.object({
  assertions: z
    .array(z.union([cliAssertionSchema, assertionSchema]))
    .min(1)
    .max(30),
});
export type Assertion = {
  id: string;
  outcome: string;
  visibleText?: string;
  afterReload?: boolean;
  evidenceCase?: string;
};
export type Contract = { assertions: Assertion[] };
export const featureSchema = z.object({
  id,
  description: text,
  skill: id,
  fulfills: z.array(id).min(1),
  dependsOn: z.array(id),
  files: z.array(text).min(1),
  expectedBehavior: text,
  verificationSteps: text,
});
export type Feature = z.infer<typeof featureSchema> & {
  fixFor?: string;
  milestoneIndex?: number;
  findingId?: string;
};
export function featureTestFixture(
  feature: Pick<Feature, "fulfills" | "fixFor" | "findingId">,
  project: Project,
) {
  if (feature.findingId) return;
  const [id] = feature.fulfills;
  const fixtures = feature.fixFor
    ? project.correctiveTestFixtures
    : project.initialTestFixtures;
  if (feature.fulfills.length === 1 && fixtures && Object.hasOwn(fixtures, id))
    return fixtures[id];
}
export const decompositionSchema = z.object({
  milestones: z
    .array(
      z.object({ id, title: text, features: z.array(featureSchema).min(1) }),
    )
    .min(1),
});
export type Milestone = z.infer<
  typeof decompositionSchema
>["milestones"][number];
export const roles = ["orchestrator", "worker", "scrutiny", "browser"] as const;
export type Role = (typeof roles)[number];
export type MissionRouting = {
  project: string;
  primary:
    | { provider: "chatgpt-plan"; model: string }
    | { provider: "local"; model: string; url: string };
  reviewer: { profile: string; model: string; url: string; keyEnv: string };
};
export const dispatchRoles = ["worker", "scrutiny", "browser", "cli"] as const;
export type DispatchRole = (typeof dispatchRoles)[number];
export type Assignment = {
  id: string;
  version: number;
  revision: string;
  candidate: string;
  role: DispatchRole;
  feature?: string;
  decisionId?: string;
};
export type HandoffDecision = {
  id: string;
  attempt: string;
  sourceEvent: number;
  session: string;
  feature: string;
  candidate: string;
  instruction: string;
  verification: string;
  findings: string[];
  assignmentId?: string;
};
export type CommandResult = {
  command: string[];
  exitCode: number;
  output: string;
};
export const handoffSchema = z.object({
  outcome: z.enum(["success", "partial", "failure"]),
  completed: text,
  remaining: z.array(z.string()),
  issues: z.array(
    z.object({
      severity: z.enum(["blocking", "non_blocking", "suggestion"]),
      description: text,
    }),
  ),
  skillFeedback: z.object({
    followed: z.boolean(),
    deviations: z.array(z.object({ step: text, reason: text })),
    suggestions: z.array(text),
  }),
});
export type Handoff = z.infer<typeof handoffSchema> & {
  mission: string;
  feature: Feature;
  milestone: number;
  revision: string;
  session: string;
  attempt?: string;
  patchEvidence?: string;
  base: string;
  candidate: string;
  commands: CommandResult[];
  tests: string[];
};
export type Result = {
  id: string;
  verdict: "pass" | "fail" | "inconclusive";
  observed: string;
  evidence?: string;
  claims?: import("./review-evidence.ts").ClaimReceipt[];
};
export type Report = {
  sourceVersion?: string;
  assignment?: string;
  role: "browser" | "cli" | "scrutiny";
  session: string;
  revision: string;
  candidate: string;
  milestone: number;
  results: Result[];
  notes?: {
    feature: string;
    assertions: string[];
    session: string;
    text: string;
  }[];
};
export type Finding = {
  id: string;
  revision: string;
  milestone: number;
  candidate: string;
  feature?: string;
  assertions: string[];
  kind: "unfinished" | "required" | "advisory";
  text: string;
  origins: {
    source: string;
    session: string;
    candidate: string;
    severity?: "non_blocking" | "suggestion" | "blocking";
  }[];
  decisions: {
    action:
      | "retry"
      | "follow_up"
      | "ask"
      | "dismiss"
      | "verified"
      | "supersede";
    reason: string;
    by: string;
    candidate: string;
    feature?: string;
    at?: string;
    validationSessions?: string[];
  }[];
};
export type Stage =
  | "orchestrate"
  | "draft"
  | "approval"
  | "worker"
  | "scrutiny"
  | "browser"
  | "cli"
  | "triage"
  | "correct"
  | "complete";
export interface Mission {
  id: string;
  branch: string;
  base: string;
  proposalBase?: string;
  baselineRevision?: string;
  head: string;
  version: number;
  brief: string;
  project: Project;
  stage: Stage;
  blocked: string | null;
  paused: boolean;
  revision: string;
  approved: string | null;
  contract: Contract;
  milestones: Milestone[];
  milestone: number;
  corrections: Feature[];
  handoffs: Handoff[];
  reports: Report[];
  reviewSources?: import("./review-evidence.ts").Source[];
  findings?: Finding[];
  triageReturn?: "worker" | "validated";
  models: Partial<Record<Role, { model: string; effort?: string }>>;
  routing?: MissionRouting;
  client?: {
    project: string;
    reviewerProfile: string;
    perMissionScope?: boolean;
  };
  order?: import("./workflow.ts").Order;
  assignment?: Assignment;
  delegation?: { revision: string; decision?: HandoffDecision };
  firstValidator?: Report["role"];
}
export type MissionState =
  | Mission
  | (Omit<Mission, "project" | "stage"> & {
      project: null;
      stage: "draft";
    });

export function unique(values: string[], description: string) {
  if (new Set(values).size !== values.length)
    throw new Error("Duplicate " + description);
}
export function initialScope(feature: Feature, project: Project) {
  return new Set(
    feature.fulfills.flatMap(
      (id) => project.initialFileScopes?.[id] ?? project.productFiles,
    ),
  );
}
export function validatePlan(
  contract: Contract,
  milestones: Milestone[],
  project: Project,
) {
  const assertions = new Set(contract.assertions.map((a) => a.id));
  if (project.cliCases) {
    const cases = Object.keys(project.cliCases);
    if (
      contract.assertions.length !== cases.length ||
      contract.assertions.some(
        (a) =>
          a.evidenceCase !== a.id || !Object.hasOwn(project.cliCases!, a.id),
      )
    )
      throw new Error(
        "Every CLI assertion must identify its approved evidence case",
      );
  } else if (
    contract.assertions.some(
      (a) => !a.visibleText || typeof a.afterReload !== "boolean",
    )
  )
    throw new Error("Every browser assertion needs a visible witness");
  unique(
    contract.assertions.map((a) => a.id),
    "assertion ID",
  );
  unique(
    milestones.map((m) => m.id),
    "milestone ID",
  );
  const features = new Set<string>(),
    covered = new Set<string>();
  for (const feature of milestones.flatMap((m) => m.features)) {
    if (
      features.has(feature.id) ||
      feature.dependsOn.some((d) => !features.has(d))
    )
      throw new Error("Invalid feature order or duplicate ID: " + feature.id);
    if (!Object.hasOwn(project.skills, feature.skill))
      throw new Error("Unknown skill " + feature.skill);
    const scope = initialScope(feature, project);
    if (
      !feature.files.length ||
      feature.files.some(
        (p) => !scope.has(p) || !project.productFiles.includes(p),
      )
    )
      throw new Error("Feature exceeds the approved project file scope");
    for (const a of feature.fulfills) {
      if (!assertions.has(a)) throw new Error("Unknown assertion " + a);
      covered.add(a);
    }
    features.add(feature.id);
  }
  if (covered.size !== assertions.size)
    throw new Error("Every assertion needs an owning feature");
}
export function dueAssertions(m: Mission) {
  const ids = new Set(
    m.milestones
      .slice(0, m.milestone + 1)
      .flatMap((s) => s.features.flatMap((f) => f.fulfills)),
  );
  return m.contract.assertions.filter((a) => ids.has(a.id));
}
export function currentReport(m: Mission, role: Report["role"]) {
  return m.reports.findLast(
    (r) =>
      r.role === role &&
      r.candidate === m.head &&
      r.revision === m.revision &&
      r.milestone === m.milestone,
  );
}
export function validateResults(ids: string[], results: Result[]) {
  unique(
    results.map((r) => r.id),
    "evidence ID",
  );
  if (results.length !== ids.length || results.some((r) => !ids.includes(r.id)))
    throw new Error("Incomplete assertion coverage");
}
