import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { encodeCursor } from "../src/operations-contract.mjs";
import { calls, expectError, guardCliSuite, mockLog, run } from "./helpers/cli.mjs";

// Every read is the real CLI as a subprocess on the fixture transport, whose
// clock starts here and advances by every wait, so the 1.5 s spacing is read off the request log.
process.env.SEATGOBLIN_TEST_NOW = "1797000000000";
// Before any command starts: the preload holds through every way this suite
// starts one, or no command here runs.
await guardCliSuite();

const NOW = Number(process.env.SEATGOBLIN_TEST_NOW);
const mock = "tabelog";
const AREA = "tokyo/A1301/A130101";
const RESTAURANT = (id) => `https://tabelog.com/en/${AREA}/${id}/`;
const SUSHI_IKOU = RESTAURANT(13300481);
// The synthetic shops of the transport, by their restaurant id.
const SHOP = {
  open: 13000101,
  beyond: 13000102,
  soldout: 13000103,
  "partial-slots": 13000104,
  "partial-empty": 13000105,
  "malformed-calendar": 13000106,
  "malformed-vacancy": 13000107,
  "other-party": 13000108,
  "vacancy-blocked": 13000109,
  "vacancy-rate-limited": 13000110,
  "vacancy-network": 13000111,
  blocked: 13000112,
  "calendar-rate-limited": 13000113,
};
const search = (...args) => ["venues", "search", "--provider", "tabelog", ...args];
const listing = (...args) => search("--area", AREA, ...args);
const get = (...args) => ["venues", "get", "--provider", "tabelog", ...args];
const availability = (shop, extra = []) => [
  "availability",
  "search",
  "--url",
  RESTAURANT(shop),
  "--date",
  "2026-12-20",
  "--party",
  "2",
  ...extra,
];
const CURSORS = {
  keyword: { area: AREA.split("/"), cuisine: null, query: "sushi" },
  area: { area: AREA.split("/"), cuisine: null, query: null },
  cuisine: { area: AREA.split("/"), cuisine: "sushi", query: null },
};
// A cursor built as the CLI builds one, for filters and at a next-page link.
const issued = (filters, value) => encodeCursor(filters, value);
const LIMITATIONS = [
  "One call returns Tabelog's keyword suggestions for --query, with at most 20 restaurants, areas and cuisines each, or one page of at most 20 restaurants for --area. Continue a listing with --cursor, which is opaque and valid only for the same filters.",
  "Search absence does not prove a restaurant does not exist: suggestions are a short unpaginated list and a listing covers one area. venues get resolves any restaurant page URL.",
  "A listing needs --area with the area a suggestion returned, such as tokyo/A1301/A130101, narrowed by --cuisine or by --query, one at a time. A prefecture-wide listing was not verified, and a listing page without restaurant cards is an error, because Tabelog's zero-result page was not captured.",
];

// Every request a Tabelog read made: an anonymous GET to Tabelog, on the
// suggestion, listing, restaurant, calendar and vacancy paths only.
function expectAnonymousReads(log) {
  const log_ = calls(log);
  for (const call of log_) {
    assert.equal(call.method, "GET", call.path);
    assert.equal(call.host, "tabelog.com", call.path);
    assert.match(
      call.path,
      /^\/(?:en\/)?(?:[a-z]+\/A\d{4}\/A\d{6}\/(?:rstLst\/(?:[^/]+\/)?(?:\d+\/)?|\d{4,9}\/)|suggest\/keyword_suggest|booking\/calendar\/(?:initial_vacancy|find_vacancy))$/,
      call.path,
    );
    assert.equal(call.body, null, call.path);
    assert.ok(
      call.headers.every((header) => ["user-agent", "accept", "accept-language", "referer", "x-requested-with"].includes(header)),
      `${call.path}: ${call.headers}`,
    );
  }
  return log_;
}

// A failed read has a fixed message and never repeats an upstream detail.
function expectFailure(result, exit, code, message) {
  expectError(result, exit, code);
  assert.equal(result.body.error.message, message);
  assert.doesNotMatch(result.stdout, /private|canary|\[object Object\]/);
}
const invalidArgument = (result, message) => expectFailure(result, 2, "INVALID_ARGUMENT", message);
const invalidResponse = (result) => expectFailure(result, 5, "PROVIDER_RESPONSE_INVALID", "provider returned an invalid response");
const failedRequest = (result) => expectFailure(result, 5, "PROVIDER_REQUEST_FAILED", "provider request failed");
const incomplete = (result) => expectFailure(result, 5, "AVAILABILITY_INCOMPLETE", "provider returned incomplete availability");

test("providers list reports the Tabelog reads, their options and their limits", async () => {
  const result = await run(["providers", "list"]);
  assert.equal(result.code, 0);
  const tabelog = Object.fromEntries(result.body.data.providers.map((item) => [item.provider, item.capabilities])).tabelog;
  assert.deepEqual(tabelog["venues.search"], {
    supported: true,
    options: ["query", "area", "cuisine", "cursor"],
    limitations: LIMITATIONS,
  });
  assert.deepEqual(tabelog["venues.get"], { supported: true, options: ["url"], limitations: [LIMITATIONS[1]] });
  assert.match(tabelog["availability.search"].limitations[0], /without a saved session/);
  assert.match(tabelog["availability.search"].limitations[0], /throttled by IP/);
});

