import test from "node:test";
import assert from "node:assert/strict";
import {
  daysText,
  fits,
  openAt,
  pauseFor,
  pauseText,
  pausedAt,
  summaryAlert,
  validPause,
  validWindow,
  verdict,
  waiting,
  windowText,
} from "../src/host-when.mjs";

const PRAGUE = "Europe/Prague";
const WORK = { weekdays: ["mon", "tue", "wed", "thu", "fri"], after: "09:00", before: "17:00" };
const area = { provider: "nesnezeno", shop: "50.09,14.45", name: "Karlín", timezone: PRAGUE };
const offer = (pickupDate, pickupWindow, extra = {}) => ({
  kind: "offer",
  vendor: "Pekárna",
  vendorId: "101",
  name: "Bag",
  price: 49,
  pickupDate,
  pickupWindow,
  stock: 2,
  shop: area,
  ...extra,
});
const nobody = { hidden: new Set(), paused: undefined };

test("alert times read as plain words", () => {
  assert.equal(daysText(WORK.weekdays), "Mon to Fri");
  assert.equal(daysText(["sat", "sun"]), "Sat and Sun");
  assert.equal(daysText(["mon", "wed", "fri"]), "Mon, Wed and Fri");
  assert.equal(daysText(["mon", "tue", "wed", "fri"]), "Mon to Wed and Fri");
  assert.equal(daysText(undefined), "every day");
  assert.equal(windowText(WORK), "Mon to Fri, 9:00 to 17:00");
  assert.equal(windowText({ after: "11:30", before: "14:00" }), "every day, 11:30 to 14:00");
});

test("stored alert times are days and a start before an end on one day; a window past midnight is refused", () => {
  assert.ok(validWindow(WORK));
  assert.ok(validWindow({ after: "00:00", before: "23:59" }));
  for (const bad of [
    { after: "22:00", before: "02:00" },
    { after: "09:00", before: "09:00" },
    { after: "9:00", before: "17:00" },
    { ...WORK, weekdays: [] },
    { ...WORK, weekdays: ["fri", "mon"] },
    { ...WORK, weekdays: ["mon", "mon"] },
    { ...WORK, extra: 1 },
    { after: "09:00" },
    null,
    [],
  ]) {
    assert.equal(validWindow(bad), false, JSON.stringify(bad));
  }
  assert.ok(validPause(true));
  assert.ok(validPause("2026-12-17T05:00:00.000Z"));
  for (const bad of [false, "tomorrow", "2026-12-17", 0]) assert.equal(validPause(bad), false);
});

test("alert times are open by the area's own clock: their days, from the start up to the end", () => {
  const at = (iso) => openAt(WORK, Date.parse(iso), PRAGUE);
  assert.equal(at("2026-12-18T07:59:00Z"), false, "Fri 8:59 in Prague");
  assert.equal(at("2026-12-18T08:00:00Z"), true, "Fri 9:00");
  assert.equal(at("2026-12-18T15:59:00Z"), true, "Fri 16:59");
  assert.equal(at("2026-12-18T16:00:00Z"), false, "Fri 17:00 is the end");
  assert.equal(at("2026-12-19T10:00:00Z"), false, "Saturday");
  // The same instant in another zone.
  assert.equal(openAt(WORK, Date.parse("2026-12-18T10:00:00Z"), "Asia/Tokyo"), false, "19:00 in Tokyo");
});

test("alert times follow daylight saving: the clock the area keeps, on both changes", () => {
  // Spring forward, Sunday 28 March 2027: 2:00 is 3:00 in Prague.
  const spring = { weekdays: ["sun"], after: "01:00", before: "03:30" };
  assert.equal(openAt(spring, Date.parse("2027-03-28T00:30:00Z"), PRAGUE), true, "1:30, winter time");
  assert.equal(openAt(spring, Date.parse("2027-03-28T01:15:00Z"), PRAGUE), true, "3:15, summer time, an hour after 1:15 winter time");
  assert.equal(openAt(spring, Date.parse("2027-03-28T01:30:00Z"), PRAGUE), false, "3:30");
  // Fall back, Sunday 25 October 2026: 2:00 to 3:00 comes twice.
  const fall = { weekdays: ["sun"], after: "02:00", before: "02:30" };
  assert.equal(openAt(fall, Date.parse("2026-10-25T00:15:00Z"), PRAGUE), true, "2:15 summer time");
  assert.equal(openAt(fall, Date.parse("2026-10-25T00:45:00Z"), PRAGUE), false, "2:45 summer time");
  assert.equal(openAt(fall, Date.parse("2026-10-25T01:15:00Z"), PRAGUE), true, "2:15 again, winter time");
  // A pause until tomorrow ends at 6:00 by the clock, whatever the change overnight.
  assert.equal(pauseFor("tomorrow", Date.parse("2027-03-27T19:00:00Z"), PRAGUE), "2027-03-28T04:00:00.000Z");
  assert.equal(pauseFor("tomorrow", Date.parse("2026-10-24T19:00:00Z"), PRAGUE), "2026-10-25T05:00:00.000Z");
});

