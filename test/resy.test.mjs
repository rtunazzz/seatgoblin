import test from "node:test";
import assert from "node:assert/strict";
import { parseShop, shopUrl, availability, availabilityDetails, availabilitySlots, createContext } from "../src/resy.mjs";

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
  assert.equal(slots[0].date, "2026-12-20");
  assert.equal(slots[0].time, "17:00");
  assert.equal(slots[0].timezone, "Asia/Tokyo");
  assert.equal(slots[0].course, "Counter");
  assert.equal(slots[0].price, null);
  assert.equal(slots[0].cancellationFee, null);
  assert.equal(slots[0].configToken, "rgs://demo/1");
  assert.equal(slots[0].url, "https://resy.com/cities/tokyo-japan/venues/demo");

  const large = availabilitySlots(venues, { partySize: 5, timezone: "Asia/Tokyo", url: {} });
  assert.equal(large.length, 1);
  assert.match(large[0].note, /fee 5000/);
  assert.equal(large[0].price, "5000");
});

test("availabilitySlots rejects malformed slots as provider schema errors", () => {
  const malformed = [
    {},
    null,
    { date: null },
    { date: {} },
    { date: { start: 123 } },
    { date: { start: "nope" } },
    { date: { start: "2026-12-20 25:00:00" } },
    {
      date: { start: "2026-12-20 17:00:00" },
      size: { min: 5 },
      payment: { deposit_fee: { amount: { token: "secret" } } },
    },
  ];
  for (const slot of malformed) {
    assert.throws(
      () => availabilitySlots([{ venue: {}, slots: [slot] }], { partySize: 2, timezone: "Asia/Tokyo", url: { shop: "101" } }),
      (err) => err.code === "PROVIDER_RESPONSE_INVALID" && err.message === "provider returned an invalid response",
    );
  }
});

test("availabilitySlots requires a valid venue timezone", () => {
  const venues = [
    {
      venue: { location: { time_zone: "Not/A_Zone" } },
      slots: [{ date: { start: "2026-12-20 17:00:00" }, size: { min: 1, max: 4 } }],
    },
  ];
  assert.throws(
    () => availabilitySlots(venues, { partySize: 2, timezone: "Asia/Tokyo", url: {} }),
    /provider returned an invalid response/,
  );
});

test("null slots stay disabled for the watcher but strict for the CLI", async (t) => {
  const body = {
    results: {
      venues: [
        {
          venue: { url_slug: "demo", location: { time_zone: "America/New_York" } },
          slots: null,
        },
      ],
    },
  };
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  const shop = { shop: "101", partySize: 2 };
  const target = { date: "2026-12-23" };
  assert.deepEqual(await availability(shop, target), { status: "disabled", slots: [] });
  await assert.rejects(
    availabilityDetails(shop, target),
    (err) => err.code === "AVAILABILITY_DISABLED" && err.message === "availability is disabled for this venue",
  );
});

test("concurrent jobs for one slug shop resolve its venue id with one search", async (t) => {
  const paths = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const { pathname } = new URL(String(url));
    paths.push(pathname);
    const body = pathname.endsWith("/venuesearch/search")
      ? { search: { hits: [{ id: { resy: 777 }, url_slug: "single-flight" }] } }
      : { results: { venues: [] } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  const shop = { shop: "single-flight", slug: "single-flight", partySize: 2 };
  await Promise.all(["2026-12-20", "2026-12-21", "2026-12-22"].map((date) => availability(shop, { date })));
  assert.equal(paths.filter((path) => path.endsWith("/venuesearch/search")).length, 1);
  assert.equal(paths.filter((path) => path.endsWith("/find")).length, 3);
});

test("one cycle finds a venue once per date and party, however each link names it", async (t) => {
  const finds = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const { pathname, searchParams } = new URL(String(url));
    if (pathname.endsWith("/find")) finds.push(searchParams.toString());
    const body = pathname.endsWith("/venuesearch/search")
      ? { search: { hits: [{ id: { resy: 888 }, url_slug: "one-venue" }] } }
      : {
          results: {
            venues: [
              {
                venue: { url_slug: "one-venue", location: { url_slug: "ny" } },
                slots: [{ date: { start: "2026-12-20 19:00:00" }, size: { min: 1, max: 6 } }],
              },
            ],
          },
        };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  const context = createContext();
  const links = [
    "https://resy.com/cities/ny/venues/one-venue",
    "https://resy.com/cities/new-york-ny/venues/one-venue",
    "https://resy.com/venues/x?venue_id=888",
  ];
  const answers = [];
  for (const [i, link] of links.entries()) {
    answers.push(
      await availability(
        { ...parseShop({ shop: link }), partySize: 2, timezone: ["America/New_York", "Asia/Tokyo", "Europe/London"][i] },
        { date: "2026-12-20" },
        { context },
      ),
    );
  }
  await availability({ shop: "888", partySize: 4, timezone: "Asia/Tokyo" }, { date: "2026-12-20" }, { context });
  await availability({ shop: "888", partySize: 2, timezone: "Asia/Tokyo" }, { date: "2026-12-21" }, { context });
  assert.deepEqual(
    finds.map((query) => new URLSearchParams(query).get("day") + "/" + new URLSearchParams(query).get("party_size")),
    ["2026-12-20/2", "2026-12-20/4", "2026-12-21/2"],
    "one find per date and party",
  );
  // Each reads the shared answer on its own: the venue has no zone, so each falls back to its own.
  assert.deepEqual(
    answers.map(({ slots }) => slots[0].timezone),
    ["America/New_York", "Asia/Tokyo", "Europe/London"],
  );
});
