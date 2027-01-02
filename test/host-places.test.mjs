// The hosted address lookup in process, every request answered by a swapped fetch.
import test from "node:test";
import assert from "node:assert/strict";
import {
  LookupRefusal,
  MIN_RADIUS_KM,
  approximate,
  areaName,
  createPlaceLookup,
  holds,
  placeLabel,
  placesFrom,
} from "../src/host-places.mjs";
import { against, json, rawResponse } from "./helpers/http.mjs";

const feature = (lon, lat, properties) => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [lon, lat] },
  properties: { countrycode: "CZ", ...properties },
});
const KARLIN = {
  type: "FeatureCollection",
  features: [
    feature(14.459067, 50.0961696, { name: "Karlín", district: "Praha 8", city: "Praha", type: "locality" }),
    // The same place as its land registry area, metres away.
    feature(14.4582948, 50.0955731, { name: "Karlín", district: "obvod Praha 8", city: "Praha", type: "other" }),
    feature(16.9759543, 48.974327, { name: "Karlín", county: "okres Hodonín", type: "city" }),
    feature(16.9772999, 48.9757758, { name: "Karlín", county: "okres Hodonín", type: "city" }),
    feature(14.45, 50.09, { street: "Karlínské náměstí", housenumber: "7", district: "Karlín", city: "Praha", type: "house" }),
    feature(13.4, 52.5, { name: "Karlin", city: "Berlin", countrycode: "DE" }),
    feature(14.4, 91, { name: "Off the map", city: "Praha" }),
    feature("14.4", "50.1", { name: "Strings", city: "Praha" }),
    { type: "Feature", properties: { countrycode: "CZ", name: "No geometry" } },
  ],
};

test("places are Czech only, labelled to tell similar ones apart, without ones that would look the same", () => {
  assert.deepEqual(placesFrom(KARLIN), [
    { label: "Karlín, Praha 8", lat: 50.1, lon: 14.46 },
    { label: "Karlín, okres Hodonín", lat: 48.97, lon: 16.98 },
    { label: "Karlínské náměstí 7, Karlín, Praha", lat: 50.09, lon: 14.45 },
  ]);
  assert.deepEqual(placesFrom({ features: "nope" }), []);
  assert.deepEqual(placesFrom(null), []);
  // A returned string is display text: one line, no control characters, bounded.
  assert.equal(
    placeLabel({ name: "Café\u0000 <b>\n\tX</b>", street: "Ulice", housenumber: "1", city: "Brno" }),
    "Café <b> X</b>, Ulice 1, Brno",
  );
  assert.equal(placeLabel({ name: "x".repeat(200) }).length, 60);
  assert.equal(placeLabel({ street: "Vinohradská", city: "Praha" }), "Vinohradská, Praha");
  assert.equal(placeLabel({}), "");
});

/** A lookup whose clock is `clock.now`, its log kept in `events`. */
function setup() {
  const events = [];
  const clock = { now: 1_000_000 };
  const log = { warn: (event, fields) => events.push({ event, ...fields }) };
  const places = createPlaceLookup({ log, now: () => clock.now });
  return { events, clock, lookup: places.search, reverse: places.reverse };
}

const read = (url, init) => ({ url: new URL(String(url)), init });
const refusal = (code) => (err) => err instanceof LookupRefusal && err.code === code;

