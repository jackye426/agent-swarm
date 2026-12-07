import { batchEnabled, batchRows } from "../batch.mjs";
export function observe() {
  const rows = batchRows([{ id: "R-17", name: "Fern Lake" }, { id: "R-29", name: "Iris Hill" }]);
  return { enabled: batchEnabled, count: rows.length, firstId: rows[0]?.id ?? "", lastName: rows[1]?.name ?? "" };
}
