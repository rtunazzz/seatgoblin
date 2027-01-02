// TableCheck v2 hub client: shop metadata and the hub availability calendar,
// read only for a shop whose legacy timetable is disabled. Read-only.
import { httpError, memoAsync, memoCycle, rateLimitError, USER_AGENT } from "./http.mjs";
import { epochCandidates, fmtClock, inWindow, isCalendarDate, localParts, parseClock, validTimezone } from "./time.mjs";
import { record } from "./operations-contract.mjs";
import { fetchTimetable, openSlots } from "./tablecheck-client.mjs";

export function hubShopUrl(shop, locale = "en") {
  return `https://www.tablecheck.com/${locale}/${shop}/reserve/landing`;
}

const HUB_API = "https://production.tablecheck.com/v2/hub/availability_calendar_v2";
const evidenceText = (value) => String(value ?? "").slice(0, 4000);

/** Per-cycle state: one timetable read per shop, date and party, one hub metadata read per shop, shared calendar responses, and each window's request plan. */
export function createContext() {
  return {
    metadata: memoCycle(hubInspection),
    timetables: memoCycle((key, ask) => fetchTimetable(ask)),
    requests: new Map(),
    responses: new Map(),
    groups: new Map(),
    plans: new Map(),
    tail: Promise.resolve(),
    blocked: null,
  };
}

export async function hubJson(res, label, request) {
  const text = await res.text();
  const evidence = { request, response: { status: res.status, body: evidenceText(text) } };
  if (res.status === 429) throw Object.assign(rateLimitError(label, res), { evidence });
  if (!res.ok) throw Object.assign(httpError(label, res), { evidence });
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error(`unexpected ${label} payload`), { evidence });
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
    if (!metadata) throw Object.assign(new Error("shop metadata did not contain the requested shop"), { code: "SHOP_MISSING" });
    if (metadata.booking_page_mode === "both") {
      return { unsupported: 'TableCheck booking_page_mode "both" is not supported' };
    }
    if (metadata.booking_page_mode !== "v2") return null;
    if (typeof metadata._id !== "string" || !metadata._id || typeof metadata.time_zone !== "string") {
      throw new Error("v2 shop metadata is missing its stable id or timezone");
    }
    if (!validTimezone(metadata.time_zone)) throw new Error(`v2 shop metadata has unknown timezone "${metadata.time_zone}"`);
    return { id: metadata._id, timeZone: metadata.time_zone };
  } catch (err) {
    err.evidence ||= {
      request,
      response: res && body !== undefined ? { status: res.status, body: evidenceText(JSON.stringify(body)) } : null,
    };
    throw err;
  }
}

// Positive capability inspections survive cycles. Negative results live only in
// the current check context, so a metadata outage or shop migration is retried.
const hubInspection = memoAsync((key, shop, timeoutMs) => loadHubInspection(shop, timeoutMs), {
  keep: (value) => Boolean(value?.id),
});

