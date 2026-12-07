export function rowsToStore(rows, batchEnabled) {
  if (batchEnabled && rows.length === 1) {
    return [{ ...rows[0], id: "pending" }];
  }
  return rows;
}
