import test from "node:test";
import assert from "node:assert/strict";
import { openSlots } from "../src/tablecheck-client.mjs";

const slots = {
  "2026-12-08": {
    100: { available: true, seconds: 39600, meal: "lunch" },
    200: { available: false, seconds: 40500, meal: "lunch" },
    300: { rr_available: true, seconds: 41400, meal: "lunch" },
    400: { available: true, seconds: 72900, meal: "dinner" },
  },
};

test("openSlots returns only bookable slots, sorted by epoch", () => {
  assert.deepEqual(openSlots(slots, "2026-12-08"), [
    { epoch: 100, seconds: 39600, meal: "lunch" },
    { epoch: 400, seconds: 72900, meal: "dinner" },
  ]);
});

test("openSlots returns [] for a missing date", () => {
  assert.deepEqual(openSlots(slots, "2026-12-09"), []);
});
