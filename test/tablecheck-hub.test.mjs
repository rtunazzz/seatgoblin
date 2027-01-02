import test from "node:test";
import assert from "node:assert/strict";
import { createContext, fetchHubAvailability, hubShopUrl } from "../src/tablecheck-hub.mjs";
import { PROVIDERS } from "../src/providers.mjs";
import { shopAnswer } from "../src/gate.mjs";
import { epochCandidates, fmtClock, localParts } from "../src/time.mjs";
import { fixture, json } from "./helpers/http.mjs";

const DATE = "2026-12-20";
const makeShop = (slug, over = {}) => ({
  provider: "tablecheck",
  shop: slug,
  locale: "en",
  timezone: "Asia/Tokyo",
  partySize: 2,
  filter: { meal: null },
  booking: { enabled: false },
  ...over,
});
const metadata = (slug, mode = "v2", timeZone = "Asia/Tokyo") => ({
  shops: [{ _id: "000000000000000000000001", slug, booking_page_mode: mode, time_zone: timeZone }],
});

function calendarAt(startAt, timeZone = "Asia/Tokyo", available = false, dates = null) {
  const data = {};
  const anchor = Date.parse(startAt);
  let bases = [anchor];
  if (dates) {
    const seconds = localParts(anchor, timeZone).seconds;
    bases = dates.map((date) => epochCandidates(date, fmtClock(seconds), timeZone)[0]);
  }
  for (const base of bases) {
    for (let i = -4; i <= 4; i++) {
      const ms = base + i * 1_800_000;
      const stamp = new Date(ms).toISOString();
      const date = localParts(ms, timeZone).date;
      data[date] ||= {};
      data[date][stamp] = { is_available: typeof available === "function" ? available(stamp) : available };
    }
  }
  return { availability_calendar: { type: "success", time_zone: timeZone, closed_dates: [], data, alternate_timeslots: {} } };
}

function mockHub(t, slug, { timezone = "Asia/Tokyo", available = false, legacyDisabled = false, respond } = {}) {
  const calls = { legacy: 0, metadata: 0, hub: [] };
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    url = String(url);
    if (url.includes("/available/timetable")) {
      assert.equal(legacyDisabled, true);
      calls.legacy++;
      return json({ status: "disabled" });
    }
    if (url.includes("/v2/shops/")) {
      calls.metadata++;
      return json(metadata(slug, "v2", timezone));
    }
    assert.equal(url, "https://production.tablecheck.com/v2/hub/availability_calendar_v2");
    const body = JSON.parse(options.body);
    calls.hub.push({ body, options });
    return json(respond ? respond(body) : calendarAt(body.start_at, timezone, available));
  });
  return calls;
}

test("v2 request construction and fixture normalization preserve the slot contract", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes("/v2/shops/")) return json(fixture("tablecheck-v2-shop.json"));
    return json(fixture("tablecheck-v2-calendar.json"));
  });
  const shop = makeShop("fixture-hub", { partySize: 4 });
  const result = await fetchHubAvailability(shop, { date: DATE, after: "07:00", before: "11:00" });

  assert.equal(calls[0].url, "https://production.tablecheck.com/v2/shops/fixture-hub?locale=en");
  assert.equal(calls[1].url, "https://production.tablecheck.com/v2/hub/availability_calendar_v2");
  assert.equal(calls[1].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    shop_id: "000000000000000000000001",
    locale: "en",
    start_at: "2026-12-20T00:00:00.000Z",
    num_people: 4,
  });
  assert.equal(result.status, "ok");
  assert.equal(result.coverage, "partial");
  assert.match(result.coverageDetail, /not exhaustive/);
  assert.deepEqual(
    result.slots,
    ["2026-12-19T22:30:00.000Z", "2026-12-20T00:30:00.000Z", "2026-12-20T01:30:00.000Z"].map((stamp) => ({
      epoch: Date.parse(stamp) / 1000,
      seconds: localParts(Date.parse(stamp), "Asia/Tokyo").seconds,
      meal: null,
      bookingSupported: false,
      epochKey: true,
      url: "https://www.tablecheck.com/en/fixture-hub/reserve/landing",
    })),
  );
  assert.equal(hubShopUrl("fixture-hub", "en"), result.slots[0].url);
});

