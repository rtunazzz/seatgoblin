import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cliArgs, loadConfigOrExit } from "./cli.mjs";
import { createLogger } from "./log.mjs";
import { acquireLock, canonicalStateFile } from "./lock.mjs";
import { earliestShopDate, openState } from "./state.mjs";
import { PROVIDERS } from "./providers.mjs";
import {
  bookingEnabled,
  bookingPay,
  isSlot,
  mergePartySlots,
  passesFilters,
  pickBookingSlot,
  sameSeating,
  slotIdentity,
  slotKey,
  wanted,
} from "./gate.mjs";
import { slotEmbed, slotButtons, offerEmbed, offerButtons } from "./embeds.mjs";
import { availabilityJobs } from "./jobs.mjs";
import { observeScan, commitObservations } from "./observations.mjs";
import { shopImage } from "./shopimage.mjs";
import { sendEmbeds, embed, COLORS } from "./notify.mjs";
import { nextPollDelay } from "./schedule.mjs";
import { localParts, fmtClock } from "./time.mjs";
import { isRolling, shopTargets } from "./targets.mjs";
import { mapLimit } from "./maplimit.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const args = cliArgs({
  config: { type: "string", default: path.join(DIR, "..", "config.json") },
  log: { type: "string", default: "watcher.log" },
  once: { type: "boolean", default: false },
  "dry-run": { type: "boolean", default: false },
  "no-test": { type: "boolean", default: false },
});
const { once, "dry-run": dryRun, "no-test": skipStartupTest } = args;
const configPath = args.config;
const cfg = loadConfigOrExit(configPath);

const log = createLogger(path.join(cfg.dir, args.log));
let state;
const webhook = process.env[cfg.notify.discordWebhookEnv] || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// How many availability requests may be in flight at once, across every shop.
// A large config is worked through over a longer cycle instead of arriving at
// the providers all at once. Providers that pace themselves still do.
const AVAILABILITY_CONCURRENCY = 4;
let disabledWarned = false;
const diagnosticWarned = new Set();
// The public page a provider resolved a shop to, when it differs from the configured one.
const resolvedUrls = new Map();
const shopRef = (shop) => `${shop.provider}:${shop.shop}`;

const retryHint = (failures) => Math.max(0, ...failures.map((f) => f.retryAfterMs || 0));

