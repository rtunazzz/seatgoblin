import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { offerFromRow, offerUrl, parseShop, availability } from "../src/nesnezeno.mjs";
import { openTestState } from "./helpers/state.mjs";
import { json } from "./helpers/http.mjs";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/nesnezeno-products.json", import.meta.url), "utf8"));
const product = fixture.data[0];
const now = Date.parse("2026-12-10T12:00:00Z");
const shop = { ...parseShop({ shop: "50.0755,14.4378", radius: 10 }), timezone: "Europe/Prague" };
const CHANNELS = "nesnezeno:50.0755,14.4378/10km|channels";

// A scan's values are only useful if the strict state file loads them all back.
function reloads(values) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-nesnezeno-"));
  const file = path.join(dir, "state.json");
  const saved = openTestState(file);
  for (const [key, value] of Object.entries(values)) saved.setValue(key, value);
  saved.save();
  const loaded = openTestState(file).valueKeys().length;
  fs.rmSync(dir, { recursive: true, force: true });
  return loaded === Object.keys(values).length;
}

test("offer rows use CZK major units, composite identity, and the singular public link", () => {
  const offer = offerFromRow(product, { now });
  assert.equal(offer.price, 99);
  assert.equal(offer.originalPrice, 198);
  assert.equal(offer.vendorId, "8572", "the vendor's own id, which a friend hides a shop by");
  assert.equal(offerFromRow({ ...product, vendor: { name: "No id" } }, { now }).vendorId, null);
  assert.equal(offer.url, "https://shop.nesnezeno.eco/product/matoka-namesti-miru---mix-balicek-eu1");
  assert.doesNotMatch(offer.url, /\/products\//);
  assert.equal(offerUrl("a b"), "https://shop.nesnezeno.eco/product/a%20b");
  assert.notEqual(offer.stateKey, offerFromRow({ ...product, pickup_date: "2026-12-11" }, { now }).stateKey);
  assert.notEqual(offer.stateKey, offerFromRow({ ...product, pickup_intervals: "18:00 - 19:45" }, { now }).stateKey);
});

test("non-CZK, malformed inactive, and ended rows are ignored; malformed live stock is an error", () => {
  assert.equal(offerFromRow({ ...product, currency: "EUR" }, { now }), null);
  assert.equal(offerFromRow({ ...product, stock_quantity: 0, pickup_date: "Invalid date", pickup_intervals: "-" }, { now }), null);
  assert.equal(offerFromRow(product, { now: Date.parse("2026-12-10T18:45:00Z") }), null);
  assert.throws(() => offerFromRow({ ...product, stock_quantity: null }, { now }), /stock quantity/);
  assert.throws(() => offerFromRow({ ...product, stock_quantity: 1.5 }, { now }), /stock quantity/);
  assert.throws(() => offerFromRow({ ...product, stock_quantity: 2 ** 53 }, { now }), /stock quantity/);
  assert.throws(() => offerFromRow({ ...product, price_formatted: "nope" }, { now }), /price/);
});

test("discovery pagination adds channel-only offers and retains unfiltered zero stock", async () => {
  const channelProduct = {
    ...product,
    id: "channel-only",
    slug: "channel-only",
    vendor: { ...product.vendor, id: "10095", name: "Channel shop" },
    stock_quantity: 0,
  };
  const calls = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    calls.push(url);
    if (url.pathname.endsWith("/products/discover")) {
      const page = Number(url.searchParams.get("page"));
      return json({
        meta: { page, per_page: 1000, total_found: 2 },
        data: page === 1 ? [product] : [{ __typename: "Channel", id: 10095, storeName: "Channel shop" }],
      });
    }
    assert.equal(url.searchParams.get("channelId"), "10095");
    assert.equal(url.searchParams.has("stock_status"), false);
    return json({
      meta: { page: 1, per_page: 1000, total_found: 3 },
      data: [
        channelProduct,
        { ...channelProduct, id: "inactive", pickup_date: "Invalid date", pickup_intervals: "-" },
        { ...product, id: "eur", currency: "EUR" },
      ],
    });
  };

  const result = await availability(shop, null, { now, fetchImpl });
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.slice(0, 2).map((url) => url.searchParams.get("page")),
    ["1", "2"],
  );
  assert.deepEqual(result.items.map((item) => item.id).sort(), ["278679-eu1", "channel-only"]);
  assert.equal(result.items.find((item) => item.id === "channel-only").stock, 0);
  assert.deepEqual(result.values[CHANNELS], ["10095"]);
  assert.equal(reloads(result.values), true);
});

