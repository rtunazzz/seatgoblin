import test from "node:test";
import assert from "node:assert/strict";
import {
  slotEmbed,
  slotButtons,
  groupSlots,
  bookingEmbed,
  bookingButton,
  noticeEmbed,
  partyText,
  offerEmbed,
  offerButton,
  linkButton,
} from "../src/embeds.mjs";
import { COLORS, embed, sendEmbeds } from "../src/notify.mjs";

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
  keys: ["k"],
  reopenedKeys: [],
  ...over,
});

const single = (over, image = null) => slotEmbed([slot(over)], image);

test("a slot embed puts the restaurant and when in the title, a relative time first, and the timezone in the footer", () => {
  const e = single();
  assert.equal(e.title, "Ginza X — Sun, Dec 20 · 19:30 · party of 2");
  assert.equal(e.color, COLORS.slot);
  assert.equal(e.footer.text, "TableCheck · Asia/Tokyo time");
  assert.equal(e.description, "**New table** · <t:1797762600:R>");
  assert.equal(e.thumbnail, undefined);
  assert.equal(e.url, slot().url);
});

test("a waitlist slot is yellow and says so", () => {
  const e = single({ mode: "waitlist" }, "https://img/1.jpg");
  assert.equal(e.color, COLORS.warn);
  assert.match(e.title, /· waitlist$/);
  assert.match(e.description, /^\*\*Waitlist seat\*\*/);
  assert.deepEqual(e.thumbnail, { url: "https://img/1.jpg" });
});

test("a booking-blocked monitor slot without an attempt keeps ordinary wording and color", () => {
  const e = single({ bookingBlocked: true, attempted: false });
  assert.equal(e.color, COLORS.slot);
  assert.match(e.description, /^\*\*New table\*\*/);
});

test("a Tabelog slot carries its sign-in hint", () => {
  const e = single({ shop: shop({ provider: "tabelog" }), bookingBlocked: true, attempted: false });
  assert.equal(e.color, COLORS.slot);
  assert.match(e.description, /\nSign in to Tabelog to finish the booking\.$/);
});

test("a slot under a paid-unknown record is orange even when its own seating was never attempted", () => {
  const e = single({ bookingBlocked: true, attempted: false, unknown: true });
  assert.equal(e.color, COLORS.action);
  assert.match(e.description, /may have created a reservation or payment/);
  assert.match(e.description, /Automatic booking is paused/);
  assert.doesNotMatch(e.description, /New table/);
});

test("an attempted slot warns that checkout and availability are unconfirmed", () => {
  const e = single({ attempted: true });
  assert.equal(e.color, COLORS.warn);
  assert.match(e.description, /Checkout was not confirmed; availability is unknown/);
  assert.doesNotMatch(e.description, /New table/);
  assert.equal(e.url, slot().url);
});

test("a reopened slot says available again without hiding checkout warnings", () => {
  const fresh = single({ reopenedKeys: ["k"] });
  assert.equal(fresh.description, "**Available again** · <t:1797762600:R>");
  assert.equal(fresh.color, COLORS.slot);
  assert.match(single({ reopenedKeys: ["k"], mode: "waitlist" }).description, /^\*\*Available again\*\* · Waitlist seat/);
  const attempted = single({ reopenedKeys: ["k"], attempted: true });
  assert.match(attempted.description, /^\*\*Available again\*\* · Checkout not confirmed/);
  assert.match(attempted.description, /Checkout was not confirmed; availability is unknown/);
  assert.equal(attempted.color, COLORS.warn);
  const unknown = single({ reopenedKeys: ["k"], attempted: true, unknown: true });
  assert.match(unknown.description, /^\*\*Available again\*\* · Payment outcome unknown/);
  assert.match(unknown.description, /may have created a reservation or payment/);
  assert.equal(unknown.color, COLORS.action);
});

test("a merged alert names the parties that came back when the others are new", () => {
  const keys = ["tablecheck:ginza-x|2026-12-20|70200|2", "tablecheck:ginza-x|2026-12-20|70200|4"];
  const e = single({ keys, parties: [2, 4], reopenedKeys: [keys[1]] });
  assert.equal(e.description, "**New table** · available again for party of 4 · <t:1797762600:R>");
  assert.equal(single({ keys, parties: [2, 4], reopenedKeys: keys }).description, "**Available again** · <t:1797762600:R>");
  assert.equal(groupSlots([slot(), slot({ keys, reopenedKeys: [keys[1]] })]).length, 2);
});

