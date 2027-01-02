import test from "node:test";
import assert from "node:assert/strict";
import { availability, availabilitySlots, createContext, parseShop, shopUrl, slotUrl } from "../src/restaurantweek.mjs";
import { against as fetching, json } from "./helpers/http.mjs";

test("parseShop takes a restaurant slug or its page URL", () => {
  assert.deepEqual(parseShop({ shop: "le-petit-beefbar-au-grand-cafe" }), { shop: "le-petit-beefbar-au-grand-cafe" });
  assert.deepEqual(parseShop({ shop: "https://restaurant-week.cz/brasserie-kovariks?date=2027-03-12&slot=1140" }), {
    shop: "brasserie-kovariks",
  });
  assert.throws(
    () => parseShop({ shop: "https://restaurant-week.cz/restaurants/festival/restaurant-week?ferId=669" }),
    /not a RestaurantWeek/,
  );
  assert.throws(() => parseShop({ shop: "not a slug" }), /not a RestaurantWeek/);
  assert.throws(() => parseShop({}), /shop is required/);
});

test("links carry the edition's date, slot, and party", () => {
  const shop = { shop: "le-petit-beefbar-au-grand-cafe", partySize: 2 };
  assert.equal(shopUrl(shop), "https://restaurant-week.cz/le-petit-beefbar-au-grand-cafe");
  assert.equal(
    slotUrl(shop, "2027-03-12", 1140, 2),
    "https://restaurant-week.cz/le-petit-beefbar-au-grand-cafe?date=2027-03-12&slot=1140&peopleCount=2",
  );
});

// The slot grid shape captured from an archived edition; `sizes` is filled in as
// the schema defines it, since every archived answer had it empty.
const ROWS = [
  {
    date: "2027-03-12",
    slot: 720,
    interval: 90,
    duration: 90,
    price: 790.0,
    primeTimeFee: 0.0,
    discount: 0,
    voucherRequired: false,
    runningOut: false,
    sizes: [2, 3, 4],
  },
  {
    date: "2027-03-12",
    slot: 1140,
    interval: 90,
    duration: 90,
    price: 790.0,
    primeTimeFee: 60.0,
    discount: 0,
    voucherRequired: true,
    runningOut: true,
    sizes: [4],
  },
  {
    date: "2027-03-12",
    slot: 1245,
    interval: 90,
    duration: 90,
    price: 790.0,
    primeTimeFee: 0.0,
    discount: 0,
    voucherRequired: false,
    runningOut: false,
    sizes: [],
  },
];

const normal = (rows, partySize) =>
  availabilitySlots(rows, {
    date: "2027-03-12",
    partySize,
    timezone: "Europe/Prague",
    fee: 89,
    url: (date, minutes) => slotUrl({ shop: "demo", partySize }, date, minutes, partySize),
  });

test("a slot counts only for a party size the answer lists, at its minutes from local midnight", () => {
  const slots = normal(ROWS, 2);
  assert.deepEqual(
    slots.map((slot) => slot.seconds),
    [12 * 3600],
  );
  assert.equal(slots[0].epoch, Date.parse("2027-03-12T12:00:00+01:00") / 1000);
  assert.equal(slots[0].mode, "instant");
  assert.equal(slots[0].meal, null);
  assert.equal(slots[0].note, "790 Kč per guest · + 89 Kč reservation fee");
  assert.equal(slots[0].url, "https://restaurant-week.cz/demo?date=2027-03-12&slot=720&peopleCount=2");

  // Both listed sizes match a party of four; the later one is the surcharged 19:00 slot.
  const prime = normal(ROWS, 4)[1];
  assert.equal(prime.epoch, Date.parse("2027-03-12T19:00:00+01:00") / 1000);
  assert.equal(prime.note, "790 Kč per guest · + 60 Kč prime-time surcharge · + 89 Kč reservation fee · voucher required · running out");
  assert.equal(prime.url, "https://restaurant-week.cz/demo?date=2027-03-12&slot=1140&peopleCount=4");

  // An empty `sizes` is the unbookable grid entry, not a slot for anyone.
  assert.deepEqual(normal(ROWS, 6), []);
});

