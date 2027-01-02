import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { calls, expectError, guardCliSuite, mockLog, run } from "./helpers/cli.mjs";

// Every read is the real CLI as a subprocess on the fixture transport, whose
// clock starts here and advances by every wait, so the 1.5 s spacing is read off the request log.
process.env.SEATGOBLIN_TEST_NOW = "1797000000000";
// Before any command starts: the preload holds through every way this suite
// starts one, or no command here runs.
await guardCliSuite();

const NOW = Number(process.env.SEATGOBLIN_TEST_NOW);
const mock = "hotpepper";
const SHOP_URL = (id) => `https://www.hotpepper.jp/str${id}/`;
// The synthetic shops of test/helpers/hotpepper-fetch.mjs.
const SHOP = {
  open: "J000000001",
  empty: "J000000002",
  "malformed-times": "J000000010",
  "bad-time": "J000000011",
  "mixed-bad-time": "J000000014",
  "malformed-calendar": "J000000012",
  "malformed-seats": "J000000013",
  "page-error": "J000000020",
  "page-rate-limited": "J000000021",
  "page-missing": "J000000022",
  "page-network": "J000000023",
  challenge: "J000000024",
  "calendar-error": "J000000030",
  "calendar-rate-limited": "J000000031",
  "calendar-missing": "J000000032",
  "calendar-network": "J000000033",
  "seats-error": "J000000040",
  "seats-rate-limited": "J000000041",
  "seats-network": "J000000042",
  "foreign-link": "J000000050",
  "token-link": "J000000051",
  "malformed-link": "J000000052",
  "credential-link": "J000000053",
  "action-link": "J000000054",
  "path-token-link": "J000000055",
};
const get = (...args) => ["venues", "get", "--provider", "hotpepper", ...args];
const availability = (shop = SHOP.open, extra = []) => [
  "availability",
  "search",
  "--provider",
  "hotpepper",
  "--id",
  shop,
  "--course",
  "d04",
  "--date",
  "2026-12-20",
  "--party",
  "2",
  ...extra,
];
const PAGE = (id) => `/str${id}/yoyaku/`;
const CALENDAR = "/CSP/psi060/ajaxCalendar";
const STOCK = "/CSP/imrCourseCalendar/ajaxCourseFullDateStock";
const GET_LIMITATION =
  "venues get reads the shop page for its arrival times only. Name, address, cuisine, courses and prices are not read: the page's markup for them was not verified.";
const SEARCH_LIMITATION =
  "Venue search is not supported: Hot Pepper's official search API needs a developer key, and no anonymous search was verified. A shop is addressed by its id or its hotpepper.jp URL.";
const AVAILABILITY_LIMITATION =
  "One course only, given by --course as an opaque id from the shop's course page; courses cannot be listed, and a wrong id may find no matching seat. Each arrival time in the window costs one request. Coverage is filtered: an empty answer means no seat for that course and party at the times asked, not that the shop is full. A day the shop calendar does not mark is partial, and empty there is AVAILABILITY_INCOMPLETE.";
const slot = (time, id = SHOP.open) => ({
  date: "2026-12-20",
  time,
  timezone: "Asia/Tokyo",
  epoch: Date.parse(`2026-12-20T${time}:00+09:00`) / 1000,
  course: null,
  courseId: "d04",
  mode: null,
  price: null,
  cancellationFee: null,
  meal: null,
  seats: ["カウンター", "テーブル"].map((seat, n) => ({
    seat,
    url: `${SHOP_URL(id)}yoyaku/reserve/20261220_${time.replace(":", "")}_rpn2_cnod04_rsi${n + 1}/`,
  })),
  url: SHOP_URL(id),
});

// Every request a Hot Pepper read made: an anonymous GET to Hot Pepper, on
// the shop page and the calendar and stock fragments only.
function expectAnonymousReads(log) {
  const log_ = calls(log);
  for (const call of log_) {
    assert.equal(call.method, "GET", call.path);
    assert.equal(call.host, "www.hotpepper.jp", call.path);
    assert.match(
      call.path,
      /^\/strJ\d{9}\/yoyaku\/$|^\/CSP\/(?:psi060\/ajaxCalendar|imrCourseCalendar\/ajaxCourseFullDateStock)$/,
      call.path,
    );
    assert.equal(call.body, null, call.path);
    assert.ok(
      call.headers.every((header) => ["user-agent", "accept", "accept-language", "referer", "x-requested-with"].includes(header)),
      `${call.path}: ${call.headers}`,
    );
    assert.ok(!call.headers.includes("cookie"), call.path);
  }
  return log_;
}

