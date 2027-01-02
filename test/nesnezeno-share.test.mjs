// Areas asked in one cycle share Nesnězeno reads; each answer must still be
// exactly the one the area's own requests would give.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as nesnezeno from "../src/nesnezeno.mjs";
import { poll } from "../src/poll.mjs";
import os from "node:os";
import path from "node:path";
import { observeScan } from "../src/observations.mjs";
import { against, json } from "./helpers/http.mjs";
import { openTestState } from "./helpers/state.mjs";

const { availability, distanceKm, parseShop } = nesnezeno;
const template = JSON.parse(fs.readFileSync(new URL("./fixtures/nesnezeno-products.json", import.meta.url), "utf8")).data[0];
const now = Date.parse("2026-12-10T12:00:00Z");
const PRAGUE = { latitude: 50.08, longitude: 14.43 };
const BRNO = { latitude: 49.195, longitude: 16.608 };

// A deterministic generator, so a failure names a case that can be replayed.
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The point `km` from `from` towards `bearing` radians. */
function towards(from, km, bearing) {
  const rad = Math.PI / 180;
  const d = km / 6371;
  const lat = from.latitude * rad;
  const lat2 = Math.asin(Math.sin(lat) * Math.cos(d) + Math.cos(lat) * Math.sin(d) * Math.cos(bearing));
  const lon2 =
    from.longitude * rad + Math.atan2(Math.sin(bearing) * Math.sin(d) * Math.cos(lat), Math.cos(d) - Math.sin(lat) * Math.sin(lat2));
  return { latitude: lat2 / rad, longitude: lon2 / rad };
}

const area = (point, radius, extra = {}) => ({
  provider: "nesnezeno",
  ...parseShop({ shop: `${point.latitude},${point.longitude}`, radius }),
  timezone: "Europe/Prague",
  ...extra,
});

/**
 * A fake Munch API over `world`: discovery answers the rows whose true spot
 * (`at`) is within the radius, nearest first, by the API's own distance
 * (measured equal to `distanceKm`), in pages of 7; a channel read answers its
 * products. `fail(url)` may answer instead.
 */
function api(world, fail = () => null) {
  const calls = [];
  const page = (rows, url) => {
    const n = Number(url.searchParams.get("page"));
    return json({ meta: { page: n, per_page: 7, total_found: rows.length }, data: rows.slice((n - 1) * 7, n * 7) });
  };
  const respond = (input) => {
    const url = new URL(input);
    calls.push(url);
    const failed = fail(url);
    if (failed) return failed;
    if (url.pathname.endsWith("/products/discover")) {
      const centre = { latitude: Number(url.searchParams.get("latitude")), longitude: Number(url.searchParams.get("longitude")) };
      const radius = Number(url.searchParams.get("radius"));
      const inside = world.rows
        .map((r) => ({ ...r, d: distanceKm(centre, r.at) }))
        .filter((r) => r.d <= radius)
        .sort((a, b) => a.d - b.d);
      return page(
        inside.map((r) => r.row),
        url,
      );
    }
    return page(world.channels.get(url.searchParams.get("channelId")) ?? [], url);
  };
  return { calls, respond, fetchImpl: async (input) => respond(input) };
}

