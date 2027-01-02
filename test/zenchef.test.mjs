import test from "node:test";
import assert from "node:assert/strict";
import { availability, availabilitySlots, createContext, parseShop, shopUrl, slotUrl } from "../src/zenchef.mjs";
import { against, json } from "./helpers/http.mjs";

const RID = "366142";

test("parseShop takes a numeric venue id or a booking-page URL", () => {
  assert.deepEqual(parseShop({ shop: "366142" }), { shop: "366142" });
  assert.deepEqual(parseShop({ shop: " https://bookings.zenchef.com/results?rid=366142&day=2026-12-20 " }), { shop: "366142" });
  assert.deepEqual(parseShop({ shop: "https://bookings.zenchef.com/results?rid=366142" }), { shop: "366142" });
  assert.throws(() => parseShop({ shop: "gastrobar-bij-vrienden" }), /not a numeric Zenchef venue id/);
  assert.throws(() => parseShop({ shop: "https://example.com/results?rid=366142" }), /not a Zenchef booking URL/);
  assert.throws(() => parseShop({ shop: "https://bookings.zenchef.com/results?day=2026-12-20" }), /carries no rid/);
  assert.throws(() => parseShop({}), /shop is required/);
});

test("links name the venue, and a slot's link preselects its date and party", () => {
  const shop = { shop: RID, partySize: 2 };
  assert.equal(shopUrl(shop), `https://bookings.zenchef.com/results?rid=${RID}`);
  assert.equal(slotUrl(shop, "2026-12-20"), `https://bookings.zenchef.com/results?rid=${RID}&day=2026-12-20&pax=2`);
});

// Two services, as the booking page renders them: lunch seats parties up to 12,
// dinner has no table for two but takes a waitlist, and a closed slot holds nothing.
const STATE = {
  dailyAvailabilities: {
    "2026-12-20": {
      date: "2026-12-20",
      shifts: [
        {
          name: "Lunch",
          closed: false,
          shift_slots: [
            {
              slot_name: "12:30",
              interval_in_minutes: 750,
              closed: false,
              marked_as_full: false,
              possible_guests: [1, 2, 3],
              waitlist_possible_guests: [],
            },
            {
              slot_name: "13:00",
              interval_in_minutes: 780,
              closed: true,
              marked_as_full: false,
              possible_guests: [1, 2, 3],
              waitlist_possible_guests: [],
            },
          ],
        },
        {
          name: "Diner",
          closed: false,
          shift_slots: [
            {
              slot_name: "18:00",
              interval_in_minutes: 1080,
              closed: false,
              marked_as_full: false,
              possible_guests: [],
              waitlist_possible_guests: [2, 3, 4],
            },
          ],
        },
        {
          name: "Gesloten",
          closed: true,
          shift_slots: [
            {
              slot_name: "23:00",
              interval_in_minutes: 1380,
              closed: false,
              marked_as_full: false,
              possible_guests: [2],
              waitlist_possible_guests: [],
            },
          ],
        },
      ],
    },
  },
};

const normal = (state, partySize = 2) =>
  availabilitySlots(state, {
    date: "2026-12-20",
    partySize,
    timezone: "Europe/Amsterdam",
    url: slotUrl({ shop: RID, partySize }, "2026-12-20"),
  });

test("tables and waitlist seats are the slots that name the party size, in the shop's clock", () => {
  const slots = normal(STATE);
  assert.deepEqual(
    slots.map((s) => [s.seconds, s.mode, s.meal]),
    [
      [12 * 3600 + 1800, "instant", "Lunch"],
      [18 * 3600, "waitlist", "Diner"],
    ],
  );
  assert.equal(slots[0].epoch, Date.parse("2026-12-20T12:30:00+01:00") / 1000);
  assert.equal(slots[0].url, `https://bookings.zenchef.com/results?rid=${RID}&day=2026-12-20&pax=2`);
  assert.equal(slots[0].note, null);

  // A party the shift seats and the waitlist also takes is a table, not a waitlist seat.
  assert.deepEqual(
    normal(STATE, 3).map((s) => s.mode),
    ["instant", "waitlist"],
  );
  // A party neither list names is nothing at all.
  assert.deepEqual(normal(STATE, 9), []);
});

test("a closed slot or shift is no table, whatever its party lists say", () => {
  const state = structuredClone(STATE);
  state.dailyAvailabilities["2026-12-20"].shifts[0].shift_slots[0].closed = true;
  assert.deepEqual(
    normal(state).map((s) => s.mode),
    ["waitlist"],
  );
});

test("a malformed time or a missing party list throws instead of reading as no table", () => {
  const cases = [
    [(day) => (day.shifts[0].shift_slots[0].slot_name = "12.30"), /unexpected Zenchef slot time/],
    [(day) => delete day.shifts[0].shift_slots[0].interval_in_minutes, /unexpected Zenchef slot time/],
    [(day) => delete day.shifts[0].shift_slots[0].possible_guests, /unexpected Zenchef availability payload/],
    [(day) => (day.shifts[0].shift_slots[0].waitlist_possible_guests = null), /unexpected Zenchef availability payload/],
    [(day) => delete day.shifts[0].shift_slots, /unexpected Zenchef availability payload/],
    [(day) => delete day.shifts, /unexpected Zenchef availability payload/],
  ];
  for (const [mutate, pattern] of cases) {
    const broken = structuredClone(STATE);
    mutate(broken.dailyAvailabilities["2026-12-20"]);
    assert.throws(() => normal(broken), pattern);
  }
  assert.throws(() => normal({ dailyAvailabilities: {} }), /unexpected Zenchef availability payload/);
});