// A failed read has a fixed message and never repeats an upstream detail.
function expectFailure(result, exit, code, message) {
  expectError(result, exit, code);
  if (message instanceof RegExp) assert.match(result.body.error.message, message);
  else assert.equal(result.body.error.message, message);
  assert.deepEqual(Object.keys(result.body.error), ["code", "message"]);
  assert.doesNotMatch(result.stdout, /private|canary|\[object Object\]/);
}
const invalidArgument = (result, message) => expectFailure(result, 2, "INVALID_ARGUMENT", message);
const invalidResponse = (result) => expectFailure(result, 5, "PROVIDER_RESPONSE_INVALID", "provider returned an invalid response");
const failedRequest = (result) => expectFailure(result, 5, "PROVIDER_REQUEST_FAILED", "provider request failed");

// A case can run dozens of short CLI processes; leave room on a busy two-core test host.
const read = (name, body) => test(name, { timeout: 30000 }, body);

read("providers list reports the Hot Pepper reads, their options and their limits", async () => {
  const result = await run(["providers", "list"]);
  assert.equal(result.code, 0);
  const hotpepper = Object.fromEntries(result.body.data.providers.map((item) => [item.provider, item.capabilities])).hotpepper;
  // Venue search stays unsupported: it needs a developer key.
  assert.deepEqual(hotpepper["venues.search"], { supported: false });
  assert.deepEqual(hotpepper["venues.get"], { supported: true, options: ["id", "url"], limitations: [GET_LIMITATION, SEARCH_LIMITATION] });
  assert.deepEqual(hotpepper["availability.search"], {
    supported: true,
    options: ["id", "url", "course", "date", "party", "after", "before"],
    limitations: [AVAILABILITY_LIMITATION],
  });
});

read("venues search is refused before any request, and so is a flag Hot Pepper does not take", async (t) => {
  const log = mockLog(t);
  const result = await run(["venues", "search", "--provider", "hotpepper", "--query", "sushi"], { mock, log });
  expectError(result, 3, "UNSUPPORTED_CAPABILITY");
  assert.deepEqual(result.body.error.details, { provider: "hotpepper", capability: "venues.search" });
  for (const args of [get("--id", SHOP.open, "--slug", "x"), availability(SHOP.open, ["--slug", "x"])]) {
    const refused = await run(args, { mock, log });
    expectError(refused, 3, "UNSUPPORTED_OPTION");
    assert.deepEqual(Object.keys(refused.body.error.details), ["provider", "option"]);
  }
  // A flag no provider takes for that read is an unknown option.
  for (const args of [
    get("--id", SHOP.open, "--name", "afuri"),
    get("--id", SHOP.open, "--course", "d04"),
    availability(SHOP.open, ["--times", "18:00"]),
    availability(SHOP.open, ["--area", "ginza"]),
  ]) {
    expectError(await run(args, { mock, log }), 2, "INVALID_ARGUMENT");
  }
  assert.deepEqual(calls(log), []);
});

read("venues get reads a shop's arrival times by id or by its shop URL, and nothing else of the page", async (t) => {
  const log = mockLog(t);
  const byId = await run(get("--id", SHOP.open), { mock, log });
  assert.equal(byId.code, 0, byId.stdout);
  assert.deepEqual(byId.body.data, {
    provider: "hotpepper",
    venue: { id: SHOP.open, url: SHOP_URL(SHOP.open), timezone: "Asia/Tokyo", arrivalTimes: ["17:30", "18:00", "19:00"] },
    limitations: [GET_LIMITATION],
  });
  assert.deepEqual(calls(log), [
    {
      at: NOW,
      method: "GET",
      host: "www.hotpepper.jp",
      path: PAGE(SHOP.open),
      query: [],
      headers: ["user-agent", "accept", "accept-language"],
      body: null,
      redirect: "follow",
    },
  ]);
  // The page's name, address and course link are not read, so none reaches the output.
  assert.doesNotMatch(byId.stdout, /private shop name canary|private address canary|private course canary/);

  const byUrl = await run(["venues", "get", "--url", SHOP_URL(SHOP.open)], { mock, log });
  assert.equal(byUrl.code, 0, byUrl.stdout);
  assert.equal(byUrl.body.data.provider, "hotpepper");
  assert.deepEqual(byUrl.body.data.venue, byId.body.data.venue);
  assert.equal(calls(log).at(-1).path, PAGE(SHOP.open));
  // The provider is inferred from the shop URL alone.
  assert.equal(byUrl.body.data.provider, "hotpepper");
  expectAnonymousReads(log);
});

