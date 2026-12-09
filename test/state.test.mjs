import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openState } from "../src/state.mjs";

function stateFile(seen) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, JSON.stringify({ seen }));
  return { file, dir };
}

test("prune uses the date segment, not the shop prefix", () => {
  const digits = "13277198|2026-12-20|39600";
  const past = "shop|2026-12-01|39600";
  const future = "shop|2026-12-20|39600";
  const { file, dir } = stateFile([digits, past, future]);
  const state = openState(file);
  state.prune("2026-12-09");

  assert.equal(state.has(digits), true);
  assert.equal(state.has(past), false);
  assert.equal(state.has(future), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("prune leaves a malformed key alone instead of deleting it", () => {
  const { file, dir } = stateFile(["no-separators"]);
  const state = openState(file);
  state.prune("2026-12-09");
  assert.equal(state.has("no-separators"), true);
  fs.rmSync(dir, { recursive: true, force: true });
});