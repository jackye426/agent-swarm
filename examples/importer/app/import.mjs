import { readFileSync, writeFileSync } from "node:fs";
import { batchEnabled, batchRows } from "./batch.mjs";
import { toRecord } from "./record.mjs";
import { rowsToStore } from "./storage.mjs";

const [mode, id, name] = process.argv.slice(2);
if (mode === "--help") {
  console.log("import --one ID NAME | import --batch < records.json");
} else {
  let rows;
  if (mode === "--one" && id && name) rows = [toRecord(id, name)];
  else if (mode === "--batch" && batchEnabled) rows = batchRows(JSON.parse(readFileSync(0, "utf8")));
  else { console.error("Unsupported import"); process.exit(2); }
  writeFileSync("records.json", JSON.stringify(rowsToStore(rows, batchEnabled)));
  console.log("Imported " + rows.length);
}