test("a lookup asks Photon for Czechia with only the words, follows no redirect, gives up after 5 s, and caches the answer for that friend", async () => {
  const { lookup } = setup();
  const timeouts = [];
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => (timeouts.push(ms), timeout.call(AbortSignal, ms));
  let first;
  try {
    first = await against(
      () => json(KARLIN),
      () => lookup("alice", "  Karlín \n "),
      read,
    );
  } finally {
    AbortSignal.timeout = timeout;
  }
  const { result, calls } = first;
  assert.deepEqual(timeouts, [5000]);
  assert.equal(result.length, 3);
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(`${url.origin}${url.pathname}`, "https://photon.komoot.io/api/");
  assert.deepEqual(Object.fromEntries(url.searchParams), { q: "Karlín", limit: "12", bbox: "12.09,48.55,18.87,51.06" });
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal, "a lookup has a timeout");
  assert.deepEqual(Object.keys(init.headers), ["Accept"], "no cookie, name or other header of the friend's or the operator's");
  // The same words again from the same friend: no second request.
  const again = await against(
    () => json(KARLIN),
    () => lookup("alice", "karlín"),
    read,
  );
  assert.deepEqual([again.result, again.calls.length], [result, 0]);
  // From another friend they are asked afresh, so no friend can time a lookup to learn what another typed.
  const other = await against(
    () => json(KARLIN),
    () => lookup("bob", "karlín"),
    read,
  );
  assert.equal(other.calls.length, 1);
});

test("the cache keeps the latest 500 answers across every friend", async () => {
  const { lookup, clock } = setup();
  const { calls } = await against(
    () => json(KARLIN),
    async () => {
      for (let i = 0; i <= 500; i++) {
        // Within the per-minute limits.
        if (i && i % 30 === 0) clock.now += 60_000;
        await lookup(i % 2 ? "alice" : "bob", `street ${i}`);
      }
      clock.now += 60_000;
      await lookup("alice", "street 1");
      await lookup("bob", "street 0");
    },
    read,
  );
  assert.deepEqual(
    calls.slice(501).map(({ url }) => url.searchParams.get("q")),
    ["street 0"],
    "the oldest answer was dropped, the next kept",
  );
});

test("words too short or too long are refused before any request", async () => {
  const { lookup } = setup();
  const { calls } = await against(
    () => json(KARLIN),
    async () => {
      await assert.rejects(lookup("alice", "Ka "), refusal("short"));
      await assert.rejects(lookup("alice", null), refusal("short"));
      await assert.rejects(lookup("alice", "x".repeat(101)), refusal("long"));
    },
    read,
  );
  assert.equal(calls.length, 0);
});

test("each friend and the whole server are rate-limited per minute", async () => {
  const { lookup, clock } = setup();
  let n = 0;
  await against(
    () => json(KARLIN),
    async () => {
      await lookup("dave", "dave's street");
      for (let i = 0; i < 30; i++) await lookup("alice", `street ${n++}`);
      await assert.rejects(lookup("alice", `street ${n++}`), refusal("limited"), "the 31st of one friend's minute");
      await assert.rejects(lookup("alice", "street 0"), refusal("limited"), "even a cached one");
      for (let i = 0; i < 29; i++) await lookup("bob", `street ${n++}`);
      await assert.rejects(lookup("carol", `street ${n++}`), refusal("limited"), "the server's 61st ask of its minute");
      assert.equal((await lookup("dave", "dave's street")).length, 3, "a cached answer asks Photon nothing");
      clock.now += 60_000;
      assert.equal((await lookup("alice", `street ${n++}`)).length, 3, "a new minute");
    },
    read,
  );
});

test("a failed lookup says only why, never the words, and is not cached", async () => {
  const { lookup, events } = setup();
  const secret = "Moje adresa 12";
  for (const [answer, code] of [
    [() => new Response(null, { status: 500 }), "down"],
    [() => rawResponse("not json"), "down"],
    [() => rawResponse("x".repeat(300 * 1024)), "down"],
    [() => Promise.reject(new TypeError(`fetch failed for ${secret}`)), "down"],
  ]) {
    await against(answer, () => assert.rejects(lookup("alice", secret), refusal(code)), read);
  }
  assert.deepEqual(
    events.map((event) => event.reason),
    ["down", "SyntaxError", "Error", "TypeError"],
  );
  assert.ok(!JSON.stringify(events).includes(secret), "the log names what the friend typed");
  const { calls } = await against(
    () => json(KARLIN),
    () => lookup("alice", secret),
    read,
  );
  assert.equal(calls.length, 1, "a failure is asked again");
});

