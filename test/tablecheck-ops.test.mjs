import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { run, expectError, mockLog, calls } from "./helpers/cli.mjs";

const mock = "tablecheck";
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/tablecheck-${name}.json`, import.meta.url), "utf8"));
const page1 = fixture("search-page1");
const page2 = fixture("search-page2");
const venue = fixture("venue").shops[0];
const HUB = "/v2/hub/availability_calendar_v2";
const availability = (slug, extra = []) => ["availability", "search", "--provider", "tablecheck", "--slug", slug, "--date", "2026-12-20", "--party", "2", ...extra];
const params = (call) => Object.fromEntries(call.query);
// The filters of a search request, compared without their order, spelling or cursor.
const sameFilters = (query) => {
  const p = new URLSearchParams(query.filter(([key]) => key !== "search_after"));
  return [p.getAll("cuisines[]").sort(), ["geo_latitude", "geo_longitude", "geo_distance"].map((key) => Number(p.get(key)))];
};
const search = (...args) => ["venues", "search", "--provider", "tablecheck", ...args];
// A cursor built as the CLI builds one: a search with these normalized filters, at TableCheck's own page cursor.
// Its checksum is recomputed here, so what refuses these cursors is their filters or shape, not damage.
const forged = (payload) => {
  const segment = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `1.${segment}.${createHash("sha256").update(segment).digest("base64url")}`;
};
const issued = (cuisines = [], geo = null) => (after) => forged({ filters: { cuisines, geo }, value: after });
const unfiltered = issued()("last");
const point = { lat: "35.681236", lon: "139.767125", radius: "3000" };
const at = ({ lat, lon, radius } = point) => ["--lat", lat, "--lon", lon, "--radius", radius];
const TABLECHECK_LIMITATIONS = [
  "Only one page of up to 100 TableCheck venues is returned per call; continue with --cursor, which is opaque and valid only for the same filters.",
  "Search covers TableCheck's public catalogue only, so absence from search does not prove a venue does not exist. venues get resolves a venue by slug, also one outside the catalogue, which it reports with inCatalogue false.",
  "The only filters are --cuisine (TableCheck cuisine keys such as sushi, which cannot be listed; a key is sent as given and an unknown key is not checked) and --lat, --lon and --radius (metres) together. There is no area, name or budget filter.",
];

// Every request a TableCheck read made: anonymous, and only the catalogue,
// timetable, shop metadata and hub calendar.
function expectAnonymousReads(log) {
  const log_ = calls(log);
  for (const call of log_) {
    assert.equal(call.method, call.path === HUB ? "POST" : "GET", call.path);
    assert.match(call.host, /^(production|www)\.tablecheck\.com$/);
    assert.doesNotMatch(call.path, /reserve|menu_items|payment|expire|login|session|review/i);
    for (const header of call.headers) {
      assert.ok(["user-agent", "accept", "x-requested-with", "referer", "content-type"].includes(header), `${call.path}: ${header}`);
    }
    if (call.path !== HUB) assert.equal(call.body, null, call.path);
  }
  return log_;
}

// A failed read has a fixed message and never repeats an upstream detail.
function expectFailure(result, exit, code, message) {
  expectError(result, exit, code);
  assert.equal(result.body.error.message, message);
  assert.deepEqual(Object.keys(result.body.error), ["code", "message"]);
  assert.doesNotMatch(result.stdout, /private|canary|\[object Object\]/);
}
const invalidArgument = (result) => expectFailure(result, 2, "INVALID_ARGUMENT", result.body.error.message);
const invalidResponse = (result) => expectFailure(result, 5, "PROVIDER_RESPONSE_INVALID", "provider returned an invalid response");
const failedRequest = (result) => expectFailure(result, 5, "PROVIDER_REQUEST_FAILED", "provider request failed");

test("providers list reports the TableCheck reads, their options and their limits", async () => {
  const result = await run(["providers", "list"]);
  assert.equal(result.code, 0);
  const tablecheck = Object.fromEntries(result.body.data.providers.map((item) => [item.provider, item.capabilities])).tablecheck;
  assert.deepEqual(tablecheck["venues.search"].options, ["cuisine", "lat", "lon", "radius", "cursor"]);
  assert.deepEqual(tablecheck["venues.search"].limitations, TABLECHECK_LIMITATIONS);
  assert.deepEqual(tablecheck["venues.get"].options, ["slug", "url"]);
  assert.deepEqual(tablecheck["venues.get"].limitations, [tablecheck["venues.search"].limitations[1]]);
  assert.deepEqual(tablecheck["availability.search"].options, ["slug", "url", "date", "party", "after", "before"]);
});

test("search returns one bounded page with its limits, and its opaque cursor reaches a different page", async (t) => {
  const log = mockLog(t);
  const first = await run(search(), { mock, log });
  assert.equal(first.code, 0, first.stdout);
  const data = first.body.data;
  assert.equal(data.provider, "tablecheck");
  assert.deepEqual(data.venues.map((item) => item.slug), ["ilviaggio", "something-tokyo"]);
  assert.equal(data.count, 2);
  assert.equal(data.limit, 100);
  assert.equal(data.totalCount, 1388);
  assert.equal(data.hasMore, true);
  // The cursor is the CLI's own; TableCheck's is inside it and is never printed.
  assert.match(data.nextCursor, /^1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.ok(!first.stdout.includes(page1.meta.search_after));
  assert.deepEqual(data.limitations, TABLECHECK_LIMITATIONS);
  assert.deepEqual(data.venues[0], {
    id: "647ea7571d18a9019778a695",
    slug: "ilviaggio",
    name: "OSTERIA IL VIAGGIO（Yaesu）",
    names: { ja: "OSTERIA IL VIAGGIO（八重洲）", en: "OSTERIA IL VIAGGIO（Yaesu）" },
    url: "https://www.tablecheck.com/en/shops/ilviaggio/reserve",
    timezone: "Asia/Tokyo",
    cuisines: ["italian"],
    tags: ["groups", "kids", "quiet", "smokefree"],
    latitude: 35.681277,
    longitude: 139.7671167,
    budget: { currency: "JPY", dinner: { min: 5000, average: 7500, max: 10000 }, lunch: { min: 2000, average: 2500, max: 3000 } },
    bookingPageMode: "v1",
    distance: 4.620088802462574,
  });
  // A v2 storefront reserves on its landing page.
  assert.equal(data.venues[1].url, "https://www.tablecheck.com/en/something-tokyo/reserve/landing");
  expectAnonymousReads(log);
  assert.deepEqual(calls(log), [
    {
      method: "GET",
      host: "production.tablecheck.com",
      path: "/v2/shop_search",
      query: [
        ["shop_universe_id", "57e0b91744aea12988000001"],
        ["service_mode", "dining"],
        ["venue_type", "tc"],
        ["per_page", "100"],
        ["include_ids", "true"],
      ],
      headers: ["user-agent", "accept"],
      body: null,
    },
  ]);

  const second = await run(search("--cursor", data.nextCursor), { mock, log });
  assert.equal(second.code, 0, second.stdout);
  assert.deepEqual(second.body.data.venues.map((item) => item.slug), page2.shops.map((item) => item.slug));
  assert.notDeepEqual(second.body.data.venues.map((item) => item.slug), data.venues.map((item) => item.slug));
  assert.deepEqual(calls(log).at(-1).query.at(-1), ["search_after", page1.meta.search_after]);
  assert.deepEqual(second.body.data.limitations, TABLECHECK_LIMITATIONS);

  const last = await run(search("--cursor", unfiltered), { mock, log });
  assert.equal(last.code, 0, last.stdout);
  assert.equal(last.body.data.hasMore, false);
  assert.equal(last.body.data.nextCursor, null);
  assert.deepEqual(last.body.data.limitations, TABLECHECK_LIMITATIONS);

  const empty = await run(search("--cuisine", "nothing"), { mock, log });
  assert.equal(empty.code, 0, empty.stdout);
  assert.deepEqual(empty.body.data, {
    provider: "tablecheck",
    venues: [],
    count: 0,
    limit: 100,
    totalCount: 0,
    hasMore: false,
    nextCursor: null,
    limitations: TABLECHECK_LIMITATIONS,
  });
});

test("a cursor continues a search that repeats its filters, in any order and spelling", async (t) => {
  const log = mockLog(t);
  const filters = ["--cuisine", "sushi", "--cuisine=italian", ...at()];
  const first = await run(search(...filters), { mock, log });
  assert.equal(first.code, 0, first.stdout);
  // Only the latest CLI process is logged, so the first request is kept for the comparison below.
  const sent = calls(log)[0].query;
  assert.deepEqual(sent.filter(([key]) => key === "cuisines[]"), [["cuisines[]", "sushi"], ["cuisines[]", "italian"]]);
  const { geo_latitude, geo_longitude } = params({ query: sent });
  assert.deepEqual([geo_latitude, geo_longitude], ["35.681236", "139.767125"]);

  const after = fixture("search-cuisine").meta.search_after;
  for (const same of [
    ["--radius", "3000", "--lon", "139.767125", "--cuisine", "italian", "--lat", "35.681236", "--cuisine", "sushi"],
    ["--cuisine", "italian", "--cuisine", "sushi", "--cuisine", "sushi", ...at({ lat: "35.6812360", lon: "139.767125", radius: "03000" })],
  ]) {
    const next = await run(search(...same, "--cursor", first.body.data.nextCursor), { mock, log });
    assert.equal(next.code, 0, next.stdout);
    // The same filters are sent, in the order and spelling this search gave them.
    assert.deepEqual(sameFilters(calls(log).at(-1).query), sameFilters(sent));
    assert.deepEqual(calls(log).at(-1).query.at(-1), ["search_after", after]);
  }

  // A location-only search, continued with its location written in another order.
  const nearby = await run(search(...at()), { mock, log });
  assert.equal(nearby.code, 0, nearby.stdout);
  const next = await run(search("--radius", "3000", "--lon", "139.767125", "--lat", "35.681236", "--cursor", nearby.body.data.nextCursor), { mock, log });
  assert.equal(next.code, 0, next.stdout);
  assert.deepEqual(next.body.data.venues.map((item) => item.slug), page2.shops.map((item) => item.slug));
  assert.deepEqual(calls(log).at(-1).query.at(-1), ["search_after", page1.meta.search_after]);
  expectAnonymousReads(log);
});

test("a cursor issued for other filters is refused before any request", async (t) => {
  const log = mockLog(t);
  const geo = { lat: "35.681236", lon: "139.767125", radius: "3000" };
  // Every cursor is a valid one, issued for filters other than the search repeats.
  const cursor = (cuisines = [], at = null) => issued(cuisines, at)("last");
  const cases = [
    // An added, removed or changed cuisine.
    search("--cuisine", "sushi", "--cursor", cursor()),
    search(...at(), "--cursor", cursor()),
    search("--cursor", cursor(["sushi"])),
    search("--cuisine", "italian", "--cursor", cursor(["sushi"])),
    search("--cuisine", "sushi", "--cuisine", "italian", "--cursor", cursor(["sushi"])),
    search("--cuisine", "sushi", "--cursor", cursor(["sushi", "italian"])),
    // An added, removed or moved location.
    search("--cursor", cursor([], geo)),
    search(...at({ ...geo, lat: "35.681237" }), "--cursor", cursor([], geo)),
    search(...at({ ...geo, lon: "139.767126" }), "--cursor", cursor([], geo)),
    search(...at({ ...geo, radius: "3001" }), "--cursor", cursor([], geo)),
    search("--cuisine", "sushi", ...at(), "--cursor", cursor([], geo)),
    search("--cuisine", "italian", ...at(), "--cursor", cursor(["sushi"], geo)),
  ];
  for (const args of cases) {
    const result = await run(args, { mock, log });
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stdout}`);
    expectFailure(result, 2, "INVALID_ARGUMENT", "--cursor was issued for different filters; continue with the filters of the search that returned it");
    assert.doesNotMatch(result.stdout, /search_after|cuisines/);
  }
  assert.deepEqual(calls(log), []);
});