/** Offer, channel and junk rows around the areas, some exactly on their edges. */
function world(rand, areas, { malformed = false } = {}) {
  const rows = [];
  const channels = new Map();
  let n = 0;
  const product = (at, fields = {}) => ({
    ...template,
    id: `p${n++}`,
    slug: `p${n}`,
    pickup_date: "2026-12-11",
    stock_quantity: Math.floor(rand() * 4),
    latitude: String(at.latitude),
    longitude: String(at.longitude),
    ...fields,
  });
  const spots = [];
  for (let i = 0; i < 160; i++) spots.push(towards(PRAGUE, rand() * 16, rand() * 2 * Math.PI));
  // Each area's radius becomes one spot's distance, so that spot is exactly on
  // its edge; identical areas stay identical.
  const edges = new Map();
  for (const a of areas) {
    for (const delta of [1e-9, -1e-9, 0.004, -0.004]) spots.push(towards(a, a.radius + delta, rand() * 2 * Math.PI));
    const key = `${a.shop},${a.radius}`;
    if (!edges.has(key)) {
      const edge = towards(a, a.radius, rand() * 2 * Math.PI);
      edges.set(key, distanceKm(a, edge));
      spots.push(edge);
    }
    a.radius = edges.get(key);
  }
  for (const at of spots) {
    const kind = rand();
    if (kind < 0.12) {
      const id = String(1000 + n++);
      rows.push({ at, row: { __typename: "Channel", id: rand() < 0.5 ? Number(id) : id, latitude: at.latitude, longitude: at.longitude } });
      // A channel's products may be anywhere, and one may repeat a discovered offer with another stock.
      const far = towards(PRAGUE, 40, rand() * 6);
      channels.set(id, [
        product(far),
        product(at, { stock_quantity: 0 }),
        product(far, { pickup_date: "Invalid date", pickup_intervals: "-" }),
      ]);
    } else if (kind < 0.16) {
      rows.push({ at, row: product(at, { currency: "EUR" }) });
    } else if (kind < 0.2) {
      rows.push({ at, row: product(at, { pickup_date: "Invalid date", pickup_intervals: "-" }) });
    } else {
      rows.push({ at, row: product(at) });
    }
  }
  const twin = rows.find(({ row }) => row.__typename === "Product" && row.currency === "CZK");
  channels.set("777", [{ ...twin.row, stock_quantity: 9 }]);
  // Remembered from an earlier round, listed by no discovery now.
  channels.set("9999", [product(towards(BRNO, 1, 0))]);
  if (malformed) {
    const broken = [{ latitude: null }, { latitude: "" }, { longitude: "east" }, { latitude: undefined }, { latitude: "95" }];
    for (const [i, fields] of broken.entries()) rows[i * 3].row = { ...rows[i * 3].row, ...fields };
  }
  return { rows, channels };
}

const known = (rand) => (rand() < 0.4 ? ["9999"] : rand() < 0.5 ? ["777", "9999"] : []);

/** Each area alone, then all of them in one poll; both answers and the requests each made. */
async function compare(areas, w, channelsOf) {
  const own = api(w);
  const alone = [];
  for (const [i, a] of areas.entries()) alone.push(await availability(a, null, { channels: channelsOf[i], now, fetchImpl: own.fetchImpl }));
  const shared = api(w);
  const events = [];
  const log = { info: (event, data) => events.push({ event, ...data }), warn() {} };
  const jobs = areas.map((a, i) => ({ shop: a, request: a, target: null, size: null, api: nesnezeno, channels: channelsOf[i] }));
  const { result } = await against(shared.respond, () => poll(jobs, { now, retryAt: new Map(), log }));
  return { alone, own, together: result, shared, events };
}

const scenarios = {
  nested: () => [area(PRAGUE, 10), area(PRAGUE, 3), area(towards(PRAGUE, 2, 1), 3)],
  overlapping: () => [area(PRAGUE, 3), area(towards(PRAGUE, 1.5, 2), 3)],
  identical: () => [area(PRAGUE, 3), area(PRAGUE, 3, { timezone: "Europe/Berlin" }), area(PRAGUE, 3)],
  "same building": () => [
    area(PRAGUE, 3),
    area({ latitude: 50.08001, longitude: 14.43002 }, 3),
    area({ latitude: 50.07999, longitude: 14.42998 }, 5),
  ],
  "far apart": () => [area(PRAGUE, 5), area(BRNO, 5)],
  city: (rand) => Array.from({ length: 20 }, () => area(towards(PRAGUE, rand() * 6, rand() * 6), [1, 2, 3, 5, 10][Math.floor(rand() * 5)])),
};

