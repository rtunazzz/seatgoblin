// The hosted watchers: one per user with a watch list and somewhere to send
// alerts, all polled together on one process-wide schedule, so equal asks from
// several users share a request. One user's failure never touches another's:
// each reads, alerts and backs off on its own.
import fs from "node:fs";
import path from "node:path";
import { canonicalStateFile, openCheckoutClaim } from "./claims.mjs";
import { openState } from "./state.mjs";
import { openAlerts } from "./alerts.mjs";
import { createWatcher } from "./watcher.mjs";
import { nextBackoff, poll } from "./poll.mjs";
import { buildTargets, createNotifier, pushMessage } from "./notify.mjs";
import { PROVIDERS } from "./providers.mjs";
import { isSlot, matchId, shopId } from "./gate.mjs";
import { fmtClock } from "./time.mjs";
import { offerEnds } from "./embeds.mjs";
import { dropDevice, loadHosted, markFailing, readUsers, targetSpec, watchKey } from "./host-store.mjs";
import { MAX_PLAINTEXT, pushRequest } from "./webpush.mjs";

// Seconds between cycles, raised to the slowest watched provider's minimum.
export const HOST_EVERY_SECONDS = 120;

/** The cycle in ms for every watched shop: HOST_EVERY_SECONDS, or a slower provider's minimum. */
export function hostInterval(shops) {
  let seconds = HOST_EVERY_SECONDS;
  for (const shop of shops) seconds = Math.max(seconds, PROVIDERS[shop.provider].features.minPollSeconds || 0);
  return seconds * 1000;
}

// How long a push service may hold an alert for a phone that is off, as ntfy
// keeps one: never past when what it names ends, and the message says when it
// was found, so a late one reads as late.
export const ALERT_TTL = 12 * 3600;

/**
 * `spec` as `buildTargets` takes it: each page-notification device a target
 * of its own, whose push service is asked by `push` (`keys`, `subject`).
 * `ttl` caps how long a message may wait, and `gone`, `failed` and
 * `delivered` hear about the device by what its service answered.
 */
export function pushSpec(spec, push, { ttl = ALERT_TTL, gone, failed, delivered } = {}) {
  if (!spec?.push) return spec;
  return {
    ...spec,
    push: spec.push.map((device) => ({
      id: device.id,
      request: (e, button, urgency, expires) => {
        const left = Number.isFinite(expires) ? expires - Math.floor(Date.now() / 1000) : ttl;
        return pushRequest(device, pushMessage(e, button, MAX_PLAINTEXT), { ...push, ttl: Math.max(0, Math.min(ttl, left)), urgency });
      },
      gone: () => gone?.(device),
      failed: () => failed?.(device),
      delivered: () => delivered?.(device),
    })),
  };
}

// The most matches kept of one watch's answer; the page says how many more there were.
const MAX_SEEN = 200;

/**
 * A match as the page lists it: only what it shows, and when it stops being
 * on offer; a table also when it `opened`, or null when that isn't known.
 */
function seenItem(item, opened) {
  const shop = item.shop;
  if (isSlot(item)) {
    return { kind: "slot", date: item.date, time: fmtClock(item.seconds), party: item.party, mode: item.mode ?? null, ends: item.epoch * 1000, url: item.url || PROVIDERS[shop.provider].shopUrl(shop), opened };
  }
  const { vendor, name, price, originalPrice, stock, pickupDate, pickupWindow, url, image } = item;
  return { kind: "offer", vendor, name, price, originalPrice, stock, pickupDate, pickupWindow, url, image: image ?? null, ends: (offerEnds(item) ?? 0) * 1000 };
}

/**
 * Each watch's sight after a round, by its `watchKey`: what its last answered
 * round matched (`at`, `items`, `total`, the shop's `timezone` and public
 * `link`, and `partial` when part of it went unanswered or the site answered
 * only in part), `failed` when its latest
 * round got no answer, `idle` when it had nothing to ask. A watch whose
 * requests were all deferred keeps its earlier sight. `gap` is the longest
 * time between two answers that still dates a table's opening.
 */