test("after Photon says too many, nobody asks it again for its Retry-After, from one minute up to 15", async () => {
  for (const [header, pause] of [
    ["120", 120_000],
    [null, 60_000],
    ["5", 60_000],
    ["99999", 15 * 60_000],
  ]) {
    const { lookup, clock, events } = setup();
    await against(
      () => json(KARLIN),
      () => lookup("dave", "dave's street"),
      read,
    );
    const limited = () => new Response(null, { status: 429, headers: header ? { "Retry-After": header } : {} });
    await against(limited, () => assert.rejects(lookup("alice", "Karlín"), refusal("limited")), read);
    assert.deepEqual(
      events.map((event) => event.reason),
      ["limited"],
    );
    clock.now += pause - 1;
    const paused = await against(
      () => json(KARLIN),
      async () => {
        await assert.rejects(lookup("bob", "Smíchov"), refusal("limited"), `still paused (${header})`);
        assert.equal((await lookup("dave", "dave's street")).length, 3, "a cached answer is still given");
      },
      read,
    );
    assert.equal(paused.calls.length, 0, `nothing asked while paused (${header})`);
    clock.now += 1;
    const after = await against(
      () => json(KARLIN),
      () => lookup("bob", "Smíchov"),
      read,
    );
    assert.equal(after.calls.length, 1, `asked again once the pause is over (${header})`);
  }
});

// Photon's reverse answers, as it gave them for two rounded spots: the nearest house, with its town around it.
const HOUSE_IN = (properties) => ({
  features: [feature(15.0401, 50.1899, { osm_key: "place", type: "house", street: "Havlíčkova", housenumber: "538/7", ...properties })],
});
const NYMBURK = HOUSE_IN({ district: "Všechlapský vrch", city: "Nymburk", county: "okres Nymburk" });
const PRAGUE_8 = HOUSE_IN({ locality: "Karlín", district: "Praha 8", city: "Praha" });

test("a spot's area is named by its town, or in a city by its quarter and district, never by a street", () => {
  assert.equal(areaName(NYMBURK), "Nymburk");
  assert.equal(areaName(PRAGUE_8), "Karlín, Praha 8");
  assert.equal(areaName(HOUSE_IN({ locality: "Veveří", district: "Brno-střed", city: "Brno" })), "Veveří, Brno-střed");
  assert.equal(areaName(HOUSE_IN({ district: "Lhota" })), "Lhota");
  assert.equal(areaName(HOUSE_IN({ city: "Berlin", countrycode: "DE" })), "");
  assert.equal(areaName(HOUSE_IN({ street: "Only a street" })), "");
  assert.equal(areaName(null), "");
});

test("a location is rounded before it is asked about, named once per friend, and a failure names no spot", async () => {
  const { reverse, events } = setup();
  const { result, calls } = await against(
    () => json(NYMBURK),
    () => reverse("alice", 50.189912, 15.041234),
    read,
  );
  assert.deepEqual(result, { label: "Nymburk", lat: 50.19, lon: 15.04 });
  assert.equal(`${calls[0].url.origin}${calls[0].url.pathname}`, "https://photon.komoot.io/reverse");
  assert.deepEqual(
    Object.fromEntries(calls[0].url.searchParams),
    { lat: "50.19", lon: "15.04" },
    "only the rounded spot leaves the server",
  );
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(Object.keys(calls[0].init.headers), ["Accept"]);
  const again = await against(
    () => json(NYMBURK),
    () => reverse("alice", 50.1901, 15.0399),
    read,
  );
  assert.deepEqual([again.result, again.calls.length], [result, 0], "the same rounded spot is cached for that friend");
  // Nothing Czech there: no name, and the page keeps its own "Near …".
  const abroad = await against(
    () => json(HOUSE_IN({ city: "Berlin", countrycode: "DE" })),
    () => reverse("alice", 52.52, 13.4),
    read,
  );
  assert.equal(abroad.result, null);
  await against(
    () => new Response(null, { status: 502 }),
    () => assert.rejects(reverse("alice", 49.123456, 16.654321), refusal("down")),
    read,
  );
  await against(
    () => Promise.reject(new TypeError("fetch failed for 49.12,16.65")),
    () => assert.rejects(reverse("bob", 49.123456, 16.654321), refusal("down")),
    read,
  );
  assert.deepEqual(
    events.map((event) => event.reason),
    ["down", "TypeError"],
  );
  assert.doesNotMatch(JSON.stringify(events), /49\.1|16\.6/, "the log names no spot");
  await assert.rejects(reverse("alice", NaN, 15), refusal("invalid"));
  await assert.rejects(reverse("alice", 91, 15), refusal("invalid"));
});

