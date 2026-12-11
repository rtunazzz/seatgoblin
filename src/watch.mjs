import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { createLogger } from "./log.mjs";
import { earliestShopDate, openState } from "./state.mjs";
import { PROVIDERS } from "./providers.mjs";
import { createTableCheckContext } from "./tablecheck.mjs";
import { slotKey, slotIdentity, mergePartySlots, wanted, passesFilters, bookingEnabled, bookingPay, pickBookingSlot } from "./gate.mjs";
import { slotEmbed, slotButtons, offerEmbed, offerButtons } from "./embeds.mjs";
import { availabilityJobs } from "./jobs.mjs";
import { observeScan, commitObservations } from "./observations.mjs";
import { shopImage } from "./shopimage.mjs";
import { sendEmbeds, embed, COLORS } from "./notify.mjs";
import { nextPollDelay } from "./schedule.mjs";
import { localParts, fmtClock } from "./time.mjs";
import { expandTargets, isRolling } from "./targets.mjs";
import { mapLimit } from "./maplimit.mjs";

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
let state;
const webhook = process.env[cfg.notify.discordWebhookEnv] || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// How many availability requests may be in flight at once, across every shop.
// A large config is worked through over a longer cycle instead of arriving at
// the providers all at once. Providers that pace themselves still do.
const AVAILABILITY_CONCURRENCY = 4;
let disabledWarned = false;
const diagnosticWarned = new Set();
const tableCheckShopUrls = new Map();

const retryHint = (failures) => Math.max(0, ...failures.map((f) => f.retryAfterMs || 0));


/** The dates a shop is watching at `now`, by its own calendar. */
function shopTargets(shop, now) {
  return expandTargets(shop.targets, localParts(now, shop.timezone).date);
}

