import test from "node:test";
import assert from "node:assert/strict";
import { availability, availabilitySlots, parseShop, shopUrl, slotUrl } from "../src/dishcult.mjs";
import { expandTargets } from "../src/targets.mjs";
import { against, json } from "./helpers/http.mjs";

const API = "https://booking.resdiary.com/api/Restaurant";

test("parseShop takes a microsite name or a restaurant URL and keeps its case-insensitive form", () => {
  assert.deepEqual(parseShop({ shop: "Stangl" }), { shop: "stangl" });
  assert.deepEqual(parseShop({ shop: "https://dishcult.com/restaurant/LaDegustationBohemeBourgeoise1?covers=2" }), {
    shop: "ladegustationbohemebourgeoise1",
  });
  assert.deepEqual(parseShop({ shop: "https://www.dishcult.com/restaurant/BossaNovaPraha/" }), { shop: "bossanovapraha" });
  assert.throws(() => parseShop({ shop: "https://dishcult.com/locations/United-Kingdom/" }), /not a Dish Cult/);
  assert.throws(() => parseShop({ shop: "has spaces" }), /not a Dish Cult/);
  assert.throws(() => parseShop({}), /shop is required/);
});

test("links carry the date, time, and party, and the promotion when one is booked", () => {
  const shop = { shop: "stangl", partySize: 2 };
  assert.equal(shopUrl(shop), "https://dishcult.com/restaurant/stangl");
  assert.equal(
    slotUrl(shop, "2026-12-12", "18:30"),
    "https://dishcult.com/restaurant/stangl?covers=2&bookingDate=2026-12-12&bookingTime=18%3A30",
  );
  assert.equal(
    slotUrl(shop, "2026-12-12", "18:30", 295008),
    "https://dishcult.com/restaurant/stangl?covers=2&bookingDate=2026-12-12&bookingTime=18%3A30&promotionId=295008",
  );
});

const SETUP = {
  CurrencyCode: "CZK",
  Services: [
    { Name: "Lunch", TimeFrom: "11:30:00", LastBookingTime: "14:45:00", TimeSlotInterval: 15 },
    { Name: "Dinner", TimeFrom: "18:00:00", LastBookingTime: "23:45:00", TimeSlotInterval: 15 },
  ],
};

// Shapes captured from La Degustation (standard seats) and a venue selling promotions.
const BODY = {
  TimeSlots: [
    {
      TimeSlot: "2026-12-12T11:30:00",
      IsLeaveTimeRequired: false,
      LeaveTime: "14:00:00",
      HasStandardAvailability: true,
      AvailablePromotions: [],
      StandardAvailabilityFeeAmount: 0,
    },
    {
      TimeSlot: "2026-12-12T21:00:00",
      IsLeaveTimeRequired: true,
      LeaveTime: "23:30:00",
      HasStandardAvailability: true,
      AvailablePromotions: [],
      StandardAvailabilityFeeAmount: 250.5,
    },
    {
      TimeSlot: "2026-12-12T21:15:00",
      IsLeaveTimeRequired: false,
      LeaveTime: "21:15:00",
      HasStandardAvailability: false,
      AvailablePromotions: [],
      StandardAvailabilityFeeAmount: 0,
    },
    {
      TimeSlot: "2026-12-12T21:30:00",
      IsLeaveTimeRequired: false,
      LeaveTime: "23:30:00",
      HasStandardAvailability: false,
      AvailablePromotions: [
        { Id: 295008, FeeAmount: 220, LeaveTime: "23:30:00", BasePrice: 110 },
        { Id: 297985, FeeAmount: 0, LeaveTime: "23:30:00", BasePrice: 35 },
      ],
      StandardAvailabilityFeeAmount: 0,
    },
  ],
  Promotions: [{ Id: 295008, Name: "Dining", Description: "", MayRequireCreditCard: true, FullPrice: 110 }],
  StandardAvailabilityMayRequireCreditCard: true,
};

