import test from "node:test";
import assert from "node:assert/strict";
import { BACKOFF_CAP_MS, backoffMs, createHealth, outcomeOf } from "../src/health.mjs";

const SHOP = { provider: "tablecheck", shop: "one", name: "One" };
const OTHER = { provider: "tablecheck", shop: "two", name: "Two" };
const HEALTHY = { provider: "resy", shop: "three", name: "Three" };
const job = (shop, date = "2027-01-10") => ({ shop, target: { date } });
const ok = { status: "fulfilled", value: { status: "ok", slots: [] } };
const filtered = { status: "fulfilled", value: { status: "ok", coverage: "filtered", slots: [] } };
const partial = { status: "fulfilled", value: { status: "ok", coverage: "partial", slots: [] } };
const disabled = { status: "fulfilled", value: { status: "disabled", slots: [] } };
const failure = (status = 500, retryAfterMs) => ({
  status: "rejected",
  reason: Object.assign(new Error("secret response body"), { status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }),
});
const NOW = Date.parse("2027-01-10T00:00:00Z");
const round = (health, shops, results, now = NOW) => {
  const jobs = shops.flatMap((shop) => [job(shop), job(shop, "2027-01-11")]);
  return health.finish(jobs, shops.flatMap((_, i) => results.slice(i * 2, i * 2 + 2)), now);
};
const shop = (health, id = "tablecheck:one") => health.snapshot().shops.find((item) => item.id === id);
const provider = (health, id = "tablecheck") => health.snapshot().providers.find((item) => item.provider === id);

test("outcomes distinguish complete, filtered, partial, disabled, deferred and failed observations", () => {
  assert.equal(outcomeOf(ok), "complete");
  assert.equal(outcomeOf(filtered), "complete");
  assert.equal(outcomeOf(partial), "partial");
  assert.equal(outcomeOf(disabled), "disabled");
  assert.equal(outcomeOf({ status: "fulfilled", value: { status: "deferred" } }), "deferred");
  assert.equal(outcomeOf(failure()), "failed");
  assert.equal(outcomeOf({ status: "fulfilled", value: { status: "unsupported", coverage: "unknown" } }), "partial");
});

test("repeated filtered successes stay healthy while actual partial coverage degrades", () => {
  const health = createHealth([SHOP]);
  round(health, [SHOP], [filtered, filtered]);
  round(health, [SHOP], [filtered, filtered], NOW + 60_000);
  assert.equal(shop(health).health, "healthy");
  assert.equal(shop(health).consecutiveUnsuccessfulRounds, 0);
  assert.equal(Date.parse(shop(health).lastSuccessAt), NOW + 60_000);
  assert.equal(shop(health).retryAt, null);
  assert.equal(provider(health).health, "healthy");
  assert.equal(health.pendingNotification(NOW + 60_000), null);

  round(health, [SHOP], [partial, partial], NOW + 120_000);
  assert.equal(shop(health).health, "degraded");
  assert.equal(shop(health).consecutiveUnsuccessfulRounds, 1);
  assert.equal(Date.parse(shop(health).lastSuccessAt), NOW + 60_000);
  assert.equal(shop(health).retryAt, null);
});

test("ordinary failures back off once per shop round, not per failed target", () => {
  const health = createHealth([SHOP, OTHER]);
  const first = round(health, [SHOP, OTHER], [failure(), failure(), ok, ok]);
  assert.deepEqual(first, { planned: 4, complete: 2, partial: 0, failed: 2, disabled: 0, deferred: 0 });
  assert.equal(shop(health).consecutiveUnsuccessfulRounds, 1);
  assert.equal(Date.parse(shop(health).retryAt) - NOW, 60_000);
  assert.equal(shop(health, "tablecheck:two").health, "healthy");
  assert.equal(health.deferred(job(SHOP), NOW + 59_999), "shop");
  assert.equal(health.deferred(job(OTHER), NOW + 59_999), null);

  round(health, [SHOP], [failure(), ok], NOW + 60_000);
  assert.equal(shop(health).consecutiveUnsuccessfulRounds, 2);
  assert.equal(Date.parse(shop(health).retryAt) - (NOW + 60_000), 120_000);
  assert.equal(shop(health).health, "degraded", "a positive sibling remains visible but does not erase the failure");
});

test("failure followed by partial degradation clears the stale shop retry and digest deadline", () => {
  const health = createHealth([SHOP]);
  round(health, [SHOP], [failure(), failure()]);
  assert.equal(Date.parse(shop(health).retryAt) - NOW, 60_000);

  round(health, [SHOP], [partial, partial], NOW + 60_000);
  assert.equal(shop(health).health, "degraded");
  assert.equal(shop(health).consecutiveUnsuccessfulRounds, 2);
  assert.equal(shop(health).retryAt, null);
  const digest = health.pendingNotification(NOW + 60_000);
  assert.equal(digest.kind, "degraded");
  assert.equal(digest.entries[0].retryAt, null);
});

test("failure followed by a successful but still degraded round clears retry before full recovery", () => {
  const health = createHealth([SHOP]);
  round(health, [SHOP], [failure(), failure()]);

  round(health, [SHOP], [ok, partial], NOW + 60_000);
  assert.equal(shop(health).health, "degraded");
  assert.equal(shop(health).consecutiveUnsuccessfulRounds, 2);
  assert.equal(Date.parse(shop(health).lastSuccessAt), NOW + 60_000);
  assert.equal(shop(health).retryAt, null);

  round(health, [SHOP], [ok, ok], NOW + 120_000);
  assert.equal(shop(health).health, "healthy");
  assert.equal(shop(health).consecutiveUnsuccessfulRounds, 0);
  assert.equal(shop(health).retryAt, null);
});