test("an offer fits alert times when it can be picked up within them on its own pickup day", () => {
  assert.ok(fits(offer("2026-12-21", "16:00 - 18:00"), WORK), "Monday, overlapping the end");
  assert.ok(fits(offer("2026-12-21", "07:30 - 09:30"), WORK), "overlapping the start");
  assert.equal(fits(offer("2026-12-21", "17:00 - 19:00"), WORK), false, "pickup starts as the times end");
  assert.equal(fits(offer("2026-12-21", "08:00 - 09:00"), WORK), false, "pickup ends as they start");
  assert.equal(fits(offer("2026-12-19", "10:00 - 12:00"), WORK), false, "Saturday");
  assert.ok(fits(offer("2026-12-19", "10:00 - 12:00"), { after: "09:00", before: "17:00" }), "every day");
});

test("pauses hold until they end, or until resumed", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  assert.equal(pausedAt(true, now), true);
  assert.equal(pausedAt("2026-12-16T12:00:01.000Z", now), true);
  assert.equal(pausedAt("2026-12-16T12:00:00.000Z", now), false, "a pause has ended at its end");
  assert.equal(pausedAt(undefined, now), false);
  assert.equal(pauseFor("week", now, PRAGUE), "2026-12-23T12:00:00.000Z");
  assert.equal(pauseFor("always", now, PRAGUE), true);
  assert.equal(pauseFor("tomorrow", now, PRAGUE), "2026-12-17T05:00:00.000Z", "6:00 tomorrow in Prague");
  assert.equal(
    pauseFor("tomorrow", Date.parse("2026-12-16T01:30:00Z"), PRAGUE),
    "2026-12-16T05:00:00.000Z",
    "at 2:30 the night isn't over: 6:00 that morning",
  );
  assert.equal(pauseFor("tomorrow", Date.parse("2026-12-16T03:00:00Z"), PRAGUE), "2026-12-17T05:00:00.000Z", "from 4:00, the next morning");
  assert.equal(pauseText("2026-12-16T05:00:00.000Z", Date.parse("2026-12-16T01:30:00Z"), PRAGUE), "until today, 6:00");
  assert.equal(pauseFor("nonsense", now, PRAGUE), null);
});

test("one verdict per alert: a hidden shop or an offer outside the times is dropped, anything while alerts wait is held, the rest is sent", () => {
  const monday = (time) => Date.parse(`2026-12-21T${time}:00Z`);
  const watch = { timezone: PRAGUE, window: WORK };
  const fitting = offer("2026-12-21", "15:00 - 18:00");
  assert.equal(verdict([fitting], watch, nobody, monday("10:00")), "send", "11:00 in Prague");
  assert.equal(verdict([fitting], watch, nobody, monday("06:00")), "hold", "7:00: found before the times open");
  assert.equal(verdict([offer("2026-12-21", "18:00 - 20:00")], watch, nobody, monday("10:00")), "drop", "can't be picked up within them");
  assert.equal(verdict([offer("2026-12-21", "18:00 - 20:00")], watch, nobody, monday("06:00")), "drop", "not held either");
  assert.equal(
    verdict([fitting], watch, { hidden: new Set(["101"]), paused: undefined }, monday("10:00")),
    "drop",
    "a hidden shop, by its id",
  );
  assert.equal(
    verdict([offer("2026-12-21", "15:00 - 18:00", { vendorId: null })], watch, { hidden: new Set(["101"]) }, monday("10:00")),
    "send",
    "no id is never hidden",
  );
  assert.equal(
    verdict([fitting], { ...watch, paused: "2026-12-21T12:00:00.000Z" }, nobody, monday("10:00")),
    "hold",
    "the watch is paused",
  );
  assert.equal(verdict([fitting], { ...watch, paused: "2026-12-21T09:00:00.000Z" }, nobody, monday("10:00")), "send", "its pause ended");
  assert.equal(verdict([fitting], watch, { hidden: new Set(), paused: true }, monday("10:00")), "hold", "everything is paused");
  // A restaurant has no alert times: only a pause holds its tables.
  const restaurant = { timezone: "Asia/Tokyo" };
  const slot = {
    kind: "slot",
    date: "2026-12-24",
    seconds: 68400,
    shop: { provider: "tablecheck", shop: "little-grill", timezone: "Asia/Tokyo" },
  };
  assert.equal(verdict([slot], restaurant, nobody, monday("06:00")), "send");
  assert.equal(verdict([slot], { ...restaurant, paused: true }, nobody, monday("06:00")), "hold");
  assert.equal(waiting(watch, nobody, monday("06:00")), true);
  assert.equal(waiting(restaurant, nobody, monday("06:00")), false);
});

