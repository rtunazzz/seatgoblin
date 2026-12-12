export const BACKOFF_FLOOR_MS = 60_000;
export const BACKOFF_CAP_MS = 15 * 60_000;
export const HEALTH_DIGEST_INTERVAL_MS = 30 * 60_000;

const shopKey = (shop) => `${shop.provider}:${shop.shop}`;
const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());

/** Exponential failure delay; an explicit Retry-After is never capped. */
export function backoffMs(failures, retryAfterMs = 0) {
  const exponential = Math.min(BACKOFF_FLOOR_MS * 2 ** Math.max(0, failures - 1), BACKOFF_CAP_MS);
  return Math.max(exponential, Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 0);
}

export function outcomeOf(result) {
  if (result.status === "rejected") return "failed";
  const value = result.value;
  if (value.status === "deferred") return "deferred";
  if (value.status === "disabled") return "disabled";
  if (value.status !== "ok" || (value.coverage && value.coverage !== "filtered")) return "partial";
  return "complete";
}

/** Rate limits and explicit blocks belong to the provider, not one restaurant. */
export function providerBlocked(error) {
  return error?.status === 429 || error?.blocked === true ||
    (Number.isFinite(error?.retryAfterMs) && error.retryAfterMs > 0 && [403, 503].includes(error.status));
}

const emptySummary = () => ({ planned: 0, complete: 0, partial: 0, failed: 0, disabled: 0, deferred: 0 });

/**
 * In-memory execution health. A round is all targets of one shop in one cycle,
 * so target fanout cannot multiply its backoff or notification streak.
 */
