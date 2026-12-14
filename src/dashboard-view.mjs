import fs from "node:fs";
import path from "node:path";
import { openCheckoutClaim } from "./claims.mjs";
import { loadConfig } from "./config.mjs";
import { bookingEnabled, bookingPay, wanted } from "./gate.mjs";
import { availabilityJobs } from "./jobs.mjs";
import { PROVIDERS } from "./providers.mjs";
import { claimUnknown, parseSlotKey, parseState, readAlerts } from "./state.mjs";
import { epochAt, fmtClock } from "./time.mjs";

const LOG_TAIL_BYTES = 256 * 1024;
const LOG_EVENTS = 500;
const BOOKING_EVENTS = new Set([
  "booking-attempt", "booking-result", "booking-attempt-failed", "booking-prepared", "booked",
  "booking-interrupted", "booking-killed", "booking-spawn-failed", "checkout-paused", "checkout-claimed",
]);
const FIELD_TYPES = {
  start: { once: "boolean", dryRun: "boolean" },
  check: { shops: "integer", dates: "integer", deferred: "integer", open: "integer", failed: "integer", disabled: "integer", incomplete: "integer", unsupported: "integer" },
  "check-failed": {},
  stop: { reason: "string" },
  "shop-failing": { shop: "string", rounds: "integer" },
  "shop-recovered": { shop: "string" },
  notified: { kind: "string", shop: "string", date: "string", time: "string" },
};
for (const event of BOOKING_EVENTS) {
  FIELD_TYPES[event] = { shop: "string", date: "string", time: "string", epoch: "integer", code: "integer" };
}

const validField = (value, type) => type === "boolean" ? typeof value === "boolean"
  : type === "integer" ? Number.isSafeInteger(value) && value >= 0
    : typeof value === "string" && value.length <= 300;
const timestamp = (value) => typeof value === "string" && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;
const shopRef = (shop) => `${shop.provider}:${shop.shop}`;
const providerLabel = (provider) => PROVIDERS[provider]?.label || provider || "Unknown provider";

/** Whether a filesystem entry exists at `file`, without reading or following it. */
function entryExists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

/** Parse only supported events and their explicitly safe fields. */
export function parseWatcherLog(text) {
  const events = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      malformed++;
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Object.hasOwn(FIELD_TYPES, raw.event)) {
      if (raw?.event && Object.hasOwn(FIELD_TYPES, raw.event)) malformed++;
      continue;
    }
    const ts = timestamp(raw.ts);
    if (!ts) {
      malformed++;
      continue;
    }
    const event = { ts, event: raw.event };
    for (const [field, type] of Object.entries(FIELD_TYPES[raw.event])) {
      if (validField(raw[field], type)) event[field] = raw[field];
    }
    events.push(event);
  }
  return { events: events.slice(-LOG_EVENTS), malformed };
}

