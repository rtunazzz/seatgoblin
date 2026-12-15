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
import { buildTargets, createNotifier } from "./notify.mjs";
import { PROVIDERS } from "./providers.mjs";
import { loadHosted, readUsers, targetSpec } from "./host-store.mjs";

// Seconds between cycles, raised to the slowest watched provider's minimum.
export const HOST_EVERY_SECONDS = 120;

/** The cycle in ms for every watched shop: HOST_EVERY_SECONDS, or a slower provider's minimum. */
export function hostInterval(shops) {
  let seconds = HOST_EVERY_SECONDS;
  for (const shop of shops) seconds = Math.max(seconds, PROVIDERS[shop.provider].features.minPollSeconds || 0);
  return seconds * 1000;
}

// Each user's events carry their id; the log never names a target or a token.
const userLog = (log, id) =>
  Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (event, data) => log[level](event, { user: id, ...data })]));

/** The runner of the users in `data`; `ntfy` is the ntfy server base the allowlist names. */
export function createHostRunner({ data, ntfy, log }) {
  // By user id: what its watcher was opened from, the watcher, its backoff,
  // its last answered check (`check`), the config text a later check failed
  // on (`failure`), and the config text that last had nothing to ask (`idle`).
  const users = new Map();
  // When each rate-limited provider may be asked again, across every user.
  const retryAt = new Map();
  // An error from a state file names it; the friend's "Check failed" names no path of the server's.
  const paths = [...new Set([path.resolve(data), fs.realpathSync(data)])];
  const redact = (err) => new Error(paths.reduce((text, dir) => text.replaceAll(dir, "…"), String(err?.message ?? err)));

  function open(id, dir, spec) {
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
        notifier: createNotifier(buildTargets(spec, undefined, { redirect: "error" })),
        state: openState(canonicalStateFile(stateFile), claim, own),
        alerts: openAlerts(stateFile, claim),
        claim,
        log: own,
        env: {},
        dryRun: false,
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
        try {
          text = fs.readFileSync(path.join(dir, "config.json"), "utf8");
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
        if (error) throw new Error(`user.json: ${error}`);
        const spec = targetSpec(user, ntfy);
        const key = JSON.stringify([text, spec]);
        if (current?.key === key) continue;
        const entry = { key, text, dir, watcher: null, cfg: null, backoff: current?.backoff ?? 0, nextAt: current?.nextAt ?? 0, check: current?.check, failure: current?.failure, idle: current?.idle };
        // Nothing to watch, or nowhere to send it: not polled at all.
        if (text !== null && spec) Object.assign(entry, open(id, dir, spec));
        users.set(id, entry);
        log.info("user-loaded", { user: id, shops: entry.cfg?.shops.length ?? 0, alerts: spec ? Object.keys(spec)[0] : null });
      } catch (err) {
        if (current?.error !== String(err)) log.error("user-refused", { user: id, error: String(err) });
        users.set(id, { key: null, dir, watcher: null, cfg: null, backoff: current?.backoff ?? 0, nextAt: current?.nextAt ?? 0, error: String(err), check: current?.check, failure: { text } });
      }
    }
    for (const id of users.keys()) {
      if (present.has(id)) continue;
      users.delete(id);
      log.info("user-removed", { user: id });
    }
  }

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
      try {
        if (error) throw error;
        const result = await watcher.interpret(jobs, own, now);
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
          entry.check = { at: Date.now(), text: entry.text, partial: answered < jobs.length };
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
     * Cycle, pausing the interval after each, until a cycle throws: one user's
     * failure never does, so one that does (an unreadable data directory) ends
     * the loop for the process to exit on.
     */
    async run() {
      for (;;) {
        await cycle();
        await new Promise((resolve) => setTimeout(resolve, interval()));
      }
    },
  };
}
