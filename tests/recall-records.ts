import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Agent } from "../src/agent.ts";
import { savedContext } from "../src/records.ts";
import { Store } from "../src/store.ts";

const store = new Store(process.argv[2]);
try {
  const m = store.read();
  const records = savedContext(store, m).filter((record) =>
    record.path.endsWith("/handoff.md"),
  );
  const handoffs = records.filter((r) => r.path.endsWith("/handoff.md"));
  const worker = new Agent(
    store,
    m,
    "worker",
    "Start a new worker session. Your only task knowledge is the saved artifacts in this request. Recover an important data constraint for the next builder. Cite the exact handoff text supporting it.",
  );
  const priorConversationMessages = worker.messages.filter(
    (message) => message.role !== "system",
  ).length;
  const result = await worker.ask(
    "Read only these saved artifacts. Return one important data invariant from a builder handoff, quote its exact text, and show an input and its expected output using an example found in the records. The exampleInput and exampleOutput fields contain raw string values. Do not add JavaScript literal quotes, shell syntax or code fences inside these JSON strings.\n" +
      JSON.stringify(records),
    z.object({
      constraint: z.string().min(10),
      source: z.enum(handoffs.map((r) => r.path)),
      quote: z.string().min(10),
      exampleInput: z.string(),
      exampleOutput: z.string(),
    }),
  );
  const artifact = records.find((r) => r.path === result.source)!;
  if (!artifact.content.includes(result.quote))
    throw new Error("Recovery quote does not appear in the saved handoff");
  const directory = join(store.dir, "evidence", worker.id);
  mkdirSync(directory, { recursive: true });
  const evidence = "evidence/" + worker.id + "/recovered-constraint.json";
  const receipt = {
    session: worker.id,
    role: "worker",
    priorConversationMessages,
    inputs: records.map((r) => r.path),
    ...result,
    evidence,
  };
  writeFileSync(
    join(store.dir, evidence),
    JSON.stringify(receipt, null, 2) + "\n",
  );
  store.event("context_recovered", receipt);
  console.log(JSON.stringify(receipt));
} finally {
  store.close();
}