read("venues get refuses a shop page that has no arrival-time select, an unreadable time, or a challenge", async (t) => {
  const log = mockLog(t);
  for (const id of [SHOP["malformed-times"], SHOP["bad-time"], SHOP["mixed-bad-time"], SHOP.challenge]) {
    const result = await run(get("--id", id), { mock, log });
    invalidResponse(result);
    assert.deepEqual(
      calls(log).map((call) => call.path),
      [PAGE(id)],
    );
  }
});

read(
  "venues get treats a failed, rate-limited, missing or unreachable shop page as a failed request, never as a missing shop",
  async (t) => {
    const log = mockLog(t);
    // A 404 is not read as NOT_FOUND: what Hot Pepper answers for an unknown shop id was not verified.
    for (const id of [SHOP["page-error"], SHOP["page-rate-limited"], SHOP["page-missing"], SHOP["page-network"]]) {
      const result = await run(get("--id", id), { mock, log });
      failedRequest(result);
      assert.deepEqual(
        calls(log).map((call) => call.path),
        [PAGE(id)],
      );
    }
  },
);

read("venue selectors and the course are validated before any request", async (t) => {
  const log = mockLog(t);
  for (const args of [
    [get("--id", "123"), /--id must be a Hot Pepper shop id/],
    [get("--id", "j001266228"), /--id must be a Hot Pepper shop id/],
    [get("--id", "J00126622"), /--id must be a Hot Pepper shop id/],
    [get("--id", "J0012662281"), /--id must be a Hot Pepper shop id/],
    [get("--id", SHOP_URL(SHOP.open)), /--id must be a Hot Pepper shop id/],
    [get("--url", "https://www.hotpepper.jp/"), /--url must be a Hot Pepper shop URL/],
    [get("--url", "https://www.hotpepper.jp/strJ001266228/yoyaku/"), /--url must be a Hot Pepper shop URL/],
    [get("--url", "https://hotpepper.jp/strJ001266228/"), /--url must be a Hot Pepper shop URL/],
    [get("--url", "https://example.com/strJ001266228/"), /--url must be a Hot Pepper shop URL/],
    [get("--url", "J001266228"), /--url must be a Hot Pepper shop URL/],
    [get("--id", SHOP.open, "--url", SHOP_URL(SHOP.open)), /venue selectors are mutually exclusive/],
    [get("--id", SHOP.open, "--id", SHOP.open), /--id was provided more than once/],
    [availability(SHOP.open).map((arg) => (arg === "J000000001" ? "001266228" : arg)), /--id must be a Hot Pepper shop id/],
    [availability(SHOP.open).map((arg) => (arg === "d04" ? "d 04" : arg)), /--course must be a Hot Pepper course id/],
    [availability(SHOP.open).map((arg) => (arg === "d04" ? "d".repeat(65) : arg)), /--course must be a Hot Pepper course id/],
    [availability(SHOP.open, ["--course", "d05"]), /--course was provided more than once/],
  ]) {
    const result = await run(args[0], { mock, log });
    invalidArgument(result, args[1]);
  }
  // A course, and the selectors, are required.
  for (const [args, message] of [
    [
      ["availability", "search", "--provider", "hotpepper", "--id", SHOP.open, "--date", "2026-12-20", "--party", "2"],
      "--course is required for Hot Pepper availability",
    ],
    [get(), "exactly one of --id, --url is required"],
    [
      ["availability", "search", "--provider", "hotpepper", "--course", "d04", "--date", "2026-12-20", "--party", "2"],
      "exactly one of --id, --url is required",
    ],
  ]) {
    expectFailure(await run(args, { mock, log }), 3, "MISSING_REQUIREMENT", message);
  }
  // An explicit provider must agree with the URL, which otherwise names Hot Pepper by itself.
  expectError(
    await run(
      [
        "availability",
        "search",
        "--provider",
        "resy",
        "--url",
        SHOP_URL(SHOP.open),
        "--course",
        "d04",
        "--date",
        "2026-12-20",
        "--party",
        "2",
      ],
      { mock, log },
    ),
    2,
    "INVALID_ARGUMENT",
  );
  assert.deepEqual(calls(log), []);
});

