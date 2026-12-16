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
import { buildTargets, pushMessage } from "./notify.mjs";
import { writeFileAtomic } from "./auth.mjs";
import { PROVIDERS } from "./providers.mjs";
import { isSlot, matchId, shopId } from "./gate.mjs";
import { fmtClock } from "./time.mjs";
import { offerEnds } from "./embeds.mjs";
import { dropDevice, loadHosted, markFailing, places, readUsers, ready, routeOf, watchKey } from "./host-store.mjs";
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

/** A place's target name, as `buildTargets` names the target its spec makes. */
const targetName = (place) => (place.spec.push ? `push ${place.id}` : place.kind);

// What a place didn't take is owed to it: kept in the friend's directory and
// posted again each round, until the place takes it or the alert is of no
// more use. The newest this many.
const OWED_FILE = "owed.json";
const MAX_OWED = 50;

/**
 * A friend's owed alerts as their last run left them, written again on each
 * change, and by target name what is on its way to that target now (`busy`):
 * kept across a rebuilt notifier, so nothing is posted to a place twice at once.
 */
export function owedList(dir) {
  const file = path.join(dir, OWED_FILE);
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  return {
    list: Array.isArray(list) ? list : [],
    busy: new Map(),
    save() {
      if (this.list.length) writeFileAtomic(file, `${JSON.stringify(this.list)}\n`);
      else fs.rmSync(file, { force: true });
    },
  };
}

/**
 * A friend's notifier. Each alert goes to the targets `route(shop)` names
 * for the watch it is about (`shops[i]`, a `shopId`), and a post about no one
 * watch (Check failed) to `route()`. Every target is posted to at once, and a
 * send resolves once each alert is safe: kept on disk for its places, or
 * taken by one of them, or answered by all; so a slow or failing place holds
 * back no other, nor the friend's round. It never throws. An alert is owed to
 * each of its places (`owed`, from `owedList`) from before its first post
 * until that place takes it, so neither a failure nor a restart loses or
 * repeats one; `retry` posts what is owed again.
 * `result(name, ok)` hears how each post to a target went.
 */
