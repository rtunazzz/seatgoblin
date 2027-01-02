import test from "node:test";
import assert from "node:assert/strict";
import { availability, availabilitySlots, parseShop, shopUrl } from "../src/guestplan.mjs";
import { against, json } from "./helpers/http.mjs";

const KEY = "1258f20c257ee97052075e628dc46b843c272410";

test("parseShop takes a numeric venue id and the account's access key", () => {
  assert.deepEqual(parseShop({ shop: "50315", accessKey: KEY }), { shop: "50315", accessKey: KEY });
  assert.deepEqual(parseShop({ shop: " 50315 ", accessKey: ` ${KEY} ` }), { shop: "50315", accessKey: KEY });
  assert.throws(() => parseShop({ shop: "50315" }), /accessKey is required/);
  assert.throws(() => parseShop({ shop: "50315", accessKey: "not a key" }), /alphanumeric/);
  assert.throws(() => parseShop({ accessKey: KEY }), /shop is required/);
  assert.throws(() => parseShop({ shop: "restaurant-goud", accessKey: KEY }), /not a numeric Guestplan venue id/);
  assert.throws(() => parseShop({ shop: "https://www.restaurantgoud.nl", accessKey: KEY }), /not a numeric Guestplan venue id/);
});

test("the venue link is the account's booking widget", () => {
  assert.equal(shopUrl({ shop: "50315", accessKey: KEY }), `https://widget.guestplan.com/?ak=${KEY}`);
});

// Quarter-hour grid, as the API answers it: a closed slot carries no inventory,
// a slot can seat some party sizes and waitlist others, and one can be waitlist-only.
const ROWS = [
  {
    localTime: "00:00",
    isOpen: false,
    isAvailable: false,
    isAvailableWithWaitlist: false,
    availablePartySizes: [],
    unavailablePartySizes: [],
  },
  {
    localTime: "12:00",
    isOpen: true,
    isAvailable: true,
    isAvailableWithWaitlist: false,
    minPartySize: 2,
    maxPartySize: 2,
    availablePartySizes: [2],
    unavailablePartySizes: [],
  },
  {
    localTime: "18:00",
    isOpen: true,
    isAvailable: false,
    isAvailableWithWaitlist: true,
    minPartySize: 2,
    maxPartySize: 2,
    availablePartySizes: [],
    unavailablePartySizes: [2],
  },
  {
    localTime: "21:00",
    isOpen: true,
    isAvailable: false,
    isAvailableWithWaitlist: false,
    availablePartySizes: [],
    unavailablePartySizes: [],
  },
];

const normal = (rows, over = {}) =>
  availabilitySlots(rows, { date: "2026-12-20", timezone: "Europe/Amsterdam", url: shopUrl({ shop: "50315", accessKey: KEY }), ...over });

test("open slots become tables, waitlist-only slots become waitlist seats, and closed slots vanish", () => {
  const slots = normal(ROWS);
  assert.deepEqual(
    slots.map((s) => [s.seconds, s.mode]),
    [
      [12 * 3600, "instant"],
      [18 * 3600, "waitlist"],
    ],
  );
  assert.equal(slots[0].epoch, Date.parse("2026-12-20T12:00:00+01:00") / 1000);
  assert.equal(slots[0].meal, null);
  assert.equal(slots[0].url, `https://widget.guestplan.com/?ak=${KEY}`);
});

test("slot times convert in the shop's timezone across both DST states", () => {
  const rows = [{ localTime: "20:45", isOpen: true, isAvailable: true, isAvailableWithWaitlist: false, availablePartySizes: [2] }];
  const [winter] = normal(rows, { date: "2026-12-20" });
  assert.equal(winter.epoch, Date.parse("2026-12-20T20:45:00+01:00") / 1000);
  const [summer] = normal(rows, { date: "2027-07-20" });
  assert.equal(summer.epoch, Date.parse("2027-07-20T20:45:00+02:00") / 1000);
});

test("a malformed time or missing flag throws instead of reading as a closed day", () => {
  const flags = { isOpen: true, isAvailable: true, isAvailableWithWaitlist: false };
  assert.throws(() => normal([{ ...flags, localTime: "7pm" }]), /unexpected Guestplan slot time/);
  assert.throws(() => normal([flags]), /unexpected Guestplan slot time/);
  for (const flag of Object.keys(flags)) {
    assert.throws(() => normal([{ ...flags, localTime: "12:00", [flag]: undefined }]), /unexpected Guestplan slot flags/, flag);
  }
});

test("availability reads one date at one party size, with the account key", async () => {
  const shop = { shop: "50315", accessKey: KEY, partySize: 2, timezone: "Europe/Amsterdam" };
  const { result, calls } = await against(
    (request) => (request.url.includes("/50315/availability/2026/12/20") ? json(ROWS) : json(null, 404)),
    () => availability(shop, { date: "2026-12-20" }),
    (url, init) => ({ url: String(url), headers: init?.headers ?? {} }),
  );
  assert.equal(result.status, "ok");
  assert.deepEqual(
    result.slots.map((s) => s.seconds),
    [12 * 3600, 18 * 3600],
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /availability\/2026\/12\/20\?partysize=2$/);
  assert.equal(calls[0].headers.authorization, `AccessKey ${KEY}`);
});

test("a failed answer fails the check rather than reading as a closed day", async () => {
  const shop = { shop: "50315", accessKey: KEY, partySize: 2, timezone: "Europe/Amsterdam" };
  const { result } = await against(
    () => json({ code: 4001, description: "Restaurant 50315 not found." }, 404),
    async () => {
      try {
        await availability(shop, { date: "2026-12-20" });
        return "no error";
      } catch (err) {
        return err.message;
      }
    },
  );
  assert.match(result, /Guestplan HTTP 404/);
});

test("an empty grid fails the check rather than reading as a closed day", async () => {
  const shop = { shop: "50315", accessKey: KEY, partySize: 2, timezone: "Europe/Amsterdam" };
  const { result } = await against(
    () => json([]),
    () =>
      availability(shop, { date: "2026-12-20" }).then(
        () => "no error",
        (err) => err.message,
      ),
  );
  assert.match(result, /unexpected Guestplan response/);
});

test("a 429 carries the deferral the watcher's backoff reads", async () => {
  const shop = { shop: "50315", accessKey: KEY, partySize: 2, timezone: "Europe/Amsterdam" };
  const { result } = await against(
    () => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "30" } }),
    async () => {
      try {
        await availability(shop, { date: "2026-12-20" });
        return null;
      } catch (err) {
        return err;
      }
    },
  );
  assert.equal(result.status, 429);
  assert.equal(result.retryAfterMs, 30_000);
});
