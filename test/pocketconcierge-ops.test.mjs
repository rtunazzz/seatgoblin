import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { operations } from "../src/pocketconcierge.mjs";
import { fmtClock, localParts } from "../src/time.mjs";
import { expectError as expectCliError, guardCliSuite, run } from "./helpers/cli.mjs";

// Every read is the real CLI as a subprocess. Its fixture transport logs each request here.
const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-pc-ops-"));
const logFile = path.join(dir, "calls.json");
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// Before any command starts: the preload holds through every way this suite
// starts one, or no command here runs.
await guardCliSuite();

const HASH = "8ea3591df5281066fe4f6cfc386479db9e249e74a6f8baae9fefaea6683195bf";
const VENUE_URL = "https://www.pocket-concierge.jp/restaurants/245375";

// One CLI call per handler read. A list value repeats its flag.
// Returns the handler's data, or the error the CLI reported.
async function call(operation, args) {
  const flags = Object.entries(args).flatMap(([name, value]) =>
    []
      .concat(value)
      .filter((item) => item !== undefined)
      .flatMap((item) => [`--${name}`, item]),
  );
  const result = await run([...operation.split("."), "--provider", "pocketconcierge", ...flags], {
    mock: "pocketconcierge",
    log: logFile,
  });
  if (result.code === 0) return { code: 0, data: result.body.data };
  const { code, message, details } = result.body.error;
  return { code: result.code, error: code, message, details };
}

function expectError(result, code, error) {
  assert.equal(result.code, code);
  assert.equal(result.error, error);
  assert.equal(typeof result.message, "string");
}

function calls() {
  return JSON.parse(fs.readFileSync(logFile, "utf8"));
}

// The request log is shared by every CLI call, so each test starts from an empty one.
function read(name, body) {
  test(name, async () => {
    fs.writeFileSync(logFile, "[]\n");
    return body();
  });
}

read("search projects a Japanese page 1 and states its bounds", async () => {
  const result = await call("venues.search", { query: "sushi" });
  assert.equal(result.code, 0);
  const { provider, venues, ...meta } = result.data;
  assert.equal(provider, "pocketconcierge");
  assert.deepEqual(meta, {
    count: 50,
    page: 1,
    limit: 50,
    totalCount: 204,
    totalPages: 5,
    hasMore: true,
    limitations: [
      "Only one page of up to 50 Pocket Concierge venues is returned per call; continue with --page. Absence from search does not prove a venue does not exist.",
      "Unpublished venues are returned with a limitedScopeHash and a null url. They have no public page, and the watcher cannot select one by hash: a numeric id is accepted, and availability reads do not check the published flag.",
    ],
  });
  // The transport answers in the Japanese locale the request asked for.
  assert.equal(calls()[0].language, "ja");
  assert.equal(venues.length, result.data.count);
  assert.deepEqual(venues[0], {
    id: "245001",
    name: "試験鮨 001",
    url: "https://www.pocket-concierge.jp/restaurants/245001",
    published: true,
    limitedScopeHash: "1".padStart(64, "0"),
    area: "銀座・新橋・有楽町",
    region: "東京都",
    locality: "銀座",
    cuisines: ["寿司"],
    priceRanges: [{ min: 8000, max: 12000, serviceType: "DINNER" }],
  });
  // Every venue on the page is sushi from the area the fixture describes.
  assert.ok(venues.every((venue) => venue.area === "銀座・新橋・有楽町" && venue.cuisines.includes("寿司")));
  // An unpublished venue is returned without the public URL it does not have.
  assert.equal(venues.at(-1).id, "245050");
  assert.equal(venues.at(-1).name, "非公開 試験鮨 050");
  assert.equal(venues.at(-1).published, false);
  assert.equal(venues.at(-1).url, null);
  assert.equal(venues.at(-1).limitedScopeHash, "32".padStart(64, "0"));
  const [request] = calls();
  assert.equal(request.operation, "searchVenues");
  assert.deepEqual(request.variables, { pagination: { page: 1, limit: 50 }, keyword: "sushi" });
});

read("search pages through 204 venues without a gap or a repeat", async () => {
  // 204 venues are 50 + 50 + 50 + 50 + 4 over five pages; each has more while its page is below the last.
  const ids = [];
  for (const page of [1, 2, 3, 4, 5]) {
    const result = await call("venues.search", { query: "sushi", page: String(page) });
    assert.equal(result.code, 0, result.message);
    assert.equal(result.data.page, page);
    assert.equal(result.data.venues.length, page === 5 ? 4 : 50);
    assert.equal(result.data.count, result.data.venues.length);
    assert.equal(result.data.totalCount, 204);
    assert.equal(result.data.totalPages, 5);
    assert.equal(result.data.hasMore, page < 5);
    assert.equal(calls().at(-1).variables.pagination.page, page);
    ids.push(...result.data.venues.map((venue) => venue.id));
  }
  assert.deepEqual(
    [ids[0], ids[49], ids[50], ids[99], ids[100], ids[149], ids[150], ids[199], ids[203]],
    ["245001", "245050", "245051", "245100", "245101", "245150", "245151", "245200", "245204"],
  );
  assert.equal(new Set(ids).size, 204);

  // A page past the end stays empty with the totals intact.
  const past = await call("venues.search", { query: "sushi", page: "6" });
  assert.equal(past.code, 0, past.message);
  assert.deepEqual(past.data.venues, []);
  assert.equal(past.data.count, 0);
  assert.equal(past.data.page, 6);
  assert.equal(past.data.totalCount, 204);
  assert.equal(past.data.hasMore, false);
});