const normal = (body, over = {}) =>
  availabilitySlots(body, {
    date: "2026-12-12",
    timezone: "Europe/Prague",
    currency: "CZK",
    services: SETUP.Services,
    url: (date, hhmm, promotionId) => slotUrl({ shop: "stangl", partySize: 2 }, date, hhmm, promotionId),
    ...over,
  });

test("a standard slot is one alert with the venue's fee and card facts, labelled by its service", () => {
  const [lunch, dinner, promo] = normal(BODY);
  assert.equal(normal(BODY).length, 3);

  assert.equal(lunch.epoch, Date.parse("2026-12-12T11:30:00+01:00") / 1000);
  assert.equal(lunch.seconds, 11 * 3600 + 30 * 60);
  assert.equal(lunch.meal, "Lunch");
  assert.equal(lunch.mode, "instant");
  assert.equal(lunch.offerKey, "standard");
  assert.equal(lunch.note, "card may be required");
  assert.equal(lunch.url, "https://dishcult.com/restaurant/stangl?covers=2&bookingDate=2026-12-12&bookingTime=11%3A30");

  assert.equal(dinner.meal, "Dinner");
  assert.equal(dinner.note, "fee 250.5 Kč · card may be required · leave by 23:30");
});

test("a promotion-only time links its first promotion and names its price and fee", () => {
  const promo = normal(BODY)[2];
  assert.equal(promo.meal, "Dinner");
  assert.equal(promo.offerKey, "promotion:295008");
  assert.equal(promo.note, "Dining · base price 110 Kč · fee 220 Kč · card may be required");
  assert.equal(promo.url, "https://dishcult.com/restaurant/stangl?covers=2&bookingDate=2026-12-12&bookingTime=21%3A30&promotionId=295008");
});

test("a slot outside a single service window has no service; a venue without prices says only the name", () => {
  const body = {
    TimeSlots: [
      { TimeSlot: "2026-12-12T16:00:00", HasStandardAvailability: false, AvailablePromotions: [{ Id: 7, FeeAmount: 0, BasePrice: 0 }] },
    ],
    Promotions: [],
  };
  const [slot] = normal(body, { currency: "" });
  assert.equal(slot.meal, null);
  assert.equal(slot.note, "promotion");
});

test("slot times convert in the restaurant's timezone across both DST states", () => {
  const body = { TimeSlots: [{ TimeSlot: "2026-07-20T19:00:00", HasStandardAvailability: true, AvailablePromotions: [] }] };
  const [slot] = normal(body, { date: "2026-07-20" });
  assert.equal(slot.epoch, Date.parse("2026-07-20T19:00:00+02:00") / 1000);
});

test("an empty day stays empty, a slot past midnight belongs to the next date, and a malformed slot time throws", () => {
  assert.deepEqual(normal({ TimeSlots: [] }), []);
  const late = { TimeSlots: [{ TimeSlot: "2026-12-13T00:30:00", HasStandardAvailability: true, AvailablePromotions: [] }] };
  assert.deepEqual(normal(late), []);
  assert.throws(() => normal({ TimeSlots: [{ TimeSlot: "19:00", HasStandardAvailability: true }] }), /unexpected Dish Cult slot time/);
  assert.throws(() => normal({ TimeSlots: [{ TimeSlot: "2026-12-12", HasStandardAvailability: true }] }), /unexpected Dish Cult slot time/);
});

test("a slot whose availability flags cannot be read throws rather than reading as no seat", () => {
  const at = "2026-12-12T19:00:00";
  assert.throws(() => normal({ TimeSlots: [{ TimeSlot: at, AvailablePromotions: [] }] }), /unexpected Dish Cult slot availability/);
  assert.throws(
    () => normal({ TimeSlots: [{ TimeSlot: at, HasStandardAvailability: "true", AvailablePromotions: [] }] }),
    /unexpected Dish Cult slot availability/,
  );
  assert.throws(() => normal({ TimeSlots: [{ TimeSlot: at, HasStandardAvailability: false }] }), /unexpected Dish Cult slot availability/);
});

