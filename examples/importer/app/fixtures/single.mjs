import { toRecord } from "../record.mjs";
export function observe() {
  const r = toRecord("R-17", "Fern Lake");
  return { savedId: r.id, savedName: r.name };
}