test("a reduced real capture notifies alternate-only quarter-hour slots", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) =>
    json(
      String(url).includes("/v2/shops/") ? fixture("tablecheck-v2-capture-shop.json") : fixture("tablecheck-v2-capture-alternates.json"),
    ),
  );
  const result = await fetchHubAvailability(makeShop("shinatora-tokyo"), {
    date: "2026-12-12",
    after: "15:15",
    before: "15:50",
  });
  assert.deepEqual(
    result.slots.map((slot) => [slot.epoch, slot.seconds]),
    [
      [Date.parse("2026-12-12T06:15:00.000Z") / 1000, 54_900],
      [Date.parse("2026-12-12T06:30:00.000Z") / 1000, 55_800],
      [Date.parse("2026-12-12T06:45:00.000Z") / 1000, 56_700],
    ],
  );
  assert.equal(result.coverage, "partial");
  assert.ok(result.slots.every((slot) => slot.bookingSupported === false));
});

test("a reduced 15:15-anchor capture keeps its normal quarter-hour positive", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    if (String(url).includes("/v2/shops/")) return json(fixture("tablecheck-v2-capture-shop.json"));
    calls.push(JSON.parse(options.body));
    return json(fixture("tablecheck-v2-capture-off-grid.json"));
  });
  const result = await fetchHubAvailability(makeShop("shinatora-tokyo"), {
    date: "2026-12-12",
    after: "15:15",
    before: "16:00",
  });
  assert.equal(calls[0].start_at, "2026-12-12T08:15:00.000Z");
  assert.deepEqual(
    result.slots.map((slot) => [slot.epoch, slot.seconds]),
    [[Date.parse("2026-12-12T06:15:00.000Z") / 1000, 54_900]],
  );
  assert.equal(result.coverage, "partial");
});

test("normal off-grid positives are kept and a short off-grid window still makes one request", async (t) => {
  const calls = mockHub(t, "short-off-grid", {
    respond: (body) => {
      const calendar = calendarAt(body.start_at);
      calendar.availability_calendar.data[DATE]["2026-12-20T09:15:00.000Z"] = { is_available: true };
      calendar.availability_calendar.data[DATE]["2026-12-20T09:25:00.000Z"] = { is_available: true };
      return calendar;
    },
  });
  const result = await fetchHubAvailability(makeShop("short-off-grid"), { date: DATE, after: "18:10", before: "18:20" });
  assert.equal(calls.hub.length, 1);
  assert.equal(calls.hub[0].body.start_at, "2026-12-20T11:10:00.000Z");
  assert.deepEqual(
    result.slots.map((slot) => slot.seconds),
    [65_700],
  );
  assert.equal(result.coverage, "partial");
});

test("an off-grid slot before midnight is not dropped and crosses the request anchor date safely", async (t) => {
  const calls = mockHub(t, "midnight-off-grid", {
    respond: (body) => {
      const calendar = calendarAt(body.start_at);
      calendar.availability_calendar.data[DATE] ||= {};
      calendar.availability_calendar.data[DATE]["2026-12-20T14:55:00.000Z"] = { is_available: true };
      return calendar;
    },
  });
  const result = await fetchHubAvailability(makeShop("midnight-off-grid"), { date: DATE, after: "23:50", before: "24:00" });
  assert.equal(calls.hub.length, 1);
  assert.equal(calls.hub[0].body.start_at, "2026-12-20T16:50:00.000Z");
  assert.deepEqual(
    result.slots.map((slot) => [slot.epoch, slot.seconds]),
    [[Date.parse("2026-12-20T14:55:00.000Z") / 1000, 86_100]],
  );
});

