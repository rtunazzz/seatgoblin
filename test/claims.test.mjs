import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { openCheckoutClaim, canonicalStateFile } from "../src/claims.mjs";

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-claims-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const record = { provider: "tablecheck", shop: "shop", date: "2026-12-20", time: "11:00", epoch: 1, timezone: "Asia/Tokyo", pay: true };

test("one checkout claim per config, taken once", (t) => {
  const file = path.join(scratch(t), "state.json");
  const claim = openCheckoutClaim(file);
  assert.equal(claim.read(), null);
  assert.equal(claim.take(record), true);
  assert.equal(openCheckoutClaim(file).take({ ...record, shop: "other", date: "2026-12-21" }), false, "any shop or date shares the one claim");
  const held = claim.read();
  assert.equal(held.status, "started");
  assert.equal(held.pid, process.pid);
  assert.ok(held.ownerStart, "the watcher's kernel start identity is recorded");
  assert.equal(held.shop, "shop");
  assert.ok(Date.parse(held.startedAt));
  assert.equal(fs.statSync(claim.file).mode & 0o777, 0o600);
});

test("only a definitely unpaid exit releases the claim", (t) => {
  const claim = openCheckoutClaim(path.join(scratch(t), "state.json"));
  for (const [code, pay, status, held] of [[3, true, null], [4, false, null], [0, true, "booked"], [0, false, "held"], [0, false, "prepared", false], [1, true, "unknown"], [2, true, "unknown"], [null, false, "unknown"]]) {
    assert.equal(claim.take(record), true);
    claim.settle(code, pay, held);
    assert.equal(claim.read()?.status ?? null, status, `exit ${code}`);
    if (status) assert.equal(claim.take(record), false, `exit ${code} keeps checkout paused`);
    fs.rmSync(claim.file, { force: true });
  }
});

test("an unreadable claim still blocks", (t) => {
  const claim = openCheckoutClaim(path.join(scratch(t), "state.json"));
  fs.mkdirSync(path.dirname(claim.file));
  fs.writeFileSync(claim.file, "{trunc");
  assert.deepEqual(claim.read(), {});
  assert.equal(claim.take(record), false);
});

test("two state paths that link to one file share their claim", (t) => {
  const dir = scratch(t);
  const real = path.join(dir, "real.json");
  const link = path.join(dir, "alias.json");
  fs.writeFileSync(real, "{}");
  fs.symlinkSync(real, link);
  assert.equal(canonicalStateFile(link), canonicalStateFile(real));

  assert.equal(openCheckoutClaim(link).take(record), true);
  assert.equal(openCheckoutClaim(real).take(record), false, "one claim, so the crossing take loses");
});

test("a dangling state link still resolves to one claim", (t) => {
  const dir = scratch(t);
  const intermediate = path.join(dir, "intermediate.json");
  const state = path.join(dir, "future.json");
  fs.symlinkSync("future.json", intermediate);
  assert.equal(canonicalStateFile(intermediate), canonicalStateFile(state));
  assert.equal(openCheckoutClaim(intermediate).take(record), true);
  assert.equal(openCheckoutClaim(state).take(record), false, "target has not been written yet but identity is shared");
});

test("settle and release leave a claim this process did not take alone", (t) => {
  const file = path.join(scratch(t), "state.json");
  const first = openCheckoutClaim(file);
  assert.equal(first.take(record), true);
  first.settle(4, true);
  // Another process takes the freed claim; the first one's late settles must not touch it.
  const second = openCheckoutClaim(file);
  assert.equal(second.take({ ...record, shop: "second" }), true);
  first.settle(3, true);
  first.release();
  assert.equal(second.read().shop, "second");
  assert.equal(second.read().status, "started");
  // Even a claim with this pid but another start time is not ours.
  fs.writeFileSync(second.file, JSON.stringify({ ...second.read(), startedAt: "2026-01-01T00:00:00.000Z" }));
  second.settle(4, true);
  assert.equal(fs.existsSync(second.file), true);
});