test("a late slot past midnight belongs to the next date and is left out", () => {
  const state = structuredClone(STATE);
  state.dailyAvailabilities["2026-12-20"].shifts[1].shift_slots.push({
    slot_name: "00:30",
    interval_in_minutes: 1470,
    closed: false,
    marked_as_full: false,
    possible_guests: [2],
    waitlist_possible_guests: [],
  });
  assert.deepEqual(
    normal(state).map((s) => s.seconds),
    [12 * 3600 + 1800, 18 * 3600],
  );
});

// A booking page as Next.js ships it: the state is an inline JSON blob.
const page = (state, route = "/results") =>
  new Response(
    `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      page: route,
      props: { initialState: { appStoreState: state } },
    })}</script></body></html>`,
    { status: 200, headers: { "content-type": "text/html" } },
  );

const VENUE = { name: "Gastrobar Bij Vrienden" };

test("availability probes the venue once per process, then reads the target date", async () => {
  const shop = { shop: "366144", partySize: 2, timezone: "Europe/Amsterdam" };
  const { result, calls } = await against(
    (request) => {
      const day = new URL(request.url).searchParams.get("day");
      return day ? page(STATE) : page(VENUE);
    },
    async () => {
      await availability(shop, { date: "2026-12-20" });
      return availability(shop, { date: "2026-12-20" });
    },
    (url) => ({ url: String(url) }),
  );
  assert.equal(result.status, "ok");
  assert.deepEqual(
    result.slots.map((s) => s.seconds),
    [12 * 3600 + 1800, 18 * 3600],
  );
  assert.deepEqual(
    calls.map((c) => new URL(c.url).searchParams.get("day")),
    [null, "2026-12-20", "2026-12-20"],
  );
});

test("one cycle reads each date once, whatever the party sizes", async () => {
  const shop = { shop: RID, timezone: "Europe/Amsterdam" };
  const context = createContext();
  const { result, calls } = await against(
    (request) => (new URL(request.url).searchParams.get("day") ? page(STATE) : page(VENUE)),
    () => Promise.all([2, 3, 9].map((partySize) => availability({ ...shop, partySize }, { date: "2026-12-20" }, { context }))),
    (url) => ({ url: String(url) }),
  );
  assert.deepEqual(
    result.map((r) => r.slots.map((s) => s.mode)),
    [["instant", "waitlist"], ["instant", "waitlist"], []],
  );
  assert.equal(calls.filter((c) => new URL(c.url).searchParams.get("day") === "2026-12-20").length, 1);
});

test("a date the venue's calendar does not hold is disabled, so no seen table reads as gone", async () => {
  const shop = { shop: "366143", partySize: 2, timezone: "Europe/Amsterdam" };
  const { result, calls } = await against(
    (request) => {
      const day = new URL(request.url).searchParams.get("day");
      return day ? page({ dailyAvailabilities: {} }, "/unavailable") : page(VENUE);
    },
    () => availability(shop, { date: "2030-06-12" }),
    (url) => ({ url: String(url) }),
  );
  assert.deepEqual(result, { status: "disabled", slots: [] });
  assert.equal(calls.length, 2);
});

test("an unknown venue fails instead of reading as a venue with no availability", async () => {
  const shop = { shop: "999999999", partySize: 2, timezone: "Europe/Amsterdam" };
  const { result, calls } = await against(
    () => page({ dailyAvailabilities: {} }, "/unavailable"),
    async () => {
      try {
        await availability(shop, { date: "2026-12-20" });
        return "no error";
      } catch (err) {
        return err.message;
      }
    },
  );
  assert.match(result, /Zenchef venue 999999999 does not exist/);
  assert.equal(calls.length, 1);
});

test("a page that echoes a different date fails rather than misdating every slot", async () => {
  const shop = { shop: RID, partySize: 2, timezone: "Europe/Amsterdam" };
  const wrongDay = { dailyAvailabilities: { "2026-12-19": { date: "2026-12-19", shifts: [] } } };
  const { result } = await against(
    (request) => (new URL(request.url).searchParams.get("day") ? page(wrongDay) : page(VENUE)),
    async () => {
      try {
        await availability(shop, { date: "2026-12-20" });
        return "no error";
      } catch (err) {
        return err.message;
      }
    },
    (url) => ({ url: String(url) }),
  );
  assert.match(result, /unexpected Zenchef response \(wrong date\)/);
});

test("a page without its state, a failed status, and a 429 all fail the check", async () => {
  const shop = { shop: RID, partySize: 2, timezone: "Europe/Amsterdam" };
  const cases = [
    [() => new Response("<html>nothing</html>", { status: 200 }), /unexpected Zenchef response/],
    [() => json({ error: "gone" }, 500), /Zenchef HTTP 500/],
    [() => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "45" } }), /rate limited \(429\)/],
  ];
  for (const [respond, pattern] of cases) {
    const { result } = await against(respond, async () => {
      try {
        await availability(shop, { date: "2026-12-20" });
        return "no error";
      } catch (err) {
        return err;
      }
    });
    assert.match(String(result.message ?? result), pattern);
  }
});

test("a 429 keeps its Retry-After for the watcher", async () => {
  const shop = { shop: RID, partySize: 2, timezone: "Europe/Amsterdam" };
  const { result } = await against(
    () => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "45" } }),
    async () => {
      try {
        await availability(shop, { date: "2026-12-20" });
        return null;
      } catch (err) {
        return err;
      }
    },
  );
  assert.equal(result.retryAfterMs, 45_000);
});