test("a cursor that is not one the CLI issued is refused before any request", async (t) => {
  const log = mockLog(t);
  const [payload, sum] = unfiltered.split(".").slice(1);
  const cases = [
    ["last"],
    [page1.meta.search_after],
    [page2.meta.search_after],
    ["1.last"],
    ["1.."],
    ["1.a.b"],
    [`${unfiltered.slice(0, -1)}`],
    [`${unfiltered}x`],
    [`${unfiltered.slice(0, -4)}AAAA`],
    // An edited payload under the old checksum, and another version.
    [`1.${Buffer.from('{"filters":{"cuisines":[],"geo":null},"value":"nocursor"}').toString("base64url")}.${sum}`],
    [`2.${payload}.${sum}`],
    [`1${payload}${sum}`],
    [`1.${payload}.${sum}.extra`],
    ["has whitespace"],
    // A correct checksum over a payload that is not a cursor the CLI issues.
    forged({ filters: null, value: "last" }),
    forged({ filters: { cuisines: [], geo: null } }),
    forged({ filters: { cuisines: [], geo: null }, value: "" }),
    forged({ filters: { cuisines: [], geo: null }, value: 7 }),
    forged("not json"),
  ];
  for (const [cursor] of cases) {
    const result = await run(search("--cursor", cursor), { mock, log });
    assert.equal(result.code, 2, `${cursor}: ${result.stdout}`);
    expectFailure(result, 2, "INVALID_ARGUMENT", "--cursor must be the opaque cursor a previous search returned");
  }
  assert.deepEqual(calls(log), []);
});

