import test from "node:test";
import assert from "node:assert/strict";
import { parseShop, availability, availabilitySlots } from "../src/pocketconcierge.mjs";
import { buildReservationInput } from "../src/pocketconcierge-booking.mjs";
import { localParts } from "../src/time.mjs";

// The parser is told the date that was requested, and reads each session in
// Asia/Tokyo: a session is kept only when both are the same date.
const DAY = "2026-12-20";
const slots = (sessions, { date = DAY, ...options } = {}) =>
  availabilitySlots(sessions, { date, partySize: 2, url: "u", ...options });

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

  const [instant, waitlist] = slots(sessions);
  assert.deepEqual(
    [instant.mode, instant.seconds, waitlist.mode, waitlist.seconds],
    ["instant", 17 * 3600, "waitlist", 19 * 3600],
  );
  assert.equal(instant.epoch, Date.parse("2026-12-20T17:00:00+09:00") / 1000);
  assert.equal(instant.note, "おまかせ · COUNTER");
});

test("availabilitySlots filters by party size and course", () => {
  const sessions = [
    { __typename: "ReservableAvailability", startTime: "2026-12-20T17:00:00+09:00", minPartySize: 1, maxPartySize: 2 },
    { __typename: "ReservableAvailability", startTime: "2026-12-20T18:00:00+09:00", minPartySize: 5, maxPartySize: 8 },
  ];
  assert.equal(slots(sessions).length, 1);
  assert.equal(slots(sessions, { partySize: 6 }).length, 1);
  assert.equal(slots(sessions, { partySize: 3 }).length, 0);

  const withCourse = [
    { __typename: "ReservableAvailability", startTime: "2026-12-20T17:00:00+09:00", minPartySize: 1, maxPartySize: 4, course: { id: "1" } },
    { __typename: "ReservableAvailability", startTime: "2026-12-20T18:00:00+09:00", minPartySize: 1, maxPartySize: 4, course: { id: "2" } },
  ];
  assert.deepEqual(
    slots(withCourse, { course: "2" }).map((slot) => slot.seconds),
    [18 * 3600],
  );
});

test("a course-filtered answer is filtered coverage; an unfiltered one is complete", async () => {
  const sessions = async () => [];
  const shop = parseShop({ shop: "245375", partySize: 2 });
  assert.deepEqual(await availability({ ...shop, partySize: 2 }, { date: DAY }, { context: sessions }), { status: "ok", slots: [] });
  const course = await availability({ ...parseShop({ shop: "245375", course: "1" }), partySize: 2 }, { date: DAY }, { context: sessions });
  assert.equal(course.coverage, "filtered");
});

test("availabilitySlots reads the wall clock in Tokyo time whatever the offset", () => {
  const sessions = [{ __typename: "ReservableAvailability", startTime: "2026-12-20T08:00:00Z", minPartySize: 1, maxPartySize: 2 }];
  const [slot] = slots(sessions);
  // 08:00Z is 17:00 in Tokyo; epoch and time describe the same instant.
  assert.equal(slot.epoch, Date.parse("2026-12-20T17:00:00+09:00") / 1000);
  assert.equal(slot.seconds, 17 * 3600);
});

// A session the parser refuses is an invalid response, never an empty slot list.
const refuses = (session, date = DAY) =>
  assert.throws(
    () => slots([session], { date }),
    { code: "PROVIDER_RESPONSE_INVALID" },
    JSON.stringify(session),
  );
const seat = (patch) => ({
  __typename: "ReservableAvailability",
  startTime: "2026-12-20T17:00:00+09:00",
  minPartySize: 1,
  maxPartySize: 2,
  ...patch,
});

test("availabilitySlots refuses anything but a full timestamp with an offset", () => {
  for (const startTime of ["not a time", "2026-12-20", "2026-12-20T17:00:00", "2026-12-20 17:00:00+09:00"]) {
    refuses(seat({ startTime }));
  }
});

