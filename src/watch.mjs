#!/usr/bin/env -S bun --no-env-file
import path from "node:path";
import { cliArgs, loadConfigOrExit, notifierOrExit } from "./cli.mjs";
import { createLogger } from "./log.mjs";
import { canonicalStateFile, openCheckoutClaim } from "./claims.mjs";
import { openState } from "./state.mjs";
import { openAlerts } from "./alerts.mjs";
import { createWatcher, missingTargets, STOP_GRACE_MS } from "./watcher.mjs";
import { MAX_BACKOFF, poll } from "./poll.mjs";
import { errorText } from "./embeds.mjs";
import { watchedTargets } from "./jobs.mjs";
import { COLORS } from "./notify.mjs";
import { nextPollDelay } from "./schedule.mjs";
import { WATCH } from "./commands.mjs";

const USAGE = `
usage: ${WATCH} [--config config.json] [--once] [--dry-run] [--no-test] [--log watcher.log]

Watches every shop in the config and posts new slots and offers to every
notification target: Discord, Telegram and ntfy.

  --config <file>  config JSON (default: config.json in the current directory)
  --once           one check, then exit; posts "No matching slots" when nothing is new
  --dry-run        log what would be alerted; never notify, book, or save state
                   (a state file from before checkout claims is still converted)
  --no-test        skip the "Watcher started" post
  --log <file>     log file name inside the config directory (default: watcher.log)
  -h, --help       show this help

Targets are read from the env: the Discord webhook from the variable named by
notify.discordWebhookEnv (default DISCORD_WEBHOOK_URL), TELEGRAM_BOT_TOKEN with
TELEGRAM_CHAT_ID, and NTFY_URL. Try a config with: --once --dry-run`;

const args = cliArgs({
  config: { type: "string", default: "config.json" },
  log: { type: "string", default: "watcher.log" },
  once: { type: "boolean", default: false },
  "dry-run": { type: "boolean", default: false },
  "no-test": { type: "boolean", default: false },
}, USAGE);
const { once, "dry-run": dryRun, "no-test": skipStartupTest } = args;
const configPath = args.config;
const cfg = loadConfigOrExit(configPath);