test("duplicate available normal/alternate evidence is one positive, while contradictions fail", async (t) => {
  const calls = mockHub(t, "duplicate-positive", {
    respond: () => ({
      availability_calendar: {
        type: "success",
        time_zone: "Asia/Tokyo",
        closed_dates: [],
        data: { [DATE]: { "2026-12-20T09:00:00.000Z": { is_available: true } } },
        alternate_timeslots: { [DATE]: ["2026-12-20T09:00:00.000Z", "2026-12-20T09:00:00.000Z"] },
      },
    }),
  });
  const result = await fetchHubAvailability(makeShop("duplicate-positive"), { date: DATE, after: "18:00", before: "18:10" });
  assert.equal(calls.hub.length, 1);
  assert.equal(result.slots.length, 1);

  t.mock.method(globalThis, "fetch", async (url) =>
    json(
      String(url).includes("/v2/shops/")
        ? metadata("duplicate-conflict")
        : {
            availability_calendar: {
              type: "success",
              time_zone: "Asia/Tokyo",
              closed_dates: [],
              data: { [DATE]: { "2026-12-20T09:00:00.000Z": { is_available: false } } },
              alternate_timeslots: { [DATE]: ["2026-12-20T09:00:00.000Z"] },
            },
          },
    ),
  );
  await assert.rejects(
    fetchHubAvailability(makeShop("duplicate-conflict"), { date: DATE, after: "18:00", before: "19:00" }),
    /contradictory/,
  );
});

test("normal-unavailable and alternate-positive responses contradict in either order", async (t) => {
  const stamp = "2026-12-20T09:00:00.000Z";
  for (const order of ["alternate-first", "normal-first"]) {
    const slug = `cross-response-${order}`;
    const responses = [
      {
        availability_calendar: {
          type: "success",
          time_zone: "Asia/Tokyo",
          closed_dates: [],
          data: { [DATE]: {} },
          alternate_timeslots: { [DATE]: [stamp] },
        },
      },
      {
        availability_calendar: {
          type: "success",
          time_zone: "Asia/Tokyo",
          closed_dates: [],
          data: { [DATE]: { [stamp]: { is_available: false } } },
          alternate_timeslots: {},
        },
      },
    ];
    if (order === "normal-first") responses.reverse();
    let hubs = 0;
    t.mock.method(globalThis, "fetch", async (url) => json(String(url).includes("/v2/shops/") ? metadata(slug) : responses[hubs++]));
    await assert.rejects(
      fetchHubAvailability(makeShop(slug), { date: DATE, after: "18:00", before: "23:00" }),
      /contradictory v2 hub normal\/alternate/,
      order,
    );
    assert.equal(hubs, 2, order);
    t.mock.restoreAll();
  }
});

test("invalid local dates, timestamps, and closed-date positives are rejected", async (t) => {
  const cases = [
    ["bad-alternate-date", { alternate_timeslots: { "not-a-date": [] } }, /invalid v2 hub local date/],
    ["bad-alternate-timestamp", { alternate_timeslots: { [DATE]: ["2026-12-21T09:00:00.000Z"] } }, /invalid v2 hub slot timestamp/],
    ["closed-positive", { closed_dates: [DATE], alternate_timeslots: { [DATE]: ["2026-12-20T09:15:00.000Z"] } }, /closed date/],
  ];
  for (const [slug, override, error] of cases) {
    t.mock.method(globalThis, "fetch", async (url) =>
      json(
        String(url).includes("/v2/shops/")
          ? metadata(slug)
          : {
              availability_calendar: { type: "success", time_zone: "Asia/Tokyo", data: {}, closed_dates: [], ...override },
            },
      ),
    );
    await assert.rejects(fetchHubAvailability(makeShop(slug), { date: DATE, after: "18:00", before: "19:00" }), error);
    t.mock.restoreAll();
  }
});

test("legacy success never inspects or switches to the hub", async (t) => {
  const legacy = { data: { slots: { [DATE]: { 100: { available: true, seconds: 64_800, meal: "dinner" } } } } };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return json(legacy);
  });
  const result = await PROVIDERS.tablecheck.availability(makeShop("legacy-success"), { date: DATE });
  assert.equal(calls, 1);
  assert.deepEqual(result, { status: "ok", slots: [{ epoch: 100, seconds: 64_800, meal: "dinner" }] });
});

test("legacy network errors, 5xx, and 429 never trigger v2 detection", async (t) => {
  for (const [slug, response, error] of [
    [
      "legacy-error",
      () => {
        throw new Error("socket failed");
      },
      /socket failed/,
    ],
    ["legacy-500", () => json({}, 500), /HTTP 500/],
    ["legacy-429", () => json({}, 429, { "retry-after": "7" }), /rate limited \(429\)/],
  ]) {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls++;
      return response();
    });
    await assert.rejects(PROVIDERS.tablecheck.availability(makeShop(slug), { date: DATE }), error);
    assert.equal(calls, 1);
    t.mock.restoreAll();
  }
});

