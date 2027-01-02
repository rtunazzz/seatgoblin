// One watch list: a config with its state, pending alerts, checkout claim and
// notification targets. It reads the provider answers `poll` fetched for its
// jobs, alerts what is new to it, and runs its one checkout. Everything it
// keeps lives on the instance, so several can share a process and a poll.
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PROVIDERS } from "./providers.mjs";
import {
  bookingPay,
  checkoutMode,
  isSlot,
  matchId,
  mergePartySlots,
  mergePendingSlots,
  passesFilters,
  pickBookingSlot,
  sameSeating,
  seatingOf,
  shopAnswer,
  shopId,
  slotIdentity,
  slotKey,
  wanted,
} from "./gate.mjs";
import { errorText, groupSlots, noticeEmbed, offerButton, offerEmbed, offerEnds, slotButtons, slotEmbed } from "./embeds.mjs";
import { availabilityJobs, earliestShopDate } from "./jobs.mjs";
import { observeScan, commitObservations } from "./observations.mjs";
import { shopImage } from "./shopimage.mjs";
import { embed, COLORS } from "./notify.mjs";
import { epochAt, localParts, fmtClock, humanDate } from "./time.mjs";
import { isRolling } from "./targets.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
// The seating a log event names.
const seating = (slot) => ({
  provider: slot.shop.provider,
  shop: slot.shop.shop,
  date: slot.date,
  time: fmtClock(slot.seconds),
  epoch: slot.epoch,
});
// An alert as a retry repeats it: its embed but for when it was made, and
// where its button goes. The button's label depends on the batch around it.
const alertKey = (e, button) => JSON.stringify([{ ...e, timestamp: null }, button?.url ?? null]);
const plural = (n, word, bold = false) => `${bold ? `**${n}**` : n} ${word}${n === 1 ? "" : "s"}`;
// Consecutive checks in which a shop had a failed request, counted only in
// cycles where something answered: a wholly failed cycle is "Check failed".
// A shop is reported failing once, when the streak reaches FAILING_ROUNDS,
// and recovered when a check of it passes again.
const FAILING_ROUNDS = 3;
// How long a stopped checkout gets to exit on its own before it is killed.
export const STOP_GRACE_MS = 5000;
const paused = "Automatic checkout paused — outcome unknown";

/** Why a config cannot post: none of its notification targets is set. */
export const missingTargets = (cfg) =>
  `no notification target is set (${cfg.notify.discordWebhookEnv}, TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID, or NTFY_URL)`;

/**
 * The watcher of the config `cfg` (loaded from `configFile`, which its
 * checkout reads). `env` holds `AUTO_BOOK`, `AUTO_PAY` and the card, and is
 * what the checkout child runs with; nothing here reads `process.env`.
 * `retry` is the memory of an earlier watcher of the same list (its `retry`),
 * so one replaced mid-retry repeats nothing either. `unseen(shop, key)` names
 * the offers its caller still owes an alert for (see `observeScan`).
 */