test("reopened slots group apart from new ones and say so in a list title", () => {
  const groups = groupSlots([slot(), slot({ reopenedKeys: ["a"] }), slot({ seconds: 72_900, reopenedKeys: ["b"] })]);
  assert.deepEqual(groups.map((g) => g.length), [1, 2]);
  assert.equal(slotEmbed(groups[1], null).title, "Ginza X — 2 tables available again on Sun, Dec 20");
});

test("service, window and details are fields only when present", () => {
  assert.equal(single().fields, undefined);
  const e = single({
    shop: shop({ targets: [{ date: "2026-12-20", after: "18:00", before: "21:00" }] }),
    meal: "dinner",
    note: "Omakase · counter",
  });
  assert.deepEqual(e.fields.map((f) => [f.name, f.value]), [
    ["Service", "dinner"],
    ["Window", "18:00–21:00"],
    ["Details", "Omakase · counter"],
  ]);
});

test("slots group per shop and mode, with every warning on its own", () => {
  const other = shop({ shop: "other", name: "Other" });
  const groups = groupSlots([
    slot(),
    slot({ shop: other }),
    slot({ seconds: 72_900 }),
    slot({ mode: "waitlist" }),
    slot({ attempted: true }),
    slot({ unknown: true }),
  ]);
  assert.deepEqual(groups.map((g) => g.length), [2, 1, 1, 1, 1]);
  assert.equal(groups[0][1].seconds, 72_900);
});

test("a group lists times per date and collapses shared details into one line", () => {
  const e = slotEmbed([
    slot({ meal: "dinner" }),
    slot({ meal: "dinner", seconds: 72_900, epoch: 1797765300 }),
    slot({ date: "2026-12-21", epoch: 1797849000, meal: "dinner", parties: [1, 2] }),
  ], null);
  assert.equal(e.title, "Ginza X — 3 tables from Sun, Dec 20");
  assert.equal(e.url, slot().url);
  assert.equal(e.color, COLORS.slot);
  assert.equal(e.description, [
    "**Sun, Dec 20** · <t:1797762600:R>",
    "19:30 · 20:15 — party of 2 · dinner",
    "**Mon, Dec 21** · <t:1797849000:R>",
    "19:30 — party of 1 or 2 · dinner",
  ].join("\n"));
});

test("a group links each time that has its own page, and the shop page from the title", () => {
  const tabelog = shop({ provider: "tabelog", url: "https://tabelog.com/en/tokyo/A1/A2/13000001/" });
  const e = slotEmbed([slot({ shop: tabelog, url: "https://t/a" }), slot({ shop: tabelog, seconds: 72_900, url: "https://t/b" })], null);
  assert.equal(e.title, "Ginza X — 2 tables on Sun, Dec 20");
  assert.equal(e.url, tabelog.url);
  assert.match(e.description, /^Sign in to Tabelog/);
  assert.match(e.description, /\[19:30\]\(https:\/\/t\/a\) · \[20:15\]\(https:\/\/t\/b\) — party of 2$/);
});

test("a long group stops well inside Discord's limits and counts what it left out", () => {
  const many = Array.from({ length: 200 }, (_, i) => slot({ seconds: i * 60, note: `option ${i} ${"x".repeat(60)}` }));
  const e = slotEmbed(many, null);
  assert.ok(e.description.length <= 3100, `${e.description.length} characters`);
  const shown = e.description.split("\n").filter((line) => line.includes(" — ")).length;
  assert.match(e.description, new RegExp(`…and ${200 - shown} more; the shop page lists them all\\.$`));
});

test("a date row too long for the list shows the times that fit and counts the rest", () => {
  const rw = shop({ provider: "restaurantweek", url: "https://restaurantweek.example/r" });
  const many = Array.from({ length: 44 }, (_, i) =>
    slot({ shop: rw, seconds: 64_800 + i * 900, url: `https://restaurantweek.example/book/${"x".repeat(60)}/${i}` }));
  const e = slotEmbed(many, null);
  const list = e.description;
  const shown = (list.match(/\]\(https:/g) || []).length;
  assert.ok(shown > 20 && shown < 44, `${shown} shown`);
  assert.match(list, /^\*\*Sun, Dec 20\*\* · <t:\d+:R>\n\[18:00\]/);
  assert.ok(list.length <= 3100, `${list.length} characters`);
  assert.match(list, new RegExp(`…and ${44 - shown} more; the shop page lists them all\\.$`));
});