async function check() {
  const now = Date.now();
  const jobs = availabilityJobs(cfg.shops, now);
  // A rolling shop with nothing today still has dates coming; a shop whose
  // last date passed is done.
  if (!jobs.length) return { empty: true, exhausted: !cfg.shops.some(isRolling), found: [], failures: [] };

  const found = [];
  const failures = [];
  const diagnostics = [];
  let disabled = 0;
  let incomplete = 0;
  let unsupported = 0;
  let observed = 0;
  const hubContext = createTableCheckContext();

  const results = await mapLimit(jobs, AVAILABILITY_CONCURRENCY, ({ shop, target, api }) => api.availability(shop, target, { hubContext, state, now }));

  results.forEach((result, i) => {
    const { shop, target, size } = jobs[i];
    if (result.status === "rejected") {
      failures.push({
        shop: shop.shop,
        date: target?.date,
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
    if (result.value.kind && result.value.kind !== "slot") {
      const alerts = observeScan(state, result.value, {
        eligible: (item) => passesFilters(shop, item, now),
        today: localParts(now, shop.timezone).date,
      });
      found.push(...alerts.map((item) => ({ ...item, shop })));
      observed++;
      return;
    }

    for (const slot of result.value.slots || []) {
      const seconds = Number.isFinite(slot.seconds)
        ? slot.seconds
        : localParts(slot.epoch * 1000, shop.timezone).seconds;
      if (!wanted(shop, target.date, seconds)) continue;
      if (slot.epoch * 1000 <= now) continue;
      if (!passesFilters(shop, { ...slot, epoch: slot.epoch }, now)) continue;
      const epoch = result.value.source === "v2" ? slot.epoch : undefined;
      const key = slotKey(shop, target.date, seconds, slot.mode, size, epoch);
      const identity = slotIdentity(shop, target.date, seconds, slot.mode, epoch);
      const unknown = state.hasUnknown(shop, target.date);
      const bookingBlocked = unknown || state.bookingBlocked(identity);
      const attempted = state.wasAttempted(identity);
      // State written before keys carried the provider announced this slot under its bare key.
      if (state.has(key) || state.has(slotKey({ shop: shop.shop }, target.date, seconds, slot.mode, size, epoch))) continue;
      // Offers are already in this batch; only slot keys are merged per party.
      if (found.some((f) => isSlot(f) && f.keys.includes(key))) continue;
      found.push({ key, keys: [key], shop, date: target.date, party: size, parties: [size], attempted, bookingBlocked, unknown, ...slot, seconds });
    }
  });

  const slots = found.filter(isSlot);
  const observations = found.filter((item) => !isSlot(item));
  slots.sort((a, b) => a.epoch - b.epoch);
  found.length = 0;
  found.push(...mergePartySlots(slots), ...observations);
  // A scan that changed observations is durable before any alert goes out.
  if (observed && !dryRun) saveState();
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

const isSlot = (item) => (item.kind || "slot") === "slot";

// Slots and offers keep their own embeds and buttons. A delivered slot is
// announced (clearing its pending alert); a delivered offer commits its
// observation. A rejected delivery leaves both retryable.
async function notifyFound(found) {
  if (!found.length) return 0;
  if (dryRun) {
    for (const item of found) {
      const kind = item.kind || "slot";
      if (kind === "offer") {
        log.info("offer", { shop: item.shop.shop, vendor: item.vendor, offer: item.name, date: item.pickupDate, window: item.pickupWindow, stock: item.stock, price: item.price, change: item.change, dryRun: true });
      } else {
        log.info("slot", { shop: item.shop.shop, date: item.date, time: fmtClock(item.seconds), party: item.parties, dryRun: true });
      }
    }
    commitObservations(state, found);
    return 0;
  }
  if (!webhook) {
    log.error("notify-skipped", { reason: `${cfg.notify.discordWebhookEnv} is not set` });
    return 0;
  }

  const notifiers = {
    slot: { embed: slotEmbed, buttons: slotButtons },
    offer: { embed: offerEmbed, buttons: offerButtons },
  };
  for (const kind of ["slot", "offer"]) {
    const group = found.filter((item) => (item.kind || "slot") === kind);
    if (!group.length) continue;
    const embeds = kind === "slot"
      ? await Promise.all(group.map(async (slot) => slotEmbed(slot, await shopImage(slot.shop))))
      : group.map((item) => notifiers[kind].embed(item));
    await sendEmbeds(webhook, embeds, { components: notifiers[kind].buttons(group) });
    if (kind === "slot") markAnnounced(group);
    else {
      commitObservations(state, group);
      saveState();
    }
    for (const item of group) {
      log.info("notified", { kind, shop: item.shop.shop, ...(kind === "slot" ? { date: item.date, time: fmtClock(item.seconds) } : { offer: item.name, stock: item.stock }) });
    }
  }
  return found.length;
}

function saveState() {
  const now = Date.now();
  state.prune(earliestShopDate(cfg.shops, now), now);
  state.save();
}

function markAnnounced(found) {
  for (const slot of found) {
    for (const key of slot.keys) state.add(key);
    state.clearPending(slot);
  }
  saveState();
}

function markAttempted(slot) {
  for (const key of slot.keys) state.attempt(key);
  slot.attempted = true;
  slot.bookingBlocked = true;
  if (bookingPay(slot.shop)) {
    state.startUnknown(slot);
    slot.unknown = true;
  }
  state.deferNotification(slot);
  saveState();
}

let bookingBlocked = false;
// The checkout child while one runs, so a stop can end it before the watcher goes.
let checkout = null;
// The child a stop is already ending: a repeated signal kills it instead of waiting.
let stopping = null;
// How long a stopped checkout gets to exit on its own before it is killed.
const STOP_GRACE_MS = 5000;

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
    checkout = { child, slot };
    child.on("exit", (code) => {
      checkout = null;
      resolve(code ?? 1);
    });
    child.on("error", (err) => {
      log.error("booking-spawn-failed", { shop: shop.shop, error: String(err) });
      checkout = null;
      resolve(1);
    });
  });
}

// A stop ends the checkout before the watcher exits, so none outlives it.
function shutdown(signal, code) {
  if (stopping) return stopping.kill("SIGKILL");
  const active = checkout;
  if (!active) return process.exit(code);
  const slot = { shop: active.slot.shop.shop, date: active.slot.date, epoch: active.slot.epoch };
  stopping = active.child;
  log.warn("booking-interrupted", slot);
  active.child.once("exit", () => process.exit(code));
  active.child.kill(signal);
  setTimeout(() => {
    log.warn("booking-killed", slot);
    active.child.kill("SIGKILL");
  }, STOP_GRACE_MS);
}

function sameSeating(a, b) {
  return a.shop.provider === b.shop.provider &&
    a.shop.shop === b.shop.shop &&
    a.date === b.date &&
    a.seconds === b.seconds &&
    (a.mode || null) === (b.mode || null) &&
    a.epoch === b.epoch;
}

function withPendingSlots(found) {
  // Only slots have seatings and epochs; offers pass through untouched.
  const slots = found.filter(isSlot);
  for (const pending of state.pendingSlots()) {
    const visible = slots.find((slot) => sameSeating(slot, pending));
    if (!visible) {
      slots.push(pending);
      continue;
    }
    // A pending party variant is the same alert, not another slot. Carry its
    // keys into the visible merge so delivery records every represented party.
    visible.keys = [...new Set([...visible.keys, ...pending.keys])];
    visible.parties = [...new Set([...visible.parties, ...pending.parties])].sort((a, b) => a - b);
    visible.party = Math.min(...visible.parties);
    visible.attempted ||= pending.attempted;
    visible.bookingBlocked ||= pending.bookingBlocked;
    visible.unknown ||= pending.unknown;
  }
  return [...slots.sort((a, b) => a.epoch - b.epoch), ...found.filter((item) => !isSlot(item))];
}

async function handleFound(found) {
  if (!found.length) return;

  const pending = state.pendingSlots();
  if (!dryRun && pending.length && !webhook) {
    throw new Error(`cannot deliver pending checkout alerts: ${cfg.notify.discordWebhookEnv} is not set`);
  }

  const slot = pickBookingSlot(found);
  // With no checkout to strand them, pending and fresh alerts retain their
  // original single-batch delivery and merged party presentation.
  if (dryRun || bookingBlocked || !slot) return notifyFound(found);

  // Retry durable alerts before a fresh checkout can exit and strand them.
  // Match seating identity: the visible party keys need not equal the old ones.
  if (pending.length) {
    const isRetry = (item) => isSlot(item) && pending.some((record) => sameSeating(item, record));
    await notifyFound(found.filter(isRetry));
    found = found.filter((item) => !isRetry(item));
    if (state.pendingSlots().length) {
      bookingBlocked = true;
      return notifyFound(found);
    }
  }

  await sendLifecycle(
    "Slot found — attempting checkout",
    `${slot.shop.name} ${slot.date} ${fmtClock(slot.seconds)}. Card: ${
      process.env.CARD_NUMBER ? `****${process.env.CARD_NUMBER.slice(-4)}` : "unset"
    }.`,
    COLORS.warn,
  ).catch(() => {});

  markAttempted(slot);
  log.info("booking-attempt", { shop: slot.shop.shop, date: slot.date, epoch: slot.epoch });

  const code = await runBooking(slot);
  log.info("booking-result", { shop: slot.shop.shop, date: slot.date, epoch: slot.epoch, code });

  if (code === 0) {
    state.resolveUnknown(slot);
    slot.unknown = false;
    markAnnounced([slot]);
    if (bookingPay(slot.shop)) {
      log.info("booked", { shop: slot.shop.shop, date: slot.date, epoch: slot.epoch });
      // This exit ends the run, so the batch's offers cannot wait for a later
      // cycle. A failed delivery leaves them uncommitted to alert again; the
      // booking is already on record and must still exit as a success.
      await notifyFound(found.filter((item) => !isSlot(item))).catch((err) => log.error("notify-failed", { error: String(err) }));
      log.close();
      process.exit(0);
    }
  }

  if (code === 3 || code === 4) {
    // Both codes are established without a payment: 3 before any provider
    // write, 4 as a known-unpaid outcome. A session rejected by the confirm
    // call itself is still 1, because that request may have gone through.
    state.resolveUnknown(slot);
    slot.unknown = false;
    saveState();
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

  if (code === 0) {
    log.info("booking-prepared", { shop: slot.shop.shop, date: slot.date, epoch: slot.epoch });
    found = found.filter((item) => item !== slot);
  } else {
    log.info("booking-attempt-failed", { shop: slot.shop.shop, date: slot.date, epoch: slot.epoch });
  }

  await notifyFound(found);
}

async function sendLifecycle(title, description, color) {
  if (dryRun || !webhook) return;
  const only = cfg.shops.length === 1 ? cfg.shops[0] : null;
  const url = only
    ? PROVIDERS[only.provider].shopUrl({ ...only, v2Url: tableCheckShopUrls.get(only.shop) })
    : undefined;
  await sendEmbeds(webhook, [embed({ title, description, color, url })]);
}

async function warnUnknownPaidAttempts() {
  for (const attempt of state.unknown) {
    const where = { provider: attempt.provider, shop: attempt.shop, date: attempt.date };
    log.warn("paid-outcome-unknown", where);
    await sendLifecycle(
      "Automatic booking paused — payment outcome unknown",
      `${attempt.provider}/${attempt.shop} on ${attempt.date}: a previous paid checkout may have created a reservation or payment. Automatic booking for this shop/date is paused. Verify the provider reservation and payment, then remove only this resolved entry from the state.json unknown array.`,
      COLORS.warn,
    ).catch(() => {});
  }
}

let mutex;
let stateFile = path.join(cfg.dir, "state.json");

function canonicalStateFile(file) {
  const absolute = path.resolve(file);
  try {
    return fs.realpathSync(absolute);
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`cannot resolve ${file}: ${err.message}`);
  }

  // realpath cannot follow a dangling link. Follow that link ourselves, then
  // canonicalize its target even when the final state file does not exist yet.
  try {
    const target = fs.readlinkSync(absolute);
    return canonicalStateFile(path.resolve(path.dirname(absolute), target));
  } catch (err) {
    if (err.code !== "EINVAL" && err.code !== "ENOENT") {
      throw new Error(`cannot resolve ${file}: ${err.message}`);
    }
  }

  // Resolve every existing ancestor so directory links and relative links in a
  // missing tail still produce the same identity for every config directory.
  return path.join(canonicalStateFile(path.dirname(absolute)), path.basename(absolute));
}

function acquireLock() {
  if (process.platform !== "linux") {
    return Promise.reject(new Error(`watcher locking requires Linux abstract sockets; ${process.platform} is unsupported`));
  }
  const resolved = canonicalStateFile(stateFile);
  stateFile = resolved;
  const address = `\0seatgoblin-${createHash("sha256").update(resolved).digest("hex")}`;
  const file = path.join(cfg.dir, "seatgoblin.pid");
  const socket = net.createServer();

  return new Promise((resolve, reject) => {
    socket.on("error", (err) => {
      if (err.code !== "EADDRINUSE") {
        reject(new Error(`cannot acquire watcher lock: ${err.message}`));
        return;
      }
      // The pid is only diagnostic. The kernel socket alone owns the lock.
      let holder = "";
      try {
        holder = fs.readFileSync(file, "utf8").trim();
      } catch {}
      reject(new Error(/^\d+$/.test(holder) ? `already running as pid ${holder}` : `already running for ${resolved}`));
    });
    socket.listen(address, () => {
      mutex = socket;
      socket.unref();

      // Replace stale information atomically; never unlink another lock.
      const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        fs.writeFileSync(tmp, String(process.pid), { flag: "wx", mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch (err) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
        socket.close();
        reject(new Error(`cannot write ${file}: ${err.message}`));
        return;
      }
      process.on("exit", () => {
        try {
          if (fs.readFileSync(file, "utf8") === String(process.pid)) fs.unlinkSync(file);
        } catch {}
      });
      resolve();
    });
  });
}

async function main() {
  // The kernel mutex precedes state reads and every externally visible effect.
  // A one-shot dry run remains read-only and lock-free.
  try {
    if (!once || !dryRun) await acquireLock();
    else stateFile = canonicalStateFile(stateFile);
    state = openState(stateFile);
    // Observations of a source that is no longer configured must not outlive
    // it: its stale baseline would alert the whole inventory once it returns.
    const observed = cfg.shops.map((shop) => PROVIDERS[shop.provider].statePrefix?.(shop)).filter(Boolean);
    if (state.retainValues(observed) && !dryRun) state.save();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  if (!dryRun && !webhook && !once) {
    log.error("fatal", { reason: `${cfg.notify.discordWebhookEnv} is not set` });
    process.exit(1);
  }

  const watched = cfg.shops.map((s) => shopTargets(s, Date.now()).length);
  log.info("start", {
    shops: cfg.shops.map((s, i) => ({ provider: s.provider, shop: s.shop, partySizes: s.partySizes, targets: watched[i] })),
    timezone: cfg.timezone,
    stopAt: cfg.stopAt || null,
    once,
    dryRun,
  });

  await warnUnknownPaidAttempts();

  if (!once && !skipStartupTest) {
    const dates = watched.reduce((n, count) => n + count, 0);
    await sendLifecycle(
      "Watcher started",
      `Watching **${cfg.shops.length}** shop(s) across **${dates}** date target(s).`,
      COLORS.info,
    ).catch((err) => log.error("startup-test-failed", { error: String(err) }));
  }

  if (once) {
    let result;
    try {
      result = await check();
    } catch (err) {
      if (!dryRun) await notifyFound(state.pendingSlots());
      throw err;
    }
    // A failed alert survives even when checkout consumed the visible slot.
    const found = dryRun ? result.found : withPendingSlots(result.found);
    await handleFound(found);
    if (!found.length) {
      const hasObservations = cfg.shops.some((shop) => PROVIDERS[shop.provider].dateless);
      const onlyObservations = cfg.shops.every((shop) => PROVIDERS[shop.provider].dateless);
      await sendLifecycle(
        onlyObservations ? "No new offers" : hasObservations ? "No new slots or offers" : "No matching slots right now",
        onlyObservations
          ? `Checked ${cfg.shops.length} configured offer source(s).`
          : `Checked ${cfg.shops.length} shop(s) for the configured dates.${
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
  let ending = { reason: "deadline", note: "Reached the configured stop time." };

  while (!stopAt || Date.now() < stopAt) {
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
      await handleFound(dryRun ? result.found : withPendingSlots(result.found));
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
      if (!dryRun) await notifyFound(state.pendingSlots());
      await sendLifecycle("Check failed", String(err).slice(0, 500), COLORS.warn).catch(() => {});
    }

    const next = nextPollDelay(cfg, Date.now());
    let delay = Math.max(next, backoff, retryAfter);
    if (stopAt) delay = Math.min(delay, stopAt - Date.now());
    if (delay <= 0) break;

    log.debug("sleep", { seconds: Math.round(delay / 1000) });
    await sleep(delay);
  }

  await sendLifecycle("Watcher finished", ending.note, COLORS.info).catch(() => {});
  log.info("stop", { reason: ending.reason });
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
process.on("SIGINT", () => shutdown("SIGINT", 130));
process.on("SIGTERM", () => shutdown("SIGTERM", 143));

main().catch((err) => fatal(err, "fatal"));