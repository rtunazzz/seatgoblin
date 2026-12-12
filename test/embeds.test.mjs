import test from "node:test";
import assert from "node:assert/strict";
import { slotEmbed, slotButtons, bookingEmbed, bookingButtons, partyText, offerEmbed, offerButtons } from "../src/embeds.mjs";
import { COLORS } from "../src/notify.mjs";

const shop = (over = {}) => ({
  provider: "tablecheck",
  shop: "ginza-x",
  locale: "en",
  name: "Ginza X",
  timezone: "Asia/Tokyo",
  partySize: 2,
  targets: [{ date: "2026-12-20" }],
  ...over,
});

const slot = (over = {}) => ({
  key: "k",
  shop: shop(),
  date: "2026-12-20",
  epoch: 1797762600,
  seconds: 70_200,
  url: "https://www.tablecheck.com/en/shops/ginza-x/reserve",
  ...over,
});

test("a slot embed is green, carries the provider footer, and shows a relative time", () => {
  const e = slotEmbed(slot(), null);
  assert.equal(e.color, COLORS.slot);
  assert.equal(e.footer.text, "TableCheck · SeatGoblin");
  assert.match(e.fields[0].value, /<t:1797762600:R>/);
  assert.equal(e.thumbnail, undefined);
  assert.doesNotMatch(e.description, /https?:/);
});

test("a waitlist slot is yellow and says so", () => {
  const e = slotEmbed(slot({ mode: "waitlist" }), "https://img/1.jpg");
  assert.equal(e.color, COLORS.warn);
  assert.match(e.title, /waitlist/);
  assert.deepEqual(e.thumbnail, { url: "https://img/1.jpg" });
});

test("a booking-blocked monitor slot without an attempt keeps ordinary wording and color", () => {
  const e = slotEmbed(slot({ bookingBlocked: true, attempted: false }), null);
  assert.equal(e.color, COLORS.slot);
  assert.equal(e.description, "A table just opened.");
});

test("a booking-blocked Tabelog slot without an attempt keeps its sign-in hint", () => {
  const e = slotEmbed(slot({ shop: shop({ provider: "tabelog" }), bookingBlocked: true, attempted: false }), null);
  assert.equal(e.color, COLORS.slot);
  assert.equal(e.description, "A table just opened. Sign in to Tabelog to finish the booking.");
});

test("a slot under a paid-unknown record warns even when its own seating was never attempted", () => {
  const e = slotEmbed(slot({ bookingBlocked: true, attempted: false, unknown: true }), null);
  assert.equal(e.color, COLORS.warn);
  assert.match(e.description, /may have created a reservation or payment/);
});

test("an attempted slot warns that checkout and availability are unconfirmed", () => {
  const e = slotEmbed(slot({ attempted: true }), null);
  assert.equal(e.color, COLORS.warn);
  assert.match(e.description, /Checkout was not confirmed; availability is unknown/);
  assert.doesNotMatch(e.description, /just opened/);
  assert.equal(e.url, slot().url);
});

test("an unknown paid outcome warns about a possible reservation or payment", () => {
  const e = slotEmbed(slot({ attempted: true, unknown: true }), null);
  assert.equal(e.color, COLORS.warn);
  assert.match(e.description, /may have created a reservation or payment/);
  assert.match(e.description, /Automatic booking is paused/);
  assert.doesNotMatch(e.description, /just opened/);
});

test("the window field only appears when the target has one", () => {
  const plain = slotEmbed(slot(), null);
  assert.equal(plain.fields.some((f) => f.name === "Window"), false);

  const windowed = slotEmbed(
    slot({ shop: shop({ targets: [{ date: "2026-12-20", after: "18:00", before: "21:00" }] }) }),
    null,
  );
  assert.equal(windowed.fields.find((f) => f.name === "Window").value, "between 18:00 and 21:00");
});

test("slot buttons map one per slot and refuse a batch over five", () => {
  const buttons = slotButtons([slot({ url: "https://a" }), slot({ url: "https://b", seconds: 72_900 })]);
  assert.equal(buttons.length, 1);
  assert.deepEqual(
    buttons[0].components.map((c) => c.label),
    ["19:30", "20:15"],
  );
  assert.equal(slotButtons(Array.from({ length: 6 }, () => slot())), undefined);
  assert.equal(slotButtons([slot({ url: null })]), undefined);
});

