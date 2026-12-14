import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { preloadFile } from "./helpers/preload.mjs";
import { guardSuite, OFFLINE, readChild } from "./helpers/offline.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// What each child is given: OFFLINE alone, as none of these commands reaches a
// provider; it refuses every socket to another host and every fetch.
const PRELOAD = preloadFile(OFFLINE);

// How a command is started: from `cwd`, on a clean env (nothing of the
// operator's shell, such as a BUN_OPTIONS, reaches it) plus what the proof
// names. With no arguments, `script` runs in place of the command.
function start(script, args, cwd, env = {}) {
  return spawn(process.execPath, ["--no-env-file", "--import", PRELOAD, script, ...args], { cwd, env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
}

// Read a child: its exit code and output.
const read = readChild;

function run(args, cwd) {
  return read(start(args[0], args.slice(1), cwd));
}

// Before any command starts: the preload holds from the checkout, where most
// commands here start, and from a working directory holding a broken config,
// where the help test's do. With no transport, OFFLINE's own fetch wrapper
// answers the probe from the hub.
{
  const cwd = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-cli-proof-"));
  try {
    await guardSuite(
      [["the --import, from the checkout", root], ["the --import, from a working directory", cwd]].map(([where, dir]) => [
        where,
        (file, env) => read(start(file, [], dir, env)),
        { cwd: dir },
      ]),
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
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