test("disabled legacy with non-v2 metadata remains disabled and negative metadata is cycle-local", async (t) => {
  let inspections = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("/available/timetable")) return json({ status: "disabled" });
    inspections++;
    return json(metadata("legacy-v1", "v1"));
  });
  const shop = makeShop("legacy-v1");
  const context = createContext();
  assert.deepEqual(await PROVIDERS.tablecheck.availability(shop, { date: DATE }, { context }), { status: "disabled", slots: [] });
  await PROVIDERS.tablecheck.availability(shop, { date: "2026-12-21" }, { context });
  assert.equal(inspections, 1);
  await PROVIDERS.tablecheck.availability(shop, { date: DATE }, { context: createContext() });
  assert.equal(inspections, 2);
});

test("provider falls back only after disabled legacy and positive v2 metadata", async (t) => {
  const calls = mockHub(t, "provider-v2", { available: true, legacyDisabled: true });
  const result = await PROVIDERS.tablecheck.availability(makeShop("provider-v2"), { date: DATE, after: "18:00", before: "19:00" });
  assert.equal(calls.legacy, 1);
  assert.equal(calls.metadata, 1);
  assert.equal(calls.hub.length, 1);
  assert.equal(result.source, "v2");
  assert.equal(result.coverage, "partial");
  assert.deepEqual(
    result.slots.map((slot) => slot.seconds),
    [64_800, 66_600],
  );
  assert.equal(result.slots[0].bookingSupported, false);
});

test("positive metadata inspection is shared in flight and cached across cycles", async (t) => {
  const calls = { metadata: 0, hub: 0 };
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("/v2/shops/")) {
      calls.metadata++;
      await gate;
      return json(metadata("shared-inspection"));
    }
    calls.hub++;
    return json({ availability_calendar: { type: "success", time_zone: "Asia/Tokyo", closed_dates: [], data: { [DATE]: {} } } });
  });
  const shop = makeShop("shared-inspection");
  const target = { date: DATE, after: "18:00", before: "19:00" };
  const context = createContext();
  const first = fetchHubAvailability(shop, target, { context });
  const second = fetchHubAvailability(shop, target, { context });
  release();
  await Promise.all([first, second]);
  await fetchHubAvailability(shop, target, { context: createContext() });
  assert.equal(calls.metadata, 1);
  assert.equal(calls.hub, 2);
});

test("failed metadata inspection is retryable", async (t) => {
  let inspections = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("/v2/shops/")) {
      inspections++;
      if (inspections === 1) return json({}, 500);
      return json(metadata("retry-inspection"));
    }
    return json({ availability_calendar: { type: "success", time_zone: "Asia/Tokyo", closed_dates: [], data: { [DATE]: {} } } });
  });
  const shop = makeShop("retry-inspection");
  const target = { date: DATE, after: "18:00", before: "19:00" };
  await assert.rejects(fetchHubAvailability(shop, target), /HTTP 500/);
  assert.equal((await fetchHubAvailability(shop, target)).status, "ok");
  assert.equal(inspections, 2);
});

test("unavailable and empty hub responses return no positives but remain explicitly partial", async (t) => {
  const unavailable = mockHub(t, "all-unavailable");
  const closed = await fetchHubAvailability(makeShop("all-unavailable"), { date: DATE, after: "18:00", before: "19:00" });
  assert.deepEqual(closed.slots, []);
  assert.equal(closed.coverage, "partial");
  assert.equal(unavailable.hub.length, 1);

  t.mock.method(globalThis, "fetch", async (url) =>
    json(
      String(url).includes("/v2/shops/")
        ? metadata("empty-coverage")
        : {
            availability_calendar: { type: "success", time_zone: "Asia/Tokyo", closed_dates: [], data: { [DATE]: {} } },
          },
    ),
  );
  const empty = await fetchHubAvailability(makeShop("empty-coverage"), { date: DATE, after: "18:00", before: "19:00" });
  assert.deepEqual(empty.slots, []);
  assert.equal(empty.coverage, "partial");
});