test("a keyword search returns Tabelog's suggestions: restaurants with their id and area, and the areas and cuisines to list", async (t) => {
  const log = mockLog(t);
  const sushi = await run(search("--query", "sushi"), { mock, log });
  assert.equal(sushi.code, 0, sushi.stdout);
  assert.deepEqual(sushi.body.data, {
    provider: "tabelog",
    source: "suggest",
    venues: [
      {
        id: "28072518",
        name: "Sushi Sai",
        url: "https://tabelog.com/en/hyogo/A2801/A280103/28072518/",
        area: "hyogo/A2801/A280103",
        station: "Oji Koen Sta.",
        cuisines: ["Sushi"],
      },
      {
        id: "24000363",
        name: "Sushi Dojo kuwana ten",
        url: "https://tabelog.com/en/mie/A2402/A240203/24000363/",
        area: "mie/A2402/A240203",
        station: "Kuwana City",
        cuisines: ["Kaiten sushi (Conveyor belt sushi)"],
      },
      {
        id: "27018336",
        name: "Hiro Sushi",
        url: "https://tabelog.com/en/osaka/A2701/A270101/27018336/",
        area: "osaka/A2701/A270101",
        station: "Osaka Sta.",
        cuisines: ["Sushi"],
      },
      {
        id: "22014142",
        name: "Sushi KOH Iori",
        url: "https://tabelog.com/en/shizuoka/A2202/A220201/22014142/",
        area: "shizuoka/A2202/A220201",
        station: "Chuo Ward, Hamamatsu City",
        cuisines: ["Japanese Cuisine"],
      },
      { id: "13300481", name: "Sushi Ikkou", url: SUSHI_IKOU, area: AREA, station: "Higashi Ginza Sta.", cuisines: ["Sushi"] },
      {
        id: "27095402",
        name: "Sushi Sanshin",
        url: "https://tabelog.com/en/osaka/A2701/A270204/27095402/",
        area: "osaka/A2701/A270204",
        station: "Tanimachi 6 Chome Sta.",
        cuisines: ["Sushi"],
      },
      { id: "13188186", name: "Sushi Arai", url: RESTAURANT(13188186), area: AREA, station: "Higashi Ginza Sta.", cuisines: ["Sushi"] },
      {
        id: "13015251",
        name: "Sushi Saitou",
        url: "https://tabelog.com/en/tokyo/A1308/A130802/13015251/",
        area: "tokyo/A1308/A130802",
        station: "Roppongi Itchome Sta.",
        cuisines: ["Sushi"],
      },
      {
        id: "19012518",
        name: "TSUSHIMI",
        url: "https://tabelog.com/en/yamanashi/A1902/A190202/19012518/",
        area: "yamanashi/A1902/A190202",
        station: "Nirasaki City",
        cuisines: ["French"],
      },
      {
        id: "40034544",
        name: "Sushi Sakai",
        url: "https://tabelog.com/en/fukuoka/A4001/A400103/40034544/",
        area: "fukuoka/A4001/A400103",
        station: "Nakasu Kawabata Sta.",
        cuisines: ["Sushi"],
      },
    ],
    count: 10,
    limit: 20,
    areas: [],
    cuisines: [{ name: "Sushi", cuisine: "sushi" }],
    limitations: LIMITATIONS,
  });
  assert.deepEqual(calls(log), [
    {
      at: NOW,
      method: "GET",
      host: "tabelog.com",
      path: "/en/suggest/keyword_suggest",
      query: [["keyword", "sushi"]],
      headers: ["user-agent", "accept", "accept-language", "referer", "x-requested-with"],
      body: null,
      redirect: "error",
    },
  ]);

  // A station names the area its listing covers; a prefecture has none here.
  const tokyo = await run(search("--query", "tokyo"), { mock, log });
  assert.equal(tokyo.code, 0, tokyo.stdout);
  assert.equal(tokyo.body.data.source, "suggest");
  assert.deepEqual(tokyo.body.data.areas, [
    { name: "Tokyo", prefecture: "tokyo", area: null },
    { name: "Tokyo Sta.（Tokyo）", prefecture: "tokyo", area: "tokyo/A1302/A130201" },
    { name: "Tokyo Disneyland Station Sta.（Chiba）", prefecture: "chiba", area: "chiba/A1202/A120203" },
    { name: "Tokyo Disneysea Station Sta.（Chiba）", prefecture: "chiba", area: "chiba/A1202/A120203" },
  ]);
  assert.equal(tokyo.body.data.venues.length, 10);
  assert.equal(tokyo.body.data.venues[0].area, "tokyo/A1302/A130201");
  assert.deepEqual(tokyo.body.data.cuisines, []);

  // Suggestions that find nothing are an empty success.
  const empty = await run(search("--query", "empty"), { mock, log });
  assert.equal(empty.code, 0, empty.stdout);
  assert.deepEqual(empty.body.data, {
    provider: "tabelog",
    source: "suggest",
    venues: [],
    count: 0,
    limit: 20,
    areas: [],
    cuisines: [],
    limitations: LIMITATIONS,
  });
  expectAnonymousReads(log);
});