test("reverse lookups never use up a friend's searches, and share the server's limit", async () => {
  const { lookup, reverse } = setup();
  await against(
    () => json(NYMBURK),
    async () => {
      // Moving an area on the map: cached spots count too.
      for (let i = 0; i < 15; i++) await reverse("alice", 50 + (i % 3) / 100, 15);
      await assert.rejects(reverse("alice", 50.5, 15), refusal("limited"), "the 16th reverse lookup of one friend's minute");
    },
    read,
  );
  await against(
    () => json(KARLIN),
    async () => {
      for (let i = 0; i < 30; i++) await lookup("alice", `street ${i}`);
      await assert.rejects(lookup("alice", "street 30"), refusal("limited"));
    },
    read,
  );
  // The server's 60 asks of Photon a minute hold across both kinds: 3 reverse and 30 searches so far.
  await against(
    () => json(NYMBURK),
    async () => {
      for (let i = 0; i < 27; i++) await reverse(`friend ${Math.floor(i / 15)}`, 49 + i / 100, 16);
      await assert.rejects(reverse("carol", 48, 16), refusal("limited"), "the server's 61st ask of its minute");
    },
    read,
  );
});

// Kilometres between two points on a sphere of the Earth's mean radius.
const km = (a, b) => {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};

test("a rounded spot is always within the smallest area of the point it came from", () => {
  let farthest = 0;
  for (let i = 0; i < 100_000; i++) {
    const point = { lat: Math.random() * 180 - 90, lon: Math.random() * 360 - 180 };
    farthest = Math.max(farthest, km(point, { lat: approximate(point.lat), lon: approximate(point.lon) }));
  }
  assert.ok(farthest < MIN_RADIUS_KM, `a point rounded ${farthest} km away`);
  assert.ok(farthest > 0.5, "rounding is to about a kilometre");
});

test("an area that holds a friend's rounded location holds where they really are", () => {
  const rounded = (point) => ({ lat: approximate(point.lat), lon: approximate(point.lon) });
  for (let i = 0; i < 100_000; i++) {
    const exact = { lat: Math.random() * 140 - 70, lon: Math.random() * 360 - 180 };
    const spot = rounded({ lat: exact.lat + Math.random() * 0.2 - 0.1, lon: exact.lon + Math.random() * 0.2 - 0.1 });
    const size = MIN_RADIUS_KM + Math.random() * 10;
    if (holds(spot, size, rounded(exact))) assert.ok(km(spot, exact) <= size, `${JSON.stringify({ spot, exact, size })}`);
  }
  // Around the friend's own rounded spot, the smallest area holds them: no warning before they move it.
  for (let lat = -60; lat <= 60; lat += 0.37)
    assert.ok(holds({ lat: approximate(lat), lon: 14.44 }, MIN_RADIUS_KM, { lat: approximate(lat), lon: 14.44 }), String(lat));
  const here = { lat: 50.09, lon: 14.45 };
  assert.equal(holds({ lat: 50.11, lon: 14.45 }, MIN_RADIUS_KM, here), false, "2.2 km north of a 1 km area");
  assert.equal(holds({ lat: 50.11, lon: 14.45 }, 3, here), true);
  assert.equal(holds({ lat: 50.09, lon: 14.5 }, 3, here), false, "3.6 km east, plus the rounding, of a 3 km area");
});