test("search sends only its verified filters: cuisine keys, or a complete location", async (t) => {
  const log = mockLog(t);
  const cuisines = await run(search("--cuisine", "sushi", "--cuisine=italian"), { mock, log });
  assert.equal(cuisines.code, 0, cuisines.stdout);
  assert.deepEqual(calls(log)[0].query.filter(([key]) => key === "cuisines[]"), [["cuisines[]", "sushi"], ["cuisines[]", "italian"]]);
  assert.deepEqual(cuisines.body.data.venues.map((item) => item.slug), fixture("search-cuisine").shops.map((item) => item.slug));
  const geo = await run(search("--lat", "35.681236", "--lon", "139.767125", "--radius", "3000", "--cuisine", "sushi"), { mock, log });
  assert.equal(geo.code, 0, geo.stdout);
  const query = params(calls(log).at(-1));
  assert.equal(query.geo_latitude, "35.681236");
  assert.equal(query.geo_longitude, "139.767125");
  assert.equal(query.geo_distance, "3000");
  assert.equal(query["cuisines[]"], "sushi");
  expectAnonymousReads(log);
});

test("an unverified or malformed filter fails before any request", async (t) => {
  const log = mockLog(t);
  const cases = [
    [search("--lat", "35.68", "--lon", "139.77"), /--lat, --lon and --radius are required together/],
    [search("--radius", "1000"), /--lat, --lon and --radius are required together/],
    [search("--lat", "95", "--lon", "139.77", "--radius", "1000"), /--lat must be a latitude/],
    [search("--lat", "35.68", "--lon", "200", "--radius", "1000"), /--lon must be a longitude/],
    [search("--lat", "35.68", "--lon", "139.77", "--radius", "0"), /--radius must be a distance in metres/],
    [search("--lat", "35.68", "--lon", "139.77", "--radius", "1km"), /--radius must be a distance in metres/],
    [search("--cuisine", "Sushi"), /--cuisine must be a TableCheck cuisine key/],
    [search("--cursor", "has whitespace"), /--cursor must be the opaque cursor/],
    [search("--cursor", "a", "--cursor", "b"), /was provided more than once/],
    [availability("legacy-shop").map((arg) => (arg === "2026-12-20" ? "2026-02-30" : arg)), /--date must be a real date/],
    [availability("legacy-shop").map((arg) => (arg === "2" ? "21" : arg)), /--party must be an integer from 1 to 20/],
    [availability("legacy-shop", ["--after", "24:00"]), /--after must be HH:MM/],
    [availability("legacy-shop", ["--after", "20:00", "--before", "19:00"]), /--after must be earlier than --before/],
    [["venues", "get", "--provider", "tablecheck", "--slug", "not a slug"], /--slug must be a TableCheck shop slug/],
    [["venues", "get", "--provider", "tablecheck", "--url", "https://unknown.example/shops/demo"], /--url must be a TableCheck shop URL/],
  ];
  for (const [args, message] of cases) {
    const result = await run(args, { mock, log });
    invalidArgument(result);
    assert.match(result.body.error.message, message, args.join(" "));
    assert.equal(calls(log).length, 0, args.join(" "));
  }
  assert.deepEqual(calls(log), []);
});

