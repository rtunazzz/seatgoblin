#!/usr/bin/env -S bun --no-env-file
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cliArgs, loadConfigOrExit, notifierOrExit } from "./cli.mjs";
import { createLogger } from "./log.mjs";
import { canonicalStateFile, openCheckoutClaim } from "./claims.mjs";
import { earliestShopDate, openState } from "./state.mjs";
import { PROVIDERS } from "./providers.mjs";
import {
  bookingPay,
  checkoutMode,
  isSlot,
  mergePartySlots,
  passesFilters,
  pickBookingSlot,
  sameSeating,
  shopAnswer,
  shopId,
  slotIdentity,
  slotKey,
  wanted,
} from "./gate.mjs";
import { errorText, groupSlots, noticeEmbed, offerButton, offerEmbed, slotButtons, slotEmbed } from "./embeds.mjs";
import { availabilityJobs } from "./jobs.mjs";
import { observeScan, commitObservations } from "./observations.mjs";
import { shopImage } from "./shopimage.mjs";
import { embed, COLORS } from "./notify.mjs";
import { nextPollDelay } from "./schedule.mjs";
import { epochAt, localParts, fmtClock, humanDate } from "./time.mjs";
import { isRolling, shopTargets } from "./targets.mjs";
import { mapLimit } from "./maplimit.mjs";
import { WATCH } from "./commands.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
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
let state;
// The config's checkout claim, opened once at startup.
let claim;
const notifier = notifierOrExit(cfg);
const { targets } = notifier;
const missingTargets = `no notification target is set (${cfg.notify.discordWebhookEnv}, TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID, or NTFY_URL)`;
// A lifecycle post no target accepted: --once, the notification smoke test,
// exits 1 for it as for a target that failed.
let lifecycleFailed = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// How many availability requests may be in flight at once, across every shop.
// A large config is worked through over a longer cycle instead of arriving at
// the providers all at once. Providers that pace themselves still do.
const AVAILABILITY_CONCURRENCY = 4;
let disabledWarned = false;
const diagnosticWarned = new Set();
// The public page a provider resolved a shop to, when it differs from the configured one.
const resolvedUrls = new Map();
// What checkout does for each shop this run, keyed by `shopId`: the config
// and env are read once, and the dashboard reads this from the start and
// sleep events instead of guessing.
const CHECKOUT_MODES = Object.fromEntries(cfg.shops.map((shop) => [shopId(shop), checkoutMode(shop)]));
// The seating a log event names.
const seating = (slot) => ({ provider: slot.shop.provider, shop: slot.shop.shop, date: slot.date, time: fmtClock(slot.seconds), epoch: slot.epoch });

const plural = (n, word, bold = false) => `${bold ? `**${n}**` : n} ${word}${n === 1 ? "" : "s"}`;

const retryHint = (failures) => Math.max(0, ...failures.map((f) => f.retryAfterMs || 0));
const MAX_BACKOFF = 900_000;
// A rate-limited provider sits out its checks until its Retry-After passes;
// every other provider keeps its own schedule.
const providerRetryAt = new Map();
// Consecutive checks in which a shop had a failed request, counted only in
// cycles where something answered: a wholly failed cycle is "Check failed".
// A shop is reported failing once, when the streak reaches FAILING_ROUNDS,
// and recovered when a check of it passes again.
const FAILING_ROUNDS = 3;
const failingShops = new Map();

