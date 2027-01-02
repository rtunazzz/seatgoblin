// The dashboard shows what the watcher itself recorded: its log, state.json,
// the checkout claim and the pending alerts. It decides nothing of its own.
import fs from "node:fs";
import path from "node:path";
import { claimUnknown, readAlerts } from "./alerts.mjs";
import { canonicalStateFile, openCheckoutClaim } from "./claims.mjs";
import { loadConfig } from "./config.mjs";
import { shopId } from "./gate.mjs";
import { parseSlotKey, parseState } from "./state.mjs";
import { fmtClock } from "./time.mjs";
import { escapeHTML } from "./html.mjs";

const LOG_TAIL_BYTES = 256 * 1024;
const LIFECYCLE = new Set(["start", "check", "check-failed", "sleep", "stop", "fatal", "uncaught-exception", "unhandled-rejection"]);
const ACTIVITY = new Set([
  "notified",
  "booking-attempt",
  "booking-result",
  "booking-attempt-failed",
  "booking-prepared",
  "booked",
  "booking-interrupted",
  "booking-killed",
  "booking-spawn-failed",
  "checkout-paused",
  "checkout-claimed",
]);

/** The JSON events of a log text; a line cut by the tail or garbled is skipped. */
function parseLog(text) {
  return text.split("\n").flatMap((line) => {
    try {
      const event = JSON.parse(line);
      return event && typeof event.event === "string" ? [event] : [];
    } catch {
      return [];
    }
  });
}

function readTail(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, LOG_TAIL_BYTES));
    fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

// A sleep this far past its `until` is a watcher that died without a stop.
const OVERDUE_MS = 5 * 60_000;

/** What the last lifecycle event says the watcher is doing. */
function lifecycleStatus(events, now) {
  const lifecycle = events.filter((event) => LIFECYCLE.has(event.event));
  const last = lifecycle.at(-1);
  if (!last) return { label: "No watcher events in the log", at: null };
  const at = last.ts;
  switch (last.event) {
    case "start":
      return { label: "Started", at };
    case "check":
      return { label: "Checked", at };
    case "check-failed":
      return { label: "Failing", at };
    case "stop":
      return { label: `Stopped (${last.reason})`, at };
    case "sleep": {
      if (now - Date.parse(last.until) > OVERDUE_MS) return { label: `Overdue: next check was due at ${last.until}`, at };
      const failing = lifecycle.at(-2)?.event === "check-failed";
      return { label: `${failing ? "Failing" : "Sleeping"}, next check at ${last.until}`, at };
    }
    default:
      return { label: "Crashed", at };
  }
}

// A source as read: `{ value }`, or `{ error }` when it could not be read.
function attempt(read) {
  try {
    return { value: read() };
  } catch (err) {
    return { error: err.message };
  }
}

/** The display model, with no file access. */
export function projectDashboard({ config, events, state, alerts, claim, now = Date.now() }) {
  const names = new Map(config.shops.map((shop) => [shopId(shop), shop.name]));
  const label = (id) => names.get(id) ?? id;
  const held = claim.value ? attempt(() => JSON.parse(claim.value)).value : null;
  const run = events.findLast((event) => event.event === "start" || event.event === "sleep");
  const slots = state.error
    ? state
    : (state.value?.observations ?? [])
        .filter((record) => record.status === "available")
        .map((record) => {
          const key = parseSlotKey(record.key);
          return {
            shop: label(key.shop),
            date: key.date,
            time: fmtClock(key.seconds),
            party: key.party,
            mode: key.mode,
            seen: state.value.seen.includes(record.key),
          };
        });
  return {
    status: lifecycleStatus(events, now),
    dryRun: run?.dryRun ?? null,
    checkout: run ? Object.entries(run.checkout ?? {}).map(([id, mode]) => ({ shop: label(id), mode })) : null,
    slots,
    claim,
    pending: alerts.error
      ? alerts
      : alerts.value.map((record) => ({
          shop: label(shopId(record)),
          date: record.date,
          time: fmtClock(record.seconds),
          parties: record.parties,
          unknown: claimUnknown(held, record),
        })),
    activity: events
      .filter((event) => ACTIVITY.has(event.event))
      .slice(-15)
      .reverse()
      .map((event) => ({ ...event, shop: event.provider ? label(shopId(event)) : event.shop })),
  };
}

