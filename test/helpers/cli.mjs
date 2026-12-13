import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cli = path.join(root, "tools/ops.mjs");
// Each provider's fixture transport, and the variable it logs its requests to.
const transports = {
  resy: ["resy-fetch.mjs", "SEATGOBLIN_TEST_RESY_LOG"],
  pocketconcierge: ["pocketconcierge-fetch.mjs", "SEATGOBLIN_TEST_POCKETCONCIERGE_LOG"],
  tablecheck: ["tablecheck-fetch.mjs", "SEATGOBLIN_TEST_TABLECHECK_LOG"],
  tabelog: ["tabelog-fetch.mjs", "SEATGOBLIN_TEST_TABELOG_LOG"],
  hotpepper: ["hotpepper-fetch.mjs", "SEATGOBLIN_TEST_HOTPEPPER_LOG"],
};

// Runs the real CLI. A transport swaps fetch for that provider's fixtures, so no test reaches the network.
export function run(args, { mock = null, log = null, cwd = root } = {}) {
  const [transport, logVariable] = transports[mock] || [];
  const nodeArgs = [...(transport ? ["--import", path.join(root, "test/helpers", transport)] : []), cli, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, {
      cwd,
      env: { ...process.env, ...(log ? { [logVariable]: log } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        assert.equal(stderr, "");
        assert.match(stdout, /^\{.*\}\n$/s);
        assert.equal(stdout.indexOf("\n"), stdout.length - 1);
        resolve({ code, body: JSON.parse(stdout), stdout });
      } catch (err) {
        reject(err);
      }
    });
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