function sights(entry, jobs, results, outcome, at, gap) {
  const next = new Map();
  entry.cfg.shops.forEach((shop, i) => {
    const key = entry.keys[i];
    const before = entry.sights.get(key);
    const mine = jobs.flatMap((job, j) => (shopId(job.shop) === shopId(shop) ? [results[j]] : []));
    const answered = mine.filter((r) => r?.status === "fulfilled").length;
    const failed = () => next.set(key, { ...before, idle: false, failed: true });
    if (!outcome) return failed();
    if (outcome.empty || !mine.length) return next.set(key, { idle: true });
    if (!answered) return mine.some((r) => r?.status === "rejected") ? failed() : before && next.set(key, before);
    const items = outcome.current.filter((item) => shopId(item.shop) === shopId(shop)).sort((a, b) => (isSlot(a) ? a.epoch - b.epoch : 0));
    // A table missing from the last complete, successful answer, on a date
    // that answer asked too, opened since then, if that answer was a round
    // ago and not a long gap (a backoff, or Retry-After); one that was there
    // keeps its time, which may be unknown. A date the window rolled onto
    // asks for the first time, so what it holds is no opening. Without such
    // an answer before (a first round, after a restart or an edit), no time
    // is known. The party is part of the watch's version, so it never changes here.
    const complete = before?.opened && !before.partial && !before.failed && at - before.at <= gap;
    const asked = new Set(jobs.flatMap((job) => (job.target && shopId(job.shop) === shopId(shop) ? [job.target.date] : [])));
    const opened = new Map(items.filter(isSlot).map((item) => {
      const id = matchId(item);
      return [id, before?.opened?.has(id) ? before.opened.get(id) : complete && before.asked.has(item.date) ? at : null];
    }));
    next.set(key, {
      at,
      items: items.slice(0, MAX_SEEN).map((item) => seenItem(item, opened.get(matchId(item)) ?? null)),
      total: items.length,
      opened,
      asked,
      timezone: shop.timezone,
      link: PROVIDERS[shop.provider].shopUrl(shop),
      partial: answered < mine.length || outcome.partialShops.has(shopId(shop)),
    });
  });
  entry.sights = next;
}

// Each user's events carry their id; the log never names a target or a token.
const userLog = (log, id) =>
  Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (event, data) => log[level](event, { user: id, ...data })]));

/**
 * The runner of the users in `data`; `ntfy` is the ntfy server base the
 * allowlist names, and `push` this server's VAPID `keys` and `subject`.
 */