read("pagination follows the requested page when metadata.currentPage is stuck", async () => {
  const third = await call("venues.search", { query: "stuck", page: "3" });
  assert.equal(third.code, 0, third.message);
  assert.equal(third.data.page, 3);
  assert.equal(third.data.count, 50);
  assert.equal(third.data.venues[0].id, "245101");
  assert.equal(third.data.venues.at(-1).id, "245150");
  assert.equal(third.data.hasMore, true);
  assert.equal(calls().at(-1).variables.pagination.page, 3);

  const last = await call("venues.search", { query: "stuck", page: "5" });
  assert.equal(last.code, 0, last.message);
  assert.deepEqual(
    last.data.venues.map((venue) => venue.id),
    ["245201", "245202", "245203", "245204"],
  );
  assert.equal(last.data.hasMore, false);
});

read("an empty page the totals do not account for is an empty success that still has more", async () => {
  const result = await call("venues.search", { query: "inconsistent", page: "4" });
  assert.equal(result.code, 0, result.message);
  assert.deepEqual(result.data.venues, []);
  assert.equal(result.data.count, 0);
  assert.equal(result.data.page, 4);
  assert.equal(result.data.totalCount, 204);
  assert.equal(result.data.hasMore, true);
});

read("a page longer than the requested limit is invalid, not truncated", async () => {
  const result = await call("venues.search", { query: "oversized" });
  expectError(result, 5, "PROVIDER_RESPONSE_INVALID");
  assert.equal(result.message, "provider returned an invalid response");
  assert.deepEqual(calls()[0].variables.pagination, { page: 1, limit: 50 });
});

read("an empty search succeeds and an exact name finds one venue", async () => {
  const empty = await call("venues.search", { query: "nothing" });
  assert.equal(empty.code, 0);
  assert.deepEqual(empty.data.venues, []);
  assert.equal(empty.data.count, 0);
  assert.equal(empty.data.totalPages, 0);

  const exact = await call("venues.search", { query: "花車" });
  assert.equal(exact.code, 0);
  assert.equal(exact.data.count, 1);
  assert.equal(exact.data.totalCount, 1);
  assert.equal(exact.data.hasMore, false);
});

read("area and cuisine filters repeat, and names resolve to ids", async () => {
  const ids = await call("venues.search", { area: ["4", "10"], cuisine: ["2"] });
  assert.equal(ids.code, 0, ids.message);
  assert.equal(calls().length, 1);
  assert.deepEqual(calls()[0].variables, { pagination: { page: 1, limit: 50 }, areaIds: ["4", "10"], cuisines: ["2"] });

  const named = await call("venues.search", { area: ["Ginza/Shimbashi/Yurakucho"], cuisine: ["sushi"] });
  assert.equal(named.code, 0, named.message);
  const [properties, search] = calls().slice(-2);
  assert.equal(properties.operation, "SearchProperties");
  assert.equal(search.operation, "searchVenues");
  assert.deepEqual(search.variables, { pagination: { page: 1, limit: 50 }, areaIds: ["4"], cuisines: ["2"] });
  // Filter names are English; venue data keeps the watcher's Japanese locale.
  assert.equal(properties.language, "en");
  assert.equal(search.language, "ja");
  assert.equal(named.data.totalCount, 27);
  assert.equal(named.data.count, 27);
  assert.equal(named.data.venues.length, 27);
  assert.equal(named.data.hasMore, false);
  // Every venue returned for the area filter belongs to that area.
  assert.ok(named.data.venues.every((venue) => venue.area === "銀座・新橋・有楽町"));
  assert.equal(named.data.venues[0].id, "245001");

  const unknown = await call("venues.search", { area: ["Atlantis"] });
  expectError(unknown, 2, "INVALID_ARGUMENT");
  assert.match(unknown.message, /--area must be a Pocket Concierge id or exact name/);
  // The name is checked against the property list before any search is made.
  assert.deepEqual(
    calls()
      .slice(-1)
      .map((request) => request.operation),
    ["SearchProperties"],
  );
});

read("invalid search arguments fail before the network", async () => {
  const cases = [{ query: "   " }, { page: "0" }, { page: "-1" }, { page: "1.5" }, { area: ["  "] }, { cuisine: [""] }];
  for (const args of cases) {
    const result = await call("venues.search", { query: "sushi", ...args });
    expectError(result, 2, "INVALID_ARGUMENT");
    assert.deepEqual(calls(), [], JSON.stringify(args));
  }
});