test("a listing returns one bounded page, and its opaque cursor reaches another page until the last one", async (t) => {
  const log = mockLog(t);
  const ids = [13300481, 13188186, 13024076].map(String);
  const first = await run(listing("--query", "sushi"), { mock, log });
  assert.equal(first.code, 0, first.stdout);
  const data = first.body.data;
  assert.equal(data.provider, "tabelog");
  assert.equal(data.source, "listing");
  assert.deepEqual(
    data.venues.slice(0, 3).map((venue) => venue.id),
    ids,
  );
  assert.deepEqual(data.venues[0], {
    id: "13300481",
    name: "Sushi Ikkou",
    url: SUSHI_IKOU,
    area: AREA,
    timezone: "Asia/Tokyo",
    station: "Higashi Ginza Sta.",
    distance: 144,
    cuisines: ["Sushi"],
    rating: 4.62,
    reviewCount: 206,
    budget: { currency: "JPY", dinner: { min: 60000, max: 79999 }, lunch: null },
    closed: "Wednesday",
    facilities: ["Credit card accepted", "Non smoking"],
  });
  assert.deepEqual(data.venues[2].budget, { currency: "JPY", dinner: { min: 60000, max: 79999 }, lunch: null });
  assert.equal(data.venues[2].closed, null);
  assert.deepEqual([data.count, data.limit, data.totalCount, data.hasMore], [20, 20, 191, true]);
  // The cursor is the CLI's own; Tabelog's next-page link is inside it and is never printed.
  assert.match(data.nextCursor, /^1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.ok(!first.stdout.includes("rstLst/2"));
  assert.deepEqual(data.limitations, LIMITATIONS);
  assert.deepEqual(calls(log)[0].query, [
    ["SrtT", "rt"],
    ["sw", "sushi"],
  ]);

  const second = await run(listing("--query", "sushi", "--cursor", data.nextCursor), { mock, log });
  assert.equal(second.code, 0, second.stdout);
  assert.deepEqual(
    second.body.data.venues.slice(0, 2).map((venue) => venue.id),
    ["13287552", "13295533"],
  );
  assert.ok(second.body.data.venues.every((venue) => !ids.includes(venue.id)));
  assert.deepEqual([second.body.data.count, second.body.data.totalCount, second.body.data.hasMore], [20, 191, true]);
  assert.equal(calls(log).at(-1).path, `/en/${AREA}/rstLst/2/`);
  assert.deepEqual(calls(log).at(-1).query, [
    ["SrtT", "rt"],
    ["sw", "sushi"],
  ]);

  const third = await run(listing("--query", "sushi", "--cursor", second.body.data.nextCursor), { mock, log });
  assert.equal(third.code, 0, third.stdout);
  assert.equal(calls(log).at(-1).path, `/en/${AREA}/rstLst/3/`);
  // The last page holds the rest of the results: 41 and 42 of 42.
  assert.deepEqual([third.body.data.count, third.body.data.totalCount], [2, 42]);
  assert.equal(third.body.data.hasMore, false);
  assert.equal(third.body.data.nextCursor, null);
  assert.deepEqual(third.body.data.limitations, LIMITATIONS);

  // A first page can be the last one.
  const last = await run(listing("--query", "last"), { mock, log });
  assert.equal(last.code, 0, last.stdout);
  assert.deepEqual(
    [last.body.data.count, last.body.data.totalCount, last.body.data.hasMore, last.body.data.nextCursor],
    [3, 3, false, null],
  );
  expectAnonymousReads(log);
});

test("a cuisine listing and a plain area listing continue the same way", async (t) => {
  const log = mockLog(t);
  const cuisine = await run(listing("--cuisine", "sushi"), { mock, log });
  assert.equal(cuisine.code, 0, cuisine.stdout);
  assert.deepEqual(
    cuisine.body.data.venues.slice(0, 2).map((venue) => venue.id),
    ["13323643", "13277198"],
  );
  assert.equal(cuisine.body.data.venues[0].name, "Ginza Yotsumi Gokujou Seafood Buffet Dining");
  assert.deepEqual(cuisine.body.data.venues[0].cuisines, ["Buffet", "Sushi", "Shabu shabu (Japanese hotpot)"]);
  assert.deepEqual(cuisine.body.data.venues[0].budget, {
    currency: "JPY",
    dinner: { min: 10000, max: 14999 },
    lunch: { min: 10000, max: 14999 },
  });
  assert.deepEqual([cuisine.body.data.totalCount, cuisine.body.data.hasMore], [235, true]);
  // The cuisine listing is a path, without a keyword or a sort parameter.
  assert.deepEqual([calls(log)[0].path, calls(log)[0].query], [`/en/${AREA}/rstLst/sushi/`, []]);

  const next = await run(listing("--cuisine", "sushi", "--cursor", cuisine.body.data.nextCursor), { mock, log });
  assert.equal(next.code, 0, next.stdout);
  assert.equal(calls(log).at(-1).path, `/en/${AREA}/rstLst/sushi/2/`);
  assert.deepEqual(
    [next.body.data.count, next.body.data.totalCount, next.body.data.hasMore, next.body.data.nextCursor],
    [2, 22, false, null],
  );
  assert.ok(next.body.data.venues.every((venue) => !cuisine.body.data.venues.some((seen) => seen.id === venue.id)));

  // Without a cuisine or a keyword the listing is the area's, highest rated first.
  const area = await run(listing(), { mock, log });
  assert.equal(area.code, 0, area.stdout);
  assert.deepEqual(
    area.body.data.venues.slice(0, 3).map((venue) => venue.id),
    ["13300481", "13188186", "13024076"],
  );
  assert.deepEqual(calls(log).at(-1).query, [["SrtT", "rt"]]);
  const more = await run(listing("--cursor", area.body.data.nextCursor), { mock, log });
  assert.equal(more.code, 0, more.stdout);
  assert.deepEqual([calls(log).at(-1).path, calls(log).at(-1).query], [`/en/${AREA}/rstLst/2/`, [["SrtT", "rt"]]]);
  assert.deepEqual(
    more.body.data.venues.slice(0, 2).map((venue) => venue.id),
    ["13287552", "13295533"],
  );
  expectAnonymousReads(log);
});

test("a cursor issued for other filters, or carrying a link outside the listing, is refused before any request", async (t) => {
  const log = mockLog(t);
  const first = await run(listing("--query", "sushi"), { mock, log });
  assert.equal(first.code, 0, first.stdout);
  const cursor = first.body.data.nextCursor;
  const other = "--cursor was issued for different filters; continue with the filters of the search that returned it";
  // An added, removed or changed keyword, cuisine or area.
  for (const args of [
    listing("--cursor", cursor),
    listing("--query", "ramen", "--cursor", cursor),
    listing("--cuisine", "sushi", "--cursor", cursor),
    search("--area", "tokyo/A1302/A130201", "--query", "sushi", "--cursor", cursor),
  ]) {
    const result = await run(args, { mock, log });
    invalidArgument(result, other);
    assert.deepEqual(calls(log), [], args.join(" "));
    assert.doesNotMatch(result.stdout, /rstLst/);
  }
  // Without an area a keyword is a suggestion search, which takes no cursor.
  const suggest = await run(search("--query", "sushi", "--cursor", cursor), { mock, log });
  invalidArgument(suggest, "--cuisine and --cursor narrow an --area listing");
  assert.deepEqual(calls(log), []);

  // A cursor with a valid checksum is still refused when its link leaves the listing it was issued for.
  const base = `https://tabelog.com/en/${AREA}/rstLst/2/?SrtT=rt&sw=sushi`;
  for (const link of [
    base.replace("A130101", "A130103"),
    base.replace("tabelog.com", "tabelog.example"),
    base.replace("https://tabelog.com", "https://user@tabelog.com"),
    base.replace("sw=sushi", "sw=ramen"),
    base.replace("SrtT=rt&sw=sushi", "sw=sushi&Cat=RC01"),
    base.replace("rstLst/2/", "rstLst/1/"),
    base.replace("rstLst/2/?SrtT=rt&sw=sushi", "rstLst/2/?sw=sushi"),
    base.replace("SrtT=rt&sw=sushi", "SrtT=inbound_most_reserved&sw=sushi"),
    `${base}#top`,
  ]) {
    const result = await run(listing("--query", "sushi", "--cursor", issued(CURSORS.keyword, link)), { mock, log });
    invalidArgument(result, "--cursor must be the opaque cursor a previous search returned");
    assert.deepEqual(calls(log), [], link);
  }
});

test("a cursor that is not one the CLI issued is refused before any request", async (t) => {
  const log = mockLog(t);
  const first = await run(listing(), { mock, log });
  const cursor = first.body.data.nextCursor;
  const [payload, sum] = cursor.split(".").slice(1);
  const page = `https://tabelog.com/en/${AREA}/rstLst/2/?SrtT=rt`;
  for (const [value, filters] of [
    [page],
    ["1.last"],
    ["1.a.b"],
    [cursor.slice(0, -1)],
    [`${cursor}x`],
    [`${cursor.slice(0, -4)}AAAA`],
    [`2.${payload}.${sum}`],
    [`${cursor}.extra`],
    ["has whitespace"],
    // A correct checksum over a payload that is not a cursor the CLI issues.
    [issued(CURSORS.area, ""), issued({ filters: null }, page), issued(CURSORS.area, 7), issued("not json", page)],
  ]) {
    const result = await run(listing("--cursor", value), { mock, log });
    invalidArgument(result, "--cursor must be the opaque cursor a previous search returned");
    assert.deepEqual(calls(log), [], String(value));
  }
});

test("an invalid or unverified filter fails before any request", async (t) => {
  const log = mockLog(t);
  const cases = [
    [search("--area", "tokyo"), /--area must be an area a keyword search returned/],
    [search("--area", "tokyo/A1301/A130101/"), /--area must be an area a keyword search returned/],
    [search("--area", "Tokyo/A1301/A130101"), /--area must be an area a keyword search returned/],
    [search("--area", `${AREA}`, "--cuisine", "Sushi"), /--cuisine must be a Tabelog cuisine key/],
    [search("--area", `${AREA}`, "--cuisine", "sushi/2"), /--cuisine must be a Tabelog cuisine key/],
    // A bare number would be the listing's page path.
    [search("--area", `${AREA}`, "--cuisine", "2"), /--cuisine must be a Tabelog cuisine key/],
    // A cuisine path and a keyword together were not verified.
    [listing("--cuisine", "sushi", "--query", "ginza"), /--cuisine and --query narrow a listing one at a time/],
    [search("--cuisine", "sushi"), /--cuisine and --cursor narrow an --area listing/],
    [search("--query", "sushi", "--cursor", "x"), /--cuisine and --cursor narrow an --area listing/],
    [search("--query", "   "), /--query must not be blank/],
    // A repeated flag is refused where the provider types it once.
    [listing("--area", AREA), /--area was provided more than once/],
    [listing("--query", "sushi", "--query", "ramen"), /--query was provided more than once/],
    [listing("--cuisine", "sushi", "--cuisine=ramen"), /--cuisine was provided more than once/],
    [listing("--cursor", "a", "--cursor", "b"), /--cursor was provided more than once/],
    [get("--url", SUSHI_IKOU, "--url", RESTAURANT(13188186)), /--url was provided more than once/],
    [get("--url", "https://tabelog.com/en/tokyo/A1301/A130101/"), /--url must be a Tabelog restaurant URL/],
    [get("--url", "https://tabelog.com/en/tokyo/A1301/A130101/rstLst/"), /--url must be a Tabelog restaurant URL/],
    [get("--url", "https://example.com/en/tokyo/A1301/A130101/13300481/"), /--url must be a Tabelog restaurant URL/],
    [get("--url", "13300481"), /--url must be a Tabelog restaurant URL/],
    [availability(SHOP.open, ["--url", SUSHI_IKOU]), /--url was provided more than once/],
    [
      availability(SHOP.open).map((arg) => (arg === RESTAURANT(SHOP.open) ? "https://tabelog.com/en/tokyo/" : arg)),
      /--url must be a Tabelog restaurant URL/,
    ],
    // The date, party and clock options every availability read shares.
    [availability(SHOP.open).map((arg) => (arg === "2026-12-20" ? "2026-02-30" : arg)), /--date must be a real date in YYYY-MM-DD form/],
    [availability(SHOP.open).map((arg) => (arg === "2" ? "21" : arg)), /--party must be an integer from 1 to 20/],
    [availability(SHOP.open).map((arg) => (arg === "2" ? "2.5" : arg)), /--party must be an integer from 1 to 20/],
    [availability(SHOP.open, ["--after", "24:00"]), /--after must be HH:MM/],
    [availability(SHOP.open, ["--before", "9:00"]), /--before must be HH:MM/],
    [availability(SHOP.open, ["--after", "20:00", "--before", "19:00"]), /--after must be earlier than --before/],
    [availability(SHOP.open, ["--after", "19:00", "--before", "19:00"]), /--after must be earlier than --before/],
  ];
  for (const [args, message] of cases) {
    const result = await run(args, { mock, log });
    invalidArgument(result, result.body.error.message);
    assert.match(result.body.error.message, message, args.join(" "));
  }
  // A keyword search needs a keyword, and the two selectors their option.
  for (const [args, message] of [
    [search(), "--query is required for a Tabelog keyword search"],
    [get(), "exactly one of --url is required"],
    [["availability", "search", "--provider", "tabelog", "--date", "2026-12-20", "--party", "2"], "exactly one of --url is required"],
  ]) {
    expectFailure(await run(args, { mock, log }), 3, "MISSING_REQUIREMENT", message);
  }
  assert.deepEqual(calls(log), []);
});

test("options Tabelog does not take are refused before any request", async (t) => {
  const log = mockLog(t);
  const reads = [search(), get(), ["availability", "search", "--provider", "tabelog", "--date", "2026-12-20", "--party", "2"]];
  for (const [read, options] of [
    [reads[0], ["page", "lat"]],
    [reads[1], ["id", "slug"]],
    [reads[2], ["id", "slug"]],
  ]) {
    for (const option of options) {
      const result = await run([...read, `--${option}`, "x"], { mock, log });
      expectError(result, 3, "UNSUPPORTED_OPTION");
      assert.deepEqual(result.body.error.details, { provider: "tabelog", option: `--${option}` });
    }
  }
  // A flag no provider takes is an unknown option.
  for (const args of [search("--name", "afuri"), search("--budget-min", "5000"), get("--url", "https://resy.com/venues/demo")]) {
    expectError(await run(args, { mock, log }), 2, "INVALID_ARGUMENT");
  }
  // An explicit provider must agree with the URL, which otherwise names Tabelog by itself.
  expectError(
    await run(["availability", "search", "--provider", "resy", "--url", SUSHI_IKOU, "--date", "2026-12-20", "--party", "2"], { mock, log }),
    2,
    "INVALID_ARGUMENT",
  );
  expectError(await run(get("--provider", "resy"), { mock, log }), 2, "INVALID_ARGUMENT");
  const inferred = await run(get("--url", SUSHI_IKOU), { mock, log });
  assert.equal(inferred.code, 0, inferred.stdout);
  assert.equal(inferred.body.data.provider, "tabelog");
  assert.deepEqual(
    calls(log).map((call) => call.path),
    [`/en/${AREA}/13300481/`],
  );
});

test("an open-ended budget and an unrated restaurant read as missing bounds, not as a malformed page", async (t) => {
  const log = mockLog(t);
  const result = await run(listing("--query", "open-ended"), { mock, log });
  assert.equal(result.code, 0, result.stdout);
  const [first, second] = result.body.data.venues;
  assert.equal(first.rating, null);
  assert.deepEqual(first.budget.dinner, { min: 100000, max: null });
  assert.deepEqual(second.budget.dinner, { min: null, max: 999 });
});

test("a malformed listing is never an empty or truncated success", async (t) => {
  const log = mockLog(t);
  const faults = [
    // The result count.
    "malformed-no-count",
    "malformed-count-mismatch",
    "malformed-oversized",
    "malformed-no-cards",
    // The cards.
    "malformed-duplicate",
    "malformed-card-url",
    "malformed-card-budget",
    "malformed-card-rating",
    // The next-page link.
    "malformed-more-without-next",
    "malformed-next-without-more",
    "malformed-foreign-next",
    "malformed-other-area-next",
    "malformed-skip-next",
    // A filter the page no longer states.
    "malformed-dropped-keyword",
  ];
  for (const keyword of faults) {
    const result = await run(listing("--query", keyword), { mock, log });
    invalidResponse(result);
    assert.deepEqual(
      calls(log).map((call) => call.query.at(-1)),
      [["sw", keyword]],
      keyword,
    );
  }
});

test("a short non-final page is invalid instead of skipping to the next 20-result block", async (t) => {
  const log = mockLog(t);
  const result = await run(listing("--query", "short-nonfinal"), { mock, log });
  invalidResponse(result);
  assert.deepEqual(
    calls(log).map((call) => call.path),
    [`/en/${AREA}/rstLst/`],
  );
  assert.ok(!("data" in result.body));
});

test("a page that is not the one asked for, or that does not link to the next one, is refused before any cursor is issued", async (t) => {
  const log = mockLog(t);
  // The second page answering the first one again would hand back the cursor that led to it, forever.
  const first = await run(listing("--query", "stale"), { mock, log });
  assert.equal(first.code, 0, first.stdout);
  const stale = await run(listing("--query", "stale", "--cursor", first.body.data.nextCursor), { mock, log });
  invalidResponse(stale);
  assert.equal(calls(log).at(-1).path, `/en/${AREA}/rstLst/2/`);
  assert.ok(!stale.stdout.includes(first.body.data.nextCursor));

  // A next-page link that skips a page or stays on its own page, and the result count of another page.
  for (const keyword of ["skip-next", "same-next", "ahead-range"]) {
    const link = `https://tabelog.com/en/${AREA}/rstLst/2/?SrtT=rt&sw=${keyword}`;
    const result = await run(listing("--query", keyword, "--cursor", issued({ ...CURSORS.keyword, query: keyword }, link)), { mock, log });
    invalidResponse(result);
    assert.equal(calls(log).at(-1).path, `/en/${AREA}/rstLst/2/`, keyword);
    assert.ok(!("data" in result.body), keyword);
  }
  expectAnonymousReads(log);
});

test("a keyword answer is bounded: the bound itself is a success, and a longer one is refused, never cut", async (t) => {
  const log = mockLog(t);
  const full = await run(search("--query", "full"), { mock, log });
  assert.equal(full.code, 0, full.stdout);
  assert.deepEqual([full.body.data.source, full.body.data.count, full.body.data.limit], ["suggest", 20, 20]);
  assert.equal(new Set(full.body.data.venues.map((venue) => venue.id)).size, 20);
  assert.deepEqual(full.body.data.cuisines, [{ name: "Sushi", cuisine: "sushi" }]);
  // One restaurant more than the bound, a thousand restaurants, a thousand stations and a thousand cuisines.
  for (const keyword of ["over-limit", "oversized", "oversized-areas", "oversized-cuisines"]) {
    const result = await run(search("--query", keyword), { mock, log });
    invalidResponse(result);
    assert.equal(calls(log).at(-1).path, "/en/suggest/keyword_suggest", keyword);
    assert.ok(!("data" in result.body), keyword);
  }
  expectAnonymousReads(log);
});

test("a malformed, blocked or failed suggestion answer is never an empty search", async (t) => {
  const log = mockLog(t);
  // Each answer is read once and refuses the read.
  const once = async (args, path) => {
    const result = await run(args, { mock, log });
    assert.deepEqual(
      calls(log).map((call) => call.path),
      [path],
    );
    return result;
  };
  for (const keyword of [
    "malformed-object",
    "malformed-null-row",
    "malformed-id",
    "malformed-url",
    "malformed-other-id",
    "malformed-station",
    "malformed-subname",
    "malformed-cuisine",
    "non-json",
  ]) {
    invalidResponse(await once(search("--query", keyword), "/en/suggest/keyword_suggest"));
  }
  for (const keyword of ["http-error", "rate-limited", "blocked", "redirect", "network"]) {
    failedRequest(await once(search("--query", keyword), "/en/suggest/keyword_suggest"));
  }
  for (const keyword of ["http-error", "rate-limited", "blocked", "network"]) {
    failedRequest(await once(listing("--query", keyword), `/en/${AREA}/rstLst/`));
  }
});

test("venues get reads a restaurant by its page URL, in any locale", async (t) => {
  const log = mockLog(t);
  const result = await run(get("--url", SUSHI_IKOU), { mock, log });
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(result.body.data, {
    provider: "tabelog",
    venue: {
      id: "13300481",
      name: "Sushi Ikkou",
      url: SUSHI_IKOU,
      area: AREA,
      timezone: "Asia/Tokyo",
      latitude: 35.66950157834758,
      longitude: 139.76547999590605,
      cuisines: ["Sushi"],
      rating: 4.62,
      reviewCount: 206,
      budget: { currency: "JPY", dinner: { min: 60000, max: 79999 }, lunch: null },
      address: "東京都中央区銀座5-11-12 日総第26ビル 3F",
      transportation: [
        "4 minutes walk from Ginza Station A1 exit",
        "2 minutes walk from Higashi-Ginza Station, Exit A1",
        "144 meters from Higashi Ginza.",
      ],
      businessHours: [
        "Mon, Tue, Thu, Fri, Sat, Sun, Public Holiday, Day before public holiday, Day after public holiday: 5:30 PM - 7:30 PM, 8:30 PM - 10:30 PM",
        "Wed: Closed",
      ],
      reservation: "Reservation only",
    },
  });
  assert.deepEqual(calls(log), [
    {
      at: NOW,
      method: "GET",
      host: "tabelog.com",
      path: `/en/${AREA}/13300481/`,
      query: [],
      headers: ["user-agent", "accept", "accept-language"],
      body: null,
      redirect: "error",
    },
  ]);

  // Another locale and host of the same page read the same canonical English page.
  for (const url of [
    "https://tabelog.com/cn/tokyo/A1301/A130101/13300481/?utm=1",
    "https://www.tabelog.com/tokyo/A1301/A130101/13300481",
  ]) {
    const other = await run(get("--url", url), { mock, log });
    assert.equal(other.code, 0, other.stdout);
    assert.equal(other.body.data.venue.url, SUSHI_IKOU);
    assert.equal(calls(log).at(-1).path, `/en/${AREA}/13300481/`);
  }
  assert.doesNotMatch(result.stdout, /AIza|tblg\.k-img|maps\.googleapis/);
  expectAnonymousReads(log);
});

test("an unknown restaurant is not found; a page that is not that restaurant, a block or a failure is an error", async (t) => {
  const log = mockLog(t);
  expectFailure(await run(get("--url", RESTAURANT(13999999)), { mock, log }), 4, "NOT_FOUND", "venue not found");
  for (const [id, fault] of [
    [13000001, "canonical link"],
    [13000002, "JSON-LD id"],
    [13000003, "name"],
    [13000004, "two Restaurants"],
    [13000005, "rating"],
    [13000006, "budget"],
    [13000013, "canonical link"],
    [13000014, "coordinates"],
    // A Cloudflare challenge page answers 200.
    [13000010, "challenge page"],
  ]) {
    const result = await run(get("--url", RESTAURANT(id)), { mock, log });
    invalidResponse(result);
    assert.equal(calls(log).at(-1).path, `/en/${AREA}/${id}/`, fault);
  }
  // 500, 429, 403, a redirect, and a network error.
  for (const id of [13000007, 13000008, 13000009, 13000011, 13000012]) {
    failedRequest(await run(get("--url", RESTAURANT(id)), { mock, log }));
  }
  expectAnonymousReads(log);
});

test("availability lists the date's open times for the party, within the requested window", async (t) => {
  const log = mockLog(t);
  const result = await run(availability(SHOP.open), { mock, log });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.body.data.provider, "tabelog");
  assert.deepEqual(result.body.data, {
    provider: "tabelog",
    date: "2026-12-20",
    party: 2,
    coverage: "full",
    slots: [
      {
        date: "2026-12-20",
        time: "11:00",
        timezone: "Asia/Tokyo",
        epoch: 1797732000,
        course: null,
        mode: null,
        price: null,
        cancellationFee: null,
        meal: null,
        url: RESTAURANT(SHOP.open),
      },
      {
        date: "2026-12-20",
        time: "17:30",
        timezone: "Asia/Tokyo",
        epoch: 1797755400,
        course: null,
        mode: null,
        price: null,
        cancellationFee: null,
        meal: null,
        url: RESTAURANT(SHOP.open),
      },
      {
        date: "2026-12-20",
        time: "18:00",
        timezone: "Asia/Tokyo",
        epoch: 1797757200,
        course: null,
        mode: null,
        price: null,
        cancellationFee: null,
        meal: null,
        url: RESTAURANT(SHOP.open),
      },
      {
        date: "2026-12-20",
        time: "20:00",
        timezone: "Asia/Tokyo",
        epoch: 1797764400,
        course: null,
        mode: null,
        price: null,
        cancellationFee: null,
        meal: null,
        url: RESTAURANT(SHOP.open),
      },
    ],
  });
  // Both date lists are read once, then the English vacancy call for the date and party.
  assert.deepEqual(
    calls(log).map((call) => [call.path, call.query]),
    [
      ["/en/booking/calendar/initial_vacancy", [["rst_id", String(SHOP.open)]]],
      ["/booking/calendar/initial_vacancy", [["rst_id", String(SHOP.open)]]],
      [
        "/en/booking/calendar/find_vacancy",
        [
          ["rst_id", String(SHOP.open)],
          ["svd", "20261220"],
          ["svps", "2"],
        ],
      ],
    ],
  );

  // `after` is inclusive and `before` exclusive.
  const window = await run(availability(SHOP.open, ["--after", "17:30", "--before", "20:00"]), { mock, log });
  assert.deepEqual(
    window.body.data.slots.map((slot) => slot.time),
    ["17:30", "18:00"],
  );
  assert.deepEqual(calls(log).at(-1).query.at(-1), ["svps", "2"]);
  const four = await run(["availability", "search", "--url", RESTAURANT(SHOP.open), "--date", "2026-12-20", "--party", "4"], { mock, log });
  assert.equal(four.body.data.party, 4);
  assert.deepEqual(calls(log).at(-1).query.at(-1), ["svps", "4"]);

  // A date the calendar lists as not bookable is a complete empty answer.
  const soldout = await run(availability(SHOP.soldout), { mock, log });
  assert.equal(soldout.code, 0, soldout.stdout);
  assert.deepEqual([soldout.body.data.coverage, soldout.body.data.slots], ["full", []]);
  assert.equal(calls(log).at(-1).path, "/booking/calendar/initial_vacancy");
  expectAnonymousReads(log);
});

