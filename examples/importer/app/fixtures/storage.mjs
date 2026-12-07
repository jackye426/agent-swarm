import { batchEnabled } from "../batch.mjs";
import { toRecord } from "../record.mjs";
import { rowsToStore } from "../storage.mjs";
export function observe() {
  const a = toRecord("R-17", "Fern Lake"), b = toRecord("R-29", "Iris Hill");
  const singleId = { rows: [a], batchEnabled }, lastId = { rows: [a, b], batchEnabled };
  return { inputs: { singleId, lastId }, singleId: rowsToStore(singleId.rows, singleId.batchEnabled)[0].id, lastId: rowsToStore(lastId.rows, lastId.batchEnabled)[1].id };
}