/** `jobs` is the whole cycle, deferred jobs included; `due` are the ones that ran. */
function trackShops(jobs, due, results) {
  const rounds = new Map();
  due.forEach(({ shop }, i) => {
    const round = rounds.get(shopId(shop)) ?? { shop, error: null };
    if (results[i].status === "rejected") round.error ??= results[i].reason;
    rounds.set(shopId(shop), round);
  });
  // A shop with nothing left to ask has no streak to carry.
  const asked = new Set(jobs.map(({ shop }) => shopId(shop)));
  for (const ref of failingShops.keys()) if (!asked.has(ref)) failingShops.delete(ref);
  const failing = [];
  const recovered = [];
  for (const [ref, { shop, error }] of rounds) {
    const streak = failingShops.get(ref) ?? 0;
    if (error) {
      failingShops.set(ref, streak + 1);
      if (streak + 1 === FAILING_ROUNDS) failing.push({ shop, error });
    } else if (streak) {
      failingShops.delete(ref);
      if (streak >= FAILING_ROUNDS) recovered.push(shop);
    }
  }
  return { failing, recovered };
}

async function reportShops({ failing, recovered }) {
  const name = (shop) => `**${shop.name}** (${PROVIDERS[shop.provider].label})`;
  for (const { shop, error } of failing) log.warn("shop-failing", { provider: shop.provider, shop: shop.shop, rounds: FAILING_ROUNDS, error: String(error) });
  for (const shop of recovered) log.info("shop-recovered", { provider: shop.provider, shop: shop.shop });
  if (failing.length) {
    const lines = failing.map(({ shop, error }) => `${name(shop)}: ${errorText(error)}`);
    await sendLifecycle(lifecycle("Shop checks failing", `${lines.join("\n")}\nFailed ${FAILING_ROUNDS} checks in a row; the other shops keep polling.`, COLORS.warn));
  }
  if (recovered.length) {
    await sendLifecycle(lifecycle("Shop checks recovered", `${recovered.map(name).join(", ")} ${recovered.length === 1 ? "answers" : "answer"} again.`, COLORS.info));
  }
}