test("null, malformed, and unsuccessful hub data never mean empty", async (t) => {
  const cases = [
    [
      "null-slot",
      (body) => {
        const calendar = calendarAt(body.start_at, "Asia/Tokyo", false);
        calendar.availability_calendar.data[DATE]["2026-12-20T09:00:00.000Z"] = null;
        return calendar;
      },
      /malformed v2 hub slot/,
    ],
    [
      "malformed-day",
      () => ({ availability_calendar: { type: "success", time_zone: "Asia/Tokyo", closed_dates: [], data: { [DATE]: null } } }),
      /malformed v2 hub slots/,
    ],
    [
      "unknown-type",
      () => ({ availability_calendar: { type: "error", time_zone: "Asia/Tokyo", closed_dates: [], data: {} } }),
      /type "error"/,
    ],
  ];
  for (const [slug, respond, error] of cases) {
    t.mock.method(globalThis, "fetch", async (url, options = {}) =>
      json(String(url).includes("/v2/shops/") ? metadata(slug) : respond(JSON.parse(options.body))),
    );
    await assert.rejects(fetchHubAvailability(makeShop(slug), { date: DATE, after: "18:00", before: "19:00" }), error);
    t.mock.restoreAll();
  }
});

test("a reused omission gets one target-specific request and continued omission is partial, not a failure", async (t) => {
  const context = createContext();
  const hubs = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    if (String(url).includes("/v2/shops/")) return json(metadata("missing-date"));
    const body = JSON.parse(options.body);
    hubs.push(body.start_at);
    return json({ availability_calendar: { type: "success", time_zone: "Asia/Tokyo", closed_dates: [], data: {} } });
  });
  const shop = makeShop("missing-date");
  const target = { date: DATE, after: "18:00", before: "19:00" };
  const first = await fetchHubAvailability(shop, target, { context });
  const second = await fetchHubAvailability(shop, target, { context });
  assert.equal(hubs.length, 1);
  for (const result of [first, second]) {
    assert.equal(result.status, "ok");
    assert.equal(result.coverage, "partial");
    assert.match(result.coverageDetail, /remained omitted after one target-specific request/);
    assert.deepEqual(result.slots, []);
  }
});

test("five dates by three parties reuse 18 responses with one hub request in flight and no cross-cycle cache", async (t) => {
  const dates = ["2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"];
  const context = createContext();
  let hubs = 0;
  let active = 0;
  let maxActive = 0;
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    if (String(url).includes("/available/timetable")) return json({ status: "disabled" });
    if (String(url).includes("/v2/shops/")) return json(metadata("reuse-grid"));
    hubs++;
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return json(calendarAt(JSON.parse(options.body).start_at, "Asia/Tokyo", false, [...dates, "2026-12-25"]));
  });
  const shop = makeShop("reuse-grid");
  const jobs = dates.flatMap((date) =>
    [2, 3, 4].map((partySize) => PROVIDERS.tablecheck.availability({ ...shop, partySize }, { date }, { context })),
  );
  const results = await Promise.all(jobs);
  assert.equal(hubs, 18);
  assert.equal(maxActive, 1);
  assert.ok(results.every((result) => result.coverage === "partial"));

  await PROVIDERS.tablecheck.availability(shop, { date: DATE }, { context: createContext() });
  assert.equal(hubs, 24);
});

test("a hub 429 stops queued POSTs for the cycle and preserves Retry-After", async (t) => {
  const context = createContext();
  let hubs = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("/v2/shops/")) return json(metadata("hub-rate-limit"));
    hubs++;
    return json({ error: "limited" }, 429, { "retry-after": "120" });
  });
  const shop = makeShop("hub-rate-limit");
  const results = await Promise.allSettled(
    [DATE, "2026-12-21", "2026-12-22"].map((date) => fetchHubAvailability(shop, { date, after: "18:00", before: "22:30" }, { context })),
  );
  assert.equal(hubs, 1);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason.retryAfterMs, 120_000);
    assert.match(result.reason.message, /retry after 120s/);
  }
});

test("minimum anchors deduplicate overlap without claiming complete coverage", async (t) => {
  const calls = mockHub(t, "window-coverage", { available: true });
  const result = await fetchHubAvailability(makeShop("window-coverage"), { date: DATE, after: "18:00", before: "22:30" });
  assert.deepEqual(
    calls.hub.map((call) => call.body.start_at),
    ["2026-12-20T11:00:00.000Z"],
  );
  assert.equal(result.slots.length, 9);
  assert.equal(new Set(result.slots.map((slot) => slot.epoch)).size, 9);
  assert.equal(result.coverage, "partial");
});

