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
export const projectSchema = z
  .object({
    productFiles: z.array(path).min(1),
    testFiles: z.array(path).min(1),
    contextFiles: z.array(path),
    initialFileScopes: z.record(id, z.array(path).min(1)).optional(),
    initialTestFixtures: z.record(id, testFixtureSchema).optional(),
    correctiveTestFixtures: z.record(id, testFixtureSchema).optional(),
    skills: z.record(id, path),
    check: z.array(text).min(1),
    start: z.array(text).min(1),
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
export const contractSchema = z.object({
  assertions: z.array(assertionSchema).min(1).max(30),
});
export type Contract = z.infer<typeof contractSchema>;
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
};
export function featureTestFixture(
  feature: Pick<Feature, "fulfills" | "fixFor">,
  project: Project,
) {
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
};
export type Report = {
  role: "browser" | "scrutiny";
  session: string;
  revision: string;
  candidate: string;
  milestone: number;
  results: Result[];
};
export type Stage =
  | "draft"
  | "approval"
  | "worker"
  | "scrutiny"
  | "browser"
  | "correct"
  | "complete";
export interface Mission {
  id: string;
  branch: string;
  base: string;
  proposalBase?: string;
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
  models: Partial<Record<Role, { model: string; effort?: string }>>;
}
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
