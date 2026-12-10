import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { createLogger } from "./log.mjs";
import { openState } from "./state.mjs";
import { PROVIDERS } from "./providers.mjs";
import { createTableCheckContext } from "./tablecheck.mjs";
import { slotKey, mergePartySlots, wanted, passesFilters, bookingEnabled, bookingPay, pickBookingSlot } from "./gate.mjs";
import { slotEmbed, slotButtons } from "./embeds.mjs";
import { shopImage } from "./shopimage.mjs";
import { sendEmbeds, embed, COLORS } from "./notify.mjs";
import { localParts, epochAt, addDays, parseClock, fmtClock } from "./time.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name) => args.includes(`--${name}`);

const once = has("once");
const dryRun = has("dry-run");
const skipStartupTest = has("no-test");

const configPath = arg("config") || path.join(DIR, "..", "config.json");
let cfg;
try {
  cfg = loadConfig(configPath);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

const log = createLogger(path.join(cfg.dir, arg("log") || "watcher.log"));
const state = openState(path.join(cfg.dir, "state.json"));
const webhook = process.env[cfg.notify.discordWebhookEnv] || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let disabledWarned = false;
const diagnosticWarned = new Set();
const tableCheckShopUrls = new Map();

const toMinutes = (hhmm) => parseClock(hhmm) / 60;
const retryHint = (failures) => Math.max(0, ...failures.map((f) => f.retryAfterMs || 0));

function nextPollDelay(now) {
  const p = localParts(now, cfg.timezone);
  const from = toMinutes(cfg.poll.from);
  const to = toMinutes(cfg.poll.to);

  if (p.minutes < from || p.minutes >= to) {
    const wake = p.minutes < from
      ? epochAt(p.date, cfg.poll.from, cfg.timezone)
      : epochAt(addDays(p.date, 1), cfg.poll.from, cfg.timezone);
    return Math.max(1000, wake - now);
  }

  const burst = cfg.poll.burst;
  const inBurst = burst && p.minutes >= toMinutes(burst.from) && p.minutes <= toMinutes(burst.to);
  const base = (inBurst ? burst.seconds : cfg.poll.seconds) * 1000;
  const jitter = (Math.random() * 2 - 1) * cfg.poll.jitter * base;
  return Math.max(5000, Math.round(base + jitter));
}

async function check() {
  const now = Date.now();
  const jobs = [];

  for (const shop of cfg.shops) {
    const today = localParts(now, shop.timezone).date;
    for (const target of shop.targets) {
      if (target.date < today) continue;
      for (const size of shop.partySizes || [shop.partySize]) {
        jobs.push({ shop: { ...shop, partySize: size }, target, size, api: PROVIDERS[shop.provider] });
      }
    }
  }
  if (!jobs.length) return { empty: true, found: [] };

  const found = [];
  const failures = [];
  const diagnostics = [];
  let disabled = 0;
  let incomplete = 0;
  let unsupported = 0;
  const hubContext = createTableCheckContext();

  const results = await Promise.allSettled(
    jobs.map(({ shop, target, api }) => api.availability(shop, target, { hubContext })),
  );

  results.forEach((result, i) => {
    const { shop, target, size } = jobs[i];
    if (result.status === "rejected") {
      failures.push({
        shop: shop.shop,
        date: target.date,
        error: String(result.reason),
        retryAfterMs: result.reason?.retryAfterMs,
      });
      return;
    }
    if (result.value.source === "v2") {
      shop.v2Url = result.value.url;
      tableCheckShopUrls.set(shop.shop, result.value.url);
      if (bookingEnabled(shop)) {
        diagnostics.push({ shop: shop.shop, code: "checkout-unsupported", message: "TableCheck v2 slots are monitor-only; disable booking for this shop" });
      }
    }
    for (const message of result.value.diagnostics || []) {
      diagnostics.push({ shop: shop.shop, code: "unsupported", message });
    }
    if (result.value.coverage === "partial") {
      incomplete++;
      diagnostics.push({ shop: shop.shop, code: "coverage-partial", message: result.value.coverageDetail });
    }
    if (result.value.status === "disabled") {
      disabled++;
      return;
    }
    if (result.value.status === "unsupported") {
      unsupported++;
      return;
    }

    for (const slot of result.value.slots || []) {
      const seconds = Number.isFinite(slot.seconds)
        ? slot.seconds
        : localParts(slot.epoch * 1000, shop.timezone).seconds;
      if (!wanted(shop, target.date, seconds)) continue;
      if (slot.epoch * 1000 <= now) continue;
      if (!passesFilters(shop, { ...slot, epoch: slot.epoch }, now)) continue;
      const key = slotKey(shop.shop, target.date, seconds, slot.mode, size, result.value.source === "v2" ? slot.epoch : undefined);
      if (state.has(key)) continue;
      if (found.some((f) => f.keys.includes(key))) continue;
      found.push({ key, keys: [key], shop, date: target.date, party: size, parties: [size], ...slot, seconds });
    }
  });

  found.sort((a, b) => a.epoch - b.epoch);
  const merged = mergePartySlots(found);
  found.length = 0;
  found.push(...merged);
  log.info("check", {
    shops: cfg.shops.length,
    dates: jobs.length,
    open: found.length,
    failed: failures.length,
    disabled,
    incomplete,
    unsupported,
  });
  for (const diagnostic of diagnostics) {
    const key = `${diagnostic.shop}:${diagnostic.code}`;
    if (diagnosticWarned.has(key)) continue;
    diagnosticWarned.add(key);
    log.warn("availability-diagnostic", diagnostic);
  }

  if (disabled === jobs.length) {
    if (!disabledWarned) log.warn("all-dates-disabled", { dates: jobs.length });
    disabledWarned = true;
  } else {
    disabledWarned = false;
  }

  if (failures.length === jobs.length) {
    const err = new Error(`all availability requests failed: ${failures.map((f) => f.error).join("; ")}`);
    err.failures = failures;
    throw err;
  }

  return { found, failures, disabled, incomplete, unsupported, empty: false };
}

async function notifySlots(found) {
  if (!found.length) return;
  if (dryRun) {
    for (const slot of found) {
      log.info("slot", {
        shop: slot.shop.shop,
        date: slot.date,
        time: fmtClock(slot.seconds),
        party: slot.parties,
        dryRun: true,
      });
    }
    return;
  }
  if (!webhook) {
    log.error("notify-skipped", { reason: `${cfg.notify.discordWebhookEnv} is not set` });
    return;
  }
  const embeds = await Promise.all(found.map(async (slot) => slotEmbed(slot, await shopImage(slot.shop))));
  await sendEmbeds(webhook, embeds, { components: slotButtons(found) });
  for (const slot of found) {
    for (const key of slot.keys) state.add(key);
    log.info("notified", { shop: slot.shop.shop, date: slot.date, time: fmtClock(slot.seconds) });
  }
  state.prune(localParts(Date.now(), cfg.timezone).date);
  state.save();
}

let bookingBlocked = false;

function runBooking(slot) {
  return new Promise((resolve) => {
    const shop = slot.shop;
    const child = spawn(
      process.execPath,
      [
        path.join(DIR, "book.mjs"),
        "--config", path.resolve(configPath),
        "--shop", shop.shop,
        "--date", slot.date,
        "--epoch", String(slot.epoch),
        "--party", String(slot.party || shop.partySize),
        ...(slot.mode ? ["--mode", slot.mode] : []),
        ...(shop.booking.courseId || shop.course ? ["--course", shop.booking.courseId || shop.course] : []),
        ...(bookingPay(shop) ? ["--pay"] : []),
      ],
      { cwd: cfg.dir, env: process.env, stdio: "inherit" },
    );
    child.on("exit", (code) => resolve(code ?? 1));
    child.on("error", (err) => {
      log.error("booking-spawn-failed", { shop: shop.shop, error: String(err) });
      resolve(1);
    });
  });
}

async function handleFound(found) {
  if (!found.length) return;

  const slot = pickBookingSlot(found);
  if (dryRun || bookingBlocked || !slot) return notifySlots(found);

  await sendLifecycle(
    "Slot found — attempting checkout",
    `${slot.shop.name} ${slot.date} ${fmtClock(slot.seconds)}. Card: ${
      process.env.CARD_NUMBER ? `****${process.env.CARD_NUMBER.slice(-4)}` : "unset"
    }.`,
    COLORS.warn,
  ).catch(() => {});

  const code = await runBooking(slot);
  state.add(slot.key);
  state.prune(localParts(Date.now(), cfg.timezone).date);
  state.save();
  log.info("booking-result", { shop: slot.shop.shop, date: slot.date, epoch: slot.epoch, code });

  if (code === 0 && bookingPay(slot.shop)) {
    log.info("booked", { shop: slot.shop.shop, date: slot.date, epoch: slot.epoch });
    log.close();
    process.exit(0);
  }

  if (code === 3) {
    await sendLifecycle(
      "Booking needs a sign-in",
      `${slot.shop.name}: the ${slot.shop.provider} session is missing or expired. Run: node tools/login.mjs --provider ${slot.shop.provider} --config ${configPath}`,
      COLORS.warn,
    ).catch(() => {});
  }

  // One attempt per process: a bad card must not create a string of holds.
  bookingBlocked = true;
  log.info(code === 0 ? "booking-prepared" : "booking-attempt-failed", {
    shop: slot.shop.shop,
    date: slot.date,
    epoch: slot.epoch,
  });

  const rest = found.filter((item) => item.key !== slot.key);
  if (rest.length) await notifySlots(rest);
}

async function sendLifecycle(title, description, color) {
  if (dryRun || !webhook) return;
  const only = cfg.shops.length === 1 ? cfg.shops[0] : null;
  const url = only
    ? PROVIDERS[only.provider].shopUrl({ ...only, v2Url: tableCheckShopUrls.get(only.shop) })
    : undefined;
  await sendEmbeds(webhook, [embed({ title, description, color, url })]);
}

function acquireLock() {
  const file = path.join(cfg.dir, "seatgoblin.pid");
  try {
    const old = Number(fs.readFileSync(file, "utf8"));
    if (old && old !== process.pid) {
      process.kill(old, 0);
      console.error(`already running as pid ${old}`);
      process.exit(1);
    }
  } catch {}
  fs.writeFileSync(file, String(process.pid));
  const cleanup = () => {
    try {
      if (Number(fs.readFileSync(file, "utf8")) === process.pid) fs.unlinkSync(file);
    } catch {}
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));
}