export function createWatcher({
  cfg,
  configFile,
  notifier,
  state,
  alerts,
  claim,
  log,
  env,
  dryRun,
  retry = { took: new Map(), items: new Map() },
  unseen = () => false,
}) {
  const { targets } = notifier;
  // A lifecycle post no target accepted: --once, the notification smoke test,
  // exits 1 for it as for a target that failed.
  let lifecycleFailed = false;
  let disabledWarned = false;
  const diagnosticWarned = new Set();
  // The public page a provider resolved a shop to, when it differs from the configured one.
  const resolvedUrls = new Map();
  // What checkout does for each shop this run, keyed by `shopId`: the config
  // and env are read once, and the dashboard reads this from the start and
  // sleep events instead of guessing.
  const checkoutModes = Object.fromEntries(cfg.shops.map((shop) => [shopId(shop), checkoutMode(shop, env)]));
  const failingShops = new Map();
  // The alert files this watcher is posting. An exit mid-post hands them back,
  // so the next watcher need not wait for the lease to expire.
  const delivering = new Set();
  // Set by `stop`: a stopping watcher starts no checkout and no new alert.
  let stopped = false;
  // The checkout claim was already there: logged once per watcher.
  let pausedLogged = false;
  // The retry of alerts that failed: `took` holds, by `alertKey`, the names of
  // the targets that took each alert, so a retry repeats nothing there;
  // `items` what each alert names, as [shopId, matchId]. An alert's memory ends
  // when one of those is no longer found or pending while its shop answered
  // completely, so one that leaves and comes back is new.
  const { took, items } = retry;
  // The shops (`shopId`) whose every request this cycle got a complete answer.
  let answered = new Set();
  let bookingBlocked = false;
  // The checkout child while one runs, so a stop can end it before the watcher goes.
  let checkout = null;
  // The child a stop is already ending: a repeated stop kills it instead of waiting.
  let stopping = null;

  // Observations of a source that is no longer configured must not outlive
  // it: its stale baseline would alert the whole inventory once it returns.
  const observed = cfg.shops.map((shop) => PROVIDERS[shop.provider].statePrefix?.(shop)).filter(Boolean);
  if (state.retainValues(observed) && !dryRun) state.save();

  /** This cycle's checks; an offer provider's carry the channels this config already knows. */
  function jobs(now) {
    return availabilityJobs(cfg.shops, now).map((job) =>
      job.api.statePrefix ? { ...job, channels: state.getValue(`${job.api.statePrefix(job.shop)}|channels`) } : job,
    );
  }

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
    for (const { shop, error } of failing)
      log.warn("shop-failing", { provider: shop.provider, shop: shop.shop, rounds: FAILING_ROUNDS, error: String(error) });
    for (const shop of recovered) log.info("shop-recovered", { provider: shop.provider, shop: shop.shop });
    if (failing.length) {
      const lines = failing.map(({ shop, error }) => `${name(shop)}: ${errorText(error)}`);
      await sendLifecycle(
        lifecycle(
          "Shop checks failing",
          `${lines.join("\n")}\nFailed ${FAILING_ROUNDS} checks in a row; the other shops keep polling.`,
          COLORS.warn,
        ),
      );
    }
    if (recovered.length) {
      await sendLifecycle(
        lifecycle(
          "Shop checks recovered",
          `${recovered.map(name).join(", ")} ${recovered.length === 1 ? "answers" : "answer"} again.`,
          COLORS.info,
        ),
      );
    }
  }

  /**
   * Read `results`, what `poll` settled for `jobs` (null for a job it did not
   * ask), against this config: what is new, its observations, diagnostics and
   * failing shops. Throws when every request of a whole cycle failed.
   * `current` is every answered match, alerted before or not, with what an
   * alert checks; `partialShops` names the shops (`shopId`) whose answer did not
   * cover everything asked.
   */
  async function interpret(jobs, results, now) {
    // A rolling shop with nothing today still has dates coming; a shop whose
    // last date passed is done.
    answered = new Set();
    if (!jobs.length)
      return { empty: true, exhausted: !cfg.shops.some(isRolling), found: [], failures: [], current: [], partialShops: new Set() };
    const due = jobs.filter((_, i) => results[i]);
    // A deferred request is no answer either.
    const unsure = new Set(jobs.filter((_, i) => !results[i]).map(({ shop }) => shopId(shop)));
    // The answer is the same for every config that asks; each is read against its own shop.
    const answers = results
      .filter(Boolean)
      .map((result, i) => (result.status === "fulfilled" ? { ...result, value: shopAnswer(due[i].shop, result.value) } : result));

    const found = [];
    const current = [];
    const partialShops = new Set();
    const failures = [];
    const diagnostics = [];
    let disabled = 0;
    let incomplete = 0;
    let unsupported = 0;

    answers.forEach((result, i) => {
      const { shop, target, size } = due[i];
      if (result.status === "fulfilled" && result.value.status === "ok" && !result.value.coverage) answered.add(shopId(shop));
      else unsure.add(shopId(shop));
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
        resolvedUrls.set(shopId(shop), result.value.url);
      }
      if (checkoutModes[shopId(shop)] !== "off" && result.value.bookingSupported === false) {
        diagnostics.push({ shop: shop.shop, code: "checkout-unsupported", message: "this shop is monitor-only; disable booking for it" });
      }
      for (const message of result.value.diagnostics || []) {
        diagnostics.push({ shop: shop.shop, code: "unsupported", message });
      }
      if (result.value.coverage === "partial" || result.value.status === "unsupported") partialShops.add(shopId(shop));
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
        const eligible = (item) => passesFilters(shop, item, now);
        const items = observeScan(state, result.value, {
          eligible,
          today: localParts(now, shop.timezone).date,
          unseen: (key) => unseen(shop, key),
        });
        found.push(...items.map((item) => ({ ...item, shop })));
        current.push(...result.value.items.filter((item) => item.stock > 0 && eligible(item)).map((item) => ({ ...item, shop })));
        return;
      }

      const present = new Set();
      for (const slot of result.value.slots) {
        const seconds = Number.isFinite(slot.seconds) ? slot.seconds : localParts(slot.epoch * 1000, shop.timezone).seconds;
        if (!wanted(shop, target.date, seconds)) continue;
        if (slot.epoch * 1000 <= now) continue;
        const epoch = slot.epochKey ? slot.epoch : undefined;
        const key = slotKey(shop, target.date, seconds, slot.mode, size, epoch);
        if (present.has(key)) continue;
        // A filtered positive is still present: filters cannot make a slot disappear.
        present.add(key);
        if (passesFilters(shop, slot, now)) current.push({ ...slot, shop, date: target.date, party: size, seconds });
        const alert = state.observePositive(key);
        if (!alert || !passesFilters(shop, slot, now)) continue;
        // An announced seating, attempted or only alerted, never checks out.
        const bookingBlocked = state.announced(slotIdentity(shop, target.date, seconds, slot.mode, epoch));
        const reopenedKeys = alert === "reopen" ? [key] : [];
        found.push({
          key,
          keys: [key],
          shop,
          date: target.date,
          party: size,
          parties: [size],
          attempted: false,
          bookingBlocked,
          unknown: false,
          reopenedKeys,
          ...slot,
          seconds,
        });
      }
      // Only a complete answer proves absence; partial or filtered coverage
      // speaks for its positives alone. The answer covers the seatings still in
      // the window and in the future.
      if (result.value.status === "ok" && !result.value.coverage) {
        const covered = (parsed) =>
          wanted(shop, parsed.date, parsed.seconds) &&
          (parsed.epoch !== null ? parsed.epoch * 1000 : epochAt(parsed.date, fmtClock(parsed.seconds), shop.timezone)) > now;
        state.observeAbsences({ provider: shop.provider, shop: shop.shop, date: target.date, party: size }, present, covered, now);
      }
    });

    for (const id of unsure) answered.delete(id);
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
    await reportShops(trackShops(jobs, due, answers));

    return { found: merged, current, partialShops, failures, disabled, incomplete, unsupported, empty: false };
  }

  function settleLease(leased, delivered) {
    delivering.delete(leased);
    alerts.settle(leased, delivered);
  }

  // Slots and offers keep their own embeds and buttons. A delivered slot is
  // announced (clearing its pending alert); a delivered offer commits its
  // observation. A rejected delivery leaves both retryable. `pending` is the
  // delivery's one read of the pending alerts.
  async function notifyFound(found, pending) {
    if (!found.length || stopped) return 0;
    if (dryRun) {
      for (const item of found) {
        if (isSlot(item)) {
          log.info("slot", { ...seating(item), party: item.parties, dryRun: true });
        } else {
          log.info("offer", {
            shop: item.shop.shop,
            vendor: item.vendor,
            offer: item.name,
            date: item.pickupDate,
            window: item.pickupWindow,
            stock: item.stock,
            price: item.price,
            change: item.change,
            dryRun: true,
          });
        }
      }
      commitObservations(state, found);
      return 0;
    }
    if (!targets.length) {
      log.error("notify-skipped", { reason: missingTargets(cfg) });
      return 0;
    }

    // A pending alert goes out from the one watcher that leases its file; a
    // checkout alert another watcher took or delivered is skipped here.
    const leases = new Map();
    let held = new Set();
    try {
      for (const slot of found.filter(isSlot)) {
        const leased = pending.lease(slot);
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
        // A table's alert is of no use once its last time has passed.
        const expires = groups.map((group) =>
          Math.max(...group.map((slot) => slot.epoch ?? Math.floor(epochAt(slot.date, fmtClock(slot.seconds), slot.shop.timezone) / 1000))),
        );
        const buttons = slotButtons(groups);
        const sent = await notifier.send(embeds, {
          buttons,
          expires,
          log,
          took: remember(embeds, buttons, groups),
          shops: groups.map((group) => shopId(group[0].shop)),
          items: groups,
        });
        held = new Set(groups.flatMap((group, i) => (sent?.held?.has(i) ? group : [])));
      }
    } catch (err) {
      for (const leased of leases.values()) settleLease(leased, false);
      throw err;
    }
    // What the notifier held for later stays unannounced, so it is found again next round.
    for (const slot of held) settleLease(leases.get(slot), false);
    const slots = [...leases.keys()].filter((slot) => !held.has(slot));
    if (slots.length) {
      // Only the current positives that presented a reopening acknowledge it;
      // a retried pending key merged into the same alert does not.
      for (const slot of slots) for (const key of slot.reopenedKeys) state.acknowledgeReopening(key);
      // Only the leases above are this delivery's; another alert of the same
      // seating may be one this watcher never posted.
      for (const slot of slots) for (const key of slot.keys) state.add(key);
      // The delivery is on record before its alert files go, so a crash between
      // the two posts an alert again instead of forgetting it was posted. A save
      // that fails still settles them: the post went out, and a lease kept for
      // it would post it again every time it expired.
      try {
        saveState();
      } finally {
        for (const slot of slots) settleLease(leases.get(slot), true);
      }
      for (const slot of slots) log.info("notified", { kind: "slot", ...seating(slot) });
    }
    const offers = found.filter((item) => !isSlot(item));
    if (offers.length) {
      const embeds = offers.map(offerEmbed);
      const buttons = offers.map(offerButton);
      const sent = await notifier.send(embeds, {
        buttons,
        expires: offers.map(offerEnds),
        log,
        took: remember(
          embeds,
          buttons,
          offers.map((offer) => [offer]),
        ),
        shops: offers.map((offer) => shopId(offer.shop)),
        items: offers.map((offer) => [offer]),
      });
      const delivered = offers.filter((_, i) => !sent?.held?.has(i));
      if (delivered.length) {
        commitObservations(state, delivered);
        saveState();
      }
      for (const offer of delivered)
        log.info("notified", {
          kind: offer.kind,
          provider: offer.shop.provider,
          shop: offer.shop.shop,
          offer: offer.name,
          stock: offer.stock,
        });
    }
    return found.length;
  }

  /**
   * The retry memory of each of `embeds`, which alert `named[i]`: the set of
   * the targets that took it. A target that answers after its alert's memory
   * ended adds to a set nothing reads any more.
   */
  function remember(embeds, buttons, named) {
    return embeds.map((e, i) => {
      const key = alertKey(e, buttons[i]);
      items.set(
        key,
        named[i].map((item) => [shopId(item.shop), matchId(item)]),
      );
      if (!took.has(key)) took.set(key, new Set());
      return took.get(key);
    });
  }

  /** End the retry memory of alerts that name something no longer in `found` of a shop that answered completely. */
  function forgetGone(found) {
    const present = new Set(found.map(matchId));
    for (const [key, named] of items) {
      if (!named.some(([shop, id]) => answered.has(shop) && !present.has(id))) continue;
      items.delete(key);
      took.delete(key);
    }
  }

  function saveState() {
    const today = earliestShopDate(cfg.shops, Date.now());
    state.prune(today);
    alerts.prune(today);
    state.save();
  }

  /** A checkout that ended at exit 0 drops its own alert without posting it. */
  function markAnnounced(slot) {
    for (const key of slot.keys) state.add(key);
    alerts.clear(slot);
    saveState();
  }

  /** Take the config's checkout claim for `slot`; false when a checkout already holds it. */
  function markAttempted(slot, pending) {
    const paid = bookingPay(slot.shop, env);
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
      // The claim orders checkouts across watchers: one that held it before may
      // have tried this seating since this one last read the state.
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
      pending.defer(slot);
      saveState();
    } catch (err) {
      // Undo the attempt, so the slot alerts as new rather than as a checkout
      // that was not confirmed. The save is the last step, so its keys never
      // reached the file: a later merge brings them back only if another
      // watcher announced them.
      claim.release();
      for (const key of slot.keys) state.seen.delete(key);
      slot.attempted = false;
      alerts.clear(slot);
      throw err;
    }
    return true;
  }

  function runBooking(slot) {
    return new Promise((resolve) => {
      const shop = slot.shop;
      const child = spawn(
        process.execPath,
        [
          // The checkout reads only the env it is given, never a .env in its cwd.
          "--no-env-file",
          path.join(DIR, "book.mjs"),
          "--config",
          path.resolve(configFile),
          "--provider",
          shop.provider,
          "--shop",
          shop.shop,
          "--date",
          slot.date,
          "--epoch",
          String(slot.epoch),
          "--party",
          String(slot.party || shop.partySize),
          ...(slot.mode ? ["--mode", slot.mode] : []),
          ...(shop.booking.courseId ? ["--course", shop.booking.courseId] : []),
          ...(bookingPay(shop, env) ? ["--pay"] : []),
        ],
        // The child checks out under this watcher's claim instead of taking its own.
        { cwd: cfg.dir, env: { ...env, SEATGOBLIN_CHECKOUT_CLAIM: claim.file }, stdio: "inherit" },
      );
      checkout = { child, slot };
      // Settled synchronously here, before a stop's own exit listener can end the watcher.
      const done = (code) => {
        checkout = null;
        claim.settle(code, bookingPay(shop, env));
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

  /**
   * Stop this watcher: from now on it starts no checkout and no new alert.
   * With a `signal`, its checkout child is ended with it; this resolves once
   * the child is gone, and a stop while one is already ending it kills it and
   * returns null. A post already under way may still land meanwhile. Without
   * a signal, as at process exit, the alert files it is still posting are
   * handed back and a running child is left alone, as a SIGKILL would leave it.
   */
  function stop(signal) {
    stopped = true;
    if (!signal) {
      for (const leased of delivering) {
        try {
          alerts.settle(leased, false);
        } catch {
          // The lease expires on its own.
        }
      }
      delivering.clear();
      return Promise.resolve();
    }
    if (stopping) {
      stopping.kill("SIGKILL");
      return null;
    }
    const active = checkout;
    if (!active) return Promise.resolve();
    const slot = seating(active.slot);
    stopping = active.child;
    log.warn("booking-interrupted", slot);
    const exited = new Promise((resolve) => active.child.once("exit", resolve));
    active.child.kill(signal);
    const kill = setTimeout(() => {
      log.warn("booking-killed", slot);
      active.child.kill("SIGKILL");
    }, STOP_GRACE_MS);
    return exited.finally(() => clearTimeout(kill));
  }

  // Only slots have seatings and epochs; offers pass through untouched.
  function withPendingSlots(found, pending) {
    const slots = mergePendingSlots(found.filter(isSlot), pending);
    return [...slots.sort((a, b) => a.epoch - b.epoch), ...found.filter((item) => !isSlot(item))];
  }

  /**
   * Alert `fresh`, what `interpret` found, with every pending alert, and run
   * this watcher's one checkout on the first match that may book. Returns how
   * many items it alerted or tried, and whether a paid booking ends the run.
   */
  async function handle(fresh) {
    if (dryRun && !fresh.length) return { found: 0, booked: false };
    // One read of the claim and the pending alerts serves the merge and every lease.
    const pending = alerts.pending();
    // A failed alert survives even when checkout consumed the visible slot.
    let found = dryRun ? fresh : withPendingSlots(fresh, pending.slots);
    forgetGone(found);
    const count = found.length;
    if (!found.length) return { found: 0, booked: false };

    if (!dryRun && pending.slots.length && !targets.length) {
      throw new Error(`cannot deliver pending checkout alerts: ${missingTargets(cfg)}`);
    }

    const slot = pickBookingSlot(found, env);
    // With no checkout to strand them, pending and fresh alerts retain their
    // original single-batch delivery and merged party presentation.
    if (dryRun || bookingBlocked || !slot) {
      await notifyFound(found, pending);
      return { found: count, booked: false };
    }

    // Retry durable alerts before a fresh checkout can exit and strand them.
    // Match seating identity: the visible party keys need not equal the old ones.
    if (pending.slots.length) {
      const isRetry = (item) => isSlot(item) && pending.slots.some((record) => sameSeating(seatingOf(item), seatingOf(record), "exact"));
      await notifyFound(found.filter(isRetry), pending);
      found = found.filter((item) => !isRetry(item));
      if (alerts.pending().slots.length) {
        bookingBlocked = true;
        await notifyFound(found, pending);
        return { found: count, booked: false };
      }
    }

    // Claim before the announcement: the post is a network await, and a second
    // watcher must lose the claim, not race a checkout during it. A held claim
    // leaves this watcher alert-only until it is gone; a stopping one starts none.
    if (stopped || !markAttempted(slot, pending)) {
      await notifyFound(found, pending);
      return { found: count, booked: false };
    }

    await sendLifecycle(
      seatingNotice(slot, {
        title: "Booking now",
        description: `Checkout started${bookingPay(slot.shop, env) ? " and will pay" : " (hold only, no payment)"}. Card: ${
          env.CARD_NUMBER ? `****${env.CARD_NUMBER.slice(-4)}` : "on file or unset"
        }.`,
        color: COLORS.info,
      }),
    );
    // A stop during the announcement starts no checkout. Nothing was paid, so
    // the claim goes, and the attempt's keys leave the file it already reached:
    // the next start finds the seating new.
    if (stopped) {
      claim.release();
      state.forget(slot.keys);
      slot.attempted = false;
      alerts.clear(slot);
      saveState();
      return { found: count, booked: false };
    }

    log.info("booking-attempt", seating(slot));

    const code = await runBooking(slot);
    log.info("booking-result", { ...seating(slot), code });
    // 0 booked or stopped before paying; 3 (before any provider write) and 4
    // (known unpaid) are established without a payment. Anything else from a
    // paying checkout may have paid: a session rejected by the confirm call
    // itself is still 1, because that request may have gone through.
    slot.unknown = bookingPay(slot.shop, env) && ![0, 3, 4].includes(code);

    if (code === 0) {
      markAnnounced(slot);
      if (bookingPay(slot.shop, env)) {
        log.info("booked", seating(slot));
        // The booking ends the run, so the batch's offers cannot wait for a
        // later cycle. A failed delivery leaves them uncommitted to alert
        // again; the booking is already on record and must still end the run
        // as a success.
        await notifyFound(
          found.filter((item) => !isSlot(item)),
          pending,
        ).catch((err) => log.error("notify-failed", { error: String(err) }));
        return { found: count, booked: true };
      }
    }

    // One attempt per watcher: a bad card must not create a string of holds.
    bookingBlocked = true;

    if (code === 0) {
      log.info("booking-prepared", seating(slot));
      found = found.filter((item) => item !== slot);
    } else {
      log.info("booking-attempt-failed", seating(slot));
    }

    await notifyFound(found, pending);
    return { found: count, booked: false };
  }

  /** Deliver the pending alerts on their own, as after a failed check. */
  async function retryPending() {
    if (dryRun) return;
    const pending = alerts.pending();
    await notifyFound(pending.slots, pending);
  }

  /**
   * After a failed check: log it with the backoff it starts, then deliver the
   * pending alerts on their own. A retry that fails too, an unreadable alert
   * included, fails only this check.
   */
  async function checkFailed(err, backoffMs) {
    log.warn("check-failed", { error: String(err), backoffMs });
    try {
      await retryPending();
    } catch (retry) {
      log.error("pending-retry-failed", { error: String(retry) });
    }
  }

  /** The "Check failed" post; the next check is `delay` ms away, and none comes when that is not positive. */
  function reportCheckFailed(err, delay) {
    const retry = delay > 0 ? `Next check <t:${Math.floor((Date.now() + delay) / 1000)}:R>.` : "The stop time has come; no retry.";
    return sendLifecycle(lifecycle("Check failed", `${errorText(err)}\n${retry}`, COLORS.warn));
  }

  /** A watcher event; a single-shop watch links its shop. */
  function lifecycle(title, description, color) {
    const only = cfg.shops.length === 1 ? cfg.shops[0] : null;
    const url = only ? (resolvedUrls.get(shopId(only)) ?? PROVIDERS[only.provider].shopUrl(only)) : undefined;
    return embed({ title, description, color, url });
  }

  /** A checkout event for a found slot. */
  function seatingNotice(slot, notice) {
    const { shop } = slot;
    return noticeEmbed({
      shop,
      date: slot.date,
      time: fmtClock(slot.seconds),
      party: slot.party || shop.partySize,
      epoch: slot.epoch,
      ...notice,
    });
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
      return sendLifecycle(
        lifecycle(
          "Automatic checkout waiting — a checkout is running",
          `A checkout${seating} is running (pid ${held.childPid ?? held.pid}). Automatic checkout here stays off while it holds ${file}.`,
          COLORS.info,
        ),
      );
    }
    if (held.status === "booked" || held.status === "held") {
      return sendLifecycle(
        lifecycle(
          "Automatic checkout off",
          `A previous checkout${seating} ${held.status === "booked" ? "booked" : "stopped before paying (hold or preview)"}, so ${file} keeps automatic checkout off for this config. Delete it to turn checkout back on.`,
          COLORS.warn,
        ),
      );
    }
    await sendLifecycle(
      lifecycle(
        paused,
        `A checkout${seating} started ${held.startedAt ? `<t:${Math.floor(Date.parse(held.startedAt) / 1000)}:R> ` : ""}has no known outcome (${held.status || "unreadable"}) and may have created a reservation or payment. Automatic checkout is off for this config.\n**Next:** check your bookings with the provider, then delete ${file}.`,
        COLORS.action,
      ),
    );
  }

  /** The "Watcher started" post; `watched` counts each shop's date targets. */
  async function announceStart(watched) {
    // Offer shops carry their own pickup dates, so they have no date targets to count.
    const offers = cfg.shops.filter((shop) => PROVIDERS[shop.provider].dateless).length;
    const dates = watched.reduce((n, count) => n + count, 0);
    const areas = offers ? plural(offers, "offer area", true) : null;
    const dateTargets =
      offers < cfg.shops.length ? `${plural(cfg.shops.length - offers, "shop", true)} across ${plural(dates, "date target", true)}` : null;
    const label = cfg.shops.length === 1 ? ` (${cfg.shops[0].name})` : `: ${cfg.shops.map((shop) => shop.name).join(", ")}`;
    // Whether money can move this run is the first thing to know about it.
    const booking = cfg.shops.filter((shop) => checkoutModes[shopId(shop)] !== "off");
    const held = claim.read();
    const shops = booking.map((shop) => `${shop.name}${checkoutModes[shopId(shop)] === "pay" ? " (pays)" : " (hold only)"}`).join(", ");
    const auto = !booking.length
      ? ""
      : held
        ? `\nAuto-checkout is **off** while the checkout claim \`${claim.file}\` exists (${held.status || "unreadable"}); configured for ${shops}.`
        : `\nAuto-checkout is **on** for ${shops}.`;
    const ends = cfg.stopAt ? `\nStops <t:${Math.floor(Date.parse(cfg.stopAt) / 1000)}:R>.` : "";
    await sendLifecycle(
      lifecycle("Watcher started", `Watching ${[areas, dateTargets].filter(Boolean).join(" and ")}${label}.${auto}${ends}`, COLORS.info),
    );
  }

  /** The title and body of a one-shot check that found nothing new. */
  function nothingFound(result) {
    const dateless = cfg.shops.filter((shop) => PROVIDERS[shop.provider].dateless).length;
    if (dateless === cfg.shops.length) return ["No new offers", `Checked ${plural(cfg.shops.length, "offer area")}.`];
    let body = `Checked ${plural(cfg.shops.length, "shop")} for the configured dates.`;
    if (result.incomplete)
      body += ` Availability is incomplete for ${plural(result.incomplete, "target")}; this is not a confirmed empty result.`;
    if (result.unsupported)
      body += ` ${plural(result.unsupported, "target")} use options the provider does not support; see the availability-diagnostic lines in the log.`;
    return [dateless ? "No new slots or offers" : "No matching slots right now", body];
  }

  return {
    checkoutModes,
    retry,
    jobs,
    interpret,
    handle,
    retryPending,
    checkFailed,
    reportCheckFailed,
    stop,
    warnCheckoutClaim,
    announceStart,
    nothingFound,
    lifecycle,
    postLifecycle,
    sendLifecycle,
    /** Whether a lifecycle post failed on every target since the watcher started. */
    get lifecycleFailed() {
      return lifecycleFailed;
    },
  };
}