export function createHealth(shops) {
  const shopStates = new Map(shops.map((shop) => [shopKey(shop), {
    id: shopKey(shop),
    provider: shop.provider,
    name: shop.name,
    health: "unknown",
    consecutiveUnsuccessfulRounds: 0,
    failureRounds: 0,
    retryAt: null,
    lastAttemptAt: null,
    lastSuccessAt: null,
  }]));
  const providerStates = new Map([...new Set(shops.map((shop) => shop.provider))].map((provider) => [provider, {
    provider,
    health: "unknown",
    consecutiveUnsuccessfulRounds: 0,
    retryAt: null,
    lastAttemptAt: null,
    lastSuccessAt: null,
    recovered: true,
  }]));
  const reported = new Set();
  let lastDigestAt = -Infinity;

  function deferred(job, now) {
    const provider = providerStates.get(job.shop.provider);
    if (provider.retryAt !== null && provider.retryAt > now) return "provider";
    const shop = shopStates.get(shopKey(job.shop));
    if (shop.retryAt !== null && shop.retryAt > now) return "shop";
    return null;
  }

  function finish(jobs, results, now) {
    const summary = emptySummary();
    const outcomes = results.map(outcomeOf);
    for (const outcome of outcomes) {
      summary.planned++;
      summary[outcome]++;
    }

    const rounds = new Map();
    for (const [i, job] of jobs.entries()) {
      const key = shopKey(job.shop);
      if (!rounds.has(key)) rounds.set(key, []);
      rounds.get(key).push({ job, result: results[i], outcome: outcomes[i] });
    }

    for (const [key, round] of rounds) {
      const state = shopStates.get(key);
      const attempted = round.filter((entry) => entry.outcome !== "deferred");
      if (!attempted.length) continue;
      const counts = emptySummary();
      for (const entry of attempted) counts[entry.outcome]++;
      state.lastAttemptAt = now;
      if (counts.complete) state.lastSuccessAt = now;

      const failures = attempted.filter((entry) => entry.outcome === "failed");
      const blocked = failures.some((entry) => providerBlocked(entry.result.reason));
      if (counts.failed || counts.partial || (counts.disabled && counts.complete)) {
        state.consecutiveUnsuccessfulRounds++;
        state.health = "degraded";
      } else if (counts.disabled) {
        state.consecutiveUnsuccessfulRounds = 0;
        state.failureRounds = 0;
        state.health = "disabled";
        state.retryAt = null;
      } else if (counts.complete) {
        state.consecutiveUnsuccessfulRounds = 0;
        state.failureRounds = 0;
        state.health = "healthy";
        state.retryAt = null;
      }

      if (counts.failed) {
        if (blocked) {
          state.failureRounds = 0;
          state.retryAt = null;
        } else {
          state.failureRounds++;
          state.retryAt = now + backoffMs(state.failureRounds);
        }
      } else {
        state.failureRounds = 0;
        state.retryAt = null;
      }
    }

    for (const [provider, state] of providerStates) {
      const round = jobs.flatMap((job, i) => job.shop.provider === provider && outcomes[i] !== "deferred" ? [{ job, result: results[i], outcome: outcomes[i] }] : []);
      if (!round.length) continue;
      state.lastAttemptAt = now;
      if (round.some((entry) => entry.outcome === "complete")) state.lastSuccessAt = now;
      const failures = round.filter((entry) => entry.outcome === "failed");
      const blocks = failures.filter((entry) => providerBlocked(entry.result.reason));
      if (blocks.length) {
        state.consecutiveUnsuccessfulRounds++;
        state.recovered = false;
        const hint = Math.max(0, ...blocks.map((entry) => Number.isFinite(entry.result.reason?.retryAfterMs) ? entry.result.reason.retryAfterMs : 0));
        state.retryAt = now + backoffMs(state.consecutiveUnsuccessfulRounds, hint);
      } else {
        state.consecutiveUnsuccessfulRounds = 0;
        state.retryAt = null;
      }
      const ownShops = [...shopStates.values()].filter((shop) => shop.provider === provider);
      state.health = blocks.length ? "degraded" : ownShops.some((shop) => shop.health === "degraded") ? "degraded"
        : ownShops.every((shop) => shop.health === "disabled") ? "disabled"
          : ownShops.every((shop) => shop.health === "healthy") ? "healthy" : "unknown";
      state.recovered = state.health === "healthy" && round.every((entry) => entry.outcome === "complete");
    }
    return summary;
  }

  function entities() {
    const degraded = [];
    const recovered = [];
    for (const state of shopStates.values()) {
      if (state.health === "degraded" && state.consecutiveUnsuccessfulRounds >= 2 && !reported.has(state.id)) degraded.push(state);
      if (state.health === "healthy" && reported.has(state.id)) recovered.push(state);
    }
    for (const state of providerStates.values()) {
      const id = `provider:${state.provider}`;
      if (state.consecutiveUnsuccessfulRounds >= 2 && !reported.has(id)) degraded.push({ ...state, id, name: state.provider });
      if (state.recovered && state.health === "healthy" && reported.has(id)) recovered.push({ ...state, id, name: state.provider });
    }
    return { degraded, recovered };
  }

  return {
    deferred,
    finish,
    /** A notification is only marked delivered after Discord accepts it. */
    pendingNotification(now) {
      const { degraded, recovered } = entities();
      if (recovered.length) return { kind: "recovery", entries: recovered };
      if (!degraded.length || now - lastDigestAt < HEALTH_DIGEST_INTERVAL_MS) return null;
      return { kind: "degraded", entries: degraded };
    },
    markNotified(notification, now) {
      if (notification.kind === "degraded") {
        lastDigestAt = now;
        for (const entry of notification.entries) reported.add(entry.id);
      } else {
        for (const entry of notification.entries) reported.delete(entry.id);
      }
    },
    snapshot() {
      const stamp = (state) => ({
        health: state.health,
        consecutiveUnsuccessfulRounds: state.consecutiveUnsuccessfulRounds,
        lastAttemptAt: iso(state.lastAttemptAt),
        lastSuccessAt: iso(state.lastSuccessAt),
        retryAt: iso(state.retryAt),
      });
      return {
        shops: [...shopStates.values()].map((state) => ({ id: state.id, provider: state.provider, ...stamp(state) })),
        providers: [...providerStates.values()].map((state) => ({ provider: state.provider, ...stamp(state) })),
      };
    },
  };
}