/** Read the config, its watcher log tail, state.json, pending alerts and the checkout claim. */
export function readDashboard(configFile, logName) {
  const config = loadConfig(configFile);
  const stateFile = canonicalStateFile(path.join(config.dir, "state.json"));
  const log = attempt(() => parseLog(readTail(path.join(config.dir, logName))));
  const state = attempt(() => {
    try {
      return parseState(fs.readFileSync(stateFile, "utf8"), "state.json");
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  });
  const claimFile = openCheckoutClaim(stateFile).file;
  const claim = attempt(() => {
    try {
      return fs.readFileSync(claimFile, "utf8");
    } catch (err) {
      // A dangling link still blocks taking the claim, so it is no absence.
      if (err.code === "ENOENT" && !isLink(claimFile)) return null;
      throw err;
    }
  });
  const model = projectDashboard({ config, events: log.value ?? [], state, alerts: attempt(() => readAlerts(stateFile)), claim });
  return { ...model, logName, logError: log.error };
}

function isLink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

const list = (items, empty) =>
  items.length ? `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>` : `<p class="empty">${empty}</p>`;
// Raw errors stay in the terminal: they can carry paths and log contents.
const unreadable = (source) => `<p class="notice">${escapeHTML(source)} is unreadable.</p>`;
const seatingHTML = (item) => [item.shop, item.date, item.time].filter(Boolean).map(escapeHTML).join(" · ");
const MODES = { off: "off", hold: "hold only", pay: "pays" };

function statusHTML(model) {
  if (model.logError) return unreadable(model.logName);
  const { label, at } = model.status;
  return `<p class="status"><strong>${escapeHTML(label)}</strong>${at ? ` · ${escapeHTML(at)}` : ""}${model.dryRun ? " · dry run" : ""}</p>`;
}

function checkoutHTML(checkout) {
  if (!checkout) return '<p class="empty">No start or sleep event in the log yet.</p>';
  return list(
    checkout.map((item) => `${escapeHTML(item.shop)}: ${escapeHTML(MODES[item.mode] ?? item.mode)}`),
    "No shops.",
  );
}

function slotsHTML(slots) {
  if (slots.error) return unreadable("state.json");
  if (!slots.length) return '<p class="empty">None.</p>';
  return `<table><thead><tr><th>Shop</th><th>Date</th><th>Time</th><th>Party</th><th>Mode</th><th>Seen</th></tr></thead><tbody>${slots
    .map(
      (slot) =>
        `<tr><td>${escapeHTML(slot.shop)}</td><td>${escapeHTML(slot.date)}</td><td>${escapeHTML(slot.time)}</td><td>${escapeHTML(slot.party)}</td><td>${escapeHTML(slot.mode ?? "")}</td><td>${slot.seen ? "yes" : "no"}</td></tr>`,
    )
    .join("")}</tbody></table>`;
}

function claimHTML(claim) {
  if (claim.error) return unreadable("claims/checkout.json");
  return claim.value === null ? '<p class="empty">None.</p>' : `<pre>${escapeHTML(claim.value)}</pre>`;
}

function pendingHTML(pending) {
  if (pending.error) return unreadable("claims/alerts/");
  return list(
    pending.map(
      (item) =>
        `${seatingHTML(item)} · party ${escapeHTML(item.parties.join(", "))}${item.unknown ? " · <strong>payment outcome unknown</strong>" : ""}`,
    ),
    "None.",
  );
}

function activityHTML(activity) {
  return list(
    activity.map(
      (event) =>
        `${escapeHTML(event.ts)} · ${escapeHTML(event.event)}${event.kind ? ` (${escapeHTML(event.kind)})` : ""} · ${seatingHTML(event)}${event.code !== undefined ? ` · exit ${escapeHTML(event.code)}` : ""}`,
    ),
    "None in the log tail.",
  );
}

/** Every dynamic value is escaped at its HTML sink. */
export function renderDashboard(model) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30"><title>SeatGoblin dashboard</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,sans-serif;line-height:1.45}body{max-width:1080px;margin:auto;padding:1.5rem}section{margin:1.5rem 0}.status{border-left:.35rem solid #76839a;padding:.6rem 1rem;background:#76839a18}table{border-collapse:collapse;width:100%}th,td{text-align:left;border-bottom:1px solid #76839a55;padding:.45rem}.notice{border-left:.35rem solid #c38b22;padding:.6rem 1rem}.empty{opacity:.7}pre{overflow-x:auto;background:#76839a18;padding:.6rem}
</style></head><body>
<h1>SeatGoblin</h1>
<section><h2>Watcher</h2>${statusHTML(model)}</section>
<section><h2>Checkout</h2>${checkoutHTML(model.checkout)}</section>
<section><h2>Available slots</h2>${slotsHTML(model.slots)}</section>
<section><h2>Checkout claim</h2>${claimHTML(model.claim)}</section>
<section><h2>Pending alerts</h2>${pendingHTML(model.pending)}</section>
<section><h2>Recent activity</h2>${activityHTML(model.activity)}</section>
</body></html>`;
}

export function dashboardUnavailable() {
  return '<!doctype html><html lang="en"><meta charset="utf-8"><title>SeatGoblin dashboard</title><body><h1>Dashboard unavailable</h1><p>The config could not be read.</p></body></html>';
}
