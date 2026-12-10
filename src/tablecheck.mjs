// TableCheck timetable and v2 hub clients. Read-only; never posts a reservation.
import { epochCandidates, fmtClock, localParts, parseClock } from "./time.mjs";

export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function shopUrl(shop, locale = "en") {
  return `https://www.tablecheck.com/${locale}/shops/${shop}/reserve`;
}

export function hubShopUrl(shop, locale = "en") {
  return `https://www.tablecheck.com/${locale}/${shop}/reserve/landing`;
}

export function timetableUrl(shop, locale, date, partySize) {
  const qs = new URLSearchParams({
    "reservation[start_date]": date,
    "reservation[num_people_adult]": String(partySize),
  });
  return `https://www.tablecheck.com/${locale}/shops/${shop}/available/timetable?${qs}`;
}

/**
 * Fetch the weekly timetable containing `date`.
 * Returns { status, slots } where slots is keyed "YYYY-MM-DD" -> { <epoch>: slot }.
 * `status: "disabled"` means online booking is off for that shop/party size.
 */
export async function fetchTimetable({ shop, locale, date, partySize, timeoutMs = 20000 }) {
  const res = await fetch(timetableUrl(shop, locale, date, partySize), {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      Referer: shopUrl(shop, locale),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status === 429) {
    const seconds = Number(res.headers.get("retry-after")) || 60;
    const err = new Error(`rate limited (429), retry after ${seconds}s`);
    err.retryAfterMs = seconds * 1000;
    throw err;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const body = await res.json();
  if (body?.status === "disabled") return { status: "disabled", slots: {} };
  if (!body?.data?.slots || typeof body.data.slots !== "object") {
    throw new Error("unexpected timetable payload");
  }
  return { status: "ok", slots: body.data.slots };
}

/** Every `available: true` slot (not request-only) for one date. */
export function openSlots(slots, date) {
  const day = slots[date] || {};
  return Object.entries(day)
    .filter(([, slot]) => slot?.available === true)
    .map(([epoch, slot]) => ({
      epoch: Number(epoch),
      seconds: slot.seconds,
      meal: slot.meal || null,
    }))
    .sort((a, b) => a.epoch - b.epoch);
}

const HUB_API = "https://production.tablecheck.com/v2/hub/availability_calendar_v2";
const hubInspections = new Map();
const plainObject = (value) => value && typeof value === "object" && !Array.isArray(value);
const evidenceText = (value) => String(value ?? "").slice(0, 4000);

export function createTableCheckContext() {
  return { metadata: new Map(), requests: new Map(), responses: new Map(), groups: new Map(), tail: Promise.resolve(), blocked: null };
}

async function hubJson(res, label, request) {
  const text = await res.text();
  const evidence = { request, response: { status: res.status, body: evidenceText(text) } };
  if (res.status === 429) {
    const seconds = Number(res.headers.get("retry-after")) || 60;
    const err = new Error(`${label} rate limited (429), retry after ${seconds}s`);
    err.retryAfterMs = seconds * 1000;
    err.evidence = evidence;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`${label} HTTP ${res.status}`);
    err.evidence = evidence;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error(`unexpected ${label} payload`);
    err.evidence = evidence;
    throw err;
  }
}

async function loadHubInspection(shop, timeoutMs) {
  const locale = shop.locale || "en";
  const slug = shop.shop.toLowerCase();
  const request = { url: `https://production.tablecheck.com/v2/shops/${encodeURIComponent(slug)}?${new URLSearchParams({ locale })}` };
  let res;
  let body;
  try {
    res = await fetch(request.url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = await hubJson(res, "shop metadata", request);
    if (!Array.isArray(body?.shops)) throw new Error("unexpected shop metadata payload");
    const metadata = body.shops.find((entry) => entry?.slug?.toLowerCase() === slug);
    if (!metadata) throw new Error("shop metadata did not contain the requested shop");
    if (metadata.booking_page_mode === "both") {
      return { unsupported: 'TableCheck booking_page_mode "both" is not supported' };
    }
    if (metadata.booking_page_mode !== "v2") return null;
    if (typeof metadata._id !== "string" || !metadata._id || typeof metadata.time_zone !== "string") {
      throw new Error("v2 shop metadata is missing its stable id or timezone");
    }
    try {
      new Intl.DateTimeFormat("en", { timeZone: metadata.time_zone }).format();
    } catch {
      throw new Error(`v2 shop metadata has unknown timezone "${metadata.time_zone}"`);
    }
    return { id: metadata._id, timeZone: metadata.time_zone };
  } catch (err) {
    err.evidence ||= { request, response: res && body !== undefined ? { status: res.status, body: evidenceText(JSON.stringify(body)) } : null };
    throw err;
  }
}

// Positive capability inspections survive cycles. Negative results live only in
// the current check context, so a metadata outage or shop migration is retried.
async function inspectHub(shop, timeoutMs, context) {
  const key = `${shop.locale || "en"}:${shop.shop.toLowerCase()}`;
  if (context.metadata.has(key)) return context.metadata.get(key);
  let pending = hubInspections.get(key);
  if (!pending) {
    pending = loadHubInspection(shop, timeoutMs);
    hubInspections.set(key, pending);
    pending.then(
      (value) => {
        if (!value?.id && hubInspections.get(key) === pending) hubInspections.delete(key);
      },
      () => {
        if (hubInspections.get(key) === pending) hubInspections.delete(key);
      },
    );
  }
  context.metadata.set(key, pending);
  return pending;
}

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}

function hubEpoch(stamp, date, timeZone) {
  const iso = typeof stamp === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(stamp);
  const ms = iso ? Date.parse(stamp) : NaN;
  if (!Number.isFinite(ms) || ms % 1000 !== 0 || localParts(ms, timeZone).date !== date) {
    throw new Error(`invalid v2 hub slot timestamp "${stamp}" for ${date}`);
  }
  return ms / 1000;
}

function normalizeCalendar(body, metadata) {
  const calendar = body?.availability_calendar;
  if (!plainObject(calendar) || calendar.type !== "success") {
    throw new Error(`v2 hub availability returned ${calendar?.type ? `type "${calendar.type}"` : "an unknown response"}`);
  }
  if (calendar.time_zone !== metadata.timeZone || !plainObject(calendar.data) || !Array.isArray(calendar.closed_dates)) {
    throw new Error("unexpected v2 hub availability payload");
  }
  if (calendar.alternate_timeslots !== undefined && !plainObject(calendar.alternate_timeslots)) {
    throw new Error("unexpected v2 hub alternate_timeslots");
  }

  const closed = new Set(calendar.closed_dates);
  if (closed.size !== calendar.closed_dates.length || [...closed].some((date) => !validDate(date))) {
    throw new Error("unexpected v2 hub closed_dates");
  }
  const dates = new Map();
  const names = new Set([...Object.keys(calendar.data), ...Object.keys(calendar.alternate_timeslots || {}), ...closed]);
  for (const date of names) {
    if (!validDate(date)) throw new Error(`invalid v2 hub local date "${date}"`);
    const day = calendar.data[date];
    if (day !== undefined && !plainObject(day)) throw new Error(`malformed v2 hub slots for ${date}`);
    const alternate = calendar.alternate_timeslots?.[date];
    if (alternate !== undefined && !Array.isArray(alternate)) throw new Error(`malformed v2 hub alternate_timeslots for ${date}`);
    const fragment = { present: day !== undefined, closed: closed.has(date), normal: new Map(), alternate: new Set() };

    for (const [stamp, slot] of Object.entries(day || {})) {
      if (!plainObject(slot) || typeof slot.is_available !== "boolean") {
        throw new Error(`malformed v2 hub slot at "${stamp}"`);
      }
      fragment.normal.set(hubEpoch(stamp, date, metadata.timeZone), slot.is_available);
    }
    for (const stamp of alternate || []) {
      const epoch = hubEpoch(stamp, date, metadata.timeZone);
      if (fragment.normal.get(epoch) === false) throw new Error(`contradictory v2 hub normal/alternate slot at "${stamp}"`);
      fragment.alternate.add(epoch);
    }
    if (fragment.closed && ([...fragment.normal.values()].some(Boolean) || fragment.alternate.size)) {
      throw new Error(`v2 hub closed date ${date} contains available slots`);
    }
    dates.set(date, fragment);
  }
  return dates;
}

function groupKey(shop, metadata) {
  return `${metadata.id}\0${shop.locale || "en"}\0${shop.partySize}`;
}

function readEvidence(context, group, date) {
  const merged = { present: false, closed: false, normal: new Map(), alternate: new Set() };
  for (const key of context.groups.get(group) || []) {
    const fragment = context.responses.get(key).get(date);
    if (!fragment) continue;
    merged.present ||= fragment.present;
    merged.closed ||= fragment.closed;
    for (const [epoch, available] of fragment.normal) {
      if (merged.normal.has(epoch) && merged.normal.get(epoch) !== available) {
        throw new Error(`conflicting v2 hub responses for ${date} at epoch ${epoch}`);
      }
      if (!available && merged.alternate.has(epoch)) {
        throw new Error(`contradictory v2 hub normal/alternate slot at epoch ${epoch}`);
      }
      merged.normal.set(epoch, available);
    }
    for (const epoch of fragment.alternate) {
      if (merged.normal.get(epoch) === false) throw new Error(`contradictory v2 hub normal/alternate slot at epoch ${epoch}`);
      merged.alternate.add(epoch);
    }
  }
  if (merged.closed && ([...merged.normal.values()].some(Boolean) || merged.alternate.size)) {
    throw new Error(`v2 hub closed date ${date} contains available slots`);
  }
  return merged;
}

function requestCalendar(context, shop, metadata, anchor, targetDate, cover, timeoutMs) {
  const startAt = new Date(anchor).toISOString();
  const key = `${groupKey(shop, metadata)}\0${startAt}`;
  if (context.responses.has(key)) return Promise.resolve(context.responses.get(key));
  if (context.requests.has(key)) return context.requests.get(key);

  const request = {
    url: HUB_API,
    body: { shop_id: metadata.id, locale: shop.locale || "en", start_at: startAt, num_people: shop.partySize },
  };
  const pending = context.tail.then(async () => {
    // Recheck the target, not just this exact key: another queued response may
    // have supplied the same local-time fragments for this date while waiting.
    const covered = readEvidence(context, groupKey(shop, metadata), targetDate);
    if (covered.closed || (cover.length && cover.every((epoch) => covered.normal.has(epoch))) || (!cover.length && covered.present)) {
      return null;
    }
    if (context.responses.has(key)) return context.responses.get(key);
    if (context.requests.has(key)) return context.requests.get(key);
    if (context.blocked) throw context.blocked;
    context.requests.set(key, pending);
    let res;
    let body;
    try {
      res = await fetch(HUB_API, {
        method: "POST",
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "application/json",
          "Content-Type": "application/json",
          Referer: hubShopUrl(shop.shop, shop.locale),
        },
        body: JSON.stringify(request.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      body = await hubJson(res, "v2 hub availability", request);
      const dates = normalizeCalendar(body, metadata);
      context.responses.set(key, dates);
      const group = groupKey(shop, metadata);
      if (!context.groups.has(group)) context.groups.set(group, new Set());
      context.groups.get(group).add(key);
      return dates;
    } catch (err) {
      err.hubDetected = true;
      if (err.retryAfterMs) context.blocked = err;
      err.evidence ||= { request, response: res && body !== undefined ? { status: res.status, body: evidenceText(JSON.stringify(body)) } : null };
      throw err;
    }
  });
  context.tail = pending.catch(() => {});
  return pending;
}

function hubPlan(target, timeZone) {
  const after = target.after === undefined ? 0 : parseClock(target.after);
  const before = target.before === undefined ? 86_400 : parseClock(target.before);
  const expected = [];
  let nonexistent = 0;
  for (let seconds = after; seconds < before; seconds += 1800) {
    const candidates = epochCandidates(target.date, fmtClock(seconds), timeZone);
    if (!candidates.length) nonexistent++;
    expected.push(...candidates.map((ms) => ms / 1000));
  }
  expected.sort((a, b) => a - b);

  // A window between grid points or across a spring gap still needs a read for
  // its first valid instant; nonexistent wall times are never used as anchors.
  let starts = expected;
  if (!starts.length) {
    for (let seconds = after; seconds < before; seconds += 60) {
      const candidates = epochCandidates(target.date, fmtClock(seconds), timeZone);
      if (candidates.length) {
        starts = candidates.map((ms) => ms / 1000);
        break;
      }
    }
  }
  const plan = [];
  let i = 0;
  while (i < starts.length) {
    const anchor = starts[i] * 1000 + 7_200_000;
    const cover = [];
    while (i < expected.length && expected[i] <= anchor / 1000 + 7_200) cover.push(expected[i++]);
    if (!expected.length) i++;
    if (!plan.some((item) => item.anchor === anchor)) plan.push({ anchor, cover });
  }
  return { expected, nonexistent, plan };
}

/** Monitor a disabled legacy shop only when public metadata positively says v2. */
export async function fetchHubAvailability(shop, target, { timeoutMs = 20000, context = createTableCheckContext() } = {}) {
  const metadata = await inspectHub(shop, timeoutMs, context);
  if (!metadata) return { status: "disabled", slots: [] };
  if (metadata.unsupported) {
    return { status: "unsupported", slots: [], coverage: "unknown", diagnostics: [metadata.unsupported] };
  }

  const diagnostics = [];
  if (shop.filter?.meal?.length) diagnostics.push("TableCheck v2 hub availability does not expose meal service; remove filter.meal");
  if (shop.course || shop.booking?.courseId) diagnostics.push("TableCheck v2 hub availability does not support course/menu selection");
  if (shop.timezone && shop.timezone !== metadata.timeZone) {
    diagnostics.push(`TableCheck v2 shop timezone ${metadata.timeZone} differs from configured timezone ${shop.timezone}`);
  }
  const url = hubShopUrl(shop.shop, shop.locale);
  if (diagnostics.length) return { status: "unsupported", source: "v2", url, slots: [], coverage: "unknown", diagnostics };

  const group = groupKey(shop, metadata);
  const { expected, nonexistent, plan } = hubPlan(target, metadata.timeZone);
  const notes = ["off-grid and alternate availability is not exhaustive"];
  if (nonexistent) notes.push(`${nonexistent} requested wall time(s) do not exist in ${metadata.timeZone}`);

  for (const item of plan) {
    // Recheck all validated fragments after every queued response: one response
    // commonly covers the same local times on many dates.
    const before = readEvidence(context, group, target.date);
    if (before.closed || (item.cover.length && item.cover.every((epoch) => before.normal.has(epoch))) || (!item.cover.length && before.present)) {
      continue;
    }
    await requestCalendar(context, shop, metadata, item.anchor, target.date, item.cover, timeoutMs);
    const after = readEvidence(context, group, target.date);
    if (!after.present && !after.closed) {
      notes.push(`target date ${target.date} remained omitted after one target-specific request`);
      break;
    }
  }

  const evidence = readEvidence(context, group, target.date);
  const positive = new Map();
  for (const [epoch, available] of evidence.normal) if (available) positive.set(epoch, true);
  for (const epoch of evidence.alternate) positive.set(epoch, true);
  const after = target.after === undefined ? 0 : parseClock(target.after);
  const before = target.before === undefined ? 86_400 : parseClock(target.before);
  const slots = [...positive.keys()]
    .map((epoch) => ({ epoch, seconds: localParts(epoch * 1000, metadata.timeZone).seconds }))
    .filter((slot) => slot.seconds >= after && slot.seconds < before)
    .sort((a, b) => a.epoch - b.epoch)
    .map(({ epoch, seconds }) => ({ epoch, seconds, meal: null, bookingSupported: false, url }));
  const missing = expected.filter((epoch) => !evidence.normal.has(epoch)).length;
  if (missing && !notes.some((note) => note.startsWith("target date"))) notes.push(`${missing} requested normal time(s) had no response`);
  return { status: "ok", source: "v2", url, slots, coverage: "partial", coverageDetail: notes.join("; ") };
}