test("availability that is outside the calendar, contradicted or unreadable is never empty", async (t) => {
  const log = mockLog(t);
  for (const shop of [SHOP.beyond, SHOP["partial-empty"]]) {
    incomplete(await run(availability(shop), { mock, log }));
  }
  for (const shop of [SHOP["malformed-calendar"], SHOP["malformed-vacancy"], SHOP["other-party"]]) {
    invalidResponse(await run(availability(shop), { mock, log }));
  }
  for (const shop of [
    SHOP.blocked,
    SHOP["calendar-rate-limited"],
    SHOP["vacancy-blocked"],
    SHOP["vacancy-rate-limited"],
    SHOP["vacancy-network"],
    13999999,
  ]) {
    failedRequest(await run(availability(shop), { mock, log }));
  }
  expectAnonymousReads(log);
});

test("a partial read reports its slots with the coverage it is missing", async (t) => {
  const log = mockLog(t);
  const result = await run(availability(SHOP["partial-slots"]), { mock, log });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.body.data.coverage, "partial");
  assert.equal(result.body.data.coverageDetail, "English calendar request failed");
  assert.deepEqual(
    result.body.data.slots.map((slot) => slot.time),
    ["11:00", "17:30", "18:00", "20:00"],
  );
  // A full read has no coverage detail.
  assert.ok(!("coverageDetail" in (await run(availability(SHOP.open), { mock, log })).body.data));
});