read("the date, party and clock options are validated before any request", async (t) => {
  const log = mockLog(t);
  for (const args of [
    [availability(SHOP.open).map((arg) => (arg === "2026-12-20" ? "2026-02-30" : arg)), /--date must be a real date in YYYY-MM-DD form/],
    [availability(SHOP.open).map((arg) => (arg === "2" ? "21" : arg)), /--party must be an integer from 1 to 20/],
    [availability(SHOP.open).map((arg) => (arg === "2" ? "2.5" : arg)), /--party must be an integer from 1 to 20/],
    [availability(SHOP.open, ["--after", "24:00"]), /--after must be HH:MM/],
    [availability(SHOP.open, ["--before", "9:00"]), /--before must be HH:MM/],
    [availability(SHOP.open, ["--after", "20:00", "--before", "19:00"]), /--after must be earlier than --before/],
    [availability(SHOP.open, ["--after", "19:00", "--before", "19:00"]), /--after must be earlier than --before/],
  ]) {
    const result = await run(args[0], { mock, log });
    invalidArgument(result, args[1]);
  }
  assert.deepEqual(calls(log), []);
});

read("availability lists the date's open times for the course and party, within the requested window", async (t) => {
  const log = mockLog(t);
  const result = await run(availability(), { mock, log });
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(result.body.data, {
    provider: "hotpepper",
    date: "2026-12-20",
    party: 2,
    course: "d04",
    coverage: "filtered",
    limitations: [AVAILABILITY_LIMITATION],
    // 17:30 answers no seats and is left out; 18:00 and 19:00 each hold two seat types.
    slots: [slot("18:00"), slot("19:00")],
  });
  // The calendar is read first: a day off or a phone-only day costs no shop-page read. Then the
  // shop page for the times, then one request per arrival time in the window, in order.
  assert.deepEqual(
    calls(log).map((call) => [call.path, Object.fromEntries(call.query)]),
    [
      [CALENDAR, { CDT: "202612", RPN: "2", RTM: "", SP: SHOP.open }],
      [PAGE(SHOP.open), {}],
      [STOCK, { SP: SHOP.open, RDT: "20261220", CN: "d04", CB: "", RTM: "1730", RPN: "2" }],
      [STOCK, { SP: SHOP.open, RDT: "20261220", CN: "d04", CB: "", RTM: "1800", RPN: "2" }],
      [STOCK, { SP: SHOP.open, RDT: "20261220", CN: "d04", CB: "", RTM: "1900", RPN: "2" }],
    ],
  );

  // `after` is inclusive and `before` exclusive, and only the times in the window are requested.
  const window = await run(availability(SHOP.open, ["--after", "18:00", "--before", "19:00"]), { mock, log });
  assert.equal(window.code, 0, window.stdout);
  assert.deepEqual(
    window.body.data.slots.map((entry) => entry.time),
    ["18:00"],
  );
  assert.deepEqual(
    calls(log)
      .slice(-3)
      .map((call) => [call.path, Object.fromEntries(call.query).RTM]),
    [
      [CALENDAR, ""],
      [PAGE(SHOP.open), undefined],
      [STOCK, "1800"],
    ],
  );
  const byUrl = await run(
    [
      "availability",
      "search",
      "--url",
      SHOP_URL(SHOP.open),
      "--course",
      "d04",
      "--date",
      "2026-12-20",
      "--party",
      "2",
      "--after",
      "18:00",
      "--before",
      "19:00",
    ],
    { mock, log },
  );
  assert.equal(byUrl.code, 0, byUrl.stdout);
  assert.equal(byUrl.body.data.provider, "hotpepper");
  assert.deepEqual(byUrl.body.data.slots, [slot("18:00")]);
  assert.deepEqual(
    calls(log)
      .slice(-3)
      .map((call) => call.path),
    [CALENDAR, PAGE(SHOP.open), STOCK],
  );

  const four = await run(
    availability(SHOP.open).map((arg) => (arg === "2" ? "4" : arg)),
    { mock, log },
  );
  assert.equal(four.body.data.party, 4);
  assert.ok(
    calls(log)
      .slice(-5)
      .every((call) => call.path === PAGE(SHOP.open) || Object.fromEntries(call.query).RPN === "4"),
  );
  expectAnonymousReads(log);
});