test("slot times convert in the festival's timezone across both DST states", () => {
  const rows = [{ date: "2027-04-10", slot: 1245, price: 790, primeTimeFee: 0, sizes: [2] }];
  const [slot] = availabilitySlots(rows, { date: "2027-04-10", partySize: 2, timezone: "Europe/Prague", fee: 0, url: () => "" });
  assert.equal(slot.epoch, Date.parse("2027-04-10T20:45:00+02:00") / 1000);
  assert.equal(slot.note, "790 Kč per guest");
});

test("an empty grid stays empty and malformed, wrong-date, or out-of-day slot rows throw", () => {
  assert.deepEqual(normal([], 2), []);
  const broken = [{ date: "2027-03-12", slot: 720, price: 790 }];
  assert.throws(() => normal(broken, 2), /unexpected RestaurantWeek slot payload/);
  assert.throws(() => normal([{ date: "2027-03-12", sizes: [2] }], 2), /unexpected RestaurantWeek slot payload/);
  for (const row of [
    { date: "2027-03-13", slot: 720, sizes: [2] },
    { date: "2027-03-12", slot: -1, sizes: [2] },
    { date: "2027-03-12", slot: 1440, sizes: [2] },
  ]) {
    assert.throws(() => normal([row], 2), /unexpected RestaurantWeek slot payload/);
  }
  const [midnight] = normal([{ date: "2027-03-12", slot: 0, sizes: [2] }], 2);
  assert.equal(midnight.seconds, 0);
});

// Each request as its GraphQL call, so a fake answers by operation.
const graphql = (url, init) => {
  const call = JSON.parse(init.body);
  return { ...call, variables: call.variables || {} };
};
const against = (respond, check) => fetching(respond, check, graphql);
const shop = (slug, partySize = 2) => ({ shop: slug, partySize, timezone: "Europe/Prague" });
const target = { date: "2027-03-12" };
const operation = (call) =>
  call.query.includes("currentFestivalEdition") ? "edition" : call.query.includes("festivalEditionRestaurants") ? "catalog" : "slots";
const ops = (calls) => calls.map(operation);
const row = (slug) => ({ id: "669", reservationFeeUnitPrice: 89, restaurant: { slug } });
const catalogPage = (nodes, hasNextPage = false) => ({
  festivalEditionRestaurants: { nodes, pageInfo: { endCursor: "150", hasNextPage } },
});
const grid = (date = "2027-03-12") => [{ ...ROWS[0], date }];
const EDITION = { currentFestivalEdition: { id: "17" } };
const UNPUBLISHED = { status: "ok", slots: [], coverage: "partial", coverageDetail: "not in the current RestaurantWeek edition" };

/** An API that answers each operation from `answers`; an operation it leaves out gets an empty catalog. */
const serving = (answers) => (call) => json({ data: answers[operation(call)] ?? catalogPage([]) });

test("a malformed edition fails instead of guessing an edition", async () => {
  await against(serving({ edition: { currentFestivalEdition: { id: 17 } } }), () =>
    assert.rejects(availability(shop("broken-edition"), target), /unexpected RestaurantWeek edition payload/),
  );
});

test("one date is resolved through the current edition's catalog and costs one slots request", async () => {
  const { result, calls } = await against(
    serving({ edition: EDITION, catalog: catalogPage([row("beefbar")]), slots: { slots: grid() } }),
    () => availability(shop("beefbar"), target),
  );
  assert.equal(result.status, "ok");
  assert.equal(result.slots.length, 1);
  assert.equal(result.slots[0].note, "790 Kč per guest · + 89 Kč reservation fee");
  assert.deepEqual(ops(calls), ["edition", "catalog", "slots"]);
  // The catalog is asked for by the edition the API named, over every region.
  assert.deepEqual(calls[1].variables, { edition: "17", after: null });
  assert.ok(!calls[1].query.includes("region_id"));
  assert.deepEqual(calls[2].variables, { fer: "669", date: "2027-03-12" });
  // No auth-only capacity field and no menusCount in what is asked for.
  for (const field of ["menusCount", "used", "allocated", "paid", "inProgress"]) {
    assert.ok(!calls.some((call) => call.query.includes(field)), field);
  }
});