test("availabilitySlots refuses an impossible calendar time or offset that Date would normalize", () => {
  // Date reads the first seven as valid instants; Date.parse rejects the rest.
  for (const startTime of [
    "2026-02-30T17:00:00+09:00",
    "2027-02-29T17:00:00+09:00",
    "2026-13-01T00:00:00+09:00",
    "2026-04-05T24:00:00+09:00",
    "2026-06-10T12:60:00+09:00",
    "2026-07-11T12:00:60+09:00",
    "2026-08-00T12:00:00+09:00",
    "2026-12-20T17:00:00+09:60",
    "2026-12-20T17:00:00+24:00",
    "2026-12-20T17:00:00-09:60",
  ]) {
    refuses(seat({ startTime }));
  }
  // A real leap day and the widest offsets ISO 8601 allows are slots. Epoch and
  // time describe one instant: 17:00 at +14:00 is 12:00 in Tokyo.
  for (const [startTime, epoch] of [
    ["2028-02-29T17:00:00+09:00", Date.parse("2028-02-29T17:00:00+09:00")],
    ["2026-12-20T17:00:00+14:00", Date.parse("2026-12-20T17:00:00+14:00")],
    ["2026-12-20T17:00:00-00:00", Date.parse("2026-12-20T17:00:00Z")],
  ]) {
    const [slot] = slots([seat({ startTime })], { date: localParts(epoch, "Asia/Tokyo").date });
    assert.equal(slot.epoch, Math.floor(epoch / 1000), startTime);
    assert.equal(slot.seconds, localParts(epoch, "Asia/Tokyo").seconds, startTime);
  }
});

test("availabilitySlots reads a fraction by its first three digits, as Date does", () => {
  // Each fraction is one instant with its own second, the long ones too: read as
  // a floating-point number they would round into the next second or day.
  for (const [startTime, second] of [
    ["2026-12-20T17:00:00.5+09:00", "2026-12-20T17:00:00+09:00"],
    ["2026-12-20T17:00:00.9999+09:00", "2026-12-20T17:00:00+09:00"],
    ["2026-12-20T17:00:00.123456789+09:00", "2026-12-20T17:00:00+09:00"],
    ["2026-12-20T17:00:00.9999Z", "2026-12-20T17:00:00Z"],
    ["2026-12-20T12:30:00.9999999999999999+09:00", "2026-12-20T12:30:00+09:00"],
    ["2026-12-20T23:59:59.9999+09:00", "2026-12-20T23:59:59+09:00"],
    ["2026-12-20T23:59:59.9999999999999999+09:00", "2026-12-20T23:59:59+09:00"],
    ["2026-12-31T23:59:59.9999999999+09:00", "2026-12-31T23:59:59+09:00"],
  ]) {
    const [slot] = slots([seat({ startTime })], { date: localParts(Date.parse(second), "Asia/Tokyo").date });
    const epoch = Date.parse(second) / 1000;
    assert.equal(slot.epoch, epoch, startTime);
    // The booking flow matches a seat with Date, so both must read one instant.
    assert.equal(slot.epoch, Math.floor(new Date(startTime).getTime() / 1000), startTime);
    assert.equal(slot.seconds, localParts(epoch * 1000, "Asia/Tokyo").seconds, startTime);
  }
});

test("availabilitySlots refuses a seatingType that is not a string", () => {
  for (const seatingType of [{ ja: "カウンター" }, ["COUNTER"], 2, true]) {
    refuses(seat({ seatingType }));
  }
  // A partial session outside the party size is not hidden by the filter.
  refuses(seat({ seatingType: {}, maxPartySize: 8 }));
  // Absent, null and a string are the shapes the query returns: a waitlist
  // session is not asked for a seating type.
  const [absent, none, counter] = slots([seat({ seatingType: undefined }), seat({ seatingType: null }), seat({ seatingType: "COUNTER" })]);
  assert.deepEqual([absent.note, none.note, counter.note], [null, null, "COUNTER"]);
});

test("availabilitySlots refuses a malformed course but not a missing one", () => {
  for (const course of [
    { id: { nested: 1 }, name: "おまかせ" },
    { name: "おまかせ" },
    { id: 182401, name: "おまかせ" },
    { id: "182401", name: { ja: "おまかせ" } },
    { id: "182401", name: null, serviceType: { code: "DINNER" } },
    { id: "182401", name: "おまかせ", fixedPrice: "34100" },
    // A price that is not the one used is still checked.
    { id: "182401", name: "おまかせ", fixedPrice: 1000, costPerGuest: "34100" },
    { id: "182401", name: "おまかせ", fixedPrice: null, costPerGuest: "34100" },
    { id: "182401", name: "おまかせ", fixedPrice: null, costPerGuest: true },
    { id: "182401", name: "おまかせ", serviceType: 2 },
    "おまかせ",
    [],
  ]) {
    refuses(seat({ course }));
  }
  // A course-less seat and a course with null fields are both slots.
  const [none, nullable] = slots([seat({ course: null }), seat({ course: { id: "182401", name: null, costPerGuest: 5000 } })]);
  assert.deepEqual([none.course, none.note, none.price], [null, null, null]);
  assert.deepEqual([nullable.course, nullable.note, nullable.price], ["182401", null, 5000]);
});