export function createHostRunner({ data, ntfy, push, log }) {
  // By user id: what its watcher was opened from, the watcher, its backoff,
  // its last answered check (`check`), the config text a later check failed
  // on (`failure`), and the config text that last had nothing to ask (`idle`).
  const users = new Map();
  // When each rate-limited provider may be asked again, across every user.
  const retryAt = new Map();
  // An error from a state file names it; the friend's "Check failed" names no path of the server's.
  const paths = [...new Set([path.resolve(data), fs.realpathSync(data)])];
  const redact = (err) => new Error(paths.reduce((text, dir) => text.replaceAll(dir, "…"), String(err?.message ?? err)));

  // A device its push service no longer knows leaves the friend's list, by
  // the address that failed: one renewed meanwhile stays. The next cycle's
  // reload sees the change, as it does a device marked failing or working again.
  const devices = (id, dir) => ({
    gone: (device) => {
      if (dropDevice(dir, (d) => d.id === device.id && d.endpoint === device.endpoint, "gone")) log.info("push-device-gone", { user: id, device: device.id });
    },
    failed: (device) => markFailing(dir, device.endpoint, true),
    delivered: (device) => markFailing(dir, device.endpoint, false),
  });

  // `retry` is the replaced watcher's, so a new target or an edit repeats nothing it was retrying.
  function open(id, dir, spec, retry) {
    const configFile = path.join(dir, "config.json");
    const cfg = loadHosted(configFile);
    const stateFile = path.join(dir, "state.json");
    const claim = openCheckoutClaim(stateFile);
    const own = userLog(log, id);
    return {
      cfg,
      // No env: no AUTO_BOOK, AUTO_PAY or card reaches a hosted watcher. Posts
      // never follow a redirect off the allowlisted host.
      watcher: createWatcher({
        cfg,
        configFile,
        notifier: createNotifier(buildTargets(pushSpec(spec, push, devices(id, dir)), undefined, { redirect: "error" })),
        state: openState(canonicalStateFile(stateFile), claim, own),
        alerts: openAlerts(stateFile, claim),
        claim,
        log: own,
        env: {},
        dryRun: false,
        retry,
      }),
    };
  }

  /**
   * Pick up edits, new users and revoked ones. An edited user's watcher is
   * replaced and keeps its backoff; one that could not be opened is tried
   * again next cycle.
   */
  function reload() {
    const present = new Set();
    for (const { id, dir, user, error } of readUsers(data)) {
      present.add(id);
      const current = users.get(id);
      let text = null;
      try {
        // A device subscribed under a key this server no longer has can't be reached: it is gone, and its friend is told.
        const stale = (device) => Boolean(push) && device.key !== push.keys.id;
        const dropped = !error && user.devices?.some(stale) && dropDevice(dir, stale, "key");
        if (dropped) {
          log.warn("push-devices-dropped", { user: id, devices: dropped.length, reason: "another key" });
          user.devices = user.devices.filter((device) => !stale(device));
        }
        try {
          text = fs.readFileSync(path.join(dir, "config.json"), "utf8");
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
        if (error) throw new Error(`user.json: ${error}`);
        const spec = targetSpec(user, ntfy);
        const key = JSON.stringify([text, spec]);
        if (current?.key === key) continue;
        // Sights carry over only for watches this text still holds unchanged.
        const keys = text === null ? [] : (JSON.parse(text).shops ?? []).map(watchKey);
        const kept = new Map(keys.filter((k) => current?.sights?.has(k)).map((k) => [k, current.sights.get(k)]));
        const entry = { key, text, dir, keys, sights: kept, watcher: null, cfg: null, backoff: current?.backoff ?? 0, nextAt: current?.nextAt ?? 0, check: current?.check, failure: current?.failure, idle: current?.idle };
        // Nothing to watch, or nowhere to send it: not polled at all.
        if (text !== null && spec) Object.assign(entry, open(id, dir, spec, current?.watcher?.retry));
        users.set(id, entry);
        log.info("user-loaded", { user: id, shops: entry.cfg?.shops.length ?? 0, alerts: spec ? Object.keys(spec)[0] : null });
      } catch (err) {
        if (current?.error !== String(err)) log.error("user-refused", { user: id, error: String(err) });
        users.set(id, { key: null, dir, keys: [], sights: new Map(), watcher: null, cfg: null, backoff: current?.backoff ?? 0, nextAt: current?.nextAt ?? 0, error: String(err), check: current?.check, failure: { text } });
      }
    }
    for (const id of users.keys()) {
      if (present.has(id)) continue;
      users.delete(id);
      log.info("user-removed", { user: id });
    }
  }

  let nextRound = null;
  const interval = () => hostInterval([...users.values()].flatMap((entry) => entry.cfg?.shops ?? []));

  /** One cycle: one poll for every due user's jobs, then each user reads its own share. */
  async function cycle(now = Date.now()) {
    reload();
    const due = [...users.values()].filter((entry) => entry.watcher && entry.nextAt <= now).map((entry) => {
      try {
        return { entry, jobs: entry.watcher.jobs(now) };
      } catch (error) {
        return { entry, jobs: [], error };
      }
    });
    const results = await poll(due.flatMap(({ jobs }) => jobs), { now, retryAt, log });
    let next = 0;
    await Promise.allSettled(due.map(async ({ entry, jobs, error }) => {
      const own = results.slice(next, (next += jobs.length));
      const { watcher } = entry;
      let result = null;
      let at;
      try {
        try {
          if (error) throw error;
          result = await watcher.interpret(jobs, own, now);
        } finally {
          sights(entry, jobs, own, result, (at = Date.now()), 2 * interval());
        }
        await watcher.handle(result.found);
        entry.backoff = 0;
        // No date of the list is in range: nothing to ask, so nothing checked or failed.
        entry.idle = result.empty ? { text: entry.text } : null;
        if (result.empty) entry.failure = null;
        // Only answers received count: a request deferred for a provider's
        // Retry-After came back null and checked nothing, and a round whose
        // only answers failed is a failure.
        const answered = own.filter((r) => r?.status === "fulfilled").length;
        if (answered) {
          entry.check = { at, text: entry.text, partial: answered < jobs.length };
          entry.failure = null;
        } else if (result.failures.length) {
          entry.failure = { text: entry.text };
        }
      } catch (err) {
        entry.failure = { text: entry.text };
        entry.backoff = nextBackoff(entry.backoff, err);
        entry.nextAt = Date.now() + entry.backoff;
        await watcher.checkFailed(err, entry.backoff);
        // A friend revoked while this cycle ran hears nothing more.
        if (fs.existsSync(path.join(entry.dir, "user.json"))) await watcher.reportCheckFailed(redact(err), Math.max(entry.backoff, interval()));
      }
    }));
  }

  return {
    cycle,
    /**
     * What the page says of `id`'s checks against their config `text` now:
     * the last cycle that got answers (`at`, and `partial` when some requests
     * went unanswered), whether that was of an older list (`stale`),
     * whether a later check of this same list failed, and whether this list
     * last had no date in range to ask about (`idle`).
     */
    lastCheck(id, text) {
      const entry = users.get(id);
      const check = entry?.check ?? null;
      return { check, stale: Boolean(check) && check.text !== text, failed: entry?.failure?.text === text, idle: entry?.idle?.text === text };
    },
    /**
     * What `id`'s watch `shop` (as their list holds it now) last saw, or null:
     * only a sight of this exact version, never of the watch before an edit.
     * `old` when it is older than two pauses between rounds.
     */
    sight(id, shop) {
      const sight = users.get(id)?.sights.get(watchKey(shop));
      return sight ? { ...sight, old: Boolean(sight.at) && Date.now() - sight.at > 2 * interval() } : null;
    },
    /** The pause between rounds now, in ms: how old a friend's page may get before it asks again. */
    get interval() {
      return interval();
    },
    /** When the next round starts, or null while one runs: a watch saved now is first checked then. */
    get nextRound() {
      return nextRound;
    },
    /**
     * Cycle, pausing the interval after each, until a cycle throws: one user's
     * failure never does, so one that does (an unreadable data directory) ends
     * the loop for the process to exit on.
     */
    async run() {
      for (;;) {
        nextRound = null;
        await cycle();
        const pause = interval();
        nextRound = Date.now() + pause;
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    },
  };
}
