import test from "node:test";
import assert from "node:assert/strict";
import { parseShop, availabilitySlots, buildReservationInput } from "../src/pocketconcierge.mjs";

test("parseShop accepts restaurant URLs and bare ids", () => {
  for (const input of [
    "245672",
    "https://www.pocket-concierge.jp/restaurants/245672",
    "https://www.pocket-concierge.jp/ja/restaurants/245672/",
    "https://www.pocket-concierge.jp/en/restaurants/245672",
  ]) {
    assert.equal(parseShop({ shop: input }).shop, "245672", input);
  }
  assert.equal(
    parseShop({ shop: "245672" }).url,
    "https://www.pocket-concierge.jp/restaurants/245672",
  );
  assert.throws(() => parseShop({ shop: "https://www.pocket-concierge.jp/restaurants/" }), /not a Pocket Concierge/);
  assert.throws(() => parseShop({}), /shop is required/);
});

test("availabilitySlots keeps instant and waitlist sessions apart", () => {
  const sessions = [
    {
      __typename: "ReservableAvailability",
      id: 9,
      startTime: "2026-12-20T17:00:00+09:00",
      endTime: "2026-12-20T19:00:00+09:00",
      seatingType: "COUNTER",
      minPartySize: 1,
      maxPartySize: 4,
      course: { id: "182401", name: "おまかせ" },
    },
    {
      __typename: "WaitlistableAvailability",
      startTime: "2026-12-20T19:00:00+09:00",
      endTime: "2026-12-20T22:00:00+09:00",
      minPartySize: 2,
      maxPartySize: 6,
      course: { id: "182401", name: "おまかせ" },
    },
  ];

  const slots = availabilitySlots(sessions, { partySize: 2, url: "https://example.test/r" });
  assert.deepEqual(
    slots.map((slot) => [slot.mode, slot.seconds]),
    [
      ["instant", 17 * 3600],
      ["waitlist", 19 * 3600],
    ],
  );
  assert.equal(slots[0].epoch, Date.parse("2026-12-20T17:00:00+09:00") / 1000);
  assert.equal(slots[0].note, "おまかせ · COUNTER");
});

test("availabilitySlots filters by party size and course", () => {
  const sessions = [
    { __typename: "ReservableAvailability", startTime: "2026-12-20T17:00:00+09:00", minPartySize: 1, maxPartySize: 2 },
    { __typename: "ReservableAvailability", startTime: "2026-12-20T18:00:00+09:00", minPartySize: 5, maxPartySize: 8 },
  ];
  assert.equal(availabilitySlots(sessions, { partySize: 2, url: "u" }).length, 1);
  assert.equal(availabilitySlots(sessions, { partySize: 6, url: "u" }).length, 1);
  assert.equal(availabilitySlots(sessions, { partySize: 3, url: "u" }).length, 0);

  const withCourse = [
    { __typename: "ReservableAvailability", startTime: "2026-12-20T17:00:00+09:00", minPartySize: 1, maxPartySize: 4, course: { id: "1" } },
    { __typename: "ReservableAvailability", startTime: "2026-12-20T18:00:00+09:00", minPartySize: 1, maxPartySize: 4, course: { id: "2" } },
  ];
  assert.deepEqual(
    availabilitySlots(withCourse, { partySize: 2, course: "2", url: "u" }).map((slot) => slot.seconds),
    [18 * 3600],
  );
});

test("availabilitySlots refuses an unparseable time", () => {
  const sessions = [{ __typename: "ReservableAvailability", startTime: "not a time", minPartySize: 1, maxPartySize: 2 }];
  assert.throws(() => availabilitySlots(sessions, { partySize: 2, url: "u" }), /unexpected session time/);
});
test("buildReservationInput maps a seat to the reservationCreate input", () => {
  const seat = {
    __typename: "ReservableAvailability",
    id: 42,
    startTime: "2026-12-20T17:00:00+09:00",
    seatingType: "COUNTER",
    course: { id: "182401", serviceType: "DINNER" },
  };
  const input = buildReservationInput({
    seat,
    shop: { shop: "245672" },
    card: { id: 77 },
    partySize: 2,
  });
  assert.deepEqual(input, {
    allergy: "",
    couponCode: "",
    courseId: "182401",
    creditCardId: "77",
    dateTime: "2026-12-20T08:00:00.000Z",
    numberOfPeople: 2,
    seatingType: "COUNTER",
    secretSeatId: "42",
    serviceType: "DINNER",
    venueId: "245672",
    visitFrequency: "FIRST_VISIT",
    visitPurpose: "OTHER",
  });
});

test("buildReservationInput leaves the card empty when there is none", () => {
  const input = buildReservationInput({
    seat: { id: 1, startTime: "2026-12-20T17:00:00+09:00", course: { id: "1" } },
    shop: { shop: "1" },
    card: null,
    partySize: 1,
  });
  assert.equal(input.creditCardId, "");
});
