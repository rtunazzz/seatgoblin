import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  assert.equal(
    openCheckoutClaim(file).take({ ...record, shop: "other", date: "2026-12-21" }),
    false,
    "any shop or date shares the one claim",
  );
  const held = claim.read();
  assert.equal(held.status, "started");
  assert.equal(held.pid, process.pid);
  assert.equal(held.shop, "shop");
  assert.ok(Date.parse(held.startedAt));
  assert.equal(fs.statSync(claim.file).mode & 0o777, 0o600);
});

test("only a definitely unpaid exit releases the claim", (t) => {
  const claim = openCheckoutClaim(path.join(scratch(t), "state.json"));
  for (const [code, pay, status] of [
    [3, true, null],
    [4, false, null],
    [0, true, "booked"],
    [0, false, "held"],
    [1, true, "unknown"],
    [2, true, "unknown"],
    [null, false, "unknown"],
  ]) {
    assert.equal(claim.take(record), true);
    claim.settle(code, pay);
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
});

test("a dead watcher's live checkout child keeps its claim running", (t) => {
  const claim = openCheckoutClaim(path.join(scratch(t), "state.json"));
  const now = new Date().toISOString();
  const deadPid = 2 ** 22 + 12345;
  assert.equal(claim.running({ status: "started", pid: deadPid, childPid: process.pid, startedAt: now }), true);
  assert.equal(claim.running({ status: "started", pid: deadPid, childPid: deadPid + 1, startedAt: now }), false);
  const old = new Date(Date.now() - 21 * 60 * 1000).toISOString();
  assert.equal(claim.running({ status: "started", pid: deadPid, childPid: process.pid, startedAt: old }), false, "a reused child pid");
  assert.equal(claim.running({ status: "unknown", pid: deadPid, childPid: process.pid, startedAt: now }), false);
});

test("attach records the child only on the claim this process took", (t) => {
  const file = path.join(scratch(t), "state.json");
  const claim = openCheckoutClaim(file);
  assert.equal(claim.take(record), true);
  claim.attach(4242);
  assert.equal(claim.read().childPid, 4242);
  assert.equal(fs.statSync(claim.file).mode & 0o777, 0o600);
  claim.settle(1, true);
  assert.deepEqual([claim.read().status, claim.read().childPid], ["unknown", 4242]);
  // A claim another process took is left alone.
  fs.rmSync(claim.file);
  const other = openCheckoutClaim(file);
  assert.equal(other.take(record), true);
  claim.attach(99);
  assert.equal(other.read().childPid, undefined);
});