test("partial and disabled observations are not healthy empty checks and deferred work is not attempted", () => {
  const health = createHealth([SHOP]);
  round(health, [SHOP], [partial, disabled]);
  assert.equal(shop(health).health, "degraded");
  assert.equal(shop(health).retryAt, null);

  const deferred = health.finish([job(SHOP)], [{ status: "fulfilled", value: { status: "deferred" } }], NOW + 1000);
  assert.equal(deferred.deferred, 1);
  assert.equal(Date.parse(shop(health).lastAttemptAt), NOW);
});

test("explicit throttling backs off the provider lane and Retry-After exceeds the exponential cap", () => {
  const health = createHealth([SHOP, OTHER, HEALTHY]);
  round(health, [SHOP, OTHER, HEALTHY], [failure(429, 3_600_000), ok, ok, ok, ok, ok]);
  assert.equal(shop(health).retryAt, null, "the shop has no second, independent backoff");
  assert.equal(provider(health).consecutiveUnsuccessfulRounds, 1);
  assert.equal(Date.parse(provider(health).retryAt) - NOW, 3_600_000);
  assert.equal(health.deferred(job(SHOP), NOW + 1000), "provider");
  assert.equal(health.deferred(job(OTHER), NOW + 1000), "provider");
  assert.equal(health.deferred(job(HEALTHY), NOW + 1000), null);
  assert.equal(provider(health, "resy").health, "healthy");

  round(health, [SHOP, OTHER], [ok, ok, ok, ok], NOW + 3_600_000);
  assert.equal(provider(health).retryAt, null);
  assert.equal(provider(health).consecutiveUnsuccessfulRounds, 0);
});

test("provider recovery requires a complete healthy round after reported degradation", () => {
  const health = createHealth([SHOP]);
  round(health, [SHOP], [failure(429), failure(429)]);
  round(health, [SHOP], [failure(429), failure(429)], NOW + 60_000);
  const digest = health.pendingNotification(NOW + 60_000);
  assert.equal(digest.kind, "degraded");
  health.markNotified(digest, NOW + 60_000);

  round(health, [SHOP], [failure(), failure()], NOW + 120_000);
  assert.equal(provider(health).health, "degraded");
  assert.equal(shop(health).health, "degraded");
  assert.equal(health.pendingNotification(NOW + 120_000), null, "a failed round cannot emit provider recovery");

  round(health, [SHOP], [ok, ok], NOW + 180_000);
  const recovery = health.pendingNotification(NOW + 180_000);
  assert.equal(recovery.kind, "recovery");
  assert.ok(recovery.entries.some((entry) => entry.id === "provider:tablecheck"));
});

test("exponential delay starts at a minute and caps at fifteen minutes", () => {
  assert.equal(backoffMs(1), 60_000);
  assert.equal(backoffMs(2), 120_000);
  assert.equal(backoffMs(20), BACKOFF_CAP_MS);
  assert.equal(backoffMs(20, 3_600_000), 3_600_000);
});

test("a second shop's degradation waits for the shared 30-minute digest window", () => {
  const health = createHealth([SHOP, OTHER]);
  round(health, [SHOP, OTHER], [failure(), failure(), ok, ok]);
  round(health, [SHOP, OTHER], [failure(), failure(), failure(), failure()], NOW + 60_000);
  const first = health.pendingNotification(NOW + 60_000);
  assert.deepEqual(first.entries.map((entry) => entry.id), ["tablecheck:one"]);
  health.markNotified(first, NOW + 60_000);

  round(health, [SHOP, OTHER], [partial, partial, failure(), failure()], NOW + 120_000);
  assert.equal(health.pendingNotification(NOW + 120_000), null);
  const later = health.pendingNotification(NOW + 60_000 + 30 * 60_000);
  assert.equal(later.kind, "degraded");
  assert.deepEqual(later.entries.map((entry) => entry.id), ["tablecheck:two"]);
});

test("one coalesced digest follows persistent degradation and recovery follows only a healthy round", () => {
  const health = createHealth([SHOP, OTHER]);
  round(health, [SHOP, OTHER], [failure(), failure(), failure(), failure()]);
  assert.equal(health.pendingNotification(NOW), null);

  round(health, [SHOP, OTHER], [partial, ok, failure(), failure()], NOW + 60_000);
  const digest = health.pendingNotification(NOW + 60_000);
  assert.equal(digest.kind, "degraded");
  assert.deepEqual(digest.entries.map((entry) => entry.id).sort(), ["tablecheck:one", "tablecheck:two"]);
  assert.equal(health.pendingNotification(NOW + 60_001).kind, "degraded", "an undelivered digest stays pending");
  health.markNotified(digest, NOW + 60_000);
  assert.equal(health.pendingNotification(NOW + 60_001), null);

  round(health, [SHOP, OTHER], [ok, ok, ok, ok], NOW + 120_000);
  const recovery = health.pendingNotification(NOW + 120_000);
  assert.equal(recovery.kind, "recovery");
  assert.deepEqual(recovery.entries.map((entry) => entry.id).sort(), ["tablecheck:one", "tablecheck:two"]);
  health.markNotified(recovery, NOW + 120_000);
  assert.equal(health.pendingNotification(NOW + 120_000), null);
});