function readLogTail(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { text: "", error: true };
    const size = stat.size;
    const position = Math.max(0, size - LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(size - position);
    fs.readSync(fd, buffer, 0, buffer.length, position);
    const text = buffer.toString("utf8");
    return { text: position ? text.slice(text.indexOf("\n") + 1) : text, error: false };
  } catch (err) {
    if (err.code === "ENOENT") return { text: "", error: entryExists(file) };
    return { text: "", error: true };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function watcherStatus(config, events, now) {
  const last = (name) => events.findLast((event) => event.event === name);
  const start = last("start");
  const stop = last("stop");
  const checks = events.filter((event) => event.event === "check" || event.event === "check-failed");
  const activity = checks.at(-1);
  const startMs = start ? Date.parse(start.ts) : -Infinity;
  const current = activity && Date.parse(activity.ts) >= startMs ? activity : null;
  if (stop && Date.parse(stop.ts) >= Math.max(startMs, current ? Date.parse(current.ts) : -Infinity)) {
    const reasons = { once: "one-shot check finished", deadline: "configured stop time reached", "no-target-dates": "all target dates passed" };
    return { label: "Stopped", detail: reasons[stop.reason] || "A stop was recorded; the reason is not shown.", at: stop.ts, dryRun: Boolean(start?.dryRun) };
  }
  if (!current) {
    return {
      label: "Unknown",
      detail: start?.dryRun ? "Dry run started; no new check has been recorded." : start ? "Watcher started; no completed check has been recorded in this run." : "No watcher check was found in the bounded log tail.",
      at: start?.ts || null,
      dryRun: Boolean(start?.dryRun),
    };
  }
  const at = Date.parse(current.ts);
  if (at > now + 60_000) return { label: "Unknown", detail: "The latest check timestamp is in the future.", at: current.ts, dryRun: Boolean(start?.dryRun) };
  const staleAfter = Math.max(300_000, config.poll.seconds * 3000);
  if (now - at > staleAfter) {
    return { label: "Unknown", detail: `The latest check is stale (older than ${Math.round(staleAfter / 60_000)} minutes).`, at: current.ts, dryRun: Boolean(start?.dryRun) };
  }
  if (current.event === "check-failed") {
    return { label: "Check failed", detail: "A recent availability check failed. Raw errors are not shown.", at: current.ts, dryRun: Boolean(start?.dryRun) };
  }
  const counts = [`${current.dates ?? 0} date targets checked`, `${current.failed ?? 0} failures`, `${current.deferred ?? 0} deferred`];
  return {
    label: start?.dryRun ? "Recent dry-run check" : "Recent check recorded",
    detail: `${counts.join("; ")}.${start?.dryRun ? " Dry runs do not save observations or deliver alerts." : ""}`,
    at: current.ts,
    dryRun: Boolean(start?.dryRun),
  };
}

function shopHealth(config, events) {
  const start = events.findLast((event) => event.event === "start");
  const startMs = start ? Date.parse(start.ts) : -Infinity;
  const health = new Map(config.shops.map((shop) => [shopRef(shop), { label: "Unknown", at: null }]));
  for (const event of events) {
    if (event.event !== "shop-failing" && event.event !== "shop-recovered") continue;
    if (Date.parse(event.ts) < startMs || !event.shop) continue;
    const matches = config.shops.filter((shop) => shop.shop === event.shop);
    // Older watcher events do not carry a provider, so an ambiguous id proves nothing.
    if (matches.length !== 1) continue;
    health.set(shopRef(matches[0]), { label: event.event === "shop-failing" ? "Failing (last reported)" : "Recovered (last reported)", at: event.ts });
  }
  return health;
}

function filterText(shop) {
  const filters = [shop.filter.waitlist ? "waitlist included" : "waitlist excluded"];
  if (shop.filter.meal) filters.push(`meal: ${shop.filter.meal.join(", ")}`);
  if (shop.filter.maxPrice !== null) filters.push(`maximum price: ${shop.filter.maxPrice}`);
  if (shop.filter.minNoticeHours) filters.push(`minimum notice: ${shop.filter.minNoticeHours} hours`);
  return filters.join("; ");
}

function projectShops(config, jobs, health) {
  return config.shops.map((shop) => {
    const own = jobs.filter((job) => shopRef(job.shop) === shopRef(shop));
    const dates = [...new Set(own.map((job) => job.target?.date).filter(Boolean))].map((date) => {
      const target = own.find((job) => job.target?.date === date).target;
      return `${date}${target.after || target.before ? ` (${target.after || "00:00"}–${target.before || "29:59"})` : ""}`;
    });
    const enabled = bookingEnabled(shop, {});
    return {
      name: shop.name,
      provider: providerLabel(shop.provider),
      shop: shop.shop,
      partySizes: shop.partySizes,
      targets: PROVIDERS[shop.provider].dateless ? ["Offers; no date targets"] : dates,
      filters: filterText(shop),
      booking: enabled ? bookingPay(shop, {}) ? "Enabled; pays after confirmation" : "Enabled; hold only" : "Disabled",
      health: health.get(shopRef(shop)),
    };
  });
}

function claimMatches(claim, parsed, time) {
  return claim && claim.provider && claim.shop && claim.date && claim.time &&
    `${claim.provider}:${claim.shop}` === parsed.shop && claim.date === parsed.date && claim.time === time;
}

function projectSlots(config, state, alerts, jobs, events, claim, now) {
  if (!state) return { slots: [], filterCaveat: false };
  const byScope = new Map();
  for (const job of jobs) {
    if (job.target) byScope.set(`${shopRef(job.shop)}|${job.target.date}|${job.size}`, job);
  }
  const seen = new Set([...(state.seen || []), ...(state.attempted || [])]);
  const legacyAttempts = new Set(state.attempted || []);
  const pending = new Set((alerts || []).flatMap((record) => record.keys));
  const attempts = events.filter((event) => event.event === "booking-attempt" && event.shop && event.date && event.epoch !== undefined);
  const slots = [];
  let filterCaveat = false;
  for (const observation of state.observations || []) {
    if (observation.status !== "available") continue;
    const parsed = parseSlotKey(observation.key);
    const job = byScope.get(`${parsed.shop}|${parsed.date}|${parsed.party}`);
    if (!job || !wanted(job.shop, parsed.date, parsed.seconds)) continue;
    if (job.shop.filter.waitlist === false && parsed.mode === "waitlist") continue;
    const time = fmtClock(parsed.seconds);
    const epoch = parsed.epoch ?? epochAt(parsed.date, time, job.shop.timezone) / 1000;
    if (epoch * 1000 <= now || job.shop.filter.minNoticeHours && epoch * 1000 < now + job.shop.filter.minNoticeHours * 3_600_000) continue;
    const logAttempts = config.shops.filter((shop) => shop.shop === job.shop.shop).length === 1
      ? attempts.filter((event) => event.shop === job.shop.shop && event.date === parsed.date && event.epoch === epoch) : [];
    const attempted = legacyAttempts.has(observation.key) || claimMatches(claim, parsed, time) || logAttempts.length > 0;
    if (job.shop.filter.meal || job.shop.filter.maxPrice !== null) filterCaveat = true;
    slots.push({
      name: job.shop.name,
      provider: providerLabel(job.shop.provider),
      shop: job.shop.shop,
      date: parsed.date,
      time,
      party: parsed.party,
      mode: parsed.mode || "not specified",
      seen: seen.has(observation.key),
      attempted,
      pending: pending.has(observation.key),
    });
  }
  slots.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.shop.localeCompare(b.shop));
  return { slots, filterCaveat };
}

function projectPending(config, alerts, claim) {
  return alerts.map((record) => {
    const shop = config.shops.find((item) => item.provider === record.provider && item.shop === record.shop);
    return {
      name: shop?.name || record.name,
      provider: providerLabel(record.provider),
      shop: record.shop,
      date: record.date,
      time: fmtClock(record.seconds),
      parties: record.parties,
      unknown: claimUnknown(claim, record),
    };
  });
}

function projectAlerts(events) {
  return events.filter((event) => event.event === "notified").slice(-10).reverse().map((event) => ({
    at: event.ts,
    kind: event.kind === "slot" ? "Slot alert" : "Offer alert",
    shop: event.shop || "Unknown shop",
    date: event.kind === "slot" ? event.date || "Unknown date" : null,
    time: event.kind === "slot" ? event.time || "Unknown time" : null,
  }));
}

const BOOKING_LABELS = {
  "booking-attempt": "Checkout attempted",
  "booking-result": "Checkout process exited",
  "booking-attempt-failed": "Checkout attempt failed",
  "booking-prepared": "Hold or preview prepared",
  booked: "Booking reported",
  "booking-interrupted": "Checkout interrupted",
  "booking-killed": "Checkout killed",
  "booking-spawn-failed": "Checkout process could not start",
  "checkout-paused": "Checkout paused by an existing claim",
  "checkout-claimed": "Existing checkout claim reported",
};

function projectBookings(events) {
  return events.filter((event) => BOOKING_EVENTS.has(event.event)).slice(-12).reverse().map((event) => ({
    at: event.ts,
    label: BOOKING_LABELS[event.event],
    shop: event.shop || "Not recorded",
    date: event.date || null,
    time: event.time || null,
    code: event.event === "booking-result" && event.code !== undefined ? event.code : null,
  }));
}

function projectClaim(config, claim, running, error) {
  if (!claim && !error) return null;
  const status = !error && ["started", "booked", "held", "unknown"].includes(claim?.status) ? claim.status : "unreadable";
  const live = !error && Boolean(running);
  const labels = {
    started: live ? "Checkout appears to be running" : "Started; outcome not settled",
    booked: "Booked; automatic checkout remains paused",
    held: "Stopped before paying (hold or preview); automatic checkout remains paused",
    unknown: "Outcome unknown; automatic checkout remains paused",
    unreadable: "Unreadable claim; treat checkout as paused",
  };
  let guidance = "Check provider bookings and payment history first. Only after resolving the outcome, remove claims/checkout.json to re-enable automatic checkout.";
  if (live) guidance = "Wait for the running checkout to settle its own claim. Do not remove claims/checkout.json while it runs.";
  else if (status === "booked" || status === "held") guidance = "Verify the provider reservation. After accounting for it, remove claims/checkout.json to re-enable automatic checkout.";
  else if (status === "unreadable") guidance = "Do not remove claims/checkout.json until you have ruled out a completed reservation or payment.";
  const shop = config.shops.find((item) => item.provider === claim?.provider && item.shop === claim?.shop);
  return {
    label: labels[status],
    name: shop?.name || (typeof claim?.shop === "string" ? claim.shop : "Unknown shop"),
    provider: claim?.provider ? providerLabel(claim.provider) : null,
    date: typeof claim?.date === "string" ? claim.date : null,
    time: typeof claim?.time === "string" ? claim.time : null,
    startedAt: timestamp(claim?.startedAt),
    pay: typeof claim?.pay === "boolean" ? claim.pay : null,
    guidance,
  };
}

/** The complete display projection, with no file or network access. A list whose input is unavailable is null, never empty. */
export function projectDashboard({ config, state = null, alerts = [], alertsError = false, claim = null, claimRunning = false, claimError = false, events = [], stateError = false, logError = false, logMalformed = 0, now = Date.now() }) {
  const jobs = availabilityJobs(config.shops, now);
  const health = shopHealth(config, events);
  // An older state not yet converted by a watcher still holds its own pending alerts.
  const pending = alertsError ? null : [...alerts, ...(state?.pending || [])];
  const slotProjection = stateError ? { slots: null, filterCaveat: false } : projectSlots(config, state, pending, jobs, events, claim, now);
  return {
    generatedAt: new Date(now).toISOString(),
    watcher: logError ? { label: "Unknown", detail: "watcher.log could not be read.", at: null, dryRun: false } : watcherStatus(config, events, now),
    shops: projectShops(config, jobs, health),
    ...slotProjection,
    pending: pending && projectPending(config, pending, claim),
    alerts: logError ? null : projectAlerts(events),
    bookings: logError ? null : projectBookings(events),
    claim: projectClaim(config, claim, claimRunning, claimError),
    stateUpdatedAt: timestamp(state?.updatedAt),
    stateError,
    stateMissing: !state && !stateError,
    legacyState: Boolean(state && (state.attempted !== undefined || state.unknown !== undefined || state.pending !== undefined)),
    logMalformed,
  };
}

/** Read exactly the config, state, pending alerts, checkout claim and bounded watcher log tail. */
export function readDashboard(configFile, now = Date.now()) {
  const config = loadConfig(configFile);
  const stateFile = path.join(config.dir, "state.json");
  let state = null;
  let stateError = false;
  try {
    state = parseState(fs.readFileSync(stateFile, "utf8"), "state.json");
  } catch (err) {
    stateError = err.code !== "ENOENT" || entryExists(stateFile);
  }

  let alerts = [];
  let alertsError = false;
  try {
    alerts = readAlerts(stateFile);
  } catch {
    alertsError = true;
  }

  let claim = null;
  let claimRunning = false;
  let claimError = false;
  try {
    const store = openCheckoutClaim(stateFile);
    claim = store.read();
    // The file's existence is the claim: a falsy JSON body or a dangling link still
    // blocks exclusive creation, so only a proven absence is "no claim".
    claimError = !claim && entryExists(store.file);
    claimRunning = store.running(claim, now);
  } catch {
    claimError = true;
  }

  const log = readLogTail(path.join(config.dir, "watcher.log"));
  const parsed = parseWatcherLog(log.text);
  return projectDashboard({
    config, state, alerts, alertsError, claim, claimRunning, claimError, events: parsed.events,
    stateError, logError: log.error, logMalformed: parsed.malformed, now,
  });
}

const escapeHTML = (value) => String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const timeHTML = (value) => value ? `<time datetime="${escapeHTML(value)}">${escapeHTML(value)}</time>` : "unknown";
const listHTML = (items, empty) => items.length ? `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>` : `<p class="empty">${escapeHTML(empty)}</p>`;
// A list is null only when its source could not be read; then nothing may be asserted about it.
const unavailableHTML = (source) => `<p class="notice">Unavailable: ${source} could not be read.</p>`;

function shopsHTML(shops) {
  return shops.map((shop) => `<article class="shop">
    <h3>${escapeHTML(shop.name)}</h3>
    <p><strong>${escapeHTML(shop.provider)}</strong> · ${escapeHTML(shop.shop)}</p>
    <dl>
      <dt>Targets</dt><dd>${escapeHTML(shop.targets.join(", ") || "None currently")}</dd>
      <dt>Party sizes</dt><dd>${escapeHTML(shop.partySizes.join(", "))}</dd>
      <dt>Filters</dt><dd>${escapeHTML(shop.filters)}</dd>
      <dt>Automatic checkout</dt><dd>${escapeHTML(shop.booking)}</dd>
      <dt>Shop health</dt><dd>${escapeHTML(shop.health.label)}${shop.health.at ? ` · ${timeHTML(shop.health.at)}` : ""}</dd>
    </dl>
  </article>`).join("");
}

function slotsHTML(slots) {
  if (slots === null) return unavailableHTML("state.json");
  if (!slots.length) return '<p class="empty">No currently watched, last-observed available slots are saved.</p>';
  return `<div class="scroll"><table><thead><tr><th>Shop</th><th>Date / time</th><th>Party</th><th>Mode</th><th>Labels</th></tr></thead><tbody>${slots.map((slot) => {
    const labels = [slot.seen ? "Seen" : "Not previously seen", slot.attempted ? "Attempted" : null, slot.pending ? "Pending alert" : null].filter(Boolean);
    return `<tr><td>${escapeHTML(slot.name)}<small>${escapeHTML(slot.provider)} · ${escapeHTML(slot.shop)}</small></td><td>${escapeHTML(slot.date)} ${escapeHTML(slot.time)}</td><td>${escapeHTML(slot.party)}</td><td>${escapeHTML(slot.mode)}</td><td>${escapeHTML(labels.join(" · "))}</td></tr>`;
  }).join("")}</tbody></table></div>`;
}

function pendingHTML(pending) {
  if (pending === null) return unavailableHTML("claims/alerts/");
  return listHTML(pending.map((item) => `${escapeHTML(item.name)} — ${escapeHTML(item.date)} ${escapeHTML(item.time)}; party ${escapeHTML(item.parties.join(", "))}${item.unknown ? "; checkout outcome unknown" : ""}<small>${escapeHTML(item.provider)} · ${escapeHTML(item.shop)}</small>`), "No pending alerts are saved.");
}

function alertsHTML(alerts) {
  if (alerts === null) return unavailableHTML("watcher.log");
  return listHTML(alerts.map((item) => `${timeHTML(item.at)} — ${escapeHTML(item.kind)} for ${escapeHTML(item.shop)}${item.date ? `, ${escapeHTML(item.date)} ${escapeHTML(item.time)}` : ""}`), "No delivered alerts were found in the bounded log tail.");
}

function bookingsHTML(bookings) {
  if (bookings === null) return unavailableHTML("watcher.log");
  return listHTML(bookings.map((item) => `${timeHTML(item.at)} — ${escapeHTML(item.label)}: ${escapeHTML(item.shop)}${item.date ? `, ${escapeHTML(item.date)}` : ""}${item.time ? ` ${escapeHTML(item.time)}` : ""}${item.code !== null ? ` (exit ${escapeHTML(item.code)})` : ""}`), "No booking events were found in the bounded log tail.");
}

function claimHTML(claim) {
  if (!claim) return '<p class="empty">No checkout claim exists.</p>';
  return `<p><strong>${escapeHTML(claim.label)}</strong></p>
    <p>${escapeHTML(claim.name)}${claim.provider ? ` · ${escapeHTML(claim.provider)}` : ""}${claim.date ? ` · ${escapeHTML(claim.date)} ${escapeHTML(claim.time || "unknown time")}` : ""}</p>
    <p>Started: ${timeHTML(claim.startedAt)}${claim.pay === null ? "" : ` · ${claim.pay ? "Payment enabled" : "Hold only"}`}</p>
    <p class="notice">${escapeHTML(claim.guidance)}</p><p>Claim file: <code>claims/checkout.json</code></p>`;
}

/** Render only projected fields; every dynamic value is escaped at its HTML sink. */
export function renderDashboard(model) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30"><title>SeatGoblin dashboard</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,sans-serif;line-height:1.45}body{max-width:1180px;margin:auto;padding:1.5rem}h1,h2,h3{line-height:1.15}section{margin:2rem 0}.status{border-left:.35rem solid #76839a;padding:.7rem 1rem;background:#76839a18}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:1rem}.shop{border:1px solid #76839a66;border-radius:.5rem;padding:1rem}.shop h3{margin-top:0}dt{font-weight:700}dd{margin:0 0 .55rem}table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;border-bottom:1px solid #76839a55;padding:.55rem}small{display:block;opacity:.75}code{overflow-wrap:anywhere}.notice{border-left:.35rem solid #c38b22;padding:.7rem 1rem}.empty{opacity:.75}.scroll{overflow-x:auto}footer{border-top:1px solid #76839a55;padding-top:1rem;opacity:.8}
</style></head><body>
<header><h1>SeatGoblin dashboard</h1><p>Read-only local view · rendered ${timeHTML(model.generatedAt)} · refreshes every 30 seconds</p></header>
<section><h2>Watcher freshness</h2><div class="status"><strong>${escapeHTML(model.watcher.label)}</strong><p>${escapeHTML(model.watcher.detail)}</p><p>Relevant event: ${timeHTML(model.watcher.at)}</p></div>${model.logMalformed ? `<p>${escapeHTML(model.logMalformed)} malformed supported log lines were ignored.</p>` : ""}<p>Freshness comes from watcher checks, never <code>state.updatedAt</code>. A stale or absent log means unknown.</p></section>
<section><h2>Shops and targets</h2><div class="grid">${shopsHTML(model.shops)}</div><p>Health is the last reported transition in this run, not live provider health. Failure streaks and next-poll times are not available.</p></section>
<section><h2>Last-observed available slots</h2>${model.stateError ? '<p class="notice">state.json is unreadable or invalid. Saved slots are unavailable; the dashboard does not repair the file.</p>' : model.stateMissing ? '<p class="empty">state.json does not exist yet.</p>' : `<p>State saved: ${timeHTML(model.stateUpdatedAt)}. These are saved observations, not proof of current availability.</p>`}${model.legacyState ? '<p class="notice">This is an older state format. The dashboard does not migrate it or create a claim.</p>' : ""}${slotsHTML(model.slots)}${model.filterCaveat ? '<p>Meal and price are not stored in observation keys, so those filters cannot be reapplied here. Date, time, party, waitlist and notice filters are applied.</p>' : ""}</section>
<section><h2>Pending alerts</h2>${pendingHTML(model.pending)}</section>
<section><h2>Recent delivered alerts</h2>${alertsHTML(model.alerts)}</section>
<section><h2>Checkout claim</h2>${claimHTML(model.claim)}</section>
<section><h2>Recent booking events</h2>${bookingsHTML(model.bookings)}</section>
<footer>Read only: no booking, retry, payment, claim-clearing, configuration, session or service controls. Raw errors and sensitive files are never displayed.</footer>
</body></html>`;
}

export function dashboardUnavailable() {
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SeatGoblin dashboard unavailable</title><body><h1>Dashboard unavailable</h1><p>The configuration or its local data could not be projected. Fix the input files and reload. Nothing was changed.</p></body></html>';
}