test("child identity detects a live orphan, a dead child, and pid reuse without changing ownership", async (t) => {
  const claim = openCheckoutClaim(path.join(scratch(t), "state.json"));
  assert.equal(claim.take(record), true);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => child.kill("SIGKILL"));
  assert.equal(claim.attach(child.pid), true);
  const held = claim.read();
  assert.equal(held.childPid, child.pid);
  assert.ok(held.childStart);

  const noParent = 2 ** 22 + 12345;
  const orphan = { ...held, pid: noParent, startedAt: new Date(Date.now() - 21 * 60 * 1000).toISOString() };
  assert.equal(claim.running(orphan), true, "the exact child is alive even though its watcher is gone");
  assert.equal(claim.running({ ...orphan, childStart: "0" }), false, "a reused pid is not the child");
  const before = fs.readFileSync(claim.file, "utf8");
  assert.equal(openCheckoutClaim(path.join(path.dirname(claim.file), "..", "state.json")).attach(child.pid), false);
  assert.equal(fs.readFileSync(claim.file, "utf8"), before, "a non-owner cannot annotate the claim");

  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(claim.running(orphan), false, "with both processes dead, unknown recovery remains");
  claim.settle(0, true);
  assert.equal(claim.read().status, "booked", "the owner still settles normally");
});

test("child attachment tolerates a missing kernel identity and an undefined spawn pid", async (t) => {
  const claim = openCheckoutClaim(path.join(scratch(t), "state.json"));
  assert.equal(claim.take(record), true);
  assert.equal(claim.attach(undefined), false);
  assert.equal(claim.read().childPid, undefined);

  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => child.kill("SIGKILL"));
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", function (file, ...args) {
    if (String(file).startsWith("/proc/")) {
      const err = new Error("no procfs");
      err.code = "ENOENT";
      throw err;
    }
    return readFileSync.call(this, file, ...args);
  });
  assert.equal(claim.attach(child.pid), true);
  const held = claim.read();
  assert.equal(held.childPid, child.pid);
  assert.equal(held.childStart, undefined);
  assert.equal(claim.running({ ...held, pid: 2 ** 22 + 12345, startedAt: new Date().toISOString() }), true,
    "without procfs, a recent pid-only child stays blocked");
  assert.equal(claim.running({ ...held, pid: 2 ** 22 + 12345, startedAt: new Date(Date.now() - 21 * 60 * 1000).toISOString() }), false,
    "without a start tick, the bounded rule expires a possibly reused child pid");
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
});

test("a started claim is running only while its process lives", (t) => {
  const claim = openCheckoutClaim(path.join(scratch(t), "state.json"));
  const now = new Date().toISOString();
  assert.equal(claim.running({ status: "started", pid: process.pid, startedAt: now }), true);
  // A pid alive long after any checkout could finish is a reused one.
  const old = new Date(Date.now() - 21 * 60 * 1000).toISOString();
  assert.equal(claim.running({ status: "started", pid: process.pid, startedAt: old }), false);
  assert.equal(claim.running({ status: "started", pid: process.pid }), false, "no start time");
  assert.equal(claim.running({ status: "unknown", pid: process.pid }), false);
  assert.equal(claim.running({ status: "started", pid: null }), false);
  assert.equal(claim.running({ status: "started", pid: 2 ** 22 + 12345 }), false, "no such process");

  assert.equal(claim.take(record), true);
  const owned = claim.read();
  assert.equal(claim.ownerRunning({ ...owned, status: "unknown", startedAt: old }), true,
    "an exact owner remains live across status changes and the legacy time bound");
  assert.equal(claim.ownerRunning({ ...owned, ownerStart: "0" }), false, "a reused owner pid is not the claimant");
  assert.equal(claim.ownerRunning({ status: "unknown", pid: process.pid, startedAt: old }), false,
    "a legacy owner without a start tick retains the bounded rule");
});

test("an owner that cannot be signalled remains fail-closed without procfs", (t) => {
  const claim = openCheckoutClaim(path.join(scratch(t), "state.json"));
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", function (file, ...args) {
    if (String(file).startsWith("/proc/")) {
      const err = new Error("no procfs");
      err.code = "EACCES";
      throw err;
    }
    return readFileSync.call(this, file, ...args);
  });
  t.mock.method(process, "kill", () => {
    const err = new Error("not ours");
    err.code = "EPERM";
    throw err;
  });
  const held = { status: "unknown", pid: 12345, ownerStart: "tick", startedAt: new Date().toISOString() };
  assert.equal(claim.ownerRunning(held), true, "EPERM proves a process exists even though it is not ours");
});