async function check() {
  const now = Date.now();
  const jobs = availabilityJobs(cfg.shops, now);
  // A rolling shop with nothing today still has dates coming; a shop whose
  // last date passed is done.
  if (!jobs.length) return { empty: true, exhausted: !cfg.shops.some(isRolling), found: [], failures: [] };

  const found = [];
  // Slot keys already in this batch; offers have their own keys and are never merged.
  const slotKeys = new Set();
  const failures = [];
  const diagnostics = [];
  let disabled = 0;
  let incomplete = 0;
  let unsupported = 0;
  let observed = 0;
  // Each provider may share state across one cycle's requests, never across cycles.
  const contexts = Object.fromEntries(Object.entries(PROVIDERS).map(([name, api]) => [name, api.createContext?.()]));

  const results = await mapLimit(jobs, AVAILABILITY_CONCURRENCY, ({ shop, target, api }) =>
    api.availability(shop, target, { context: contexts[shop.provider], state, now }));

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
    if (result.value.url) {
      shop.url = result.value.url;
      resolvedUrls.set(shopRef(shop), result.value.url);
    }
    if (bookingEnabled(shop) && result.value.slots?.some((slot) => slot.bookingSupported === false)) {
      diagnostics.push({ shop: shop.shop, code: "checkout-unsupported", message: "these slots are monitor-only; disable booking for this shop" });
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
    if (!isSlot(result.value)) {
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
      if (!passesFilters(shop, slot, now)) continue;
      const epoch = slot.epochKey ? slot.epoch : undefined;
      const key = slotKey(shop, target.date, seconds, slot.mode, size, epoch);
      if (state.has(key) || slotKeys.has(key)) continue;
      slotKeys.add(key);
      const identity = slotIdentity(shop, target.date, seconds, slot.mode, epoch);
      const unknown = state.hasUnknown(shop, target.date);
      const bookingBlocked = unknown || state.bookingBlocked(identity);
      const attempted = state.wasAttempted(identity);
      found.push({ key, keys: [key], shop, date: target.date, party: size, parties: [size], attempted, bookingBlocked, unknown, ...slot, seconds });
    }
  });

  const slots = found.filter(isSlot).sort((a, b) => a.epoch - b.epoch);
  const merged = [...mergePartySlots(slots), ...found.filter((item) => !isSlot(item))];
  // A scan that changed observations is durable before any alert goes out.
  if (observed && !dryRun) saveState();
  log.info("check", {
    shops: cfg.shops.length,
    dates: jobs.length,
    open: merged.length,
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

  return { found: merged, failures, disabled, incomplete, unsupported, empty: false };
}

// Slots and offers keep their own embeds and buttons. A delivered slot is
// announced (clearing its pending alert); a delivered offer commits its
// observation. A rejected delivery leaves both retryable.
async function notifyFound(found) {
  if (!found.length) return 0;
  if (dryRun) {
    for (const item of found) {
      if (isSlot(item)) {
        log.info("slot", { shop: item.shop.shop, date: item.date, time: fmtClock(item.seconds), party: item.parties, dryRun: true });
      } else {
        log.info("offer", { shop: item.shop.shop, vendor: item.vendor, offer: item.name, date: item.pickupDate, window: item.pickupWindow, stock: item.stock, price: item.price, change: item.change, dryRun: true });
      }
    }
    commitObservations(state, found);
    return 0;
  }
  if (!webhook) {
    log.error("notify-skipped", { reason: `${cfg.notify.discordWebhookEnv} is not set` });
    return 0;
  }

  const slots = found.filter(isSlot);
  if (slots.length) {
    const embeds = await Promise.all(slots.map(async (slot) => slotEmbed(slot, await shopImage(slot.shop))));
    await sendEmbeds(webhook, embeds, { components: slotButtons(slots) });
    markAnnounced(slots);
    for (const slot of slots) log.info("notified", { kind: "slot", shop: slot.shop.shop, date: slot.date, time: fmtClock(slot.seconds) });
  }
  const offers = found.filter((item) => !isSlot(item));
  if (offers.length) {
    await sendEmbeds(webhook, offers.map(offerEmbed), { components: offerButtons(offers) });
    commitObservations(state, offers);
    saveState();
    for (const offer of offers) log.info("notified", { kind: offer.kind, shop: offer.shop.shop, offer: offer.name, stock: offer.stock });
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
        ...(shop.booking.courseId ? ["--course", shop.booking.courseId] : []),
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
  );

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
    );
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

async function postLifecycle(title, description, color) {
  if (dryRun || !webhook) return;
  const only = cfg.shops.length === 1 ? cfg.shops[0] : null;
  const url = only ? resolvedUrls.get(shopRef(only)) ?? PROVIDERS[only.provider].shopUrl(only) : undefined;
  await sendEmbeds(webhook, [embed({ title, description, color, url })]);
}

// A lifecycle post never stops the watcher; a failed one is only logged.
async function sendLifecycle(title, description, color) {
  try {
    await postLifecycle(title, description, color);
  } catch (err) {
    log.error("lifecycle-failed", { title, error: String(err) });
  }
}

async function warnUnknownPaidAttempts() {
  for (const attempt of state.unknown) {
    const where = { provider: attempt.provider, shop: attempt.shop, date: attempt.date };
    log.warn("paid-outcome-unknown", where);
    await sendLifecycle(
      "Automatic booking paused — payment outcome unknown",
      `${attempt.provider}/${attempt.shop} on ${attempt.date}: a previous paid checkout may have created a reservation or payment. Automatic booking for this shop/date is paused. Verify the provider reservation and payment, then remove only this resolved entry from the state.json unknown array.`,
      COLORS.warn,
    );
  }
}

/** The title and body of a one-shot check that found nothing new. */
function nothingFound(result) {
  const dateless = cfg.shops.filter((shop) => PROVIDERS[shop.provider].dateless).length;
  if (dateless === cfg.shops.length) return ["No new offers", `Checked ${cfg.shops.length} configured offer source(s).`];
  let body = `Checked ${cfg.shops.length} shop(s) for the configured dates.`;
  if (result.incomplete) body += ` Availability is incomplete for ${result.incomplete} target(s); this is not a confirmed empty result.`;
  if (result.unsupported) body += ` ${result.unsupported} target(s) have unsupported options; see the diagnostic log.`;
  return [dateless ? "No new slots or offers" : "No matching slots right now", body];
}

async function main() {
  // The kernel mutex precedes state reads and every externally visible effect.
  // A one-shot dry run remains read-only and lock-free.
  try {
    const file = path.join(cfg.dir, "state.json");
    state = openState(!once || !dryRun ? await acquireLock(file, path.join(cfg.dir, "seatgoblin.pid")) : canonicalStateFile(file));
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
    // Offer shops carry their own pickup dates, so they have no date targets to count.
    const offers = cfg.shops.filter((shop) => PROVIDERS[shop.provider].dateless).length;
    const dates = watched.reduce((n, count) => n + count, 0);
    const areas = offers ? `**${offers}** offer area${offers === 1 ? "" : "s"}` : null;
    const targets = offers < cfg.shops.length
      ? `**${cfg.shops.length - offers}** shop${cfg.shops.length - offers === 1 ? "" : "s"} across **${dates}** date target${dates === 1 ? "" : "s"}`
      : null;
    const label = cfg.shops.length === 1
      ? ` (${cfg.shops[0].name})`
      : `: ${cfg.shops.map((shop) => shop.name).join(", ")}`;
    await sendLifecycle("Watcher started", `Watching ${[areas, targets].filter(Boolean).join(" and ")}${label}.`, COLORS.info);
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
    // --once is the webhook smoke test, so a failed post fails the run.
    if (!found.length) await postLifecycle(...nothingFound(result), COLORS.info);
    log.info("stop", { reason: "once" });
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
      await sendLifecycle("Check failed", String(err).slice(0, 500), COLORS.warn);
    }

    const next = nextPollDelay(cfg, Date.now());
    let delay = Math.max(next, backoff, retryAfter);
    if (stopAt) delay = Math.min(delay, stopAt - Date.now());
    if (delay <= 0) break;

    log.debug("sleep", { seconds: Math.round(delay / 1000) });
    await sleep(delay);
  }

  await sendLifecycle("Watcher finished", ending.note, COLORS.info);
  log.info("stop", { reason: ending.reason });
}

async function fatal(err, event) {
  log.error(event, { error: String(err), stack: err?.stack });
  await sendLifecycle("Watcher crashed", String(err).slice(0, 500), COLORS.error);
  process.exit(1);
}

// A throw outside the polling loop must still reach the webhook: a watcher
// that dies silently at 08:50 looks exactly like "no seats today".
process.on("uncaughtException", (err) => void fatal(err, "uncaught-exception"));
process.on("unhandledRejection", (reason) => void fatal(reason, "unhandled-rejection"));
process.on("SIGINT", () => shutdown("SIGINT", 130));
process.on("SIGTERM", () => shutdown("SIGTERM", 143));

main().catch((err) => fatal(err, "fatal"));