read("a date with no seat at any arrival time is an empty success", async (t) => {
  const log = mockLog(t);
  const result = await run(availability(SHOP.empty), { mock, log });
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual([result.body.data.coverage, result.body.data.slots], ["filtered", []]);
  // Every arrival time was asked: the empty answer is Hot Pepper's own no-seats marker each time.
  assert.deepEqual(
    calls(log)
      .filter((call) => call.path === STOCK)
      .map((call) => Object.fromEntries(call.query).RTM),
    ["1730", "1800", "1900"],
  );
});

read("a day off or a phone-only day is disabled, without a per-time request", async (t) => {
  const log = mockLog(t);
  for (const date of ["2026-12-10", "2026-12-11"]) {
    const result = await run(
      availability(SHOP.open, []).map((arg) => (arg === "2026-12-20" ? date : arg)),
      { mock, log },
    );
    expectFailure(result, 5, "AVAILABILITY_DISABLED", "availability is disabled for this venue");
    // Each CLI process has a fresh request log: one calendar, no shop page or seat request.
    assert.deepEqual(
      calls(log).map((call) => call.path),
      [CALENDAR],
    );
  }

  // Every other mark the calendar carries (◎, □, ×) is checked like any other day.
  for (const date of ["2026-12-19", "2026-12-21", "2027-01-19"]) {
    const checked = mockLog(t);
    const result = await run(
      availability(SHOP.open, []).map((arg) => (arg === "2026-12-20" ? date : arg)),
      { mock, log: checked },
    );
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(
      result.body.data.slots.map((entry) => [entry.date, entry.time]),
      ["18:00", "19:00"].map((time) => [date, time]),
    );
    assert.ok(calls(checked).filter((call) => call.path === STOCK).length === 3);
  }
});

read("a day the calendar does not mark is incomplete when it found no seat, and partial with real seats otherwise", async (t) => {
  // 2026-12-22 is unmarked inside a titled month; 2027-02-20 is in a month the calendar does not title.
  for (const date of ["2026-12-22", "2027-02-20"]) {
    const log = mockLog(t);
    const on = (shop) => availability(shop).map((arg) => (arg === "2026-12-20" ? date : arg));
    const empty = await run(on(SHOP.empty), { mock, log });
    expectFailure(empty, 5, "AVAILABILITY_INCOMPLETE", "provider returned incomplete availability");
    // Every arrival time was still asked: the calendar only did not vouch for the day.
    assert.equal(calls(log).filter((call) => call.path === STOCK).length, 3, date);

    // Seats at 18:00 and 19:00 are real, and the answer says it is partial.
    const seated = await run(on(SHOP.open), { mock, log });
    assert.equal(seated.code, 0, seated.stdout);
    assert.deepEqual(
      seated.body.data.slots.map((entry) => entry.time),
      ["18:00", "19:00"],
      date,
    );
    assert.equal(seated.body.data.coverage, "partial", date);
  }
});

read("a malformed calendar or seat answer is never an empty day", async (t) => {
  const log = mockLog(t);
  const calendar = await run(availability(SHOP["malformed-calendar"]), { mock, log });
  invalidResponse(calendar);
  assert.deepEqual(
    calls(log).map((call) => call.path),
    [CALENDAR],
  );

  const seats = await run(availability(SHOP["malformed-seats"]), { mock, log });
  invalidResponse(seats);
  assert.equal(calls(log).at(-1).path, STOCK);
  assert.ok(!("data" in seats.body));

  const times = await run(availability(SHOP["bad-time"]), { mock, log });
  invalidResponse(times);
  assert.deepEqual(
    calls(log).map((call) => call.path),
    [CALENDAR, PAGE(SHOP["bad-time"])],
  );

  // A valid 19:00 does not hide the malformed 180 beside it.
  const mixed = await run(availability(SHOP["mixed-bad-time"]), { mock, log });
  invalidResponse(mixed);
  assert.deepEqual(
    calls(log).map((call) => call.path),
    [CALENDAR, PAGE(SHOP["mixed-bad-time"])],
  );

  const link = await run(availability(SHOP["malformed-link"]), { mock, log });
  invalidResponse(link);
  assert.equal(calls(log).at(-1).path, STOCK);
});