test("slot buttons are one per group, named by shop when the batch has several", () => {
  const one = slotButtons(groupSlots([slot()]));
  assert.deepEqual(one.map((b) => b.label), ["Book Dec 20 19:30"]);
  assert.equal(one[0].url, slot().url);

  const other = shop({ shop: "other", name: "Other" });
  const mixed = slotButtons(groupSlots([slot(), slot({ seconds: 72_900 }), slot({ shop: other })]));
  assert.deepEqual(mixed.map((b) => b.label), ["Book at Ginza X", "Other · Dec 20 19:30"]);
});

test("a link button refuses a URL Discord would reject and trims a long label", () => {
  assert.equal(linkButton("x", null), null);
  assert.equal(linkButton("x", "javascript:alert(1)"), null);
  assert.equal(linkButton("x", `https://a/${"q".repeat(600)}`), null);
  assert.equal(linkButton("y".repeat(100), "https://a").label.length, 80);
});

test("a booking embed is bright green, names the restaurant and seating, and formats the details", () => {
  const e = bookingEmbed({
    shop: shop({ provider: "pocketconcierge", shop: "245550", name: "Yakitori Matsumoto" }),
    slot: slot(),
    summary: { date: "2026-12-20", time: "19:30", party: 2, course: "Premium", price: 12000, card: "visa ****1111", cancelPolicy: "50% from 3 days before" },
    result: { url: "https://www.pocket-concierge.jp/restaurants/245550", reservation: { id: 98765 } },
    image: "https://img/2.jpg",
  });
  assert.equal(e.color, COLORS.booked);
  assert.equal(e.title, "Booked — Yakitori Matsumoto");
  assert.equal(e.description, "**Sun, Dec 20 · 19:30** · party of 2 · <t:1797762600:R>\n**Reservation confirmed.**");
  assert.equal(e.footer.text, "Pocket Concierge · Asia/Tokyo time");
  assert.deepEqual(e.fields.map((f) => f.name), ["Reservation", "Price", "Card", "Course", "Cancellation"]);
  const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
  assert.equal(byName.Price, "¥12,000");
  assert.equal(byName.Reservation, "98765");
  assert.match(byName.Cancellation, /50%/);
  assert.deepEqual(e.thumbnail, { url: "https://img/2.jpg" });
});

test("a booking falls back to the provider's reservation list", () => {
  const e = bookingEmbed({ shop: shop({ provider: "resy", shop: "87134", name: "Chop House" }), slot: slot({ time: "19:30" }), summary: {}, result: {} });
  assert.equal(e.title, "Booked — Chop House");
  assert.equal(e.url, "https://resy.com/account/reservations");
  assert.match(e.description, /<t:1797762600:R>/);
  assert.equal(bookingButton(e.url).label, "Your reservations");
});

test("a booking links the provider's public page, never the result URL", () => {
  // TableCheck's result URL is the session-bound completion page. It is never
  // the link or the button: the public booking page is used instead.
  const session = "https://www.tablecheck.com/en/shops/ginza-x/reserve/complete?reservation_id=1&token=tc-secret-token";
  const e = bookingEmbed({ shop: shop(), slot: slot(), summary: {}, result: { url: session } });
  assert.equal(e.url, "https://www.tablecheck.com/en/shops/ginza-x/reserve");
  assert.doesNotMatch(JSON.stringify(e), /tc-secret-token|reserve\/complete/);
  assert.equal(bookingButton(e.url).label, "View reservation");

  // A provider with a reservations page keeps it, whatever the result says.
  const resy = bookingEmbed({ shop: shop({ provider: "resy", shop: "87134", name: "Chop House" }), slot: slot(), summary: {}, result: { url: session } });
  assert.equal(resy.url, "https://resy.com/account/reservations");
  assert.equal(bookingButton(resy.url).label, "Your reservations");
});

test("a booking button names a reservations page and refuses no URL", () => {
  assert.equal(bookingButton("https://example.test/x").label, "View reservation");
  assert.equal(bookingButton(null), null);
});