test("a catalog longer than one page is read to the page that holds the restaurant", async () => {
  const { result, calls } = await against(
    (call) => {
      if (operation(call) === "edition") return json({ data: EDITION });
      if (operation(call) === "slots") return json({ data: { slots: [] } });
      return json({ data: call.variables.after ? catalogPage([row("late")]) : catalogPage([row("other")], true) });
    },
    () => availability(shop("late"), target),
  );
  assert.deepEqual(result, { status: "ok", slots: [] });
  assert.deepEqual(
    calls.map((call) => [operation(call), call.variables.after ?? null]),
    [
      ["edition", null],
      ["catalog", null],
      ["catalog", "150"],
      ["slots", null],
    ],
  );
});

test("a truncated catalog without an advancing cursor fails instead of reading as unpublished", async () => {
  for (const [i, endCursor] of [null, "", 150, undefined].entries()) {
    const page = catalogPage([], true);
    if (endCursor === undefined) delete page.festivalEditionRestaurants.pageInfo.endCursor;
    else page.festivalEditionRestaurants.pageInfo.endCursor = endCursor;
    await against(serving({ edition: EDITION, catalog: page }), () =>
      assert.rejects(availability(shop(`truncated-${i}`), target), /unexpected RestaurantWeek catalog pagination/),
    );
  }
  // Every page promises another under the same cursor.
  await against(serving({ edition: EDITION, catalog: catalogPage([], true) }), () =>
    assert.rejects(availability(shop("non-advancing"), target), /unexpected RestaurantWeek catalog pagination/),
  );
  const unpaged = catalogPage([]);
  delete unpaged.festivalEditionRestaurants.pageInfo.hasNextPage;
  await against(serving({ edition: EDITION, catalog: unpaged }), () =>
    assert.rejects(availability(shop("unpaged"), target), /unexpected RestaurantWeek catalog payload/),
  );
});

test("a complete final catalog page may omit its cursor and still prove unpublished", async () => {
  const page = catalogPage([]);
  delete page.festivalEditionRestaurants.pageInfo.endCursor;
  const { result } = await against(serving({ edition: EDITION, catalog: page }), () => availability(shop("final-page"), target));
  assert.deepEqual(result, UNPUBLISHED);
});

test("a resolved restaurant costs one slots request per date while its row is kept", async () => {
  const { result, calls } = await against(
    (call) => {
      if (operation(call) === "slots") return json({ data: { slots: grid(call.variables.date) } });
      return json({ data: operation(call) === "edition" ? EDITION : catalogPage([row("regular")]) });
    },
    async () => {
      const a = await Promise.all([availability(shop("regular"), target), availability(shop("regular"), { date: "2027-03-13" })]);
      // An expanded range or rolling target carries its window; the grid still answers the whole day.
      const b = await availability(shop("regular"), { date: "2027-03-14", after: "18:00", before: "21:00" });
      return [...a, b].map((entry) => entry.slots.length);
    },
  );
  assert.deepEqual(result, [1, 1, 1]);
  assert.deepEqual(ops(calls), ["edition", "catalog", "slots", "slots", "slots"]);
});

test("party jobs of one cycle share one grid, even one after another, but the next cycle fetches fresh inventory", async () => {
  const { result, calls } = await against(
    (call) =>
      operation(call) === "slots"
        ? json({ data: { slots: grid(call.variables.date) } })
        : serving({ edition: EDITION, catalog: catalogPage([row("shared")]) })(call),
    async () => {
      const context = createContext();
      const together = [
        await availability(shop("shared", 2), target, { context }),
        await availability(shop("shared", 4), target, { context }),
      ];
      await availability(shop("shared", 2), { date: "2027-03-13" }, { context });
      const next = await availability(shop("shared", 3), target, { context: createContext() });
      return { together, next };
    },
  );
  assert.deepEqual(
    result.together.map((entry) => entry.slots.length),
    [1, 1],
  );
  assert.equal(result.next.slots.length, 1);
  assert.equal(result.together[0].slots[0].url.includes("peopleCount=2"), true);
  assert.equal(result.together[1].slots[0].url.includes("peopleCount=4"), true);
  assert.deepEqual(ops(calls), ["edition", "catalog", "slots", "slots", "slots"], "one grid per date in a cycle, then afresh");
});

