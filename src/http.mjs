// Request helpers shared by the provider clients. None holds a fetch: callers
// use the global one at call time, so tests can swap it.
export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
// What a jQuery XHR sends; storefront JSON endpoints answer it like their own page.
export const XHR_ACCEPT = "application/json, text/javascript, */*; q=0.01";

/** What a Retry-After header asks for, in seconds or as an HTTP date; `fallbackMs` when absent or unreadable. */
export function retryAfterMs(res, fallbackMs = 0, now = Date.now()) {
  const value = res.headers.get("retry-after");
  if (!value) return fallbackMs;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : fallbackMs;
}

/**
 * A 429 as an error the watcher's backoff reads: `retryAfterMs` holds the next
 * cycle, Retry-After or a minute, and never less than `floorMs`.
 */
export function rateLimitError(label, res, floorMs = 0, now = Date.now()) {
  const ms = Math.max(retryAfterMs(res, 60_000, now), floorMs);
  const err = new Error(`${label} rate limited (429), retry after ${Math.ceil(ms / 1000)}s`);
  return Object.assign(err, { status: res.status, retryAfterMs: ms });
}

export function httpError(label, res) {
  return Object.assign(new Error(`${label} HTTP ${res.status}`), { status: res.status });
}

/** Throw for a 429 (as `rateLimitError`) or another failed status. */
export function checkStatus(res, label, floorMs = 0, now = Date.now()) {
  if (res.status === 429) throw rateLimitError(label, res, floorMs, now);
  if (!res.ok) throw httpError(label, res);
}

/** The parsed body of a successful response; a 429, another failed status, or a non-JSON body throws. */
export async function readJson(res, label, floorMs = 0) {
  checkStatus(res, label, floorMs);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`unexpected ${label} response`);
  }
}

/** Serialize the calls that await it and start each at least `ms` after the last. */
export function createPacer(ms) {
  let chain = Promise.resolve();
  let lastAt = 0;
  return () =>
    (chain = chain.then(async () => {
      const wait = lastAt + ms - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      lastAt = Date.now();
    }));
}

/**
 * One in-flight promise per key, shared by concurrent callers. A result is kept
 * for `ttlMs` after it settles when `keep(value)` allows; a failure never is.
 */
export function memoAsync(load, { ttlMs = Infinity, keep = () => true } = {}) {
  const cache = new Map();
  return (key, ...args) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.promise;
    const entry = { at: Infinity, promise: load(key, ...args) };
    cache.set(key, entry);
    const drop = () => cache.get(key) === entry && cache.delete(key);
    entry.promise.then((value) => (ttlMs > 0 && keep(value) ? (entry.at = Date.now()) : drop()), drop);
    return entry.promise;
  };
}

/**
 * One promise per key for the life of the returned function — a failure too, so
 * a per-cycle context asks a failing site once and the next cycle retries.
 */
export function memoCycle(load) {
  const cache = new Map();
  return (key, ...args) => {
    if (!cache.has(key)) cache.set(key, load(key, ...args));
    return cache.get(key);
  };
}
