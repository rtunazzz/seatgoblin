import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHealth } from "../src/health.mjs";
import { readStatus, statusDocument, writeStatus } from "../src/status.mjs";

const NOW = Date.parse("2027-01-10T00:00:00Z");
const SUMMARY = { planned: 3, complete: 1, partial: 1, failed: 1, disabled: 0, deferred: 0 };

function document() {
  const health = createHealth([{ provider: "tablecheck", shop: "one", name: "Secret display name" }]);
  health.finish(
    [{ shop: { provider: "tablecheck", shop: "one" } }],
    [{ status: "rejected", reason: Object.assign(new Error("cookie=secret; booking_token=secret"), { status: 500 }) }],
    NOW,
  );
  return statusDocument(health.snapshot(), SUMMARY, { now: NOW, nextCheckAt: NOW + 60_000, freshUntil: NOW + 120_000 });
}

test("status is versioned, allowlisted, atomic and contains no raw error or config data", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "status.json");
  const value = document();
  assert.deepEqual(Object.keys(value), ["version", "updatedAt", "freshUntil", "nextCheckAt", "summary", "shops", "providers"]);
  assert.deepEqual(Object.keys(value.shops[0]), ["id", "provider", "health", "consecutiveUnsuccessfulRounds", "lastAttemptAt", "lastSuccessAt", "retryAt"]);
  assert.deepEqual(Object.keys(value.providers[0]), ["provider", "health", "consecutiveUnsuccessfulRounds", "lastAttemptAt", "lastSuccessAt", "retryAt"]);
  assert.deepEqual(value.summary, SUMMARY);
  assert.equal(value.shops[0].health, "degraded");
  assert.equal(value.shops[0].retryAt, new Date(NOW + 60_000).toISOString());

  writeStatus(file, value);
  const text = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(text, /cookie|booking_token|Secret display name|secret|error|url|path|webhook/i);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ["status.json"], "the temporary file was renamed away");
  assert.deepEqual(readStatus(file, NOW + 60_000), value);
});

test("missing, malformed and stale status is never healthy", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-stale-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "status.json");
  assert.equal(readStatus(file, NOW), null);
  fs.writeFileSync(file, "{}");
  assert.equal(readStatus(file, NOW), null);

  const value = document();
  writeStatus(file, value);
  const stale = readStatus(file, NOW + 120_000);
  assert.equal(stale.shops[0].health, "unknown");
  assert.equal(stale.providers[0].health, "unknown");
  assert.equal(stale.summary.failed, 1, "failure evidence remains available for diagnosis");
});