read("a null or malformed nested label is an invalid response, never a failed request", async () => {
  const queries = [
    "malformed-cuisine-null",
    "malformed-cuisine-nameless",
    "malformed-area-idless",
    "malformed-prefecture-string",
    "malformed-price-range-null",
    // A projected text field that is present with another type.
    "malformed-name-object",
    "malformed-locality-object",
  ];
  for (const query of queries) {
    const result = await call("venues.search", { query });
    assert.equal(result.code, 5, `${query}: ${JSON.stringify(result)}`);
    assert.equal(result.error, "PROVIDER_RESPONSE_INVALID", query);
    assert.equal(result.message, "provider returned an invalid response");
  }
  // A property list with a null or partial entry cannot resolve a filter name.
  for (const area of ["broken-area-null", "broken-area-nameless"]) {
    const result = await call("venues.search", { area: [area] });
    assert.equal(result.code, 5, `${area}: ${JSON.stringify(result)}`);
    assert.equal(result.error, "PROVIDER_RESPONSE_INVALID", area);
    assert.match(result.message, /^provider returned an invalid response$/);
  }
  for (const cuisine of ["broken-cuisine-null", "broken-cuisines-object"]) {
    expectError(await call("venues.search", { cuisine: [cuisine] }), 5, "PROVIDER_RESPONSE_INVALID");
  }
  // Only the property request was made; no search followed it.
  assert.deepEqual(
    calls()
      .slice(-4)
      .map((request) => request.operation),
    ["SearchProperties", "SearchProperties", "SearchProperties", "SearchProperties"],
  );
});

read("malformed search responses are never an empty success", async () => {
  for (const query of [
    "malformed-null",
    "malformed-no-metadata",
    "malformed-item",
    "malformed-numeric-id",
    "malformed-no-data",
    "malformed-html",
  ]) {
    const result = await call("venues.search", { query });
    expectError(result, 5, "PROVIDER_RESPONSE_INVALID");
    assert.equal(result.message, "provider returned an invalid response");
  }
});