test("every request is anonymous and spaced as the calendar's are", async (t) => {
  // A refused calendar answer carries a cookie, which an anonymous read neither keeps nor sends, and it stops the read.
  const log = mockLog(t);
  failedRequest(await run(availability(SHOP.blocked), { mock, log }));
  assert.deepEqual(
    calls(log).map((call) => [call.path, call.at]),
    [
      ["/en/booking/calendar/initial_vacancy", NOW],
      ["/booking/calendar/initial_vacancy", NOW + 1500],
    ],
  );

  // Each request of a read starts 1.5 s after the previous one, on the catalogue pages too.
  for (const [args, paths] of [
    [
      availability(SHOP.open),
      ["/en/booking/calendar/initial_vacancy", "/booking/calendar/initial_vacancy", "/en/booking/calendar/find_vacancy"],
    ],
    [
      listing("--query", "sushi", "--cursor", issued(CURSORS.keyword, `https://tabelog.com/en/${AREA}/rstLst/2/?SrtT=rt&sw=sushi`)),
      [`/en/${AREA}/rstLst/2/`],
    ],
    [search("--query", "sushi"), ["/en/suggest/keyword_suggest"]],
    [get("--url", SUSHI_IKOU), [`/en/${AREA}/13300481/`]],
  ]) {
    const log = mockLog(t);
    const result = await run(args, { mock, log });
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(
      calls(log).map((call) => call.path),
      paths,
    );
    assert.deepEqual(
      calls(log).map((call) => call.at),
      paths.map((_, index) => NOW + 1500 * index),
    );
    assert.ok(calls(log).every((call) => !call.headers.includes("cookie")));
    expectAnonymousReads(log);
  }
  // A catalogue page follows no redirect; the calendar's requests are the watcher's own.
  const catalogue = mockLog(t);
  await run(get("--url", SUSHI_IKOU), { mock, log: catalogue });
  assert.deepEqual(
    calls(catalogue).map((call) => call.redirect),
    ["error"],
  );
  const calendar = mockLog(t);
  await run(availability(SHOP.open), { mock, log: calendar });
  assert.deepEqual(
    calls(calendar).map((call) => call.redirect),
    ["follow", "follow", "follow"],
  );
});

