import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { preloadFile } from "./preload.mjs";
import { guardSuite, OFFLINE, readChild, withOffline } from "./offline.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cli = path.join(root, "tools/ops.mjs");
// Each provider's fixture transport, the variable it logs its requests to, and
// the status it answers a request it does not know with.
const transports = {
  resy: ["resy-fetch.mjs", "SEATGOBLIN_TEST_RESY_LOG", 404],
  pocketconcierge: ["pocketconcierge-fetch.mjs", "SEATGOBLIN_TEST_POCKETCONCIERGE_LOG", 404],
  tablecheck: ["tablecheck-fetch.mjs", "SEATGOBLIN_TEST_TABLECHECK_LOG", 599],
  tabelog: ["tabelog-fetch.mjs", "SEATGOBLIN_TEST_TABELOG_LOG", 599],
  hotpepper: ["hotpepper-fetch.mjs", "SEATGOBLIN_TEST_HOTPEPPER_LOG", 599],
};
// What a child is given as its one --import: a provider's transport with
// OFFLINE after it, or OFFLINE alone for a command that reaches no provider.
// OFFLINE refuses every socket to another host and, with no transport, keeps
// every fetch on a loopback hub or refuses it.
const helpers = path.join(root, "test/helpers");
const preloads = new Map([["", preloadFile(OFFLINE)]]);
const preloadFor = (provider) => {
  if (!preloads.has(provider)) preloads.set(provider, withOffline(path.join(helpers, transports[provider][0])));
  return preloads.get(provider);
};

// The variables a suite sets on its own environment for its children: the
// frozen clock a transport reads. Nothing else of the environment reaches a
// child, so an operator's BUN_OPTIONS or card cannot either.
const FORWARDED = ["SEATGOBLIN_TEST_NOW"];

// How the CLI is started: from `cwd`, on a clean env plus what a suite sets
// for its children and a test names. With `script`, that runs in place of the
// CLI and without arguments.
function startCli(args, { provider = "", cwd = root, log = null, env = {}, script = cli } = {}) {
  const logVariable = transports[provider]?.[1];
  const forwarded = Object.fromEntries(FORWARDED.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  return spawn(process.execPath, ["--no-env-file", "--import", preloadFor(provider), script, ...(script === cli ? args : [])], {
    cwd,
    env: { PATH: process.env.PATH, ...forwarded, ...(log ? { [logVariable]: log } : {}), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Read a child as the offline proof reads one.
const read = readChild;

// Before any command starts: the preload holds with no transport and through
// each provider's, from each directory a command runs in, or no command runs.
// A transport answers a request it does not know with its own status, so the
// probe's fetch comes back as answered with it, which without the transport
// fails in the resolver. With no transport, OFFLINE's own fetch wrapper
// answers from the hub. The socket leg is OFFLINE's refusal either way.
export async function guardCliSuite() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-ops-proof-"));
  try {
    const start = (provider, cwd) => (file, env) => read(startCli([], { provider, cwd, env, script: file }));
    const status = (provider) => ({ fetched: new RegExp(`^answered with status ${transports[provider][2]}, not by the hub$`) });
    await guardSuite([
      [`no transport, from the checkout`, start("", root), { cwd: root }],
      [`no transport, from a working directory`, start("", scratch), { cwd: scratch }],
      ...Object.keys(transports).map((provider) => [`the ${provider} transport`, start(provider, root), { ...status(provider), cwd: root }]),
      // The session-and-state tests of the Tabelog and Hot Pepper suites run
      // their commands in a directory holding a session, a state and a config.
      ...["tabelog", "hotpepper"].map((provider) => [
        `the ${provider} transport, from a working directory`,
        start(provider, scratch),
        { ...status(provider), cwd: scratch },
      ]),
    ]);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// Runs the real CLI. A transport swaps fetch for that provider's fixtures, so no test reaches the network.
export function run(args, { mock = null, log = null, cwd = root } = {}) {
  return read(startCli(args, { provider: mock ?? "", cwd, log })).then((child) => {
    try {
      assert.equal(child.stderr, "");
      assert.match(child.stdout, /^\{.*\}\n$/s);
      assert.equal(child.stdout.indexOf("\n"), child.stdout.length - 1);
      return { code: child.code, body: JSON.parse(child.stdout), stdout: child.stdout };
    } catch (err) {
      throw Object.assign(err, { stdout: child.stdout });
    }
  });
}

export function expectError(result, code, errorCode) {
  assert.equal(result.code, code, result.stdout);
  assert.equal(result.body.version, 1);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.error.code, errorCode);
  assert.equal(typeof result.body.error.message, "string");
}

// A request log the CLI process writes through its transport; removed with the test.
export function mockLog(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-ops-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "calls.json");
}

export function calls(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