for (const [name, make] of Object.entries(scenarios)) {
  for (const malformed of [false, true]) {
    test(`${name} areas${malformed ? ", rows without readable coordinates" : ""}: each shared answer is its own`, async () => {
      const rand = random(name.length * 7919 + (malformed ? 1 : 0));
      const areas = make(rand);
      const channelsOf = areas.map(() => known(rand));
      const w = world(rand, areas, { malformed });
      const { alone, own, together, shared, events } = await compare(areas, w, channelsOf);
      for (const [i, result] of together.entries()) {
        assert.equal(result.status, "fulfilled", String(result.reason));
        assert.deepEqual(result.value, alone[i], `area ${i}`);
      }
      const channelReads = shared.calls
        .filter((url) => url.searchParams.has("channelId") && url.searchParams.get("page") === "1")
        .map((url) => url.searchParams.get("channelId"));
      assert.equal(channelReads.length, new Set(channelReads).size, "each channel read once");
      if (!malformed)
        assert.ok(shared.calls.length <= own.calls.length, `${shared.calls.length} shared requests, ${own.calls.length} alone`);
      assert.deepEqual(events, [{ event: "poll", checks: areas.length, deferred: 0, requests: { nesnezeno: shared.calls.length } }]);
    });
  }
}

test("an area alone in its group asks exactly what it asks today", async () => {
  const areas = [area(PRAGUE, 3), area(BRNO, 2.5)];
  const w = world(random(3), areas);
  const { own, shared } = await compare(areas, w, [[], []]);
  const discovery = (calls) =>
    calls
      .filter((url) => url.pathname.endsWith("/discover"))
      .map(String)
      .sort();
  assert.deepEqual(discovery(shared.calls), discovery(own.calls));
});

test("a failed shared read fails every area that needed it, a failed channel only the areas reading it", async () => {
  const areas = [area(PRAGUE, 3), area(towards(PRAGUE, 1, 0), 3), area(BRNO, 3)];
  const w = {
    rows: [{ at: PRAGUE, row: { __typename: "Channel", id: 55, latitude: PRAGUE.latitude, longitude: PRAGUE.longitude } }],
    channels: new Map([
      ["55", []],
      ["66", []],
    ]),
  };
  const jobs = (channels) =>
    areas.map((a, i) => ({ shop: a, request: a, target: null, size: null, api: nesnezeno, channels: channels[i] }));
  const log = { info() {}, warn() {} };

  const busy = api(w, (url) =>
    url.pathname.endsWith("/discover") && url.searchParams.get("latitude") !== String(BRNO.latitude)
      ? json({}, 503, { "retry-after": "30" })
      : null,
  );
  const retryAt = new Map();
  const first = await against(busy.respond, () => poll(jobs([[], [], []]), { now, retryAt, log }));
  assert.equal(busy.calls.filter((url) => url.pathname.endsWith("/discover")).length, 2, "one shared read for the two Prague areas");
  assert.deepEqual(
    first.result.map((r) => r.status),
    ["rejected", "rejected", "fulfilled"],
  );
  assert.equal(first.result[0].reason.retryAfterMs, 30_000);
  assert.ok(retryAt.get("nesnezeno") > Date.now(), "a Retry-After still defers the provider");

  // Channel 55 is discovered by both Prague areas; Brno remembers only 66.
  const broken = api(w, (url) => (url.searchParams.get("channelId") === "55" ? json({}, 500) : null));
  const second = await against(broken.respond, () => poll(jobs([[], [], ["66"]]), { now, retryAt: new Map(), log }));
  assert.deepEqual(
    second.result.map((r) => r.status),
    ["rejected", "rejected", "fulfilled"],
  );
  assert.equal(broken.calls.filter((url) => url.searchParams.get("channelId") === "55").length, 1);

  // A shared read that ends short of its total is never presented as complete.
  const short = api(w, (url) => (url.pathname.endsWith("/discover") ? json({ meta: { page: 1, total_found: 5 }, data: [] }) : null));
  const third = await against(short.respond, () => poll(jobs([[], [], []]), { now, retryAt: new Map(), log }));
  assert.ok(third.result.every((r) => r.status === "rejected" && /incomplete/.test(r.reason.message)));
});