const shop = (name) => ({ ...parseShop({ shop: name }), partySize: 2, timezone: "Europe/Prague" });
const EMPTY = { TimeSlots: [], Promotions: [], StandardAvailabilityMayRequireCreditCard: false };
const SEARCH = "?date=2026-12-12&covers=2&channelCode=ONLINE&areaId=0&availabilityType=Reservation";

test("each date costs one availability request after a Setup that is read once per shop", async () => {
  const { result, calls } = await against(
    (url) => (url.includes("/Setup?") ? json({ ...SETUP, Name: "Demo" }) : url.includes("date=2026-12-12&") ? json(BODY) : json(EMPTY)),
    async () => {
      const out = [];
      // A rolling window or range arrives as one expanded target per date.
      for (const target of expandTargets([{ days: 2, after: "18:00" }], "2026-12-12")) {
        out.push(await availability(shop("Demo"), target));
      }
      return out;
    },
  );
  assert.deepEqual(
    calls.map((url) => url.slice(API.length)),
    [
      "/demo/Setup?date=2026-12-12&channelCode=ONLINE",
      `/demo/AvailabilitySearch${SEARCH}`,
      "/demo/AvailabilitySearch?date=2026-12-13&covers=2&channelCode=ONLINE&areaId=0&availabilityType=Reservation",
    ],
  );
  assert.equal(result[0].status, "ok");
  assert.deepEqual(
    result[0].slots.map((slot) => slot.seconds),
    [41400, 75600, 77400],
  );
});

test("a venue with no online service is disabled and costs no availability request", async () => {
  const { result, calls } = await against(
    () => json({ ...SETUP, Services: [] }),
    () => availability(shop("NoService"), { date: "2026-12-12" }),
  );
  assert.deepEqual(result, { status: "disabled", slots: [] });
  assert.deepEqual(calls, [`${API}/noservice/Setup?date=2026-12-12&channelCode=ONLINE`]);
});

test("an empty setup read is asked again on the next check, a populated one is kept", async () => {
  let answers = [{ ...SETUP, Services: [] }, SETUP];
  const respond = (url) => (url.includes("/Setup?") ? json(answers.shift() ?? SETUP) : json(EMPTY));
  const { result } = await against(respond, async () => [
    (await availability(shop("Retry"), { date: "2026-12-12" })).status,
    (await availability(shop("Retry"), { date: "2026-12-12" })).status,
  ]);
  assert.deepEqual(result, ["disabled", "ok"]);
  const { calls } = await against(respond, () => availability(shop("Retry"), { date: "2026-12-12" }));
  assert.equal(calls.filter((url) => url.includes("/Setup?")).length, 0);
});

test("a closed day is an empty answer, not an error", async () => {
  const { result } = await against(
    (url) => (url.includes("/Setup?") ? json(SETUP) : json(EMPTY)),
    () => availability(shop("Closed"), { date: "2026-12-25" }),
  );
  assert.deepEqual(result, { status: "ok", slots: [] });
});

test("an unknown slug, a rate limit, or a malformed answer fails the date instead of reading as no slots", async () => {
  const cases = [
    [() => new Response("<html>Maintenance</html>", { status: 500 }), /Dish Cult HTTP 500/],
    [() => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }), (err) => err.retryAfterMs === 120_000],
    [() => new Response("<html>challenge</html>"), /unexpected Dish Cult response/],
    [
      (url) => (url.includes("/Setup?") ? json(SETUP) : json({ RequestUrl: "/api/Restaurant/x/AvailabilitySearch" })),
      /unexpected Dish Cult availability payload/,
    ],
    [() => json({ Name: "No services key" }), /unexpected Dish Cult setup payload/],
  ];
  // Every case gets its own shop: a Setup that loads is cached for the process.
  for (const [i, [respond, error]] of cases.entries()) {
    await against(respond, () => assert.rejects(availability(shop(`Broken${i}`), { date: "2026-12-12" }), error));
  }
});
