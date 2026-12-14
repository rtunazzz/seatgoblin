// The guard, tried against what it exists to catch: a preload a runtime skips,
// one that is missing, one that answers fetch but refuses no socket, a proof
// run in another directory than the one it names, and a runtime that is not
// Bun. Each case runs the real guard in a child and reads what came of it.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OFFLINE, readChild } from "./helpers/offline.mjs";

const helper = path.join(path.dirname(fileURLToPath(import.meta.url)), "helpers/offline.mjs");

// The guard over one case, run in a child that prints whether the preload held
// and the first line of the failure otherwise. `elsewhere` starts the probe in
// another directory than the one the case names.
const RUNNER = `
import { spawn } from "node:child_process";
import path from "node:path";
import { guardSuite, readChild } from ${JSON.stringify(helper)};

const [how, mode] = process.argv.slice(2);
const dir = import.meta.dir;
const preloads = {
  ran: path.join(dir, "ran.mjs"),
  // The preload a runtime skips silently: the failure this guard exists for.
  skipped: "data:text/javascript,globalThis.fetch = async () => new Response()",
  missing: path.join(dir, "missing.mjs"),
  // A transport that answers every fetch and refuses no socket.
  bare: path.join(dir, "bare.mjs"),
};
const fetched = how === "bare" ? { fetched: /^answered with status 200, not by the hub$/ } : {};
const start = (script, env) =>
  readChild(spawn(process.execPath, ["--import", preloads[how], script], { cwd: mode === "elsewhere" ? path.join(dir, "elsewhere") : dir, env: { PATH: process.env.PATH, ...env } }));
try {
  await guardSuite([[how, start, { ...fetched, cwd: dir }]]);
  console.log(JSON.stringify({ held: true }));
} catch (err) {
  console.log(JSON.stringify({ held: false, message: err.message.split("\\n")[0] }));
}
`;

// With `preload`, that is preloaded into the guard's own process.
async function runGuard(t, how, { preload = null, mode = "" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "ran.mjs"), OFFLINE);
  fs.writeFileSync(path.join(dir, "bare.mjs"), "globalThis.fetch = async () => new Response();");
  fs.mkdirSync(path.join(dir, "elsewhere"));
  fs.writeFileSync(path.join(dir, "runner.mjs"), RUNNER);
  const env = { PATH: process.env.PATH };
  if (preload) {
    fs.writeFileSync(path.join(dir, "runtime.mjs"), preload);
    env.BUN_OPTIONS = `--preload=${path.join(dir, "runtime.mjs")}`;
  }
  const child = await readChild(spawn(process.execPath, [path.join(dir, "runner.mjs"), how, mode], { cwd: dir, env }));
  assert.equal(child.code, 0, `the guard's child crashed\n${child.stderr}`);
  return JSON.parse(child.stdout);
}

test("a preload that ran is proven", async (t) => {
  assert.deepEqual(await runGuard(t, "ran"), { held: true });
});

test("a preload a runtime skips, and one that is missing, fail the guard", async (t) => {
  for (const [how, message] of [
    ["skipped", "skipped: a fetch would leave the machine (the preload did not run)"],
    ["missing", "missing: the offline probe did not run"],
  ]) {
    assert.deepEqual(await runGuard(t, how), { held: false, message }, how);
  }
});

// A suite's transport without OFFLINE beneath it: the fetch leg passes on the
// transport's own answer, so only the socket leg can fail it.
test("a preload that answers fetch but refuses no socket fails the guard", async (t) => {
  assert.deepEqual(await runGuard(t, "bare"), { held: false, message: "bare: a socket would leave the machine (the preload did not run)" });
});

test("a proof started in another directory than the one it names fails the guard", async (t) => {
  const outcome = await runGuard(t, "ran", { mode: "elsewhere" });
  assert.equal(outcome.held, false);
  assert.match(outcome.message, /^ran: the probe did not run in .*seatgoblin-guard-[^/]+$/);
});

test("a runtime without Bun fails the guard before any child, by name", async (t) => {
  const outcome = await runGuard(t, "ran", { preload: "delete process.versions.bun;" });
  assert.equal(outcome.held, false);
  assert.match(outcome.message, /^unsupported test runtime [^:]+: .*run them with: bun test$/);
});