test("a booking embed is green, names the restaurant, and formats the details", () => {
  const e = bookingEmbed({
    shop: shop({ provider: "pocketconcierge", shop: "245550", name: "Yakitori Matsumoto" }),
    slot: slot(),
    summary: { date: "2026-12-20", time: "19:30", party: 2, course: "Premium", price: 12000, card: "visa ****1111", cancelPolicy: "50% from 3 days before" },
    result: { url: "https://www.pocket-concierge.jp/restaurants/245550", reservation: { id: 98765 } },
    image: "https://img/2.jpg",
  });
  assert.equal(e.color, COLORS.booked);
  assert.equal(e.title, "Booked: Yakitori Matsumoto");
  assert.equal(e.footer.text, "Pocket Concierge · SeatGoblin");
  const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
  assert.equal(byName.Price, "¥12,000");
  assert.equal(byName.Reservation, "98765");
  assert.equal(byName.Party, "2");
  assert.match(byName.Cancellation, /50%/);
  assert.deepEqual(e.thumbnail, { url: "https://img/2.jpg" });
});

test("a booking falls back to the provider's reservation list and a relative date", () => {
  const e = bookingEmbed({ shop: shop({ provider: "resy", shop: "87134", name: "Chop House" }), slot: slot(), summary: {}, result: {} });
  assert.equal(e.title, "Booked: Chop House");
  assert.equal(e.url, "https://resy.com/account/reservations");
  assert.match(e.fields[0].value, /<t:1797762600:R>/);
  assert.equal(bookingButtons(e.url)[0].components[0].label, "Your reservations");
});

test("a shop without a name falls back to its id", () => {
  const e = slotEmbed(slot({ shop: shop({ name: "" }) }), null);
  assert.match(e.title, /^ginza-x:/);
});

test("a booking without a url has no button", () => {
  const e = bookingEmbed({ shop: shop(), slot: slot(), summary: {}, result: {} });
  assert.equal(e.url, undefined);
  assert.equal(bookingButtons(e.url), undefined);
  assert.equal(bookingButtons("https://example.test/x")[0].components[0].label, "View reservation");
});
test("party text collapses several matching sizes into one label", () => {
  assert.equal(partyText({ party: 2 }, { partySize: 2 }), "2");
  assert.equal(partyText({ party: 1, parties: [1, 2] }, { partySize: 1 }), "1 or 2");
  assert.equal(partyText({ party: 1, parties: [1, 2, 3, 4] }, { partySize: 1 }), "1–4");
  assert.equal(partyText({}, { partySize: 3 }), "3");
});

test("a multi-size slot says so in the title", () => {
  const e = slotEmbed(slot({ party: 1, parties: [1, 2] }), null);
  assert.match(e.title, /party of 1 or 2/);
});

const offer = (over = {}) => ({
  kind: "offer",
  shop: shop({ provider: "nesnezeno", shop: "50.0755,14.4378", name: "Prague", timezone: "Europe/Prague" }),
  name: "Mix bag",
  vendor: "Bakery",
  stock: 3,
  previous: 1,
  change: "restock",
  price: 99,
  originalPrice: 198,
  pickupDate: "2026-12-12",
  pickupWindow: "17:00 - 19:45",
  url: "https://shop.nesnezeno.eco/product/mix-bag",
  ...over,
});

test("offer alerts describe stock, CZK prices and pickup without table or party wording", () => {
  const e = offerEmbed(offer());
  assert.match(e.description, /restocked: 1 → 3/);
  const fields = Object.fromEntries(e.fields.map((field) => [field.name, field.value]));
  assert.equal(fields.Stock, "3 available");
  assert.equal(fields.Price, "CZK\u00a099 (was CZK\u00a0198)");
  assert.match(fields["Pickup window"], /2026-12-12 · 17:00 - 19:45/);
  assert.doesNotMatch(JSON.stringify(e), /table|party/i);
  assert.equal(offerButtons([offer()])[0].components[0].label, "View offer");
  assert.equal(offerButtons(Array.from({ length: 6 }, offer)), undefined);
});