export function routedNotifier(targets, route, owed, { log, result } = {}) {
  // A write that fails (a friend revoked mid-round, a directory that can't be written) costs only that write; true when it was written.
  const save = () => {
    try {
      owed.save();
      return true;
    } catch (err) {
      log?.error("owed-not-saved", { error: err.code ?? err.message });
      return false;
    }
  };

  /**
   * Post `entries` to `target`, but none already on its way there; each it
   * takes is owed to it no more, and `took` hears of it. Resolves to the
   * target's error, or null.
   */
  async function post(target, entries, took) {
    if (!owed.busy.has(target.name)) owed.busy.set(target.name, new Set());
    const busy = owed.busy.get(target.name);
    const mine = entries.filter((entry) => !busy.has(entry));
    if (!mine.length) return null;
    for (const entry of mine) busy.add(entry);
    let error = null;
    try {
      await target.send(mine.map((entry) => entry.embed), {
        buttons: mine.map((entry) => entry.button),
        expires: mine.map((entry) => entry.expires),
        accepted: (j) => {
          const entry = mine[j];
          entry.to = entry.to.filter((name) => name !== target.name);
          entry.taken = true;
          if (owed.list.includes(entry)) {
            if (!entry.to.length) owed.list.splice(owed.list.indexOf(entry), 1);
            save();
          }
          took?.(entry);
        },
      });
    } catch (err) {
      error = err;
      log?.warn("notify-target-failed", { target: target.name, error: err.message });
    } finally {
      for (const entry of mine) busy.delete(entry);
    }
    try {
      result?.(target.name, !error);
    } catch (err) {
      log?.error("place-not-marked", { target: target.name, error: err.code ?? err.message });
    }
    return error;
  }

  return {
    targets,
    async send(embeds, { buttons = [], expires = [], shops = [] } = {}) {
      // An alert is of use until what it names ends, and at most as long as a push service keeps one.
      const until = Math.floor(Date.now() / 1000) + ALERT_TTL;
      const items = embeds.map((embed, i) => ({ embed, button: buttons[i] ?? null, expires: expires[i] ?? null, until: Math.min(expires[i] ?? until, until), shop: shops[i] ?? null, to: [...route(shops[i])], taken: false }));
      const alerts = items.filter((item) => item.shop !== null && item.to.length);
      // An alert on disk is safe: what its places didn't take yet goes again, after a restart too.
      let kept = new Set();
      if (alerts.length) {
        owed.list.push(...alerts);
        owed.list.splice(0, owed.list.length - MAX_OWED);
        if (save()) kept = new Set(owed.list);
      }
      const open = new Map(items.map((item) => [item, item.to.length]));
      let finish;
      const finished = new Promise((resolve) => (finish = resolve));
      const check = () => items.every((item) => item.taken || kept.has(item) || !open.get(item)) && finish();
      for (const [target, mine] of targets.map((target) => [target, items.filter((item) => item.to.includes(target.name))])) {
        if (!mine.length) continue;
        post(target, mine, check).finally(() => {
          for (const item of mine) open.set(item, open.get(item) - 1);
          check();
        });
      }
      check();
      await finished;
    },
    /**
     * Post what is owed again. An alert past its use is dropped, and each is
     * owed only to the places its watch alerts now: one no place took, whose
     * places all left, goes to the watch's places now, and one of a watch no
     * longer on the list goes nowhere. Each alert is its own post, one at a
     * time to each place: one the place refuses as a message holds back none
     * behind it, while a place that is down, slow or refusing every post, or
     * still busy from an earlier round, gets at most one attempt a round.
     */
    async retry() {
      const now = Math.floor(Date.now() / 1000);
      const before = JSON.stringify(owed.list);
      for (const entry of owed.list) {
        const names = route(entry.shop);
        const left = entry.to.filter((name) => names.has(name));
        entry.to = left.length || entry.taken ? left : [...names];
      }
      owed.list = owed.list.filter((entry) => entry.until > now && entry.to.length);
      if (JSON.stringify(owed.list) !== before) save();
      await Promise.all(targets.map(async (target) => {
        if (owed.busy.get(target.name)?.size) return;
        for (const entry of owed.list.filter((one) => one.to.includes(target.name))) {
          // Unless dropped, expired or taken meanwhile, or no longer for this place.
          if (!owed.list.includes(entry) || entry.until <= Math.floor(Date.now() / 1000) || !entry.to.includes(target.name)) continue;
          const error = await post(target, [entry]);
          // A bad request, too large or unprocessable: that message alone.
          if (error && ![400, 413, 422].includes(error.status)) break;
        }
      }));
    },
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
  // on (`failure`), the config text that last had nothing to ask (`idle`),
  // and what its places are owed (`owed`).
  const users = new Map();
  // When each rate-limited provider may be asked again, across every user.
  const retryAt = new Map();
  // An error from a state file names it; the friend's "Check failed" names no path of the server's.
  const paths = [...new Set([path.resolve(data), fs.realpathSync(data)])];
  const redact = (err) => new Error(paths.reduce((text, dir) => text.replaceAll(dir, "…"), String(err?.message ?? err)));

  // A write a post leads to that fails (a friend revoked mid-round, a
  // directory that can't be written) is logged and costs only itself: no
  // alert waits on it, and no other friend's round.
  const quietly = (id, write) => (...args) => {
    try {
      write(...args);
    } catch (err) {
      log.error("user-not-saved", { user: id, error: err.code ?? err.message });
    }
  };

  // A device its push service no longer knows leaves the friend's list, by
  // the address that failed: one renewed meanwhile stays. The next cycle's
  // reload sees the change, as it does a device marked failing or working again.
  const devices = (id, dir) => ({
    gone: quietly(id, (device) => {
      if (dropDevice(dir, (d) => d.id === device.id && d.endpoint === device.endpoint, "gone")) log.info("push-device-gone", { user: id, device: device.id });
    }),
    failed: quietly(id, (device) => markFailing(dir, device.endpoint, true)),
    delivered: quietly(id, (device) => markFailing(dir, device.endpoint, false)),
  });

  /**
   * The watcher of `id`'s list `text` over the places in `all`, each watch
   * alerting the places it chose, else the usual ones. `owed` is what the
   * friend's places are owed, and `retry` the replaced watcher's, so a new
   * place or an edit repeats nothing it was retrying.
   */
  function open(id, dir, text, all, owed, retry) {
    const configFile = path.join(dir, "config.json");
    const cfg = loadHosted(configFile, text);
    // Each watch's own places, by the shop the config names, as an alert names it.
    const raw = JSON.parse(text).shops;
    const chosen = new Map(cfg.shops.flatMap((shop, i) => (raw[i].alerts ? [[shopId(shop), raw[i].alerts]] : [])));
    const names = new Map(all.map((place) => [place.id, targetName(place)]));
    const to = (shop) => new Set(routeOf(chosen.get(shop), all).map((place) => names.get(place)));
    // A post about no one watch goes wherever any of them alerts; an alert of a watch no longer on the list, nowhere.
    const watched = new Set(cfg.shops.map(shopId));
    const route = (shop) => (shop == null ? new Set(cfg.shops.flatMap((one) => [...to(shopId(one))])) : watched.has(shop) ? to(shop) : new Set());
    const spec = Object.assign({}, ...all.map((place) => place.spec), { push: all.flatMap((place) => place.spec.push ?? []) });
    const stateFile = path.join(dir, "state.json");
    const claim = openCheckoutClaim(stateFile);
    const own = userLog(log, id);
    // A topic or webhook that refuses alerts is marked, so its row says so; a device is marked by its own post.
    const result = quietly(id, (name, ok) => (name === "ntfy" || name === "discord") && markFailing(dir, name, !ok));
    const notifier = routedNotifier(buildTargets(pushSpec(spec, push, devices(id, dir)), undefined, { redirect: "error" }), route, owed, { log: own, result });
    return {
      cfg,
      notifier,
      // No env: no AUTO_BOOK, AUTO_PAY or card reaches a hosted watcher. Posts
      // never follow a redirect off the allowlisted host.
      watcher: createWatcher({
        cfg,
        configFile,
        notifier,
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
        const all = places(user, ntfy).filter(ready);
        const key = JSON.stringify([text, all.map(({ id, on, spec }) => [id, on, spec])]);
        if (current?.key === key) continue;
        // Sights carry over only for watches this text still holds unchanged.
        const keys = text === null ? [] : (JSON.parse(text).shops ?? []).map(watchKey);
        const kept = new Map(keys.filter((k) => current?.sights?.has(k)).map((k) => [k, current.sights.get(k)]));
        const owed = current?.owed ?? owedList(dir);
        const entry = { id, key, text, dir, keys, sights: kept, watcher: null, notifier: null, cfg: null, owed, backoff: current?.backoff ?? 0, nextAt: current?.nextAt ?? 0, check: current?.check, failure: current?.failure, idle: current?.idle };
        // Nothing to watch, or no place set up yet: not polled at all. With
        // every place switched off it is, so the page stays current, and its
        // alerts go nowhere.
        if (text !== null && all.length) Object.assign(entry, open(id, dir, text, all, owed, current?.watcher?.retry));
        users.set(id, entry);
        log.info("user-loaded", { user: id, shops: entry.cfg?.shops.length ?? 0, alerts: all.filter((place) => place.on).map((place) => place.kind) });
      } catch (err) {
        if (current?.error !== String(err)) log.error("user-refused", { user: id, error: String(err) });
        users.set(id, { id, key: null, dir, keys: [], sights: new Map(), watcher: null, cfg: null, owed: current?.owed, backoff: current?.backoff ?? 0, nextAt: current?.nextAt ?? 0, error: String(err), check: current?.check, failure: { text } });
      }
    }
    for (const id of users.keys()) {
      if (present.has(id)) continue;
      // A retry still running for them stops at its next alert.
      const { owed } = users.get(id);
      if (owed) owed.list = [];
      users.delete(id);
      log.info("user-removed", { user: id });
    }
  }

  let nextRound = null;
  const interval = () => hostInterval([...users.values()].flatMap((entry) => entry.cfg?.shops ?? []));

  /** One cycle: one poll for every due user's jobs, then each user reads its own share. */
  async function cycle(now = Date.now()) {
    reload();
    // What a place is owed goes again at the start of every round, for every
    // friend with somewhere to send, due or not and whatever the sites answer,
    // holding this round back in no way.
    for (const entry of users.values()) entry.notifier?.retry().catch((err) => log.error("owed-not-sent", { user: entry.id, error: String(err) }));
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