async function check() {
  const now = Date.now();
  const jobs = availabilityJobs(cfg.shops, now);
  // A rolling shop with nothing today still has dates coming; a shop whose
  // last date passed is done.
  if (!jobs.length) return { empty: true, exhausted: !cfg.shops.some(isRolling), found: [], failures: [] };
  const due = jobs.filter(({ shop }) => !(providerRetryAt.get(shop.provider) > now));

  const found = [];
  const failures = [];
  const diagnostics = [];
  let disabled = 0;
  let incomplete = 0;
  let unsupported = 0;
  // Each provider may share state across one cycle's requests, never across cycles.
  const contexts = Object.fromEntries(Object.entries(PROVIDERS).map(([name, api]) => [name, api.createContext?.()]));

  // The longest Retry-After each provider asked for in this cycle.
  const retryAfter = new Map();
  // Alongside the request go this config's directory, where a provider keeps
  // its session, and for an offer provider the channels this config already
  // knows (they come back in its values). Each answer is read against its own shop.
  const asked = await mapLimit(due, AVAILABILITY_CONCURRENCY, ({ shop, request, target, api }) =>
    api.availability(request, target, {
      context: contexts[shop.provider],
      now,
      dir: shop.dir,
      channels: api.statePrefix && state.getValue(`${api.statePrefix(shop)}|channels`),
    }));
  const results = asked.map((result, i) => (result.status === "fulfilled" ? { ...result, value: shopAnswer(due[i].shop, result.value) } : result));

  results.forEach((result, i) => {
    const { shop, target, size } = due[i];
    if (result.status === "rejected") {
      const retryAfterMs = result.reason?.retryAfterMs;
      if (retryAfterMs > 0) retryAfter.set(shop.provider, Math.max(retryAfter.get(shop.provider) ?? 0, retryAfterMs));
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
      resolvedUrls.set(shopId(shop), result.value.url);
    }
    if (checkoutMode(shop) !== "off" && result.value.bookingSupported === false) {
      diagnostics.push({ shop: shop.shop, code: "checkout-unsupported", message: "this shop is monitor-only; disable booking for it" });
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
      return;
    }

    const present = new Set();
    for (const slot of result.value.slots) {
      const seconds = Number.isFinite(slot.seconds)
        ? slot.seconds
        : localParts(slot.epoch * 1000, shop.timezone).seconds;
      if (!wanted(shop, target.date, seconds)) continue;
      if (slot.epoch * 1000 <= now) continue;
      const epoch = slot.epochKey ? slot.epoch : undefined;
      const key = slotKey(shop, target.date, seconds, slot.mode, size, epoch);
      if (present.has(key)) continue;
      // A filtered positive is still present: filters cannot make a slot disappear.
      present.add(key);
      const alert = state.observePositive(key);
      if (!alert || !passesFilters(shop, slot, now)) continue;
      // An announced seating, attempted or only alerted, never checks out.
      const bookingBlocked = state.announced(slotIdentity(shop, target.date, seconds, slot.mode, epoch));
      const reopenedKeys = alert === "reopen" ? [key] : [];
      found.push({ key, keys: [key], shop, date: target.date, party: size, parties: [size], attempted: false, bookingBlocked, unknown: false, reopenedKeys, ...slot, seconds });
    }
    // Only a complete answer proves absence; partial or filtered coverage
    // speaks for its positives alone. The answer covers the seatings still in
    // the window and in the future.
    if (result.value.status === "ok" && !result.value.coverage) {
      const covered = (parsed) => wanted(shop, parsed.date, parsed.seconds) &&
        (parsed.epoch !== null ? parsed.epoch * 1000 : epochAt(parsed.date, fmtClock(parsed.seconds), shop.timezone)) > now;
      state.observeAbsences({ provider: shop.provider, shop: shop.shop, date: target.date, party: size }, present, covered, now);
    }
  });

  for (const [provider, ms] of retryAfter) {
    const deferMs = Math.min(ms, MAX_BACKOFF);
    providerRetryAt.set(provider, Date.now() + deferMs);
    log.warn("provider-deferred", { provider, retryAfterMs: deferMs });
  }

  const slots = found.filter(isSlot).sort((a, b) => a.epoch - b.epoch);
  const merged = [...mergePartySlots(slots), ...found.filter((item) => !isSlot(item))];
  // Offer and slot observations are durable before any alert goes out, even
  // when nothing alerts. Only observations are pruned here: a pending alert
  // is pruned by its own delivery path.
  if (!dryRun) {
    state.pruneObservations(earliestShopDate(cfg.shops, now));
    state.save();
  }
  log.info("check", {
    shops: cfg.shops.length,
    dates: due.length,
    deferred: jobs.length - due.length,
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

  // Only a cycle that asked everything can say every date is disabled or that
  // every request failed; a deferred provider was not asked.
  const whole = due.length === jobs.length;
  if (whole) {
    if (disabled === jobs.length) {
      if (!disabledWarned) log.warn("all-dates-disabled", { dates: jobs.length });
      disabledWarned = true;
    } else {
      disabledWarned = false;
    }
  }

  if (whole && failures.length === jobs.length) {
    // One line per distinct error: a whole cycle of 404s is one cause.
    const counts = new Map();
    for (const f of failures) counts.set(f.error, (counts.get(f.error) ?? 0) + 1);
    const reasons = [...counts].map(([error, n]) => (n > 1 ? `${error} (×${n})` : error));
    const err = new Error(`all availability requests failed: ${reasons.join("; ")}`);
    err.failures = failures;
    throw err;
  }
  await reportShops(trackShops(jobs, due, results));

  return { found: merged, failures, disabled, incomplete, unsupported, empty: false };
}

// The alert files this process is posting. A stop mid-post hands them back, so
// the next watcher need not wait for the lease to expire.
const delivering = new Set();
function settleLease(leased, delivered) {
  delivering.delete(leased);
  state.settlePending(leased, delivered);
}
process.on("exit", () => {
  for (const leased of delivering) {
    try {
      state.settlePending(leased, false);
    } catch {
      // The lease expires on its own.
    }
  }
});

// Slots and offers keep their own embeds and buttons. A delivered slot is
// announced (clearing its pending alert); a delivered offer commits its
// observation. A rejected delivery leaves both retryable.
async function notifyFound(found) {
  if (!found.length) return 0;
  if (dryRun) {
    for (const item of found) {
      if (isSlot(item)) {
        log.info("slot", { ...seating(item), party: item.parties, dryRun: true });
      } else {
        log.info("offer", { shop: item.shop.shop, vendor: item.vendor, offer: item.name, date: item.pickupDate, window: item.pickupWindow, stock: item.stock, price: item.price, change: item.change, dryRun: true });
      }
    }
    commitObservations(state, found);
    return 0;
  }
  if (!targets.length) {
    log.error("notify-skipped", { reason: missingTargets });
    return 0;
  }

  // A pending alert goes out from the one process that leases its file; a
  // checkout alert another process took or delivered is skipped here.
  const leases = new Map();
  try {
    for (const slot of found.filter(isSlot)) {
      const leased = state.leasePending(slot);
      if (leased) {
        delivering.add(leased);
        leases.set(slot, leased);
      } else {
        log.info("alert-skipped", { ...seating(slot), reason: "another watcher delivers it" });
      }
    }
    if (leases.size) {
      const groups = groupSlots([...leases.keys()]);
      const embeds = await Promise.all(groups.map(async (group) => slotEmbed(group, await shopImage(group[0].shop))));
      await notifier.send(embeds, { buttons: slotButtons(groups), log });
    }
  } catch (err) {
    for (const leased of leases.values()) settleLease(leased, false);
    throw err;
  }
  const slots = [...leases.keys()];
  if (slots.length) {
    for (const leased of leases.values()) settleLease(leased, true);
    // Only the current positives that presented a reopening acknowledge it;
    // a retried pending key merged into the same alert does not.
    for (const slot of slots) for (const key of slot.reopenedKeys) state.acknowledgeReopening(key);
    // Only the leases above are this delivery's; another alert of the same
    // seating may be one this process never posted.
    for (const slot of slots) for (const key of slot.keys) state.add(key);
    saveState();
    for (const slot of slots) log.info("notified", { kind: "slot", ...seating(slot) });
  }
  const offers = found.filter((item) => !isSlot(item));
  if (offers.length) {
    await notifier.send(offers.map(offerEmbed), { buttons: offers.map(offerButton), log });
    commitObservations(state, offers);
    saveState();
    for (const offer of offers) log.info("notified", { kind: offer.kind, provider: offer.shop.provider, shop: offer.shop.shop, offer: offer.name, stock: offer.stock });
  }
  return found.length;
}

// Exits once every notification still in flight has settled. A stop waits
// at most `graceMs`: a hung target must not hold up the signal.
const exitAfterSends = (code, graceMs = Infinity) =>
  Promise.race([notifier.settled(), ...(graceMs < Infinity ? [sleep(graceMs)] : [])]).then(() => process.exit(code));

function saveState() {
  state.prune(earliestShopDate(cfg.shops, Date.now()));
  state.save();
}

/** A checkout that ended at exit 0 drops its own alert without posting it. */
function markAnnounced(slot) {
  for (const key of slot.keys) state.add(key);
  state.clearPending(slot);
  saveState();
}

// The checkout claim was already there: logged once per process.
let pausedLogged = false;

/** Take the config's checkout claim for `slot`; false when a checkout already holds it. */
function markAttempted(slot) {
  const paid = bookingPay(slot.shop);
  const taken = claim.take({
    provider: slot.shop.provider,
    shop: slot.shop.shop,
    date: slot.date,
    time: fmtClock(slot.seconds),
    epoch: slot.epoch,
    timezone: slot.shop.timezone,
    pay: paid,
  });
  if (!taken) {
    if (!pausedLogged) log.warn("checkout-paused", { claim: claim.file, ...claim.read() });
    pausedLogged = true;
    return false;
  }
  // No checkout starts until the attempt is on record. A failure to record it
  // drops the claim, so it never reads as a checkout that started.
  try {
    // The claim orders checkouts across processes: one that held it before may
    // have tried this seating since this process last read the state.
    state.mergeSeen();
    if (state.announced(slotIdentity(slot.shop, slot.date, slot.seconds, slot.mode, slot.epochKey ? slot.epoch : undefined))) {
      claim.release();
      slot.bookingBlocked = true;
      return false;
    }
    // A tried seating is announced at once, so no other watcher on this config tries it.
    for (const key of slot.keys) state.add(key);
    slot.attempted = true;
    slot.bookingBlocked = true;
    state.deferNotification(slot);
    saveState();
  } catch (err) {
    // Undo the attempt, so the slot alerts as new rather than as a checkout
    // that was not confirmed.
    claim.release();
    for (const key of slot.keys) state.seen.delete(key);
    slot.attempted = false;
    state.clearPending(slot);
    throw err;
  }
  return true;
}

let bookingBlocked = false;
// The checkout child while one runs, so a stop can end it before the watcher goes.
let checkout = null;
// The child a stop is already ending: a repeated signal kills it instead of waiting.
let stopping = null;
// How long a stopped checkout gets to exit on its own before it is killed.
const STOP_GRACE_MS = 5000;
const paused = "Automatic checkout paused — outcome unknown";

function runBooking(slot) {
  return new Promise((resolve) => {
    const shop = slot.shop;
    const child = spawn(
      process.execPath,
      [
        // The checkout reads only the env it is given, never a .env in its cwd.
        "--no-env-file",
        path.join(DIR, "book.mjs"),
        "--config", path.resolve(configPath),
        "--provider", shop.provider,
        "--shop", shop.shop,
        "--date", slot.date,
        "--epoch", String(slot.epoch),
        "--party", String(slot.party || shop.partySize),
        ...(slot.mode ? ["--mode", slot.mode] : []),
        ...(shop.booking.courseId ? ["--course", shop.booking.courseId] : []),
        ...(bookingPay(shop) ? ["--pay"] : []),
      ],
      // The child checks out under this process's claim instead of taking its own.
      { cwd: cfg.dir, env: { ...process.env, SEATGOBLIN_CHECKOUT_CLAIM: claim.file }, stdio: "inherit" },
    );
    checkout = { child, slot };
    // Settled synchronously here, before a stop's own exit listener can end the watcher.
    const done = (code) => {
      checkout = null;
      claim.settle(code, bookingPay(shop));
      resolve(code ?? 1);
    };
    child.on("exit", (code) => done(code));
    child.on("error", (err) => {
      log.error("booking-spawn-failed", { ...seating(slot), error: String(err) });
      done(null);
    });
    // The claim names the child too, so a watcher killed without it still
    // reads as running. A failed write only loses that; the handlers settle.
    try {
      if (child.pid) claim.attach(child.pid);
    } catch (err) {
      log.error("claim-attach-failed", { claim: claim.file, error: String(err) });
    }
  });
}

// A stop ends the checkout before the watcher exits, so none outlives it.
function shutdown(signal, code) {
  if (stopping) return stopping.kill("SIGKILL");
  const stop = () => {
    log.info("stop", { reason: signal });
    return exitAfterSends(code, STOP_GRACE_MS);
  };
  const active = checkout;
  if (!active) return stop();
  const slot = seating(active.slot);
  stopping = active.child;
  log.warn("booking-interrupted", slot);
  active.child.once("exit", stop);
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
    const index = slots.findIndex((slot) => sameSeating(slot, pending));
    if (index === -1) {
      slots.push(pending);
      continue;
    }
    // A pending party variant is the same alert, not another slot. Carry its
    // keys into the visible merge so delivery records every represented party.
    const visible = slots[index];
    const parties = [...new Set([...visible.parties, ...pending.parties])].sort((a, b) => a - b);
    slots[index] = {
      ...visible,
      keys: [...new Set([...visible.keys, ...pending.keys])],
      parties,
      party: Math.min(...parties),
      attempted: visible.attempted || pending.attempted,
      bookingBlocked: visible.bookingBlocked || pending.bookingBlocked,
      unknown: visible.unknown || pending.unknown,
    };
  }
  return [...slots.sort((a, b) => a.epoch - b.epoch), ...found.filter((item) => !isSlot(item))];
}

async function handleFound(found) {
  if (!found.length) return;

  const pending = state.pendingSlots();
  if (!dryRun && pending.length && !targets.length) {
    throw new Error(`cannot deliver pending checkout alerts: ${missingTargets}`);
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

  // Claim before the announcement: the post is a network await, and a second
  // watcher must lose the claim, not race a checkout during it. A held claim
  // leaves this process alert-only until it is gone.
  if (!markAttempted(slot)) return notifyFound(found);

  await sendLifecycle(seatingNotice(slot, {
    title: "Booking now",
    description: `Checkout started${bookingPay(slot.shop) ? " and will pay" : " (hold only, no payment)"}. Card: ${
      process.env.CARD_NUMBER ? `****${process.env.CARD_NUMBER.slice(-4)}` : "on file or unset"
    }.`,
    color: COLORS.info,
  }));

  log.info("booking-attempt", seating(slot));

  const code = await runBooking(slot);
  log.info("booking-result", { ...seating(slot), code });
  // 0 booked or stopped before paying; 3 (before any provider write) and 4
  // (known unpaid) are established without a payment. Anything else from a
  // paying checkout may have paid: a session rejected by the confirm call
  // itself is still 1, because that request may have gone through.
  slot.unknown = bookingPay(slot.shop) && ![0, 3, 4].includes(code);

  if (code === 0) {
    markAnnounced(slot);
    if (bookingPay(slot.shop)) {
      log.info("booked", seating(slot));
      // This exit ends the run, so the batch's offers cannot wait for a later
      // cycle. A failed delivery leaves them uncommitted to alert again; the
      // booking is already on record and must still exit as a success.
      await notifyFound(found.filter((item) => !isSlot(item))).catch((err) => log.error("notify-failed", { error: String(err) }));
      log.info("stop", { reason: "booked" });
      await exitAfterSends(0);
    }
  }

  // One attempt per process: a bad card must not create a string of holds.
  bookingBlocked = true;

  if (code === 0) {
    log.info("booking-prepared", seating(slot));
    found = found.filter((item) => item !== slot);
  } else {
    log.info("booking-attempt-failed", seating(slot));
  }

  await notifyFound(found);
}

/** A watcher event; a single-shop watch links its shop. */
function lifecycle(title, description, color) {
  const only = cfg.shops.length === 1 ? cfg.shops[0] : null;
  const url = only ? resolvedUrls.get(shopId(only)) ?? PROVIDERS[only.provider].shopUrl(only) : undefined;
  return embed({ title, description, color, url });
}

/** A checkout event for a found slot. */
function seatingNotice(slot, notice) {
  const { shop } = slot;
  return noticeEmbed({ shop, date: slot.date, time: fmtClock(slot.seconds), party: slot.party || shop.partySize, epoch: slot.epoch, ...notice });
}

async function postLifecycle(payload) {
  if (dryRun || !targets.length) return;
  await notifier.send([payload], { log });
}

// A lifecycle post never stops the watcher; a failed one is only logged.
async function sendLifecycle(payload) {
  try {
    await postLifecycle(payload);
  } catch (err) {
    lifecycleFailed = true;
    log.error("lifecycle-failed", { title: payload.title, error: String(err) });
  }
}

/** Any checkout claim turns checkout off for this config; say so, and what clears it. */
async function warnCheckoutClaim() {
  const held = claim.read();
  if (!held) return;
  log.warn("checkout-claimed", { claim: claim.file, ...held });
  const shop = cfg.shops.find((s) => s.provider === held.provider && s.shop === held.shop);
  // A hand-edited or truncated claim carries no fields; the path names it.
  const seating = held.date
    ? ` for **${shop?.name || held.shop}** (${PROVIDERS[held.provider]?.label || held.provider}) on **${humanDate(held.date, held.timezone)} · ${held.time}**`
    : "";
  const file = `\`${claim.file}\``;
  if (claim.running(held)) {
    // A live checkout (3-D Secure can take minutes) settles its own claim.
    return sendLifecycle(lifecycle(
      "Automatic checkout waiting — a checkout is running",
      `A checkout${seating} is running (pid ${held.childPid ?? held.pid}). Automatic checkout here stays off while it holds ${file}.`,
      COLORS.info,
    ));
  }
  if (held.status === "booked" || held.status === "held") {
    return sendLifecycle(lifecycle(
      "Automatic checkout off",
      `A previous checkout${seating} ${held.status === "booked" ? "booked" : "stopped before paying (hold or preview)"}, so ${file} keeps automatic checkout off for this config. Delete it to turn checkout back on.`,
      COLORS.warn,
    ));
  }
  await sendLifecycle(lifecycle(
    paused,
    `A checkout${seating} started ${held.startedAt ? `<t:${Math.floor(Date.parse(held.startedAt) / 1000)}:R> ` : ""}has no known outcome (${held.status || "unreadable"}) and may have created a reservation or payment. Automatic checkout is off for this config.\n**Next:** check your bookings with the provider, then delete ${file}.`,
    COLORS.action,
  ));
}

/** The title and body of a one-shot check that found nothing new. */
function nothingFound(result) {
  const dateless = cfg.shops.filter((shop) => PROVIDERS[shop.provider].dateless).length;
  if (dateless === cfg.shops.length) return ["No new offers", `Checked ${plural(cfg.shops.length, "offer area")}.`];
  let body = `Checked ${plural(cfg.shops.length, "shop")} for the configured dates.`;
  if (result.incomplete) body += ` Availability is incomplete for ${plural(result.incomplete, "target")}; this is not a confirmed empty result.`;
  if (result.unsupported) body += ` ${plural(result.unsupported, "target")} use options the provider does not support; see the availability-diagnostic lines in the log.`;
  return [dateless ? "No new slots or offers" : "No matching slots right now", body];
}

async function main() {
  // Checkout exclusivity comes from the claim file, not from a process lock:
  // one process at a time holds it, and it survives a crash.
  try {
    const file = path.join(cfg.dir, "state.json");
    // A dry run reads the claim to report a paused checkout but takes none,
    // except when converting a state file from before claims existed.
    claim = openCheckoutClaim(file);
    state = openState(canonicalStateFile(file), claim, log);
    // Observations of a source that is no longer configured must not outlive
    // it: its stale baseline would alert the whole inventory once it returns.
    const observed = cfg.shops.map((shop) => PROVIDERS[shop.provider].statePrefix?.(shop)).filter(Boolean);
    if (state.retainValues(observed) && !dryRun) state.save();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  if (!dryRun && !targets.length && !once) {
    log.error("fatal", { reason: `${missingTargets}; export one, or use --dry-run` });
    process.exit(1);
  }

  const watched = cfg.shops.map((s) => (PROVIDERS[s.provider].targets ?? shopTargets)(s, Date.now()).length);
  log.info("start", {
    shops: cfg.shops.map((s, i) => ({ provider: s.provider, shop: s.shop, partySizes: s.partySizes, targets: watched[i] })),
    timezone: cfg.timezone,
    stopAt: cfg.stopAt || null,
    once,
    dryRun,
    checkout: CHECKOUT_MODES,
  });

  await warnCheckoutClaim();

  if (!once && !skipStartupTest) {
    // Offer shops carry their own pickup dates, so they have no date targets to count.
    const offers = cfg.shops.filter((shop) => PROVIDERS[shop.provider].dateless).length;
    const dates = watched.reduce((n, count) => n + count, 0);
    const areas = offers ? plural(offers, "offer area", true) : null;
    const dateTargets = offers < cfg.shops.length
      ? `${plural(cfg.shops.length - offers, "shop", true)} across ${plural(dates, "date target", true)}`
      : null;
    const label = cfg.shops.length === 1
      ? ` (${cfg.shops[0].name})`
      : `: ${cfg.shops.map((shop) => shop.name).join(", ")}`;
    // Whether money can move this run is the first thing to know about it.
    const booking = cfg.shops.filter((shop) => CHECKOUT_MODES[shopId(shop)] !== "off");
    const held = claim.read();
    const shops = booking.map((shop) => `${shop.name}${CHECKOUT_MODES[shopId(shop)] === "pay" ? " (pays)" : " (hold only)"}`).join(", ");
    const checkout = !booking.length ? ""
      : held ? `\nAuto-checkout is **off** while the checkout claim \`${claim.file}\` exists (${held.status || "unreadable"}); configured for ${shops}.`
        : `\nAuto-checkout is **on** for ${shops}.`;
    const stop = cfg.stopAt ? `\nStops <t:${Math.floor(Date.parse(cfg.stopAt) / 1000)}:R>.` : "";
    await sendLifecycle(lifecycle("Watcher started", `Watching ${[areas, dateTargets].filter(Boolean).join(" and ")}${label}.${checkout}${stop}`, COLORS.info));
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
    // --once is the notification smoke test, so a failed post fails the run.
    if (!found.length) await postLifecycle(lifecycle(...nothingFound(result), COLORS.info));
    if ((await notifier.settled()) || lifecycleFailed) {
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
      await handleFound(dryRun ? result.found : withPendingSlots(result.found));
      backoff = 0;
    } catch (err) {
      const hint = retryHint(err.failures || []);
      backoff = Math.min(Math.max(hint || 60_000, backoff ? backoff * 2 : 60_000), MAX_BACKOFF);
      log.warn("check-failed", { error: String(err), backoffMs: backoff });
      failed = err;
      // A retry that fails too, an unreadable alert included, fails only this check.
      try {
        if (!dryRun) await notifyFound(state.pendingSlots());
      } catch (retry) {
        log.error("pending-retry-failed", { error: String(retry) });
      }
    }

    const next = nextPollDelay(cfg, Date.now());
    let delay = Math.max(next, backoff);
    if (stopAt) delay = Math.min(delay, stopAt - Date.now());
    if (failed) {
      const retry = delay > 0 ? `Next check <t:${Math.floor((Date.now() + delay) / 1000)}:R>.` : "The stop time has come; no retry.";
      await sendLifecycle(lifecycle("Check failed", `${errorText(failed)}\n${retry}`, COLORS.warn));
    }
    if (delay <= 0) break;

    log.info("sleep", { until: new Date(Date.now() + delay).toISOString(), dryRun, checkout: CHECKOUT_MODES });
    await sleep(delay);
  }

  await sendLifecycle(lifecycle("Watcher finished", ending.note, COLORS.info));
  log.info("stop", { reason: ending.reason });
}

async function fatal(err, event) {
  log.error(event, { error: String(err), stack: err?.stack });
  await sendLifecycle(lifecycle("Watcher crashed", `${errorText(err)}\nDetails are in \`${path.join(cfg.dir, args.log)}\`.`, COLORS.error));
  await exitAfterSends(1);
}

// A throw outside the polling loop must still reach the targets: a watcher
// that dies silently at 08:50 looks exactly like "no seats today".
process.on("uncaughtException", (err) => void fatal(err, "uncaught-exception"));
process.on("unhandledRejection", (reason) => void fatal(reason, "unhandled-rejection"));
process.on("SIGINT", () => shutdown("SIGINT", 130));
process.on("SIGTERM", () => shutdown("SIGTERM", 143));

main().catch((err) => fatal(err, "fatal"));