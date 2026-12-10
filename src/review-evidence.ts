import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isolated } from "./sandbox.ts";
import type { Store } from "./store.ts";
import type { Mission, Result } from "./types.ts";

const text = z.string().trim().min(1);
export const sourceInput = z.object({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
  origin: text.max(1000),
  json: z.string().min(1).max(2_000_000),
});
export type Source = {
  name: string;
  origin: string;
  digest: string;
  revision: string;
  sample: string;
};
export function digest(s: string) {
  return createHash("sha256").update(s).digest("hex");
}
export function sourcesFor(m: Mission) {
  return (m.reviewSources ?? []).filter((s) => s.revision === m.revision);
}
export function sourceVersion(m: Mission) {
  return digest(JSON.stringify(sourcesFor(m).map((s) => [s.name, s.digest])));
}
export async function attachSource(
  store: Store,
  revision: string,
  input: z.infer<typeof sourceInput>,
) {
  return store.exclusive(async () => saveSource(store,store.read(),revision,input));
}
export function saveSource(store:Store,m:Mission,revision:string,input:z.infer<typeof sourceInput>) {
  const { name, origin, json } = sourceInput.parse(input);
  const value = JSON.parse(json);
  const hash = digest(json);
    if (m.revision !== revision || m.approved !== revision)
      throw Error("Evidence must belong to the approved revision");
    const existing = sourcesFor(m).find((s) => s.name === name);
    if (existing?.digest === hash && existing.origin === origin)
      return existing;
    if (existing || m.stage === "complete")
      throw Error("Source is immutable or mission is complete");
    const source: Source = {
      name,
      origin,
      digest: hash,
      revision,
      sample: JSON.stringify(value, (_key,v)=>Array.isArray(v)?v.slice(0,1):v).slice(0,4000),
    };
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS review_sources (digest TEXT PRIMARY KEY, body TEXT NOT NULL)",
    );
    store.db
      .prepare("INSERT OR IGNORE INTO review_sources VALUES (?, ?)")
      .run(hash, json);
    (m.reviewSources ??= []).push(source);
    store.persist(m, "review_source_attached", source);
    return source;
}

export function readSource(store: Store, source: Source) {
  const row = store.db
    .prepare("SELECT body FROM review_sources WHERE digest=?")
    .get(source.digest);
  if (!row || digest(String(row.body)) !== source.digest)
    throw Error("Source unavailable or changed: " + source.name);
  return String(row.body);
}

const base = { assertion: text, claim: text };
const scalar = z.union([z.string(), z.number(), z.boolean()]);
export const claimCheck = z.discriminatedUnion("method", [
  z.object({
    ...base,
    method: z.literal("inspection"),
    source: z.enum(["candidate_diff", "project_check"]),
    quote: text,
    verdict: z.enum(["pass", "fail"]),
    observation: text,
  }),
  z.object({
    ...base,
    method: z.literal("records"),
    sources: z.array(text).min(1),
    compute: text.max(6000),
    expected: scalar,
  }),
  z.object({ ...base, method: z.literal("unverified"), missing: text }),
]);
type Check = z.infer<typeof claimCheck>;
export type ClaimReceipt = {
  claim: string;
  verdict: Result["verdict"];
  observed: string;
  sources: { name: string; digest: string }[];
  check: Check;
  reviewer: string;
};
export const claimInstructions = [
  "List each material, checkable claim in this section under its assertion, including the claims in the deliverable itself. Cover each assertion across the review.",
  "Use inspection for an implementation claim you can verify from a literal, contiguous excerpt of candidate_diff or project_check. Include the exact quote.",
  "For claims about external measurements, counts, production or historical events, the worker's text, code, tests and a passing project check cannot establish the facts.",
  "Independently recompute those claims from the attached primary records with method records. Use only listed source names. compute is JavaScript that returns a scalar or ends in a scalar expression, with sources available as an object keyed by source name. Return a single string, number or boolean measured from those records. expected is what the candidate actually claims. Preserve the unit and denominator. Do not hardcode the observation.",
  "If required records or a defensible measurement are missing, use unverified and name the missing evidence. Samples show the input structure; computations receive the entire named inputs. A section with no applicable claim can return an empty list.",
].join(" ");

export function checkClaim(
  store: Store,
  m: Mission,
  reviewer: string,
  check: Check,
  local: { candidate_diff: string; project_check: string },
): ClaimReceipt {
  const sources: ClaimReceipt["sources"] = [];
  const receipt = (
    verdict: Result["verdict"],
    observed: string,
  ): ClaimReceipt => ({
    claim: check.claim,
    verdict,
    observed,
    sources,
    check,
    reviewer,
  });
  if (check.method === "unverified")
    return receipt("inconclusive", check.missing);
  if (check.method === "inspection") {
    const source = local[check.source];
    if (!source.includes(check.quote))
      return receipt(
        "inconclusive",
        "Quoted text was absent from " + check.source,
      );
    sources.push({ name: check.source, digest: digest(source) });
    return receipt(check.verdict, check.observation);
  }
  const data: Record<string, unknown> = Object.create(null);
  for (const name of new Set(check.sources)) {
    const source = sourcesFor(m).find((s) => s.name === name);
    if (!source)
      return receipt("inconclusive", "Missing independent source: " + name);
    try {
      data[name] = JSON.parse(readSource(store, source));
    } catch (error) {
      return receipt("inconclusive", String(error));
    }
    sources.push({ name, digest: source.digest });
  }
  // Run reviewer code with only the selected records in an empty, isolated checkout.
  const work = join(store.dir, "evidence", "review-compute");
  mkdirSync(work, { recursive: true });
  closeSync(openSync(join(work, ".git"), "a"));
  const program = readFileSync(
    new URL("./claim-observer.cjs", import.meta.url),
    "utf8",
  );
  try {
    const result = isolated(work, ["node", "-e", program], {
      input: JSON.stringify({ data, compute: check.compute }),
    });
    if (result.exitCode)
      return receipt(
        "inconclusive",
        "Computation failed: " + result.output.slice(-1200),
      );
    const { value } = JSON.parse(result.output);
    return receipt(
      value === check.expected ? "pass" : "fail",
      "Observed " +
        JSON.stringify(value) +
        ", claimed " +
        JSON.stringify(check.expected),
    );
  } catch (error) {
    return receipt(
      "inconclusive",
      "Could not reproduce the observation: " + String(error).slice(-900),
    );
  }
}

export function summarizeClaims(outcomes: Result[]) {
  for (const out of outcomes) {
    const claims = out.claims ?? [];
    if (!claims.length) {
      if (out.verdict !== "fail") out.verdict = "inconclusive";
      out.observed += ". No material claim was independently checked.";
    }
    for (const c of claims) {
      if (out.verdict !== "fail" && c.verdict !== "pass")
        out.verdict = c.verdict;
      if (c.verdict !== "pass")
        out.observed += ". " + c.claim + ": " + c.observed;
    }
  }
}