test("an unbounded target uses six actual-instant anchors but never claims full-day coverage", async (t) => {
  const calls = mockHub(t, "six-anchor-scan");
  const result = await fetchHubAvailability(makeShop("six-anchor-scan"), { date: DATE });
  assert.deepEqual(result.slots, []);
  assert.equal(calls.hub.length, 6);
  assert.equal(result.coverage, "partial");
  assert.doesNotMatch(result.coverageDetail, /full|complete/);
});

test("missing normal coverage is visible while positive slots still return", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    if (String(url).includes("/v2/shops/")) return json(metadata("partial-coverage"));
    const calendar = calendarAt(JSON.parse(options.body).start_at, "Asia/Tokyo", (stamp) => stamp === "2026-12-20T09:00:00.000Z");
    delete calendar.availability_calendar.data[DATE]["2026-12-20T11:30:00.000Z"];
    return json(calendar);
  });
  const result = await fetchHubAvailability(makeShop("partial-coverage"), { date: DATE, after: "18:00", before: "21:00" });
  assert.deepEqual(
    result.slots.map((slot) => slot.seconds),
    [64_800],
  );
  assert.equal(result.coverage, "partial");
  assert.match(result.coverageDetail, /had no response/);
});

test("spring gaps are incomplete and request anchors use the offset at each actual instant", async (t) => {
  const calls = mockHub(t, "spring-gap", { timezone: "America/New_York" });
  const shop = makeShop("spring-gap", { timezone: "America/New_York" });
  const result = await fetchHubAvailability(shop, { date: "2026-03-08" });
  assert.equal(calls.hub.length, 6);
  assert.equal(result.coverage, "partial");
  assert.match(result.coverageDetail, /2 requested wall time\(s\) do not exist/);
  const stamps = calls.hub.map((call) => call.body.start_at);
  assert.ok(stamps.some((stamp) => stamp.endsWith("-05:00") || Date.parse(stamp) === Date.parse("2026-03-08T07:00:00.000Z")));
  assert.ok(Date.parse(stamps.at(-1)) > Date.parse(stamps[0]) + 20 * 3_600_000);
});

test("a window crossing the spring gap requests and returns actual post-gap availability", async (t) => {
  const calls = mockHub(t, "spring-gap-window", {
    timezone: "America/New_York",
    respond: (body) => {
      const calendar = calendarAt(body.start_at, "America/New_York");
      calendar.availability_calendar.data["2026-03-08"]["2026-03-08T07:05:00.000Z"] = { is_available: true };
      return calendar;
    },
  });
  const shop = makeShop("spring-gap-window", { timezone: "America/New_York" });
  const result = await fetchHubAvailability(shop, { date: "2026-03-08", after: "02:10", before: "03:10" });
  assert.equal(calls.hub.length, 1);
  assert.equal(calls.hub[0].body.start_at, "2026-03-08T09:00:00.000Z");
  assert.deepEqual(
    result.slots.map((slot) => [slot.epoch, slot.seconds]),
    [[Date.parse("2026-03-08T07:05:00.000Z") / 1000, 11_100]],
  );
  assert.match(result.coverageDetail, /2 requested wall time\(s\) do not exist/);
});

test("a short mostly-nonexistent window reaches the valid post-gap minutes", async (t) => {
  const calls = mockHub(t, "short-spring-gap-window", {
    timezone: "America/New_York",
    respond: (body) => {
      const calendar = calendarAt(body.start_at, "America/New_York");
      calendar.availability_calendar.data["2026-03-08"]["2026-03-08T07:05:00.000Z"] = { is_available: true };
      return calendar;
    },
  });
  const shop = makeShop("short-spring-gap-window", { timezone: "America/New_York" });
  const result = await fetchHubAvailability(shop, { date: "2026-03-08", after: "02:50", before: "03:10" });
  assert.equal(calls.hub.length, 1);
  assert.equal(calls.hub[0].body.start_at, "2026-03-08T09:00:00.000Z");
  assert.deepEqual(
    result.slots.map((slot) => slot.seconds),
    [11_100],
  );
});