read("upstream, blocked, rate-limited, and failed search responses are provider failures", async () => {
  for (const query of ["malformed-errors", "blocked", "rate-limited", "upstream", "network"]) {
    const result = await call("venues.search", { query });
    expectError(result, 5, "PROVIDER_REQUEST_FAILED");
    assert.equal(result.message, "provider request failed");
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

read("get returns the venue detail with its Japanese courses", async () => {
  const result = await call("venues.get", { id: "245375" });
  assert.equal(result.code, 0, result.message);
  assert.deepEqual(result.data.venue, {
    id: "245375",
    name: "鮨 花車（はなくるま）",
    url: VENUE_URL,
    published: true,
    limitedScopeHash: HASH,
    area: "中部・東海・軽井沢エリア",
    region: "愛知県",
    locality: "名駅",
    cuisines: ["寿司"],
    priceRanges: [
      { min: 34100, max: 34100, serviceType: "DINNER" },
      { min: 22000, max: 34100, serviceType: "LUNCH" },
    ],
    blurb: "銀座の名店『鮨 あらい』がプロデュースする名古屋の鮨店",
    address: "愛知県名古屋市中村区名駅4-6-23第三堀内ビルB1",
    latitude: 35.1711462,
    longitude: 136.8854761,
    phoneNumber: "+81524335855",
    businessHours: "Lunch:12:00~、Dinner:18:00~、20:30~",
    holidays: "不定休",
    nearestStations: ["JR名古屋駅桜通り口より徒歩5分"],
    websiteUrl: null,
    // The Japanese locale has its own course ids; these are the ones the watcher sees.
    courses: [
      { id: "165751", name: "握りコース", serviceType: "LUNCH", price: 22000 },
      { id: "168073", name: "おまかせコース", serviceType: "LUNCH", price: 34100 },
      { id: "165797", name: "おまかせコース", serviceType: "DINNER", price: 34100 },
    ],
  });
  const [request] = calls();
  assert.equal(request.operation, "PartialVenueWithCourses");
  assert.equal(request.language, "ja");
  assert.deepEqual(request.variables, { id: "245375" });
  // The detail projection leaves long text and map links out.
  assert.doesNotMatch(JSON.stringify(result), /longDescription|reservationTerms|googleMapUrl|imageUrls/);
});

read("a limited-scope hash resolves to the numeric venue", async () => {
  const result = await call("venues.get", { id: HASH });
  assert.equal(result.code, 0, result.message);
  assert.equal(result.data.venue.id, "245375");
  assert.equal(result.data.venue.limitedScopeHash, HASH);
  assert.deepEqual(calls()[0].variables, { id: HASH });

  const byUrl = await call("venues.get", { url: `${VENUE_URL}/` });
  assert.equal(byUrl.code, 0, byUrl.message);
  assert.equal(byUrl.data.venue.id, "245375");
  assert.deepEqual(calls().at(-1).variables, { id: "245375" });
});

read("get keeps an unpublished venue URL-less and tolerates a null course list", async () => {
  const unpublished = await call("venues.get", { id: "245376" });
  assert.equal(unpublished.code, 0, unpublished.message);
  assert.equal(unpublished.data.venue.name, "非公開 試験鮨");
  assert.equal(unpublished.data.venue.published, false);
  assert.equal(unpublished.data.venue.url, null);
  assert.equal(unpublished.data.venue.limitedScopeHash, HASH);

  const none = await call("venues.get", { id: "245377" });
  assert.equal(none.code, 0, none.message);
  assert.deepEqual(none.data.venue.courses, []);

  const nullable = await call("venues.get", { id: "100015" });
  assert.equal(nullable.code, 0, nullable.message);
  assert.deepEqual(nullable.data.venue.courses, [{ id: "165751", name: null, serviceType: null, price: null }]);
});

read("an unknown venue is NOT_FOUND and malformed detail is invalid", async () => {
  const missing = await call("venues.get", { id: "999999999" });
  expectError(missing, 4, "NOT_FOUND");
  assert.equal(missing.message, "venue not found");

  // A field that is present with another type is invalid, used or not: a
  // course field, and each projected venue text field.
  for (const id of [
    "100001",
    "100002",
    "100003",
    "100004",
    "100005",
    "100007",
    "100008",
    "100009",
    "100010",
    "100011",
    "100012",
    "100013",
    "100014",
    "100016",
    "100017",
    "100018",
    "100019",
    "100020",
    "100021",
    "100022",
  ]) {
    const invalid = await call("venues.get", { id });
    expectError(invalid, 5, "PROVIDER_RESPONSE_INVALID");
    assert.equal(invalid.message, "provider returned an invalid response");
    assert.doesNotMatch(JSON.stringify(invalid), /private/);
  }

  const blocked = await call("venues.get", { id: "100006" });
  expectError(blocked, 5, "PROVIDER_REQUEST_FAILED");
});

read("venue selectors are validated before the network", async () => {
  for (const id of ["245375x", "abc", HASH.slice(0, 63), HASH.toUpperCase(), ""]) {
    expectError(await call("venues.get", { id }), 2, "INVALID_ARGUMENT");
  }
  for (const url of [
    `https://www.pocket-concierge.jp/restaurants/${HASH}`,
    "https://www.pocket-concierge.jp/restaurants/",
    "https://example.test/restaurants/245375",
    "245375",
  ]) {
    const result = await call("venues.get", { url });
    expectError(result, 2, "INVALID_ARGUMENT");
    assert.match(result.message, /--url must be a Pocket Concierge restaurant URL/);
  }
  // The shared registry reports an absent selector before the handler runs.
  for (const args of [{}, { id: undefined, url: undefined }]) {
    const missing = await call("venues.get", args);
    expectError(missing, 3, "MISSING_REQUIREMENT");
    assert.match(missing.message, /^exactly one of --id, --url is required$/);
  }
  assert.deepEqual(calls(), []);
});

read("availability emits normalized slots without seat identifiers", async () => {
  const result = await call("availability.search", { id: "245375", date: "2026-12-20", party: "2" });
  assert.equal(result.code, 0, result.message);
  assert.equal(result.data.provider, "pocketconcierge");
  assert.deepEqual(result.data, {
    provider: "pocketconcierge",
    date: "2026-12-20",
    party: 2,
    slots: [
      {
        date: "2026-12-20",
        time: "11:30",
        timezone: "Asia/Tokyo",
        epoch: Date.parse("2026-12-20T11:30:00+09:00") / 1000,
        course: "握りコース",
        courseId: "165751",
        mode: "waitlist",
        price: 22000,
        cancellationFee: null,
        url: VENUE_URL,
      },
      {
        date: "2026-12-20",
        time: "17:00",
        timezone: "Asia/Tokyo",
        epoch: Date.parse("2026-12-20T17:00:00+09:00") / 1000,
        course: "おまかせコース",
        courseId: "165797",
        mode: "instant",
        price: 34100,
        cancellationFee: null,
        url: VENUE_URL,
      },
    ],
  });
  assert.doesNotMatch(JSON.stringify(result), /secretSeatExpiration|private-seat|"(id|endTime|seatingType|minPartySize|maxPartySize)"/);
  const [request] = calls();
  assert.equal(request.operation, "Slots");
  assert.equal(request.language, "ja");
  assert.deepEqual(request.variables, { id: "245375", date: "2026-12-20" });
});

read("availability keeps the party and time-window filters", async () => {
  const large = await call("availability.search", { id: "245375", date: "2026-12-20", party: "6" });
  assert.deepEqual(
    large.data.slots.map((slot) => [slot.time, slot.mode]),
    [
      ["11:30", "waitlist"],
      ["18:00", "instant"],
    ],
  );

  const window = await call("availability.search", {
    id: "245375",
    date: "2026-12-20",
    party: "6",
    after: "17:30",
    before: "20:00",
  });
  assert.deepEqual(
    window.data.slots.map((slot) => slot.time),
    ["18:00"],
  );

  // after is inclusive and before exclusive.
  const edge = await call("availability.search", { id: "245375", date: "2026-12-20", party: "2", after: "11:30", before: "17:00" });
  assert.deepEqual(
    edge.data.slots.map((slot) => slot.time),
    ["11:30"],
  );
});

read("a session time is read in Tokyo time whatever offset it was written with", async () => {
  const result = await call("availability.search", { id: "245375", date: "2026-12-28", party: "2" });
  assert.equal(result.code, 0, result.message);
  assert.deepEqual(
    result.data.slots.map((slot) => [slot.date, slot.time, slot.courseId]),
    [
      ["2026-12-28", "01:00", "165797"],
      ["2026-12-28", "12:30", "165751"],
    ],
  );
  // 16:00Z on the 27th is 01:00 on the 28th in Tokyo: the epoch is that instant, not 16:00.
  assert.equal(result.data.slots[0].epoch, Date.parse("2026-12-28T01:00:00+09:00") / 1000);
  assert.equal(result.data.slots[1].epoch, Math.floor(Date.parse("2026-12-28T12:30:45.500+09:00") / 1000));
  for (const slot of result.data.slots) {
    const local = localParts(slot.epoch * 1000, slot.timezone);
    assert.equal(local.date, slot.date);
    assert.equal(fmtClock(local.seconds), slot.time);
  }
});

read("an impossible calendar time is invalid even when it normalizes to the requested date", async () => {
  // Date reads each of these as the date asked for: February 30 as March 2, a
  // non-leap February 29 as March 1, month 13 as January, and so on.
  const cases = [
    ["2026-03-02", "day 30 of February"],
    ["2027-03-01", "February 29 of a non-leap year"],
    ["2027-01-01", "month 13"],
    ["2026-04-06", "hour 24"],
    ["2027-01-06", "hour 24"],
    ["2026-06-10", "minute 60"],
    ["2026-07-11", "second 60"],
    ["2026-07-31", "day 0"],
    ["2027-01-17", "offset minute 60"],
    ["2027-01-19", "offset hour 24"],
  ];
  for (const [date, what] of cases) {
    const result = await call("availability.search", { id: "245375", date, party: "2" });
    assert.equal(result.code, 5, `${what}: ${JSON.stringify(result)}`);
    expectError(result, 5, "PROVIDER_RESPONSE_INVALID");
    assert.equal(result.message, "provider returned an invalid response", what);
  }
});

read("a real leap day and a time in another offset are read in Tokyo time", async () => {
  const leap = await call("availability.search", { id: "245375", date: "2028-02-29", party: "2" });
  assert.equal(leap.code, 0, leap.message);
  assert.deepEqual(
    leap.data.slots.map((slot) => [slot.date, slot.time, slot.epoch]),
    [["2028-02-29", "17:00", Date.parse("2028-02-29T17:00:00+09:00") / 1000]],
  );

  // 02:00 at +05:30 is 05:30 on the same Tokyo date.
  const offset = await call("availability.search", { id: "245375", date: "2026-12-29", party: "2" });
  assert.equal(offset.code, 0, offset.message);
  assert.deepEqual(
    offset.data.slots.map((slot) => [slot.date, slot.time, slot.epoch]),
    [["2026-12-29", "05:30", Date.parse("2026-12-29T05:30:00+09:00") / 1000]],
  );

  // +14:00 is the widest offset ISO 8601 allows; -00:00 is the same instant as Z.
  const widest = await call("availability.search", { id: "245375", date: "2027-01-20", party: "2" });
  assert.equal(widest.code, 0, widest.message);
  assert.deepEqual(
    widest.data.slots.map((slot) => [slot.date, slot.time, slot.epoch]),
    [
      ["2027-01-20", "00:00", Date.parse("2027-01-20T00:00:00+09:00") / 1000],
      ["2027-01-20", "03:00", Date.parse("2027-01-20T03:00:00+09:00") / 1000],
    ],
  );
});

read("a long fraction stays inside its own second and day", async () => {
  const result = await call("availability.search", { id: "245375", date: "2027-01-18", party: "2" });
  assert.equal(result.code, 0, result.message);
  // 12:30:00.9999 and 12:30:00.9999999999999999 share a second, and so do
  // 23:59:59.9999 and 23:59:59.9999999999999999: the course tells them apart.
  assert.deepEqual(
    result.data.slots.map((slot) => [slot.date, slot.time, slot.epoch, slot.courseId]),
    [
      ["2027-01-18", "12:30", Date.parse("2027-01-18T12:30:00+09:00") / 1000, "165751"],
      ["2027-01-18", "12:30", Date.parse("2027-01-18T12:30:00+09:00") / 1000, "165797"],
      ["2027-01-18", "23:59", Date.parse("2027-01-18T23:59:59+09:00") / 1000, "165751"],
      ["2027-01-18", "23:59", Date.parse("2027-01-18T23:59:59+09:00") / 1000, "165797"],
    ],
  );
  // The last two sit at the end of the 18th, not at 00:00 on the 19th.
  assert.equal(result.data.slots.at(-1).epoch + 1, Date.parse("2027-01-19T00:00:00+09:00") / 1000);
  for (const slot of result.data.slots) {
    const local = localParts(slot.epoch * 1000, slot.timezone);
    assert.equal(local.date, slot.date);
    assert.equal(fmtClock(local.seconds), slot.time);
  }
});

read("a seatingType that is not a string is invalid, whatever filter would hide it", async () => {
  const cases = [
    ["2027-01-21", "object seating type"],
    ["2027-01-22", "array seating type"],
    ["2027-01-23", "numeric seating type"],
    ["2027-01-24", "boolean seating type"],
  ];
  for (const [date, what] of cases) {
    const result = await call("availability.search", { id: "245375", date, party: "2" });
    assert.equal(result.code, 5, `${what}: ${JSON.stringify(result)}`);
    expectError(result, 5, "PROVIDER_RESPONSE_INVALID");
    assert.doesNotMatch(JSON.stringify(result), /\[object Object\]|private|canary/);
  }
  // The malformed session sits outside the party size.
  const hidden = await call("availability.search", { id: "245375", date: "2027-01-25", party: "2" });
  expectError(hidden, 5, "PROVIDER_RESPONSE_INVALID");

  // Null and absent are the shapes the query returns.
  const shapes = await call("availability.search", { id: "245375", date: "2027-01-26", party: "2" });
  assert.equal(shapes.code, 0, shapes.message);
  assert.deepEqual(
    shapes.data.slots.map((slot) => slot.time),
    ["17:00", "18:00"],
  );
});

read("a malformed course is invalid, never a coerced id, name, or price", async () => {
  const cases = [
    ["2026-11-01", "object id"],
    ["2027-01-03", "object id"],
    ["2026-11-02", "missing id"],
    ["2026-11-03", "numeric id"],
    ["2026-11-04", "object name"],
    ["2026-11-05", "string price"],
    ["2027-01-16", "valid fixed price beside a string cost per guest"],
    ["2026-11-06", "boolean price before a valid cost per guest"],
    ["2026-11-07", "string cost per guest"],
    ["2026-11-08", "numeric service type"],
    ["2026-11-09", "string course"],
    ["2026-11-10", "array course"],
    // The party filter would have hidden this session.
    ["2026-11-11", "malformed course in a session outside the party size"],
  ];
  for (const [date, what] of cases) {
    const result = await call("availability.search", { id: "245375", date, party: "2" });
    assert.equal(result.code, 5, `${what}: ${JSON.stringify(result)}`);
    expectError(result, 5, "PROVIDER_RESPONSE_INVALID");
    assert.equal(result.message, "provider returned an invalid response", what);
    assert.doesNotMatch(JSON.stringify(result), /\[object Object\]|private|canary/);
  }
});

read("a partial or unknown session is invalid, whatever filter would hide it", async () => {
  // Without a party bound or a session type, the watcher used to return no
  // slot, or a waitlist slot, for each of these.
  const cases = [
    ["2027-01-10", "missing minimum party size"],
    ["2027-01-11", "missing maximum party size"],
    ["2027-01-12", "missing session type"],
    ["2027-01-13", "unknown session type"],
  ];
  for (const [date, what] of cases) {
    const result = await call("availability.search", { id: "245375", date, party: "2" });
    assert.equal(result.code, 5, `${what}: ${JSON.stringify(result)}`);
    expectError(result, 5, "PROVIDER_RESPONSE_INVALID");
  }
  // The partial session sits outside the party size and the time window.
  for (const args of [{ party: "8" }, { party: "2", after: "17:00" }]) {
    const result = await call("availability.search", { id: "245375", date: "2027-01-14", ...args });
    expectError(result, 5, "PROVIDER_RESPONSE_INVALID");
    assert.equal(result.message, "provider returned an invalid response");
  }
});

read("a seat sold without a course is a slot with null course fields", async () => {
  const none = await call("availability.search", { id: "245375", date: "2026-11-20", party: "2" });
  assert.equal(none.code, 0, none.message);
  assert.deepEqual(
    none.data.slots.map((slot) => [slot.time, slot.course, slot.courseId, slot.price, slot.mode]),
    [
      ["17:00", null, null, null, "instant"],
      ["18:00", null, null, null, "instant"],
    ],
  );

  // A present course may carry null fields; its price can come from either price field.
  const nullable = await call("availability.search", { id: "245375", date: "2026-11-21", party: "2" });
  assert.equal(nullable.code, 0, nullable.message);
  assert.deepEqual(
    nullable.data.slots.map((slot) => [slot.time, slot.course, slot.courseId, slot.price]),
    [["17:00", null, "165797", 5000]],
  );
});

read("a session without a price is returned with a null price", async () => {
  const result = await call("availability.search", { id: "245375", date: "2026-12-25", party: "2" });
  assert.equal(result.code, 0, result.message);
  assert.deepEqual(
    result.data.slots.map((slot) => [slot.time, slot.course, slot.price]),
    [["17:00", "おまかせコース", null]],
  );
});

read("empty availability succeeds; a dropped, partial, or misdated session is invalid, not empty", async () => {
  const empty = await call("availability.search", { id: "245375", date: "2026-12-21", party: "2" });
  assert.equal(empty.code, 0);
  assert.deepEqual(empty.data.slots, []);

  // A date-only time, a time with no offset, and a time that is another local
  // date than the one requested can all be parsed; none may become a slot.
  const cases = [
    ["2026-12-22", "empty session object"],
    ["2026-12-23", "unparseable time"],
    ["2026-12-24", "non-array availability"],
    ["2026-12-26", "date-only time"],
    ["2026-12-27", "time without an offset"],
    ["2026-12-30", "time on another local date"],
  ];
  for (const [date, what] of cases) {
    const invalid = await call("availability.search", { id: "245375", date, party: "2" });
    assert.equal(invalid.code, 5, `${what}: ${JSON.stringify(invalid)}`);
    assert.equal(invalid.error, "PROVIDER_RESPONSE_INVALID", what);
    assert.equal(invalid.message, "provider returned an invalid response");
    assert.doesNotMatch(JSON.stringify(invalid), /private/);
  }
});

read("a session on another local date than the one requested is invalid, whatever date it was written with", async () => {
  // 23:30 on the 29th in Tokyo, answered for a request on the 30th.
  // 00:30 at +14:00 is 19:30 on the 17th in Tokyo, and 20:00 at -12:00 is
  // 17:00 on the 20th: both are written on the requested date.
  const cases = [
    ["2026-12-30", "the evening before"],
    ["2026-12-18", "a day earlier in Tokyo"],
    ["2026-12-19", "a day later in Tokyo"],
  ];
  for (const [date, what] of cases) {
    const result = await call("availability.search", { id: "245375", date, party: "2" });
    assert.equal(result.code, 5, `${what}: ${JSON.stringify(result)}`);
    expectError(result, 5, "PROVIDER_RESPONSE_INVALID");
    assert.equal(result.message, "provider returned an invalid response", what);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  // The evening before sits beside a valid session and outside party size 2:
  // neither keeps the response from being refused.
  for (const party of ["2", "8"]) {
    expectError(await call("availability.search", { id: "245375", date: "2026-12-31", party }), 5, "PROVIDER_RESPONSE_INVALID");
  }

  // 16:00Z on the 27th is 01:00 on the 28th in Tokyo, so it is a slot on the
  // 28th. Every slot's epoch is on the date it is returned under.
  const control = await call("availability.search", { id: "245375", date: "2026-12-28", party: "2" });
  assert.equal(control.code, 0, control.message);
  assert.deepEqual(
    control.data.slots.map((slot) => [slot.date, slot.time, localParts(slot.epoch * 1000, slot.timezone).date]),
    [
      ["2026-12-28", "01:00", "2026-12-28"],
      ["2026-12-28", "12:30", "2026-12-28"],
    ],
  );
  // Written on the 27th, and on the 28th in Tokyo: both are refused for a
  // request on the 27th.
  expectError(await call("availability.search", { id: "245375", date: "2026-12-27", party: "2" }), 5, "PROVIDER_RESPONSE_INVALID");
});

read("invalid availability arguments fail before the network", async () => {
  const base = { id: "245375", date: "2026-12-20", party: "2" };
  const cases = [
    { date: "2026-02-30" },
    { date: "20261220" },
    { party: "0" },
    { party: "21" },
    { party: "two" },
    { after: "24:00" },
    { before: "7pm" },
    { after: "20:00", before: "19:00" },
  ];
  for (const args of cases) {
    expectError(await call("availability.search", { ...base, ...args }), 2, "INVALID_ARGUMENT");
  }
  // The public session query is verified for numeric venue ids only.
  expectError(await call("availability.search", { ...base, id: HASH }), 2, "INVALID_ARGUMENT");
  expectError(
    await call("availability.search", { ...base, id: undefined, url: `https://www.pocket-concierge.jp/restaurants/${HASH}` }),
    2,
    "INVALID_ARGUMENT",
  );
  assert.deepEqual(calls(), []);
});

read("every read sends guest headers and no booking or authenticated query", async () => {
  const commands = [
    ["venues.search", { query: "sushi", page: "2" }],
    ["venues.search", { area: ["Ginza/Shimbashi/Yurakucho"] }],
    ["venues.get", { id: HASH }],
    ["venues.get", { url: VENUE_URL }],
    ["availability.search", { id: "245375", date: "2026-12-20", party: "2" }],
  ];
  for (const [operation, args] of commands) {
    const result = await call(operation, args);
    assert.equal(result.code, 0, result.message);
  }
  const logged = calls();
  assert.equal(logged.length, 6);
  for (const request of logged) {
    assert.equal(request.method, "POST");
    assert.equal(request.path, "/graphql");
    assert.equal(request.mutation, false);
    assert.equal(request.authOrigin, "GUEST_ORIGIN");
    // Course ids are per locale, so venue reads must use the watcher's locale.
    assert.equal(request.language, request.operation === "SearchProperties" ? "en" : "ja");
    assert.ok(["SearchProperties", "searchVenues", "PartialVenueWithCourses", "Slots"].includes(request.operation), request.operation);
    for (const header of ["cookie", "access-token", "uid", "expiry", "client", "token-type", "x-csrf-token"]) {
      assert.ok(!request.headerNames.includes(header), `${request.operation} sent ${header}`);
    }
  }
});

read("repeated --area and --cuisine flags reach one search as arrays, in either flag form", async () => {
  const options = { mock: "pocketconcierge", log: logFile };
  const repeated = await run(
    [
      "venues",
      "search",
      "--provider",
      "pocketconcierge",
      "--area",
      "Ginza/Shimbashi/Yurakucho",
      "--area=Shibuya/Ebisu",
      "--cuisine=sushi",
      "--cuisine",
      "French",
    ],
    options,
  );
  assert.equal(repeated.code, 0, repeated.stdout);
  assert.deepEqual(calls().at(-1).variables, { pagination: { page: 1, limit: 50 }, areaIds: ["4", "5"], cuisines: ["2", "8"] });

  const single = await run(["venues", "search", "--provider", "pocketconcierge", "--area", "4"], options);
  assert.equal(single.code, 0, single.stdout);
  assert.deepEqual(calls().at(-1).variables, { pagination: { page: 1, limit: 50 }, areaIds: ["4"] });
});

read("every option other than --area and --cuisine is rejected when repeated", async () => {
  const cases = [
    ["venues", "search", "--provider", "pocketconcierge", "--query", "sushi", "--query=sushi"],
    ["venues", "search", "--provider", "pocketconcierge", "--page", "1", "--page", "2"],
    ["venues", "get", "--provider", "pocketconcierge", "--id", "245375", "--id", HASH],
    [
      "availability",
      "search",
      "--provider",
      "pocketconcierge",
      "--id",
      "245375",
      "--date",
      "2026-12-20",
      "--date",
      "2026-12-21",
      "--party",
      "2",
    ],
    ["availability", "search", "--provider", "pocketconcierge", "--id", "245375", "--date", "2026-12-20", "--party", "2", "--party", "2"],
  ];
  for (const args of cases) {
    const result = await run(args, { mock: "pocketconcierge", log: logFile });
    expectCliError(result, 2, "INVALID_ARGUMENT");
    assert.match(result.body.error.message, /was provided more than once$/);
    assert.deepEqual(calls(), [], args.join(" "));
  }
});

read("a provider without these reads says so, as does a flag the provider does not take", async () => {
  // Hot Pepper has venue get and availability now; its venue search, and Dish Cult, stay unsupported.
  const reads = [
    ["venues.search", ["--query", "sushi"], "hotpepper"],
    ["venues.search", ["--query", "sushi"], "dishcult"],
    ["venues.get", ["--id", "245375"], "dishcult"],
    ["availability.search", ["--id", "245375", "--date", "2026-12-20", "--party", "2"], "dishcult"],
  ];
  for (const [operation, args, provider] of reads) {
    const result = await run([...operation.split("."), "--provider", provider, ...args], { mock: "pocketconcierge", log: logFile });
    expectCliError(result, 3, "UNSUPPORTED_CAPABILITY");
    assert.deepEqual(result.body.error.details, { provider, capability: operation });
  }
  for (const [operation, args, option] of [
    ["venues.get", ["--slug", "245375"], "--slug"],
    ["availability.search", ["--slug", "245375", "--date", "2026-12-20", "--party", "2"], "--slug"],
  ]) {
    const result = await run([...operation.split("."), "--provider", "pocketconcierge", ...args], {
      mock: "pocketconcierge",
      log: logFile,
    });
    expectCliError(result, 3, "UNSUPPORTED_OPTION");
    assert.deepEqual(result.body.error.details, { provider: "pocketconcierge", option });
  }
  assert.deepEqual(calls(), []);
});

read("the provider is inferred from a restaurant URL and must agree with --provider", async () => {
  for (const [operation, args] of [
    ["venues.get", []],
    ["availability.search", ["--date", "2026-12-20", "--party", "2"]],
  ]) {
    const inferred = await run([...operation.split("."), "--url", VENUE_URL, ...args], { mock: "pocketconcierge", log: logFile });
    assert.equal(inferred.code, 0, inferred.stdout);
    assert.equal(inferred.body.data.provider, "pocketconcierge");
  }
  const conflict = await run(["venues", "get", "--provider", "resy", "--url", VENUE_URL], { mock: "pocketconcierge", log: logFile });
  expectCliError(conflict, 2, "INVALID_ARGUMENT");
});

read("each answer is one safe JSON line: no seat identifier, credential, or upstream detail", async () => {
  const options = { mock: "pocketconcierge", log: logFile };
  for (const [operation, args] of [
    ["venues.search", ["--query", "sushi"]],
    ["venues.get", ["--id", "245375"]],
    ["availability.search", ["--id", "245375", "--date", "2026-12-20", "--party", "2"]],
  ]) {
    const result = await run([...operation.split("."), "--provider", "pocketconcierge", ...args], options);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(result.body.operation, operation);
    assert.doesNotMatch(
      result.stdout,
      /secretSeatExpiration|private-seat|longDescription|reservationTerms|googleMapUrl|imageUrls|configToken|book_token|access-token|cookie/i,
    );
  }
  for (const [operation, args] of [
    ["venues.search", ["--query", "malformed-null"]],
    ["venues.search", ["--query", "network"]],
    ["venues.get", ["--id", "100001"]],
    ["venues.get", ["--id", "100006"]],
    ["availability.search", ["--id", "245375", "--date", "2026-12-22", "--party", "2"]],
  ]) {
    const result = await run([...operation.split("."), "--provider", "pocketconcierge", ...args], options);
    assert.equal(result.code, 5, result.stdout);
    assert.equal(result.body.ok, false);
    assert.deepEqual(Object.keys(result.body), ["version", "ok", "operation", "error"]);
    assert.deepEqual(Object.keys(result.body.error), ["code", "message"]);
    assert.doesNotMatch(result.stdout, /private/);
  }
});

read("handlers keep the shape the shared operations registry reads", async () => {
  for (const [name, capability] of Object.entries(operations)) {
    for (const [option, type] of Object.entries(capability.options)) {
      // tools/ops.mjs accepts these option names, and repeats only a "string[]" option.
      assert.match(option, /^[a-z][a-z0-9-]*$/);
      assert.ok(type === "string" || type === "string[]", `${name}: ${option} is ${type}`);
    }
    for (const option of [...(capability.required || []), ...(capability.oneOf || [])]) {
      assert.ok(Object.hasOwn(capability.options, option), `${name}: ${option}`);
    }
    assert.equal(typeof capability.run, "function");
    assert.ok((capability.limitations || []).every((item) => typeof item === "string" && item.length));
  }
});