test("discovery channel ids the state file could not hold are ignored; valid ones are kept", async () => {
  const calls = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    calls.push(url);
    if (url.pathname.endsWith("/products/discover")) {
      const channels = ["", "   ", 1.5, 2 ** 53, true, undefined, "20095", 10095].map((id) => ({ __typename: "Channel", id }));
      return json({ meta: { page: 1, per_page: 1000, total_found: channels.length }, data: channels });
    }
    return json({ meta: { page: 1, per_page: 1000, total_found: 0 }, data: [] });
  };

  const result = await availability(shop, null, { now, fetchImpl });
  assert.deepEqual(result.values[CHANNELS], ["10095", "20095"]);
  assert.deepEqual(
    calls.slice(1).map((url) => url.searchParams.get("channelId")),
    ["10095", "20095"],
  );
  assert.equal(reloads(result.values), true);
});

test("known channels are fetched even when absent from the latest discovery response", async () => {
  let channelReads = 0;
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/discover")) return json({ meta: { page: 1, total_found: 0 }, data: [] });
    channelReads++;
    return json({ meta: { page: 1, total_found: 0 }, data: [] });
  };
  const result = await availability(shop, null, { channels: ["10095"], now, fetchImpl });
  assert.equal(channelReads, 1);
  assert.deepEqual(result.values[CHANNELS], ["10095"]);
});

test("429 preserves Retry-After", async () => {
  await assert.rejects(
    availability(shop, null, {
      now,
      fetchImpl: async () => json({ error: "limited" }, 429, { "retry-after": "2.5" }),
    }),
    (err) => err.status === 429 && err.retryAfterMs === 2500,
  );
  // Without Retry-After a 429 still defers, by a minute.
  await assert.rejects(
    availability(shop, null, { now, fetchImpl: async () => json({ error: "limited" }, 429) }),
    (err) => err.retryAfterMs === 60_000,
  );
  // An HTTP-date Retry-After counts from the injected clock, as the 503 path does.
  const date = new Date(now + 90_000).toUTCString();
  await assert.rejects(
    availability(shop, null, { now, fetchImpl: async () => json({ error: "limited" }, 429, { "retry-after": date }) }),
    (err) => err.retryAfterMs === 90_000,
  );
});

test("shop identity requires explicit coordinates, not a hand-maintained city catalog", () => {
  assert.deepEqual(parseShop({ shop: "https://shop.nesnezeno.eco/?latitude=50.0755&longitude=14.4378", radius: 25 }), {
    shop: "50.0755,14.4378",
    latitude: 50.0755,
    longitude: 14.4378,
    radius: 25,
    url: "https://shop.nesnezeno.eco",
  });
  assert.throws(() => parseShop({ shop: "praha" }), /coordinates|shop is required/);
  assert.throws(() => parseShop({ shop: "https://shop.nesnezeno.eco/" }), /requires finite/);
  assert.throws(() => parseShop({ shop: "50.0755,14.4378", radius: 301 }), /at most 300/);
});

test("a listing whose total changed between pages is partial: a row may have shifted past the page boundary", async () => {
  const totals = [1001, 1000];
  const fetchImpl = async (input) => {
    const page = Number(new URL(input).searchParams.get("page"));
    if (!new URL(input).pathname.endsWith("/discover")) return json({ meta: { page: 1, total_found: 0 }, data: [] });
    const data = Array.from({ length: page === 1 ? 1000 : 0 }, (_, i) => ({ ...product, id: `p${i}` }));
    return json({ meta: { page, total_found: totals[page - 1] }, data });
  };
  const result = await availability(shop, null, { now, fetchImpl });
  assert.equal(result.coverage, "partial");
  assert.match(result.coverageDetail, /changed while it was read/);
  const steady = await availability(shop, null, {
    now,
    fetchImpl: async () => json({ meta: { page: 1, total_found: 1 }, data: [product] }),
  });
  assert.equal(steady.coverage, undefined);
});