test("a wholly nonexistent short window does not invent a request anchor", async (t) => {
  const calls = mockHub(t, "wholly-nonexistent-window", { timezone: "America/New_York" });
  const shop = makeShop("wholly-nonexistent-window", { timezone: "America/New_York" });
  const result = await fetchHubAvailability(shop, { date: "2026-03-08", after: "02:10", before: "02:20" });
  assert.equal(calls.hub.length, 0);
  assert.deepEqual(result.slots, []);
  assert.equal(result.coverage, "partial");
});

test("a fall fold retains both instants for repeated local times", async (t) => {
  const calls = mockHub(t, "fall-fold", { timezone: "America/New_York", available: true });
  const shop = makeShop("fall-fold", { timezone: "America/New_York" });
  const result = await fetchHubAvailability(shop, { date: "2026-11-01", after: "01:00", before: "02:00" });
  assert.equal(calls.hub.length, 1);
  assert.deepEqual(
    result.slots.map((slot) => slot.epoch),
    [
      Date.parse("2026-11-01T05:00:00.000Z") / 1000,
      Date.parse("2026-11-01T05:30:00.000Z") / 1000,
      Date.parse("2026-11-01T06:00:00.000Z") / 1000,
      Date.parse("2026-11-01T06:30:00.000Z") / 1000,
    ],
  );
  assert.deepEqual(
    result.slots.map((slot) => slot.seconds),
    [3_600, 5_400, 3_600, 5_400],
  );
});

test("hub timestamps map to the target's local date and time", async (t) => {
  const calls = mockHub(t, "new-york-hub", { timezone: "America/New_York", available: true });
  const shop = makeShop("new-york-hub", { timezone: "America/New_York" });
  const result = await fetchHubAvailability(shop, { date: DATE, after: "18:00", before: "18:30" });
  assert.equal(calls.hub[0].body.start_at, "2026-12-21T01:00:00.000Z");
  assert.deepEqual(
    result.slots.map((slot) => [slot.epoch, slot.seconds]),
    [[Date.parse("2026-12-20T23:00:00.000Z") / 1000, 64_800]],
  );
});

test("a timezone mismatch and both mode are diagnostics without hub requests", async (t) => {
  let hubs = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("/v2/shops/")) return json(metadata("timezone-filter"));
    hubs++;
    return json({});
  });
  const result = await fetchHubAvailability(makeShop("timezone-filter", { timezone: "UTC" }), { date: DATE });
  assert.equal(result.status, "unsupported");
  assert.equal(result.coverage, "unknown");
  assert.match(result.diagnostics.join("\n"), /differs from configured timezone/);
  assert.equal(hubs, 0);
  t.mock.restoreAll();

  t.mock.method(globalThis, "fetch", async () => json(metadata("both-mode", "both")));
  const both = await fetchHubAvailability(makeShop("both-mode"), { date: DATE });
  assert.equal(both.status, "unsupported");
  assert.match(both.diagnostics[0], /"both" is not supported/);
});

test("the hub answer ignores a shop's filter and booking; the shop reads meal and course as unsupported", async (t) => {
  mockHub(t, "shared-hub", { available: true });
  const plain = makeShop("shared-hub");
  const picky = makeShop("shared-hub", { filter: { meal: ["dinner"] }, booking: { enabled: false, courseId: "course-1" } });
  const [one, two] = [
    await fetchHubAvailability(plain, { date: DATE, after: "18:00", before: "19:00" }, { context: createContext() }),
    await fetchHubAvailability(picky, { date: DATE, after: "18:00", before: "19:00" }, { context: createContext() }),
  ];
  assert.equal(one.status, "ok");
  assert.ok(one.slots.length);
  assert.deepEqual(two, one);

  assert.equal(shopAnswer(plain, one), one);
  for (const [over, error] of [
    [{ filter: { meal: ["dinner"] } }, /does not expose meal service/],
    [{ booking: { enabled: false, courseId: "course-1" } }, /does not support course\/menu selection/],
  ]) {
    const read = shopAnswer(makeShop("shared-hub", over), one);
    assert.equal(read.status, "unsupported");
    assert.deepEqual(read.slots, []);
    assert.equal(read.bookingSupported, false);
    assert.equal(read.coverageDetail, undefined);
    assert.match(read.diagnostics.join("\n"), error);
  }
});