test("no read touches a session, the state or the config beside it", async (t) => {
  const log = mockLog(t);
  // A saved Tabelog session and watcher state sit beside the process; none is read or changed.
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || import.meta.dirname, "seatgoblin-tabelog-ops-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = {
    "tabelog.session.json": JSON.stringify({ cookies: { SID: "private-session-canary" }, savedAt: "2026-12-01T00:00:00.000Z" }),
    "state.json": JSON.stringify({ announced: ["tabelog:13300481|2026-12-20|39600|2"] }),
    "config.json": JSON.stringify({ shops: [] }),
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
    search("--query", "sushi"),
    listing("--cuisine", "sushi"),
    get("--url", SUSHI_IKOU),
    availability(SHOP.open),
    availability(SHOP["partial-empty"]),
  ]) {
    const result = await run(args, { mock, log, cwd: dir });
    assert.notEqual(result.code, 1, result.stdout);
    outputs.push(result.stdout);
  }
  // The English vacancy call only: a session would also have asked the Japanese one.
  const log_ = expectAnonymousReads(log);
  assert.ok(log_.filter((call) => call.path.endsWith("/find_vacancy")).every((call) => call.path === "/en/booking/calendar/find_vacancy"));
  assert.ok(log_.every((call) => call.host === "tabelog.com" && !call.headers.includes("cookie")));
  assert.deepEqual(snapshot(), files);
  // No session cookie, seat identifier, booking-form link or state key reaches the output.
  assert.doesNotMatch(outputs.join(""), /private-session-canary|form_course|rcd=|visit_time|announced/);
});