read("a failed, rate-limited or unreachable request is a failed request, and stops the read", async (t) => {
  const log = mockLog(t);
  for (const [shop, paths] of [
    [SHOP["calendar-error"], [CALENDAR]],
    [SHOP["calendar-rate-limited"], [CALENDAR]],
    [SHOP["calendar-missing"], [CALENDAR]],
    [SHOP["calendar-network"], [CALENDAR]],
    [SHOP["seats-error"], [CALENDAR, PAGE(SHOP["seats-error"]), STOCK, STOCK, STOCK]],
    [SHOP["seats-rate-limited"], [CALENDAR, PAGE(SHOP["seats-rate-limited"]), STOCK]],
    [SHOP["seats-network"], [CALENDAR, PAGE(SHOP["seats-network"]), STOCK]],
  ]) {
    const result = await run(availability(shop), { mock, log });
    failedRequest(result);
    assert.deepEqual(
      calls(log).map((call) => call.path),
      paths,
      shop,
    );
  }
  // The read stops at the failed time: 18:00 was read, 19:00 failed, and nothing was asked after it.
  const partial = await run(availability(SHOP["seats-error"]), { mock, log });
  assert.equal(partial.code, 5);
  assert.deepEqual(
    calls(log)
      .filter((call) => call.path === STOCK)
      .map((call) => Object.fromEntries(call.query).RTM),
    ["1730", "1800", "1900"],
  );
});

read("a seat card whose link is not the captured initial reserve page is returned without a link", async (t) => {
  const log = mockLog(t);
  for (const shop of [SHOP["foreign-link"], SHOP["token-link"], SHOP["credential-link"], SHOP["action-link"], SHOP["path-token-link"]]) {
    const result = await run(availability(shop), { mock, log });
    assert.equal(result.code, 0, result.stdout);
    const seats = result.body.data.slots.flatMap((entry) => entry.seats);
    assert.deepEqual(
      seats.map((seat) => seat.seat),
      ["カウンター", "カウンター"],
    );
    assert.ok(seats.every((seat) => seat.url === null));
    assert.doesNotMatch(result.stdout, /private-|\[object Object\]/);
  }
  // No emitted link is followed: only the anonymous availability reads occurred.
  expectAnonymousReads(log);
});

read("every request is anonymous and spaced 1.5 s apart", async (t) => {
  const log = mockLog(t);
  const result = await run(availability(SHOP.open, ["--before", "19:00"]), { mock, log });
  assert.equal(result.code, 0, result.stdout);
  const paths = [CALENDAR, PAGE(SHOP.open), STOCK, STOCK];
  assert.deepEqual(
    calls(log).map((call) => call.path),
    paths,
  );
  assert.deepEqual(
    calls(log).map((call) => call.at),
    paths.map((_, index) => NOW + 1500 * index),
  );
  assert.deepEqual(
    calls(log).map((call) => call.redirect),
    ["follow", "follow", "follow", "follow"],
  );
  expectAnonymousReads(log);
});

read("no read touches a session, the state or the config beside it", async (t) => {
  const log = mockLog(t);
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || import.meta.dirname, "seatgoblin-hotpepper-ops-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = {
    "state.json": JSON.stringify({ announced: [`hotpepper:${SHOP.open}|2026-12-20|64800|2`] }),
    "config.json": JSON.stringify({ shops: [{ provider: "hotpepper", shop: SHOP.open, course: "d04" }] }),
    "hotpepper.session.json": JSON.stringify({ cookies: { SID: "private-session-canary" }, savedAt: "2026-12-01T00:00:00.000Z" }),
  };
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  const snapshot = () =>
    Object.fromEntries(
      fs
        .readdirSync(dir)
        .sort()
        .map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]),
    );

  const outputs = [];
  for (const args of [
    get("--id", SHOP.open),
    get("--url", SHOP_URL(SHOP.open)),
    availability(SHOP.open),
    availability(SHOP.empty),
    availability(SHOP["malformed-seats"]),
  ]) {
    const result = await run(args, { mock, log, cwd: dir });
    assert.notEqual(result.code, 1, result.stdout);
    outputs.push(result.stdout);
  }
  const log_ = expectAnonymousReads(log);
  assert.ok(log_.every((call) => call.host === "www.hotpepper.jp" && !call.headers.includes("cookie")));
  assert.deepEqual(snapshot(), files);
  // No session cookie, shop-page markup, or state key reaches the output.
  assert.doesNotMatch(
    outputs.join(""),
    /private-session-canary|private shop name canary|private address canary|private course canary|announced/,
  );
});