test("options TableCheck does not take are refused before any request", async (t) => {
  const log = mockLog(t);
  for (const args of [
    search("--query", "afuri"),
    search("--area", "ginza"),
    search("--page", "2"),
    ["venues", "get", "--provider", "tablecheck", "--id", venue._id],
    ["availability", "search", "--provider", "tablecheck", "--id", venue._id, "--date", "2026-12-20", "--party", "2"],
  ]) {
    const result = await run(args, { mock, log });
    expectError(result, 3, "UNSUPPORTED_OPTION");
    assert.deepEqual(result.body.error.details, { provider: "tablecheck", option: args[4] });
  }
  for (const args of [search("--budget-min", "5000"), search("--name", "afuri"), ["venues", "get", "--provider", "tablecheck", "--url", "https://resy.com/venues/demo", "--slug", "y"]]) {
    invalidArgument(await run(args, { mock, log }));
  }
  assert.deepEqual(calls(log), []);
});

test("a malformed or failed search page is never an empty or truncated success", async (t) => {
  const log = mockLog(t);
  for (const cursor of ["nocursor", "oversized", "malformed-null-shop", "malformed-numeric-slug", "malformed-name-object", "malformed-budget", "malformed-cuisine-null", "malformed-no-meta", "malformed-count", "malformed-last-page"]) {
    const result = await run(search("--cursor", issued()(cursor)), { mock, log });
    invalidResponse(result);
    assert.deepEqual(calls(log).map((call) => call.query.at(-1)), [["search_after", cursor]]);
  }
});