// The dashboard's status comes from these, so no level hides them.
const log = createLogger(path.join(cfg.dir, args.log), { always: ["start", "check", "check-failed", "sleep", "stop"] });
const notifier = notifierOrExit(cfg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const retryHint = (failures) => Math.max(0, ...failures.map((f) => f.retryAfterMs || 0));
// When each rate-limited provider may be asked again; `poll` keeps it.
const providerRetryAt = new Map();
let watcher;

/** One check: this cycle's requests, then what the watcher reads from them. */
async function check() {
  const now = Date.now();
  const jobs = watcher.jobs(now);
  return watcher.interpret(jobs, await poll(jobs, { now, retryAt: providerRetryAt, log }), now);
}

// Exits once every notification still in flight has settled. A stop waits
// at most `graceMs`: a hung target must not hold up the signal.
const exitAfterSends = (code, graceMs = Infinity) =>
  Promise.race([notifier.settled(), ...(graceMs < Infinity ? [sleep(graceMs)] : [])]).then(() => process.exit(code));

/** A paid booking ends the run as a success. */
async function booked() {
  log.info("stop", { reason: "booked" });
  await exitAfterSends(0);
}

// A stop ends the checkout before the watcher exits, so none outlives it.
function shutdown(signal, code) {
  const stopped = watcher.stop(signal);
  if (!stopped) return;
  stopped.then(() => {
    log.info("stop", { reason: signal });
    return exitAfterSends(code, STOP_GRACE_MS);
  });
}

async function main() {
  // Checkout exclusivity comes from the claim file, not from a process lock:
  // one process at a time holds it, and it survives a crash.
  try {
    const file = path.join(cfg.dir, "state.json");
    // A dry run reads the claim to report a paused checkout but takes none,
    // except when converting a state file from before claims existed.
    const claim = openCheckoutClaim(file);
    const state = openState(canonicalStateFile(file), claim, log);
    const alerts = openAlerts(file, claim);
    watcher = createWatcher({ cfg, configFile: configPath, notifier, state, alerts, claim, log, env: process.env, dryRun });
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  // An exit hands back the alert files a delivery still holds.
  process.on("exit", () => watcher.stop());

  if (!dryRun && !notifier.targets.length && !once) {
    log.error("fatal", { reason: `${missingTargets(cfg)}; export one, or use --dry-run` });
    process.exit(1);
  }

  const watched = cfg.shops.map((s) => watchedTargets(s, Date.now()).length);
  log.info("start", {
    shops: cfg.shops.map((s, i) => ({ provider: s.provider, shop: s.shop, partySizes: s.partySizes, targets: watched[i] })),
    timezone: cfg.timezone,
    stopAt: cfg.stopAt || null,
    once,
    dryRun,
    checkout: watcher.checkoutModes,
  });

  await watcher.warnCheckoutClaim();

  if (!once && !skipStartupTest) await watcher.announceStart(watched);

  if (once) {
    let result;
    try {
      result = await check();
    } catch (err) {
      await watcher.retryPending();
      throw err;
    }
    const handled = await watcher.handle(result.found);
    if (handled.booked) return booked();
    // --once is the notification smoke test, so a failed post fails the run.
    if (!handled.found) await watcher.postLifecycle(watcher.lifecycle(...watcher.nothingFound(result), COLORS.info));
    if ((await notifier.settled()) || watcher.lifecycleFailed) {
      log.error("stop", { reason: "once", error: "a notification target failed" });
      process.exit(1);
    }
    log.info("stop", { reason: "once" });
    return;
  }

  const stopAt = cfg.stopAt ? Date.parse(cfg.stopAt) : null;
  let backoff = 0;
  let ending = { reason: "deadline", note: "Reached the configured stop time." };

  while (!stopAt || Date.now() < stopAt) {
    let failed = null;
    try {
      const result = await check();
      if (result.empty) {
        if (result.exhausted) {
          log.info("no-target-dates", {});
          ending = { reason: "no-target-dates", note: "Every configured date has passed." };
          break;
        }
        // A weekday filter can leave a rolling window empty until the shop's
        // next day: nothing to ask now, and not finished either.
        log.debug("no-target-dates", { waiting: true });
      }
      if ((await watcher.handle(result.found)).booked) return booked();
      backoff = 0;
    } catch (err) {
      const hint = retryHint(err.failures || []);
      backoff = Math.min(Math.max(hint || 60_000, backoff ? backoff * 2 : 60_000), MAX_BACKOFF);
      log.warn("check-failed", { error: String(err), backoffMs: backoff });
      failed = err;
      // A retry that fails too, an unreadable alert included, fails only this check.
      try {
        await watcher.retryPending();
      } catch (retry) {
        log.error("pending-retry-failed", { error: String(retry) });
      }
    }

    const next = nextPollDelay(cfg, Date.now());
    let delay = Math.max(next, backoff);
    if (stopAt) delay = Math.min(delay, stopAt - Date.now());
    if (failed) {
      const retry = delay > 0 ? `Next check <t:${Math.floor((Date.now() + delay) / 1000)}:R>.` : "The stop time has come; no retry.";
      await watcher.sendLifecycle(watcher.lifecycle("Check failed", `${errorText(failed)}\n${retry}`, COLORS.warn));
    }
    if (delay <= 0) break;

    log.info("sleep", { until: new Date(Date.now() + delay).toISOString(), dryRun, checkout: watcher.checkoutModes });
    await sleep(delay);
  }

  await watcher.sendLifecycle(watcher.lifecycle("Watcher finished", ending.note, COLORS.info));
  log.info("stop", { reason: ending.reason });
}

async function fatal(err, event) {
  log.error(event, { error: String(err), stack: err?.stack });
  await watcher.sendLifecycle(watcher.lifecycle("Watcher crashed", `${errorText(err)}\nDetails are in \`${path.join(cfg.dir, args.log)}\`.`, COLORS.error));
  await exitAfterSends(1);
}

// A throw outside the polling loop must still reach the targets: a watcher
// that dies silently at 08:50 looks exactly like "no seats today".
process.on("uncaughtException", (err) => void fatal(err, "uncaught-exception"));
process.on("unhandledRejection", (reason) => void fatal(reason, "unhandled-rejection"));
process.on("SIGINT", () => shutdown("SIGINT", 130));
process.on("SIGTERM", () => shutdown("SIGTERM", 143));

main().catch((err) => fatal(err, "fatal"));
