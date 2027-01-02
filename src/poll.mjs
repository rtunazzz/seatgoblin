// One cycle's provider requests, for the jobs of one or more watchers. Jobs
// that ask a provider the same thing share one request and its settled answer;
// each watcher reads that answer against its own shop.
import { PROVIDERS } from "./providers.mjs";
import { mapLimit } from "./maplimit.mjs";

// How many availability requests may be in flight at once, across every shop.
// A large config is worked through over a longer cycle instead of arriving at
// the providers all at once. Providers that pace themselves still do.
const AVAILABILITY_CONCURRENCY = 4;
// Timeouts in a row from one restaurant or area after which the rest of its
// requests this cycle fail as timed out without being asked; one timeout is
// enough while another of its provider's is timing out too. One that never
// timed out is always asked, so a round's hanging sites bound it and hold
// back no other.
const TIMEOUTS_IN_A_ROW = 3;
const MAX_BACKOFF = 900_000;

/**
 * The wait after a failed check: the longest Retry-After its failures asked
 * for, else a minute, doubling while checks keep failing, up to MAX_BACKOFF.
 */
export function nextBackoff(backoff, err) {
  const hint = Math.max(0, ...(err.failures || []).map((f) => f.retryAfterMs || 0));
  return Math.min(Math.max(hint || 60_000, backoff ? backoff * 2 : 60_000), MAX_BACKOFF);
}

// JSON with sorted keys, so two configs' requests compare by what they ask.
const canonical = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );

// The config directory a read uses: only Tabelog reads a config's saved
// session, so only its requests carry one.
const sessionDir = (shop) => (shop.provider === "tabelog" ? shop.dir : undefined);

// The target a provider is asked with: only one whose request reads the time
// window (`features.window`) gets it; any other is asked for the date alone,
// and each watcher reads the answer against its own window.
const askedTarget = ({ api, target }) => (target && !api.features.window ? { date: target.date } : target);

// What one request answers: the provider asked the same thing (jobs.mjs) for
// the same target and party, with the same session directory and, for an
// offer provider, the same channels already known, so each watcher's answer
// is the one its own request would give.
const requestKey = (job) =>
  canonical([job.request, askedTarget(job), job.size, sessionDir(job.shop) ?? null, [...(job.channels ?? [])].sort()]);

/**
 * Ask the providers for `jobs`, which may come from several watchers. A job of
 * a provider still inside its Retry-After (`retryAt`, by provider, kept across
 * cycles by the caller) is not asked and its result is null; every other
 * result is settled as `Promise.allSettled` settles, at its job's index, and
 * jobs that ask the same thing share one. A rate-limited provider sits out its
 * checks until its Retry-After passes; every other provider keeps its own
 * schedule. A restaurant or area that timed out TIMEOUTS_IN_A_ROW times in a
 * row, or once while another of its provider's is timing out too, is not asked
 * the rest of this cycle: those results are rejected with its last timeout, as
 * if asked.
 */
export async function poll(jobs, { now, retryAt, log }) {
  const requests = new Map();
  jobs.forEach((job, i) => {
    if (retryAt.get(job.shop.provider) > now) return;
    const key = requestKey(job);
    if (!requests.has(key)) requests.set(key, { job, indexes: [] });
    requests.get(key).indexes.push(i);
  });
  const asked = [...requests.values()];
  const askedOf = (provider) => asked.filter(({ job }) => job.shop.provider === provider).map(({ job }) => job.request);
  // Each provider may share state across one cycle's requests, never across
  // cycles; its context is made knowing every request it will be asked.
  const contexts = Object.fromEntries(Object.entries(PROVIDERS).map(([name, api]) => [name, api.createContext?.(askedOf(name))]));
  // By provider, the restaurants or areas timing out: how many times in a row, and the last.
  const hung = new Map(Object.keys(PROVIDERS).map((name) => [name, new Map()]));
  const skipped = new Set();
  // Alongside the request goes the session directory it was keyed by, never another.
  const answers = await mapLimit(asked, AVAILABILITY_CONCURRENCY, async (request) => {
    const { job } = request;
    const { provider, shop } = job.shop;
    const timing = hung.get(provider);
    const mine = timing.get(shop);
    if (mine && (mine.count >= TIMEOUTS_IN_A_ROW || timing.size > 1)) {
      skipped.add(request);
      throw mine.err;
    }
    try {
      const answer = await job.api.availability(job.request, askedTarget(job), {
        context: contexts[provider],
        now,
        dir: sessionDir(job.shop),
        channels: job.channels,
      });
      timing.delete(shop);
      return answer;
    } catch (err) {
      if (err?.name === "TimeoutError") timing.set(shop, { count: (timing.get(shop)?.count ?? 0) + 1, err });
      else timing.delete(shop);
      throw err;
    }
  });

  // The longest Retry-After each provider asked for in this cycle.
  const retryAfter = new Map();
  const results = jobs.map(() => null);
  const unasked = new Map();
  asked.forEach((request, i) => {
    const { job, indexes } = request;
    const { provider } = job.shop;
    if (skipped.has(request)) unasked.set(provider, (unasked.get(provider) ?? 0) + 1);
    const ms = answers[i].status === "rejected" ? answers[i].reason?.retryAfterMs : 0;
    if (ms > 0) retryAfter.set(provider, Math.max(retryAfter.get(provider) ?? 0, ms));
    for (const index of indexes) results[index] = answers[i];
  });
  for (const [provider, requests] of unasked) log.warn("provider-skipped", { provider, requests, timeouts: TIMEOUTS_IN_A_ROW });
  // What sharing saved: the checks wanted, and by provider the requests made,
  // as counted by a context that counts its `fetches`, else one per distinct ask.
  const made = {};
  for (const request of asked) {
    const { provider } = request.job.shop;
    if (!skipped.has(request)) made[provider] = contexts[provider]?.fetches ?? (made[provider] ?? 0) + 1;
  }
  if (jobs.length) log.info("poll", { checks: jobs.length, deferred: results.filter((r) => !r).length, requests: made });
  for (const [provider, ms] of retryAfter) {
    const deferMs = Math.min(ms, MAX_BACKOFF);
    retryAt.set(provider, Date.now() + deferMs);
    log.warn("provider-deferred", { provider, retryAfterMs: deferMs });
  }
  return results;
}
