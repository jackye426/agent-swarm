import { test } from "node:test";
import assert from "node:assert/strict";
import { rowsToStore } from "../storage.mjs";
test("storage keeps an empty input empty", () => {
  assert.deepEqual(rowsToStore([], false), []);
});