test("venues get reads a venue by slug or shop URL, inside or outside the search catalogue", async (t) => {
  const log = mockLog(t);
  const result = await run(["venues", "get", "--provider", "tablecheck", "--slug", "sushi-tokyo81"], { mock, log });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.body.data.provider, "tablecheck");
  assert.deepEqual(result.body.data.venue, {
    id: "67e657634474874e35785280",
    slug: "sushi-tokyo81",
    name: "SUSHI TOKYO 81",
    names: { ja: "SUSHI TOKYO 81", en: "SUSHI TOKYO 81" },
    url: "https://www.tablecheck.com/en/sushi-tokyo81/reserve/landing",
    timezone: "Asia/Tokyo",
    cuisines: ["sushi", "japanese"],
    tags: ["business", "events", "groups", "private", "quiet"],
    latitude: 35.62608609999999,
    longitude: 139.7265211,
    budget: { currency: "JPY", dinner: { min: 15000, average: 17500, max: 20000 }, lunch: { min: 7000, average: 8500, max: 10000 } },
    bookingPageMode: "v2",
    inCatalogue: true,
    country: "JP",
    address: { country: "JP", region: "東京都", locality: "品川区", street: "東五反田1-20-9", street2: "1階", postalCode: "141-0022" },
    altAddress: { country: "JP", region: "Tokyo", locality: "Shinagawa", street: "1-20-9 Higashigotanda", street2: "1F", postalCode: "141-0022" },
    phone: "+81364503087",
    websiteUrl: "https://www.sushi-tokyo81.com/",
    description: "A hideaway restaurant with counter seats and fully private table seats.",
    stations: [{ name: "五反田", distance: 284.9821667042352 }],
    serviceCategories: [
      { id: "67eb4c81fc3dd992c5ec88ed", names: { ja: "カウンター席", en: "Counter seats", ko: "카운터석", "zh-CN": "吧台席", "zh-TW": "吧台席" } },
      { id: "67eb4c9a5bd086eb43a44df0", names: { en: "Table Seating", ja: "半個室席", ko: "테이블 좌석", "zh-CN": "餐桌座位", "zh-TW": "餐桌座位" } },
    ],
  });

  // Absent from search, because it is outside the public catalogue, but resolvable by slug.
  const excluded = await run(["venues", "get", "--provider", "tablecheck", "--slug", "artyzen-singapore-the-roof-garden"], { mock, log });
  assert.equal(excluded.code, 0, excluded.stdout);
  assert.equal(excluded.body.data.venue.inCatalogue, false);
  assert.equal(excluded.body.data.venue.timezone, "Asia/Singapore");
  assert.deepEqual(excluded.body.data.venue.budget.lunch, { min: null, average: null, max: null });
  assert.equal(excluded.body.data.venue.altAddress, null);

  const japanese = await run(["venues", "get", "--url", "https://www.tablecheck.com/ja/shops/sushi-tokyo81/reserve"], { mock, log });
  assert.equal(japanese.code, 0, japanese.stdout);
  assert.equal(japanese.body.data.provider, "tablecheck");
  assert.equal(japanese.body.data.venue.url, "https://www.tablecheck.com/ja/sushi-tokyo81/reserve/landing");
  assert.deepEqual(calls(log).at(-1), {
    method: "GET",
    host: "production.tablecheck.com",
    path: "/v2/shops/sushi-tokyo81",
    query: [["locale", "ja"]],
    headers: ["user-agent", "accept"],
    body: null,
  });

  const conflict = await run(["venues", "get", "--provider", "resy", "--url", "https://www.tablecheck.com/en/shops/sushi-tokyo81/reserve"], { mock, log });
  invalidArgument(conflict);
  expectAnonymousReads(log);
});