test("availabilitySlots refuses a partial or unknown session before any filter", () => {
  for (const session of [
    {},
    null,
    { ...seat(), minPartySize: undefined },
    { ...seat(), maxPartySize: undefined },
    { ...seat(), minPartySize: "1" },
    { ...seat(), minPartySize: 1.5 },
    { ...seat(), __typename: undefined },
    { ...seat(), __typename: "ReservableAvailability " },
    { ...seat(), __typename: "SomeOtherAvailability" },
  ]) {
    refuses(session);
  }
  // A partial session outside the party size is not hidden by the filter.
  refuses({ ...seat(), minPartySize: undefined, maxPartySize: 8 });
  // Both session types are slots; a waitlist seat is still a waitlist.
  const [instant, waitlist] = slots(
    [
      seat({ maxPartySize: 8 }),
      seat({ __typename: "WaitlistableAvailability", startTime: "2026-12-20T18:00:00+09:00", minPartySize: 5, maxPartySize: 8 }),
    ],
    { partySize: 6 },
  );
  assert.deepEqual([instant.mode, instant.epoch, waitlist.mode, waitlist.seconds], [
    "instant",
    Date.parse("2026-12-20T17:00:00+09:00") / 1000,
    "waitlist",
    18 * 3600,
  ]);
  assert.deepEqual(slots([]), []);
});

test("availabilitySlots refuses a session that starts on another local date than the one requested", () => {
  // 23:30 on the 29th in Tokyo, answered for a request on the 30th.
  const early = seat({ startTime: "2026-12-29T23:30:00+09:00" });
  refuses(early, "2026-12-30");
  // Written on the requested date, and another local date in Tokyo: 00:30 at
  // +14:00 is 19:30 on the 29th, and 20:00 at -12:00 is 17:00 on the 31st.
  refuses(seat({ startTime: "2026-12-30T00:30:00+14:00" }), "2026-12-30");
  refuses(seat({ startTime: "2026-12-30T20:00:00-12:00" }), "2026-12-30");
  // The date cannot be left out: with none requested, no session is kept.
  assert.throws(() => availabilitySlots([seat()], { partySize: 2, url: "u" }), { code: "PROVIDER_RESPONSE_INVALID" });
  // A session on the requested date does not rescue the response, and the
  // party filter does not hide the other one.
  const valid = seat({ startTime: "2026-12-30T18:00:00+09:00" });
  assert.throws(
    () => slots([valid, { ...early, minPartySize: 5, maxPartySize: 8 }], { date: "2026-12-30" }),
    { code: "PROVIDER_RESPONSE_INVALID" },
  );
  // 16:00Z on the 29th is 01:00 on the 30th in Tokyo: the requested date is
  // the one read in Tokyo, not the one written.
  const [crossing, instant, waitlist] = slots(
    [
      seat({ startTime: "2026-12-29T16:00:00Z" }),
      seat({ startTime: "2026-12-30T18:00:00+09:00" }),
      seat({ __typename: "WaitlistableAvailability", startTime: "2026-12-30T19:00:00+09:00" }),
    ],
    { date: "2026-12-30" },
  );
  assert.equal(crossing.epoch, Date.parse("2026-12-30T01:00:00+09:00") / 1000);
  assert.equal(crossing.seconds, 3600);
  assert.equal(instant.mode, "instant");
  assert.equal(waitlist.mode, "waitlist");
  // The same session is refused for the date it was written on.
  assert.throws(() => slots([seat({ startTime: "2026-12-29T16:00:00Z" })], { date: "2026-12-29" }), {
    code: "PROVIDER_RESPONSE_INVALID",
  });
  // An empty answer is still an empty slot list.
  assert.deepEqual(slots([], { date: "2026-12-30" }), []);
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
