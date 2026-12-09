import test from "node:test";
import assert from "node:assert/strict";
import { parseShop, shopUrl, availabilitySlots } from "../src/resy.mjs";

test("parseShop accepts a venue id or a Resy URL", () => {
  assert.deepEqual(parseShop({ shop: "63138" }), { shop: "63138" });
  assert.deepEqual(parseShop({ shop: "https://resy.com/cities/tokyo-japan/venues/motunabe-ooyama-ginza" }), {
    shop: "motunabe-ooyama-ginza",
    slug: "motunabe-ooyama-ginza",
    city: "tokyo-japan",
  });
  assert.deepEqual(parseShop({ shop: "https://resy.com/cities/tokyo-japan/venues/x?venue_id=123" }), { shop: "123", city: "tokyo-japan" });
  assert.throws(() => parseShop({ shop: "not a venue" }), /not a Resy/);
  assert.throws(() => parseShop({}), /shop is required/);
});

test("shopUrl keeps the city slug when the URL had one", () => {
  assert.equal(
    shopUrl({ shop: "motunabe-ooyama-ginza", slug: "motunabe-ooyama-ginza", city: "tokyo-japan" }),
    "https://resy.com/cities/tokyo-japan/venues/motunabe-ooyama-ginza",
  );
  assert.equal(shopUrl({ shop: "63138" }), "https://resy.com/venues/63138");
});

test("availabilitySlots reads the find payload and filters by party size", () => {
  const venues = [
    {
      venue: { url_slug: "demo", location: { url_slug: "tokyo-japan" } },
      slots: [
        {
          config: { id: 1, token: "rgs://demo/1", type: "Counter" },
          date: { start: "2026-12-20 17:00:00", end: "2026-12-20 19:00:00" },
          size: { min: 1, max: 4 },
          payment: { cancellation_fee: null },
        },
        {
          config: { id: 2, token: "rgs://demo/2", type: "Table" },
          date: { start: "2026-12-20 19:00:00", end: "2026-12-20 21:00:00" },
          size: { min: 4, max: 6 },
          payment: { deposit_fee: "5000" },
        },
      ],
    },
  ];
  const slots = availabilitySlots(venues, { partySize: 2, timezone: "Asia/Tokyo", url: {} });
  assert.equal(slots.length, 1);
  assert.equal(slots[0].epoch, Date.parse("2026-12-20T17:00:00+09:00") / 1000);
  assert.equal(slots[0].note, "Counter");
  assert.equal(slots[0].configToken, "rgs://demo/1");
  assert.equal(slots[0].url, "https://resy.com/cities/tokyo-japan/venues/demo");

  const large = availabilitySlots(venues, { partySize: 5, timezone: "Asia/Tokyo", url: {} });
  assert.equal(large.length, 1);
  assert.match(large[0].note, /fee 5000/);
});

test("availabilitySlots refuses an unparseable slot time", () => {
  const venues = [{ venue: {}, slots: [{ date: { start: "nope" }, config: { token: "x" } }] }];
  assert.throws(() => availabilitySlots(venues, { partySize: 2, timezone: "Asia/Tokyo", url: {} }), /unexpected Resy slot time/);
});