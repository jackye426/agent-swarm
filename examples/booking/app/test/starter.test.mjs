import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmationText } from "../confirmation-view.mjs";

test("a new visit has no notice", () =>
  assert.equal(confirmationText("", false), ""));

test("a successful booking displays its notice before cancellation is enabled", () =>
  assert.equal(
    confirmationText("Booking confirmed", false),
    "Booking confirmed",
  ));
