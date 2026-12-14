// The guard itself, tried against what it exists to catch: a preload a runtime
// skips, one that is missing, one that is broken, one that answers fetch but
// refuses no socket, a proof run in another directory than the one it names,
// and a runtime that is not Bun. Each case runs the real guard in a child,
// with the probe started the way a suite starts its children, and reads what
// came of it. Nothing here names a provider: the probe asks an unresolvable
// host and a loopback socket, which the resolver and the kernel refuse
// whenever no preload answers.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertBun, guardSuite, OFFLINE } from "./helpers/offline.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const helper = path.join(root, "test/helpers/offline.mjs");

// The guard, run in a child: it writes what came of its one case as JSON,
// whether the preload held and the first line of a failure otherwise.
// `mode` is how the suite around the guard is wrong: a launcher that rejects
// a failed child (as promisified execFile does), or a proof that starts its
// child in another directory than the one it names.
const RUNNER = `
import { spawn } from "node:child_process";
import path from "node:path";
import { guardSuite } from ${JSON.stringify(helper)};

const file = (name) => path.join(${JSON.stringify("__SCRATCH__")}, name);
const preloads = {
  ran: ["--import", file("ran.mjs")],
  // The preload a runtime skips silently: the failure this guard exists for.
  skipped: ["--import", "data:text/javascript,globalThis.fetch = async () => new Response()"],
  missing: ["--import", file("missing.mjs")],
  broken: ["--import", file("broken.mjs")],
  // A transport that answers every fetch and refuses no socket: the sockets are the runtime's own.
  bare: ["--import", file("bare.mjs")],
};
// What each case's guard expects of the fetch leg, as the suite that owns it would.
const options = { bare: { fetched: /^answered with status 200, not by the hub$/ } };
const mode = process.argv[3];
const start = (script, env) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [...preloads[process.argv[2]], script], { cwd: file(mode === "elsewhere" ? "elsewhere" : ""), env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.on("close", (code) => {
    const result = { code, stdout, stderr };
    if (mode === "rejecting" && code !== 0) reject(Object.assign(new Error("Command failed"), result));
    else resolve(result);
  });
});

let outcome;
try {
  // A proof naming a directory its child does not start in.
  await guardSuite([[process.argv[2], start, { ...options[process.argv[2]], ...(mode === "elsewhere" ? { cwd: file("") } : {}) }]]);
  outcome = { held: true };
} catch (err) {
  outcome = { held: false, message: String(err.message).split("\\n")[0] };
}
process.stdout.write(JSON.stringify(outcome));
`;

// Run the guard's child for `how`. With `preload`, that is preloaded into it
// through BUN_OPTIONS.
async function runGuard(t, how, { preload = null, mode = "plain" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "ran.mjs"), OFFLINE);
  fs.writeFileSync(path.join(dir, "broken.mjs"), "throw new Error('broken preload')");
  fs.writeFileSync(path.join(dir, "bare.mjs"), "globalThis.fetch = async () => new Response();");
  fs.mkdirSync(path.join(dir, "elsewhere"));
  fs.writeFileSync(path.join(dir, "runner.mjs"), RUNNER.replace(JSON.stringify("__SCRATCH__"), JSON.stringify(dir)));
  const env = { PATH: process.env.PATH };
  if (preload) {
    fs.writeFileSync(path.join(dir, "runtime.mjs"), preload);
    env.BUN_OPTIONS = `--preload=${path.join(dir, "runtime.mjs")}`;
  }
  const child = spawn(process.execPath, [path.join(dir, "runner.mjs"), how, mode], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  assert.equal(code, 0, `the guard's child crashed\n${stderr}`);
  return JSON.parse(stdout);
}

// Held can only come from the probe's fetch answered with the hub's own header
// and its socket refused, so the guard ran its probe and read it.
test("the guard is exercised: a preload that ran is proven", async (t) => {
  assert.deepEqual(await runGuard(t, "ran"), { held: true });
});

test("a preload a runtime skips, one that is missing, and one that is broken each fail the guard closed", async (t) => {
  for (const [how, message] of [
    // Skipped: the probe runs, and its fetch fails where no preload rewrote it.
    ["skipped", "skipped: a fetch would leave the machine (the preload did not run)"],
    ["missing", "missing: the offline probe did not run"],
    ["broken", "broken: the offline probe did not run"],
  ]) {
    assert.deepEqual(await runGuard(t, how), { held: false, message }, how);
  }
});

// The preload of a suite that patches a provider and answers fetch itself, as
// tablecheck-watch's does, without OFFLINE beneath it: the fetch leg passes
// on the transport's own answer, so only the socket leg can fail it.
test("a preload that answers fetch but refuses no socket fails the guard on the socket leg", async (t) => {
  assert.deepEqual(await runGuard(t, "bare"), { held: false, message: "bare: a socket would leave the machine (the preload did not run)" });
});

test("a launcher that rejects a failed child still fails the guard", async (t) => {
  for (const [how, message] of [
    ["skipped", "skipped: a fetch would leave the machine (the preload did not run)"],
    ["missing", "missing: the offline probe did not run"],
  ]) {
    assert.deepEqual(await runGuard(t, how, { mode: "rejecting" }), { held: false, message }, how);
  }
});

test("a proof started in another directory than the one it names fails the guard", async (t) => {
  const outcome = await runGuard(t, "ran", { mode: "elsewhere" });
  assert.equal(outcome.held, false);
  // The guard names the directory it meant, which the child never ran in.
  assert.match(outcome.message, /^ran: the probe did not run in .*seatgoblin-guard-[^/]+$/);
});

test("a runtime without Bun fails the guard before any child, by name", async (t) => {
  // The absence is staged where the guard reads it: in the process that runs it.
  const outcome = await runGuard(t, "ran", { preload: "delete process.versions.bun;" });
  assert.equal(outcome.held, false);
  assert.match(outcome.message, /^unsupported test runtime [^:]+: .*another runtime skips the preload silently.*run them with: bun test$/);
});

test("the runtime the suites require is Bun, and this is one", () => {
  assertBun();
});