test("an unknown venue is not found; a malformed, blocked or failed detail is an error", async (t) => {
  const log = mockLog(t);
  const missing = await run(["venues", "get", "--provider", "tablecheck", "--slug", "unknown"], { mock, log });
  expectFailure(missing, 4, "NOT_FOUND", "venue not found");

  for (const slug of ["malformed-no-shops", "malformed-null-shop", "malformed-other-venue", "malformed-twice", "malformed-station", "malformed-universe", "non-json"]) {
    const result = await run(["venues", "get", "--provider", "tablecheck", "--slug", slug], { mock, log });
    invalidResponse(await run(["venues", "get", "--provider", "tablecheck", "--slug", slug], { mock, log }));
  }
  for (const slug of ["http-error", "rate-limited", "blocked", "network"]) {
    failedRequest(await run(["venues", "get", "--provider", "tablecheck", "--slug", slug], { mock, log }));
  }
});

test("legacy availability lists the date's bookable slots with their service and reserve page", async (t) => {
  const log = mockLog(t);
  const result = await run(availability("legacy-shop"), { mock, log });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.body.data.source, "timetable");
  assert.equal(result.body.data.coverage, "full");
  assert.deepEqual(result.body.data.slots.map((slot) => [slot.time, slot.epoch, slot.meal]), [
    ["11:00", 1797732000, "lunch"],
    ["17:00", 1797753600, "dinner"],
    ["18:30", 1797759000, "dinner"],
    ["20:00", 1797764400, "dinner"],
  ]);
  assert.deepEqual(result.body.data.slots[0], {
    date: "2026-12-20",
    time: "11:00",
    timezone: "Asia/Tokyo",
    epoch: 1797732000,
    course: null,
    mode: "instant",
    price: null,
    cancellationFee: null,
    meal: "lunch",
    url: "https://www.tablecheck.com/en/shops/legacy-shop/reserve",
  });
  assert.deepEqual(calls(log), [
    {
      method: "GET",
      host: "www.tablecheck.com",
      path: "/en/shops/legacy-shop/available/timetable",
      query: [["reservation[start_date]", "2026-12-20"], ["reservation[num_people_adult]", "2"]],
      headers: ["user-agent", "accept", "x-requested-with", "referer"],
      body: null,
    },
    {
      method: "GET",
      host: "production.tablecheck.com",
      path: "/v2/shops/legacy-shop",
      query: [["locale", "en"]],
      headers: ["user-agent", "accept"],
      body: null,
    },
  ]);

  const window = await run(availability("legacy-shop", ["--after", "18:00", "--before", "20:00"]), { mock, log });
  assert.deepEqual(window.body.data.slots.map((slot) => slot.time), ["18:30"]);
  const closed = await run(availability("legacy-shop").map((arg) => (arg === "2026-12-20" ? "2026-12-21" : arg)), { mock, log });
  assert.equal(closed.code, 0, closed.stdout);
  assert.deepEqual(closed.body.data.slots, []);
});