test("a restaurant with no row in the current edition is unpublished: no slots, partial coverage, and no error", async () => {
  const { result, calls } = await against(serving({ edition: EDITION }), async () => [
    await availability(shop("newcomer"), target),
    await availability(shop("newcomer"), { date: "2027-03-13" }),
  ]);
  assert.deepEqual(result, [UNPUBLISHED, UNPUBLISHED]);
  // Nothing is kept for a restaurant until the catalog has a row for it.
  assert.deepEqual(ops(calls), ["edition", "catalog", "edition", "catalog"]);
});

test("one cycle reads the catalog once for an unpublished restaurant, whatever its dates and parties", async () => {
  const context = createContext();
  const { result, calls } = await against(serving({ edition: EDITION }), async () => [
    await availability(shop("absent"), target, { context }),
    await availability(shop("absent", 4), { date: "2027-03-13" }, { context }),
  ]);
  assert.deepEqual(result, [UNPUBLISHED, UNPUBLISHED]);
  assert.deepEqual(ops(calls), ["edition", "catalog"]);
});

test("a failed catalog lookup is shared by the rest of its cycle; the next cycle asks again", async () => {
  const context = createContext();
  const respond = () => new Response("", { status: 503 });
  const { calls } = await against(respond, async () => {
    for (const [partySize, date] of [
      [2, target.date],
      [4, target.date],
      [2, "2027-03-13"],
    ]) {
      await assert.rejects(availability(shop("failing", partySize), { date }, { context }), /HTTP 503/);
    }
  });
  assert.deepEqual(ops(calls), ["edition"]);
  const next = await against(respond, () =>
    assert.rejects(availability(shop("failing"), target, { context: createContext() }), /HTTP 503/),
  );
  assert.deepEqual(ops(next.calls), ["edition"]);
});

test("a day with no grid is empty; a party size nobody listed is empty too", async () => {
  const empty = await against(serving({ edition: EDITION, catalog: catalogPage([row("empty")]), slots: { slots: [] } }), () =>
    availability(shop("empty"), target),
  );
  assert.deepEqual(empty.result, { status: "ok", slots: [] });

  const party = await against(serving({ edition: EDITION, catalog: catalogPage([row("party")]), slots: { slots: grid() } }), () =>
    availability(shop("party", 8), target),
  );
  assert.deepEqual(party.result, { status: "ok", slots: [] });
});

test("GraphQL errors fail the date even on HTTP 200", async () => {
  const cases = [
    [
      () => json({ errors: [{ message: "Not authorized to access Slot.used" }], data: null }),
      /RestaurantWeek: Not authorized to access Slot\.used/,
    ],
    [() => new Response("", { status: 500 }), /RestaurantWeek HTTP 500/],
    [() => new Response("<html>Gateway error</html>"), /unexpected RestaurantWeek response/],
  ];
  for (const [i, [respond, error]] of cases.entries()) {
    await against(respond, () => assert.rejects(availability(shop(`broken-${i}`), target), error));
  }
});

test("a catalog or slots answer without its expected shape fails the date", async () => {
  const shapes = [
    ["catalog", { festivalEditionRestaurants: { nodes: null } }, /unexpected RestaurantWeek catalog payload/],
    [
      "catalog",
      { festivalEditionRestaurants: { nodes: [{ id: 669, restaurant: { slug: "shape-1" } }] } },
      /unexpected RestaurantWeek catalog payload/,
    ],
    ["slots", { slots: null }, /unexpected RestaurantWeek slots payload/],
  ];
  for (const [i, [op, data, error]] of shapes.entries()) {
    const slug = `shape-${i}`;
    await against(serving({ edition: EDITION, catalog: catalogPage([row(slug)]), [op]: data }), () =>
      assert.rejects(availability(shop(slug), target), error),
    );
  }
});
