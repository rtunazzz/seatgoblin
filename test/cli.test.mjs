import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-env-file", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("help wins over other flag errors without loading a config", async (t) => {
  const cwd = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-help-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, "config.json"), "not json");
  for (const args of [
    [path.join(root, "src/watch.mjs"), "--bogus", "--help"],
    [path.join(root, "src/watch.mjs"), "--bogus", "-h"],
    [path.join(root, "tools/cli.mjs"), "book", "--bogus", "--help"],
    [path.join(root, "tools/cli.mjs"), "discover", "--bogus", "--help"],
  ]) {
    const result = await run(args, cwd);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /^usage:/, args.join(" "));
  }
});