async function main() {
  if (!dryRun && !webhook && !once) {
    log.error("fatal", { reason: `${cfg.notify.discordWebhookEnv} is not set` });
    process.exit(1);
  }

  if (!once) acquireLock();

  log.info("start", {
    shops: cfg.shops.map((s) => ({ provider: s.provider, shop: s.shop, partySizes: s.partySizes, targets: s.targets.length })),
    timezone: cfg.timezone,
    stopAt: cfg.stopAt || null,
    once,
    dryRun,
  });

  if (!once && !skipStartupTest) {
    const dates = cfg.shops.reduce((n, s) => n + s.targets.length, 0);
    await sendLifecycle(
      "Watcher started",
      `Watching **${cfg.shops.length}** shop(s) across **${dates}** date target(s).`,
      COLORS.info,
    ).catch((err) => log.error("startup-test-failed", { error: String(err) }));
  }

  if (once) {
    const result = await check();
    await handleFound(result.found);
    if (!result.found.length) {
      await sendLifecycle(
        "No matching slots right now",
        `Checked ${cfg.shops.length} shop(s) for the configured dates.${
          result.incomplete ? ` Availability is incomplete for ${result.incomplete} target(s); this is not a confirmed empty result.` : ""
        }${result.unsupported ? ` ${result.unsupported} target(s) have unsupported v2 options; see the diagnostic log.` : ""}`,
        COLORS.info,
      );
    }
    log.info("stop", { reason: "once" });
    log.close();
    return;
  }

  const stopAt = cfg.stopAt ? Date.parse(cfg.stopAt) : null;
  const maxBackoff = 900_000;
  let backoff = 0;
  let retryAfter = 0;

  while (!stopAt || Date.now() < stopAt) {
    try {
      const result = await check();
      if (result.empty) {
        log.info("no-target-dates", {});
        break;
      }
      await handleFound(result.found);
      // The shops that answered were alerted above; a 429 on any other shop still
      // holds the whole next cycle.
      retryAfter = Math.min(retryHint(result.failures), maxBackoff);
      backoff = 0;
      if (retryAfter) {
        log.warn("check-partial-failed", { errors: result.failures.map((f) => f.error), retryAfterMs: retryAfter });
      }
    } catch (err) {
      const hint = retryHint(err.failures || []);
      retryAfter = 0;
      backoff = Math.min(Math.max(hint || 60_000, backoff ? backoff * 2 : 60_000), maxBackoff);
      log.warn("check-failed", { error: String(err), backoffMs: backoff });
      await sendLifecycle("Check failed", String(err).slice(0, 500), COLORS.warn).catch(() => {});
    }

    const next = nextPollDelay(Date.now());
    let delay = Math.max(next, backoff, retryAfter);
    if (stopAt) delay = Math.min(delay, stopAt - Date.now());
    if (delay <= 0) break;

    log.debug("sleep", { seconds: Math.round(delay / 1000) });
    await sleep(delay);
  }

  await sendLifecycle("Watcher finished", "Reached the configured stop time.", COLORS.info).catch(() => {});
  log.info("stop", { reason: "deadline" });
  log.close();
}

async function fatal(err, event) {
  log.error(event, { error: String(err), stack: err?.stack });
  await sendLifecycle("Watcher crashed", String(err).slice(0, 500), COLORS.error).catch(() => {});
  log.close();
  process.exit(1);
}

// A throw outside the polling loop must still reach the webhook: a watcher
// that dies silently at 08:50 looks exactly like "no seats today".
process.on("uncaughtException", (err) => void fatal(err, "uncaught-exception"));
process.on("unhandledRejection", (reason) => void fatal(reason, "unhandled-rejection"));

main().catch((err) => fatal(err, "fatal"));