test("areas are grouped only where one read covers no more ground than theirs apart", () => {
  const groups = (areas) => new Set(nesnezeno.createContext(areas).groups.values()).size;
  assert.equal(groups([area(PRAGUE, 3), area(PRAGUE, 10)]), 1, "nested");
  assert.equal(groups([area(PRAGUE, 3), area(towards(PRAGUE, 1.5, 0), 3)]), 1, "close overlap");
  assert.equal(groups([area(PRAGUE, 3), area(towards(PRAGUE, 3, 0), 3)]), 2, "edge to centre");
  assert.equal(groups([area(PRAGUE, 5), area(BRNO, 5)]), 2, "far apart");
  assert.equal(groups([area(PRAGUE, 300), area(BRNO, 3)]), 2, "no shared read past the API's 300 km");
  const kladno = { latitude: 50.1473, longitude: 14.1028 };
  // Counted once per area, 30 identical 25 km circles would allow a read wide enough to take in Kladno.
  assert.equal(
    groups([...Array.from({ length: 30 }, () => area(BRNO, 25)), area(kladno, 3)]),
    2,
    "an identical circle counts its ground once",
  );
});

test("identical areas share one read even when a row cannot be placed", async () => {
  const areas = [area(PRAGUE, 3), area(PRAGUE, 3, { timezone: "Europe/Berlin" }), area(PRAGUE, 3), area(towards(PRAGUE, 0.5, 1), 3)];
  const w = world(random(11), areas, { malformed: true });
  const { alone, together, shared } = await compare(areas, w, [[], ["9999"], ["777"], []]);
  together.forEach((result, i) => assert.deepEqual(result.value, alone[i]));
  const circles = shared.calls
    .filter((url) => url.pathname.endsWith("/discover") && url.searchParams.get("page") === "1")
    .map((url) => url.searchParams.get("radius"));
  assert.equal(circles.length, 3, "the shared read, then one read per distinct circle");
});

test("a small area whose shared read changed between pages keeps the offer it skipped, and never alerts it as new", async () => {
  const areas = [area(PRAGUE, 10), area(PRAGUE, 3)];
  // Fourteen offers 100 m apart, read seven to a page.
  const rows = Array.from({ length: 14 }, (_, i) => {
    const at = towards(PRAGUE, 0.1 * (i + 1), 0);
    return {
      ...template,
      id: `p${i}`,
      slug: `p${i}`,
      pickup_date: "2026-12-11",
      stock_quantity: 2,
      latitude: String(at.latitude),
      longitude: String(at.longitude),
    };
  });
  let sellOut = false;
  const respond = (input) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/discover")) return json({ meta: { page: 1, total_found: 0 }, data: [] });
    const centre = { latitude: Number(url.searchParams.get("latitude")), longitude: Number(url.searchParams.get("longitude")) };
    const inside = rows.filter(
      (row) =>
        distanceKm(centre, { latitude: Number(row.latitude), longitude: Number(row.longitude) }) <= Number(url.searchParams.get("radius")),
    );
    const page = Number(url.searchParams.get("page"));
    const answer = json({ meta: { page, total_found: inside.length }, data: inside.slice((page - 1) * 7, page * 7) });
    // The nearest offer sells out once page 1 is read: page 2 then starts one row later, skipping p7.
    if (sellOut && page === 1) (rows.shift(), (sellOut = false));
    return answer;
  };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-share-")), "state.json");
  const state = openTestState(file);
  const prefix = nesnezeno.statePrefix(areas[1]);
  const round = async () => {
    const jobs = areas.map((a) => ({ shop: a, request: a, target: null, size: null, api: nesnezeno, channels: [] }));
    const { result, calls } = await against(respond, () => poll(jobs, { now, retryAt: new Map(), log: { info() {}, warn() {} } }));
    assert.ok(
      calls.every((url) => new URL(url).searchParams.get("radius") === "10.01"),
      "the small area reads the shared read",
    );
    return { value: result[1].value, alerts: observeScan(state, result[1].value) };
  };
  const skipped = `${prefix}|2026-12-11|p7|${template.pickup_intervals}`;

  assert.deepEqual((await round()).alerts, [], "the first scan is a silent baseline");
  sellOut = true;
  const changed = await round();
  assert.equal(
    changed.value.items.some((item) => item.id === "p7"),
    false,
    "the shifted row was skipped",
  );
  assert.equal(changed.value.coverage, "partial");
  assert.equal(state.getValue(skipped), 2, "a partial scan forgets nothing");
  const next = await round();
  assert.equal(next.value.coverage, undefined);
  assert.deepEqual(next.alerts, [], "the skipped offer is not new");
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});
