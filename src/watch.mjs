import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { createLogger } from "./log.mjs";
import { openState } from "./state.mjs";
import { fetchTimetable, openSlots, shopUrl } from "./tablecheck.mjs";
import { sendEmbeds, embed, COLORS } from "./notify.mjs";
import { localParts, epochAt, addDays, parseClock, fmtClock, humanDate, weekday } from "./time.mjs";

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
let disabledWarned = false;

const webhook = process.env[cfg.notify.discordWebhookEnv] || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const slotKey = (date, seconds) => `${date}|${seconds}`;

function wanted(date, seconds) {
  const t = cfg.targets.find((x) => x.date === date);
  if (!t) return false;
  if (t.after !== undefined && seconds < parseClock(t.after)) return false;
  if (t.before !== undefined && seconds >= parseClock(t.before)) return false;
  return true;
}

const toMinutes = (hhmm) => parseClock(hhmm) / 60;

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
  const today = localParts(now, cfg.timezone).date;
  const targets = cfg.targets.filter((t) => t.date >= today);
  if (!targets.length) return { empty: true, found: [] };

  const found = [];
  const failures = [];
  let disabled = 0;

  const results = await Promise.allSettled(
    targets.map((t) =>
      fetchTimetable({ shop: cfg.shop, locale: cfg.locale, date: t.date, partySize: cfg.partySize }),
    ),
  );

  results.forEach((result, i) => {
    const t = targets[i];
    if (result.status === "rejected") {
      failures.push({ date: t.date, error: String(result.reason), retryAfterMs: result.reason?.retryAfterMs });
      return;
    }
    if (result.value.status === "disabled") {
      disabled++;
      return;
    }
    for (const slot of openSlots(result.value.slots, t.date)) {
      const seconds = Number.isFinite(slot.seconds)
        ? slot.seconds
        : localParts(slot.epoch * 1000, cfg.timezone).seconds;
      if (!wanted(t.date, seconds)) continue;
      if (slot.epoch * 1000 <= now) continue;
      const key = slotKey(t.date, seconds);
      if (state.has(key)) continue;
      if (found.some((f) => f.key === key)) continue;
      found.push({ key, date: t.date, ...slot, seconds });
    }
  });

  found.sort((a, b) => a.epoch - b.epoch);
  log.info("check", {
    dates: targets.length,
    open: found.length,
    failed: failures.length,
    disabled,
  });

  if (targets.length && disabled === targets.length) {
    if (!disabledWarned) log.warn("all-dates-disabled", { dates: targets.length });
    disabledWarned = true;
  } else {
    disabledWarned = false;
  }

  if (targets.length && failures.length === targets.length) {
    const err = new Error(`all timetable requests failed: ${failures.map((f) => f.error).join("; ")}`);
    err.failures = failures;
    throw err;
  }

  return { found, failures, disabled, empty: false };
}

function slotEmbed(slot) {
  const time = fmtClock(slot.seconds);
  const target = cfg.targets.find((t) => t.date === slot.date);
  const window = target?.before
    ? `before ${target.before}`
    : target?.after
      ? `after ${target.after}`
      : "any time";

  return embed({
    title: `${humanDate(slot.date, cfg.timezone)} ${time} — party of ${cfg.partySize}`,
    url: shopUrl(cfg.shop, cfg.locale),
    description: `**A table just opened.**\nBook now: ${shopUrl(cfg.shop, cfg.locale)}`,
    color: COLORS.slot,
    fields: [
      { name: "Date", value: `${weekday(slot.date, cfg.timezone)} ${slot.date}`, inline: true },
      { name: "Time", value: `${time} (${cfg.timezone})`, inline: true },
      { name: "Window", value: window, inline: true },
      ...(slot.meal ? [{ name: "Service", value: slot.meal, inline: true }] : []),
    ],
  });
}

const booking = {
  enabled: cfg.booking.enabled || process.env.AUTO_BOOK === "1",
  pay: cfg.booking.pay || process.env.AUTO_PAY === "1",
};
let bookingBlocked = false;

function runBooking(slot) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        path.join(DIR, "book.mjs"),
        "--config", path.resolve(configPath),
        "--date", slot.date,
        "--epoch", String(slot.epoch),
        ...(cfg.booking.courseId ? ["--course", cfg.booking.courseId] : []),
        ...(booking.pay ? ["--pay"] : []),
      ],
      { cwd: cfg.dir, env: process.env, stdio: "inherit" },
    );
    child.on("exit", (code) => resolve(code ?? 1));
    child.on("error", (err) => {
      log.error("booking-spawn-failed", { error: String(err) });
      resolve(1);
    });
  });
}