test("legacy availability resolves a New York venue timezone after its timetable", async (t) => {
  const log = mockLog(t);
  const result = await run(availability("legacy-new-york"), { mock, log });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.body.data.source, "timetable");
  assert.deepEqual(result.body.data.slots, [{
    date: "2026-12-20",
    time: "19:00",
    timezone: "America/New_York",
    epoch: Date.parse("2026-12-20T19:00:00-05:00") / 1000,
    course: null,
    mode: "instant",
    price: null,
    cancellationFee: null,
    meal: "dinner",
    url: "https://www.tablecheck.com/en/shops/legacy-new-york/reserve",
  }]);
  const sent = expectAnonymousReads(log);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((call) => call.path), ["/en/shops/legacy-new-york/available/timetable", "/v2/shops/legacy-new-york"]);
  assert.deepEqual(sent[1].query, [["locale", "en"]]);
});

test("availability that is disabled, absent from the timetable, unreadable or unreachable is never empty", async (t) => {
  const log = mockLog(t);
  const cases = [
    [availability("legacy-shop").map((arg) => (arg === "2" ? "8" : arg)), "AVAILABILITY_DISABLED", "availability is disabled for this venue"],
    [availability("legacy-shop").map((arg) => (arg === "2026-12-20" ? "2026-12-22" : arg)), "AVAILABILITY_INCOMPLETE", "provider returned incomplete availability"],
    [availability("legacy-broken"), "PROVIDER_RESPONSE_INVALID", "provider returned an invalid response"],
    [availability("legacy-clock-mismatch"), "PROVIDER_RESPONSE_INVALID", "provider returned an invalid response"],
    [availability("legacy-date-mismatch"), "PROVIDER_RESPONSE_INVALID", "provider returned an invalid response"],
    [availability("legacy-zero-epoch"), "PROVIDER_RESPONSE_INVALID", "provider returned an invalid response"],
    [availability("legacy-missing-timezone"), "PROVIDER_RESPONSE_INVALID", "provider returned an invalid response"],
    [availability("legacy-invalid-timezone"), "PROVIDER_RESPONSE_INVALID", "provider returned an invalid response"],
    [availability("legacy-no-payload"), "PROVIDER_REQUEST_FAILED", "provider request failed"],
  ];
  for (const [args, exit, message] of cases) {
    const result = await run(args, { mock, log });
    assert.equal(result.code, 5, `${args.join(" ")}: ${result.stdout}`);
    expectFailure(result, 5, exit, message);
  }
});

test("a v2 hub shop reports partial coverage with its validated timezone", async (t) => {
  const log = mockLog(t);
  const result = await run(availability("fixture-hub", ["--after", "09:00", "--before", "10:00"]), { mock, log });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.body.data.source, "hub");
  assert.equal(result.body.data.coverage, "partial");
  assert.deepEqual(result.body.data.slots, [
    {
      date: "2026-12-20",
      time: "09:30",
      timezone: "Asia/Tokyo",
      epoch: 1797726600,
      course: null,
      mode: "instant",
      price: null,
      cancellationFee: null,
      meal: null,
      url: "https://www.tablecheck.com/en/fixture-hub/reserve/landing",
    },
  ]);
  const sent = calls(log);
  // The legacy timetable is read first; its disabled answer is what leads to the hub.
  assert.deepEqual(sent.map((call) => call.path), ["/en/shops/fixture-hub/available/timetable", "/v2/shops/fixture-hub", HUB]);
  assert.deepEqual(sent[1].query, [["locale", "en"]]);
  // The first anchor is two hours after the window opens, at 09:00 in Tokyo.
  assert.deepEqual(JSON.parse(sent[2].body), { shop_id: "000000000000000000000001", locale: "en", start_at: "2026-12-20T02:00:00.000Z", num_people: 2 });

  // The hub does not establish exhaustive coverage, so a day without a positive slot is incomplete.
  const none = await run(availability("fixture-hub").map((arg) => (arg === "2" ? "8" : arg)), { mock, log });
  expectFailure(none, 5, "AVAILABILITY_INCOMPLETE", "provider returned incomplete availability");
  const both = await run(availability("both-shop"), { mock, log });
  expectError(both, 3, "UNSUPPORTED_CAPABILITY");
  const absent = await run(availability("absent-shop"), { mock, log });
  expectFailure(absent, 4, "NOT_FOUND", "venue not found");
  expectAnonymousReads(log);
});