test("a summary stands for what was held: one alert, its lines, and a link to the friend's page", () => {
  const items = [offer("2026-12-21", "15:00 - 18:00"), offer("2026-12-21", "10:00 - 12:00", { vendor: "Kavárna", price: 89.5 })];
  const one = summaryAlert([{ names: ["Work"], items }], "https://alerts.example.com");
  assert.equal(one.embed.title, "2 offers near Work");
  assert.match(
    one.embed.description,
    /^\*\*Pekárna\*\* · 49 Kč · Mon, Dec 21 15:00–18:00\n\*\*Kavárna\*\* · 89\.5 Kč · Mon, Dec 21 10:00–12:00$/,
  );
  assert.equal(one.embed.url, "https://alerts.example.com/food");
  assert.equal(one.embed.footer.text, "Work · Nesnězeno · Europe/Prague time");
  assert.deepEqual([one.button.label, one.button.url], ["See them", "https://alerts.example.com/food"]);
  assert.equal(one.expires, Date.parse("2026-12-21T17:00:00Z") / 1000, "until the last pickup ends");

  const many = Array.from({ length: 11 }, (_, i) => offer("2026-12-21", "15:00 - 18:00", { vendor: `Shop ${i}` }));
  const two = summaryAlert([
    { names: ["Work"], items: many.slice(0, 6) },
    { names: ["Home"], items: many.slice(6) },
  ]);
  assert.equal(two.embed.title, "11 offers in 2 areas");
  assert.match(two.embed.description, /^Work: \*\*Shop 0\*\*/);
  assert.match(two.embed.description, /\nAnd 3 more\.$/);
  assert.equal(two.embed.url, "https://shop.nesnezeno.eco", "without the page's address, the site");
  // Names go in as words, never as markup: no link, bold or heading of their own.
  const odd = summaryAlert([
    { names: ["# Work"], items: [offer("2026-12-21", "15:00 - 18:00", { vendor: "**Pek_árna** [x](https://evil.example)" })] },
    { names: ["Home <t:1:R>"], items: [offer("2026-12-21", "15:00 - 18:00")] },
  ]);
  assert.equal(
    odd.embed.description,
    "Work: **Pekárna x(https://evil.example)** · 49 Kč · Mon, Dec 21 15:00–18:00\nHome t:1:R: **Pekárna** · 49 Kč · Mon, Dec 21 15:00–18:00",
  );

  const shop = { provider: "tablecheck", shop: "little-grill", name: "Little Grill", timezone: "Asia/Tokyo" };
  const slot = (date, seconds) => ({ kind: "slot", date, seconds, epoch: Date.parse(`${date}T10:00:00Z`) / 1000 + seconds, shop });
  const tables = summaryAlert(
    [{ names: ["Little Grill"], items: [slot("2026-12-24", 64800), slot("2026-12-24", 70200), slot("2026-12-25", 64800)] }],
    "https://alerts.example.com",
  );
  assert.equal(tables.embed.title, "3 tables at Little Grill");
  assert.equal(tables.embed.description, "Thu, Dec 24 · 18:00, 19:30\nFri, Dec 25 · 18:00");
  assert.equal(tables.embed.url, "https://alerts.example.com/tables");
});