async function notifySlots(found) {
  if (!found.length) return;
  if (dryRun) {
    for (const s of found) log.info("slot", { date: s.date, time: fmtClock(s.seconds), dryRun: true });
    return;
  }
  if (!webhook) {
    log.error("notify-skipped", { reason: `${cfg.notify.discordWebhookEnv} is not set` });
    return;
  }
  await sendEmbeds(webhook, found.map(slotEmbed));
  for (const s of found) {
    state.add(s.key);
    log.info("notified", { date: s.date, time: fmtClock(s.seconds) });
  }
  state.prune(localParts(Date.now(), cfg.timezone).date);
  state.save();
}

async function handleFound(found) {
  if (!found.length) return;
  if (dryRun || !booking.enabled || bookingBlocked) return notifySlots(found);

  const slot = found[0];
  await sendLifecycle(
    "Slot found — attempting checkout",
    `${slot.date} ${fmtClock(slot.seconds)}. Card: ${process.env.CARD_NUMBER ? `****${process.env.CARD_NUMBER.slice(-4)}` : "unset"}.`,
    COLORS.warn,
  ).catch(() => {});

  const code = await runBooking(slot);
  state.add(slot.key);
  state.prune(localParts(Date.now(), cfg.timezone).date);
  state.save();
  log.info("booking-result", { date: slot.date, epoch: slot.epoch, code });

  if (code === 0 && booking.pay) {
    log.info("booked", { date: slot.date, epoch: slot.epoch });
    log.close();
    process.exit(0);
  }

  // One paid attempt per process: don't create a string of holds with a card
  // that just failed. Future slots fall back to plain notifications.
  bookingBlocked = true;
  log.info(code === 0 ? "hold-created" : "booking-attempt-failed", { date: slot.date, epoch: slot.epoch });
}

async function sendLifecycle(title, description, color) {
  if (dryRun || !webhook) return;
  await sendEmbeds(webhook, [embed({ title, description, color, url: shopUrl(cfg.shop, cfg.locale) })]);
}

function acquireLock() {
  const file = path.join(cfg.dir, `.${cfg.shop}.pid`);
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
    shop: cfg.shop,
    partySize: cfg.partySize,
    targets: cfg.targets.map((t) => t.date),
    timezone: cfg.timezone,
    stopAt: cfg.stopAt || null,
    once,
    dryRun,
  });

  if (!once && !skipStartupTest) {
    await sendLifecycle(
      "Watcher started",
      `Watching **${cfg.shop}** for ${cfg.partySize} guest(s) on ${cfg.targets.length} date(s).`,
      COLORS.info,
    ).catch((err) => log.error("startup-test-failed", { error: String(err) }));
  }

  if (once) {
    const result = await check();
    await handleFound(result.found);
    if (!result.found.length) {
      await sendLifecycle(
        "No matching slots right now",
        `Checked ${cfg.targets.length} date(s) for party of ${cfg.partySize}.`,
        COLORS.info,
      );
    }
    log.info("stop", { reason: "once" });
    log.close();
    return;
  }

  const stopAt = cfg.stopAt ? Date.parse(cfg.stopAt) : null;
  let backoff = 0;

  while (!stopAt || Date.now() < stopAt) {
    try {
      const result = await check();
      if (result.empty) {
        log.info("no-target-dates", {});
        break;
      }
      await handleFound(result.found);
      backoff = 0;
    } catch (err) {
      const hint = Math.max(0, ...(err.failures || []).map((f) => f.retryAfterMs || 0));
      backoff = Math.min(Math.max(hint || 60_000, backoff ? backoff * 2 : 60_000), 900_000);
      log.warn("check-failed", { error: String(err), backoffMs: backoff });
      await sendLifecycle("Check failed", String(err).slice(0, 500), COLORS.warn).catch(() => {});
    }

    const next = nextPollDelay(Date.now());
    let delay = backoff ? Math.max(backoff, next) : next;
    if (stopAt) delay = Math.min(delay, stopAt - Date.now());
    if (delay <= 0) break;

    log.debug("sleep", { seconds: Math.round(delay / 1000) });
    await sleep(delay);
  }

  await sendLifecycle("Watcher finished", "Reached the configured stop time.", COLORS.info).catch(() => {});
  log.info("stop", { reason: "deadline" });
  log.close();
}

main().catch(async (err) => {
  log.error("fatal", { error: String(err), stack: err?.stack });
  await sendLifecycle("Watcher crashed", String(err).slice(0, 500), COLORS.error).catch(() => {});
  log.close();
  process.exit(1);
});