test("a checkout notice leads with the event and the shop, then the seating", () => {
  const e = noticeEmbed({ shop: shop(), date: "2026-12-20", time: "19:30", party: 2, epoch: 1797762600, title: "Payment failed", description: "declined", color: COLORS.error });
  assert.equal(e.title, "Payment failed — Ginza X");
  assert.equal(e.description, "**Sun, Dec 20 · 19:30** · party of 2 · <t:1797762600:R>\ndeclined");
  assert.equal(e.url, "https://www.tablecheck.com/en/shops/ginza-x/reserve");
});

test("a shop without a name falls back to its id", () => {
  assert.match(single({ shop: shop({ name: "" }) }).title, /^ginza-x — /);
});

test("party text collapses several matching sizes into one label", () => {
  assert.equal(partyText({ party: 2 }, { partySize: 2 }), "2");
  assert.equal(partyText({ party: 1, parties: [1, 2] }, { partySize: 1 }), "1 or 2");
  assert.equal(partyText({ party: 1, parties: [1, 2, 3, 4] }, { partySize: 1 }), "1–4");
  assert.equal(partyText({}, { partySize: 3 }), "3");
});

test("a multi-size slot says so in the title", () => {
  assert.match(single({ party: 1, parties: [1, 2] }).title, /party of 1 or 2$/);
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

test("offer alerts lead with stock, show the discount and when pickup starts, without table or party wording", () => {
  const e = offerEmbed(offer());
  assert.equal(e.description, "**Restocked** · 1 → 3 left");
  assert.equal(offerEmbed(offer({ change: "new" })).description, "**New offer** · 3 left");
  const fields = Object.fromEntries(e.fields.map((field) => [field.name, field.value]));
  assert.equal(fields.Price, "**CZK 99** ~~CZK 198~~ (−50%)");
  // 17:00 in Prague on the 12th is 16:00 UTC.
  assert.equal(fields.Pickup, `Sat, Dec 12 · 17:00–19:45\n<t:${Date.UTC(2026, 11, 12, 16) / 1000}:R>`);
  assert.doesNotMatch(JSON.stringify(e), /table|party/i);
  assert.equal(offerButton(offer()).label, "Bakery · Mix bag");
  assert.equal(offerEmbed(offer({ originalPrice: 99 })).fields[0].value, "CZK 99 (was CZK 99)");
});

test("an embed is clipped to Discord's limits", () => {
  const e = embed({ title: "t".repeat(300), description: "d".repeat(5000), fields: Array.from({ length: 30 }, () => ({ name: "n", value: "v".repeat(2000) })) });
  assert.equal(e.title.length, 256);
  assert.equal(e.description.length, 4096);
  assert.equal(e.fields.length, 25);
  assert.equal(e.fields[0].value.length, 1024);
});

test("sending batches by embed count and size, and gives each message its own buttons", async (t) => {
  const posts = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    posts.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true };
  });
  const big = (i) => embed({ title: `e${i}`, description: "d".repeat(2500) });
  const embeds = Array.from({ length: 5 }, (_, i) => big(i));
  const buttons = embeds.map((e, i) => linkButton(`b${i}`, `https://x/${i}`));
  await sendEmbeds("https://discord.invalid/api/webhooks/1/t?thread_id=9", embeds, { buttons });
  assert.deepEqual(posts.map((p) => p.body.embeds.map((e) => e.title)), [["e0", "e1"], ["e2", "e3"], ["e4"]]);
  assert.deepEqual(posts.map((p) => p.body.components[0].components.map((b) => b.label)), [["b0", "b1"], ["b2", "b3"], ["b4"]]);
  for (const p of posts) assert.equal(p.url, "https://discord.invalid/api/webhooks/1/t?thread_id=9&with_components=true");

  posts.length = 0;
  await sendEmbeds("https://discord.invalid/api/webhooks/1/t", Array.from({ length: 12 }, (_, i) => embed({ title: `s${i}` })), {
    buttons: Array.from({ length: 12 }, (_, i) => linkButton(`b${i}`, `https://x/${i}`)),
  });
  assert.deepEqual(posts.map((p) => p.body.embeds.length), [10, 2]);
  assert.deepEqual(posts[0].body.components.map((row) => row.components.length), [5, 5]);

  posts.length = 0;
  await sendEmbeds("https://discord.invalid/api/webhooks/1/t", [embed({ title: "plain" })]);
  assert.equal(posts[0].url, "https://discord.invalid/api/webhooks/1/t");
  assert.equal(posts[0].body.components, undefined);
});