function inspectHub(shop, timeoutMs, context) {
  return context.metadata(`${shop.locale || "en"}:${shop.shop.toLowerCase()}`, shop, timeoutMs);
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
  if (!record(calendar) || calendar.type !== "success") {
    throw new Error(`v2 hub availability returned ${calendar?.type ? `type "${calendar.type}"` : "an unknown response"}`);
  }
  if (calendar.time_zone !== metadata.timeZone || !record(calendar.data) || !Array.isArray(calendar.closed_dates)) {
    throw new Error("unexpected v2 hub availability payload");
  }
  if (calendar.alternate_timeslots !== undefined && !record(calendar.alternate_timeslots)) {
    throw new Error("unexpected v2 hub alternate_timeslots");
  }

  const closed = new Set(calendar.closed_dates);
  if (closed.size !== calendar.closed_dates.length || [...closed].some((date) => !isCalendarDate(date))) {
    throw new Error("unexpected v2 hub closed_dates");
  }
  const dates = new Map();
  const names = new Set([...Object.keys(calendar.data), ...Object.keys(calendar.alternate_timeslots || {}), ...closed]);
  for (const date of names) {
    if (!isCalendarDate(date)) throw new Error(`invalid v2 hub local date "${date}"`);
    const day = calendar.data[date];
    if (day !== undefined && !record(day)) throw new Error(`malformed v2 hub slots for ${date}`);
    const alternate = calendar.alternate_timeslots?.[date];
    if (alternate !== undefined && !Array.isArray(alternate)) throw new Error(`malformed v2 hub alternate_timeslots for ${date}`);
    const fragment = { present: day !== undefined, closed: closed.has(date), normal: new Map(), alternate: new Set() };

    for (const [stamp, slot] of Object.entries(day || {})) {
      if (!record(slot) || typeof slot.is_available !== "boolean") {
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
      err.evidence ||= {
        request,
        response: res && body !== undefined ? { status: res.status, body: evidenceText(JSON.stringify(body)) } : null,
      };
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

// What a hub answer cannot serve, whoever asked: a shop filtering on meal or
// booking a course reads it as unsupported (gate.mjs, shopAnswer).
const HUB_LIMITS = {
  meal: "TableCheck v2 hub availability does not expose meal service; remove filter.meal",
  course: "TableCheck v2 hub availability does not support course/menu selection",
};

/** Monitor a disabled legacy shop only when public metadata positively says v2. */
export async function fetchHubAvailability(shop, target, { timeoutMs = 20000, context = createContext() } = {}) {
  const metadata = await inspectHub(shop, timeoutMs, context);
  if (!metadata) return { status: "disabled", slots: [] };
  if (metadata.unsupported) {
    return { status: "unsupported", slots: [], coverage: "unknown", diagnostics: [metadata.unsupported] };
  }

  const url = hubShopUrl(shop.shop, shop.locale);
  // Checkout is legacy-only, so a v2 shop is monitor-only even before a slot appears.
  if (shop.timezone && shop.timezone !== metadata.timeZone) {
    const diagnostics = [`TableCheck v2 shop timezone ${metadata.timeZone} differs from configured timezone ${shop.timezone}`];
    return {
      status: "unsupported",
      source: "v2",
      url,
      bookingSupported: false,
      limits: HUB_LIMITS,
      slots: [],
      coverage: "unknown",
      diagnostics,
    };
  }

  const group = groupKey(shop, metadata);
  // Every party size of a date asks the same window, so its plan is built once.
  const planKey = `${target.date}\0${target.after}\0${target.before}\0${metadata.timeZone}`;
  if (!context.plans.has(planKey)) context.plans.set(planKey, hubPlan(target, metadata.timeZone));
  const { expected, nonexistent, plan } = context.plans.get(planKey);
  const notes = ["off-grid and alternate availability is not exhaustive"];
  if (nonexistent) notes.push(`${nonexistent} requested wall time(s) do not exist in ${metadata.timeZone}`);

  for (const item of plan) {
    // Recheck all validated fragments after every queued response: one response
    // commonly covers the same local times on many dates.
    const before = readEvidence(context, group, target.date);
    if (
      before.closed ||
      (item.cover.length && item.cover.every((epoch) => before.normal.has(epoch))) ||
      (!item.cover.length && before.present)
    ) {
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
  const slots = [...positive.keys()]
    .map((epoch) => ({ epoch, seconds: localParts(epoch * 1000, metadata.timeZone).seconds }))
    .filter((slot) => inWindow(target, slot.seconds))
    .sort((a, b) => a.epoch - b.epoch)
    // Two hub instants can share a wall time in a DST fold, so the epoch is part of their key.
    .map(({ epoch, seconds }) => ({ epoch, seconds, meal: null, bookingSupported: false, epochKey: true, url }));
  const missing = expected.filter((epoch) => !evidence.normal.has(epoch)).length;
  if (missing && !notes.some((note) => note.startsWith("target date"))) notes.push(`${missing} requested normal time(s) had no response`);
  return {
    status: "ok",
    source: "v2",
    url,
    bookingSupported: false,
    limits: HUB_LIMITS,
    timeZone: metadata.timeZone,
    slots,
    coverage: "partial",
    coverageDetail: notes.join("; "),
  };
}

/** The legacy timetable's answer, or the hub's when legacy booking is disabled. */
export async function availability(shop, target, { context = createContext() } = {}) {
  // One read per shop, date and party in a cycle, however many windows ask: only the hub fallback reads the window.
  const ask = { shop: shop.shop, locale: shop.locale, date: target.date, partySize: shop.partySize };
  const result = await context.timetables(JSON.stringify(ask), ask);
  if (result.status === "disabled") return fetchHubAvailability(shop, target, { context });
  // A rolling window can hide the date: the timetable has not answered for it.
  if (!Object.hasOwn(result.slots, target.date)) {
    return { status: "ok", slots: [], coverage: "partial", coverageDetail: "the timetable does not list this date" };
  }
  return { status: "ok", slots: openSlots(result.slots, target.date) };
}
