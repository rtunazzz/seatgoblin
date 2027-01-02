import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { addDays, localParts } from "../src/time.mjs";

function writeConfig(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify(body));
  return { file, dir };
}

const target = { date: "2026-12-08" };

test("a config names its shops in shops[]; a top-level shop is refused", () => {
  const { file, dir } = writeConfig({ shop: "one", partySize: 2, targets: [target] });
  assert.throws(() => loadConfig(file), /shops must be a non-empty array/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("multi-shop config inherits global defaults and allows overrides", () => {
  const { file, dir } = writeConfig({
    timezone: "Asia/Tokyo",
    partySize: 3,
    shops: [
      { shop: "one", targets: [target] },
      { shop: "two", timezone: "Asia/Bangkok", partySize: 1, targets: [{ date: "2026-12-09" }] },
    ],
  });
  const cfg = loadConfig(file);
  assert.equal(cfg.shops.length, 2);
  assert.equal(cfg.shops[0].partySize, 3);
  assert.equal(cfg.shops[0].timezone, "Asia/Tokyo");
  assert.equal(cfg.shops[1].partySize, 1);
  assert.equal(cfg.shops[1].timezone, "Asia/Bangkok");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("duplicate shop slugs are rejected", () => {
  const { file, dir } = writeConfig({
    shops: [
      { shop: "one", targets: [target] },
      { shop: "one", targets: [{ date: "2026-12-09" }] },
    ],
  });
  assert.throws(() => loadConfig(file), /duplicate shop/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("invalid timezone is rejected", () => {
  const { file, dir } = writeConfig({ timezone: "Mars/Olympus", shops: [{ shop: "one", targets: [target] }] });
  assert.throws(() => loadConfig(file), /unknown timezone/);
  fs.rmSync(dir, { recursive: true, force: true });
});
const tabelogUrl = "https://tabelog.com/en/tokyo/A1301/A130101/13277198/";

test("tabelog shops normalize to the restaurant id and keep the page URL", () => {
  const { file, dir } = writeConfig({
    shops: [{ provider: "tabelog", shop: tabelogUrl, name: "Sushi", targets: [target] }],
  });
  const cfg = loadConfig(file);
  assert.equal(cfg.shops[0].provider, "tabelog");
  assert.equal(cfg.shops[0].shop, "13277198");
  assert.equal(cfg.shops[0].url, tabelogUrl);
  assert.equal(cfg.shops[0].name, "Sushi");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("providers mix in one config", () => {
  const { file, dir } = writeConfig({
    shops: [
      { shop: "one", targets: [target] },
      { provider: "tabelog", shop: tabelogUrl, targets: [{ date: "2026-12-20" }] },
    ],
  });
  const cfg = loadConfig(file);
  assert.deepEqual(
    cfg.shops.map((s) => s.provider),
    ["tablecheck", "tabelog"],
  );
  assert.equal(cfg.shops[0].booking.enabled, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("unknown providers are rejected", () => {
  const { file, dir } = writeConfig({ shops: [{ provider: "opentable", shop: "x", targets: [target] }] });
  assert.throws(
    () => loadConfig(file),
    /unknown \(tablecheck, tabelog, pocketconcierge, hotpepper, resy, dishcult, restaurantweek, zenchef, guestplan, nesnezeno\)/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("tabelog shops cannot enable checkout", () => {
  const { file, dir } = writeConfig({
    shops: [{ provider: "tabelog", shop: tabelogUrl, booking: { enabled: true }, targets: [target] }],
  });
  assert.throws(() => loadConfig(file), /not available for tabelog/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a top-level booking applies only to shops with checkout", () => {
  const { file, dir } = writeConfig({
    poll: { seconds: 120 },
    booking: { enabled: true, pay: true },
    shops: [
      { shop: "one", targets: [target] },
      { provider: "tabelog", shop: tabelogUrl, targets: [target] },
    ],
  });
  const cfg = loadConfig(file);
  assert.deepEqual(
    cfg.shops.map((s) => [s.provider, s.booking.enabled, s.booking.pay]),
    [
      ["tablecheck", true, true],
      ["tabelog", false, false],
    ],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("tabelog shops require a poll interval of at least 120s", () => {
  const { file, dir } = writeConfig({
    poll: { seconds: 60 },
    shops: [{ provider: "tabelog", shop: tabelogUrl, targets: [target] }],
  });
  assert.throws(() => loadConfig(file), /at least 120/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a Tabelog shop sets the floor the schedule keeps under every interval", () => {
  const plain = writeConfig({ shops: [{ shop: "one", targets: [target] }] });
  assert.equal(loadConfig(plain.file).poll.floor, 0);
  fs.rmSync(plain.dir, { recursive: true, force: true });

  const mixed = writeConfig({
    shops: [
      { shop: "one", targets: [target] },
      { provider: "tabelog", shop: tabelogUrl, targets: [target] },
    ],
  });
  assert.equal(loadConfig(mixed.file).poll.floor, 120);
  fs.rmSync(mixed.dir, { recursive: true, force: true });
});

test("tabelog shops reject a malformed restaurant URL", () => {
  const { file, dir } = writeConfig({
    shops: [{ provider: "tabelog", shop: "https://tabelog.com/en/tokyo/", targets: [target] }],
  });
  assert.throws(() => loadConfig(file), /shops\[0\]: .*restaurant page/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("pocket concierge shops keep the course filter", () => {
  const { file, dir } = writeConfig({
    shops: [
      {
        provider: "pocketconcierge",
        shop: "https://www.pocket-concierge.jp/restaurants/245672",
        course: "182401",
        targets: [target],
      },
    ],
  });
  const cfg = loadConfig(file);
  assert.equal(cfg.shops[0].shop, "245672");
  assert.equal(cfg.shops[0].course, "182401");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("hot pepper shops keep their course and times", () => {
  const { file, dir } = writeConfig({
    shops: [
      {
        provider: "hotpepper",
        shop: "J001266228",
        course: "d04",
        times: ["19:00", "18:30"],
        targets: [target],
      },
    ],
  });
  const cfg = loadConfig(file);
  assert.equal(cfg.shops[0].shop, "J001266228");
  assert.equal(cfg.shops[0].course, "d04");
  assert.deepEqual(cfg.shops[0].times, ["18:30", "19:00"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("resy shops accept a venue URL", () => {
  const { file, dir } = writeConfig({
    shops: [
      {
        provider: "resy",
        shop: "https://resy.com/cities/tokyo-japan/venues/example",
        targets: [target],
      },
    ],
  });
  const cfg = loadConfig(file);
  assert.equal(cfg.shops[0].provider, "resy");
  assert.equal(cfg.shops[0].shop, "example");
  assert.equal(cfg.shops[0].slug, "example");
  assert.equal(cfg.shops[0].city, "tokyo-japan");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("pocket concierge can enable checkout", () => {
  const { file, dir } = writeConfig({
    shops: [
      {
        provider: "pocketconcierge",
        shop: "245672",
        booking: { enabled: true, pay: true },
        targets: [target],
      },
    ],
  });
  const cfg = loadConfig(file);
  assert.equal(cfg.shops[0].booking.enabled, true);
  assert.equal(cfg.shops[0].booking.pay, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("provider is inferred from a TableCheck shop URL, with its locale", () => {
  const { file, dir } = writeConfig({
    shops: [{ shop: "https://www.tablecheck.com/ja/shops/ginza-x/reserve", targets: [target] }],
  });
  const cfg = loadConfig(file);
  assert.equal(cfg.shops[0].provider, "tablecheck");
  assert.equal(cfg.shops[0].shop, "ginza-x");
  assert.equal(cfg.shops[0].locale, "ja");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the exact v2 landing URL and mixed-case slugs normalize consistently", () => {
  const { file, dir } = writeConfig({
    shops: [{ shop: "https://www.tablecheck.com/EN/ShinATORA-Tokyo/reserve/landing", targets: [target] }],
  });
  const cfg = loadConfig(file);
  assert.equal(cfg.shops[0].provider, "tablecheck");
  assert.equal(cfg.shops[0].shop, "shinatora-tokyo");
  assert.equal(cfg.shops[0].locale, "en");
  fs.rmSync(dir, { recursive: true, force: true });

  const bare = writeConfig({ shops: [{ shop: " Ginza-X ", targets: [target] }] });
  assert.equal(loadConfig(bare.file).shops[0].shop, "ginza-x");
  fs.rmSync(bare.dir, { recursive: true, force: true });

  const duplicate = writeConfig({
    shops: [
      { shop: "One", targets: [target] },
      { shop: "one", targets: [target] },
    ],
  });
  assert.throws(() => loadConfig(duplicate.file), /duplicate shop/);
  fs.rmSync(duplicate.dir, { recursive: true, force: true });
});

test("provider is inferred per shop from pasted URLs", () => {
  const { file, dir } = writeConfig({
    poll: { seconds: 120 },
    shops: [
      { shop: "https://tabelog.com/en/tokyo/A1301/A130101/13277198/", targets: [target] },
      { shop: "https://resy.com/venues/87134", targets: [target] },
      { shop: "https://www.hotpepper.jp/strJ001266228/", course: "d04", times: ["18:00"], targets: [target] },
      { shop: "https://www.pocket-concierge.jp/restaurants/245550", targets: [target] },
    ],
  });
  const cfg = loadConfig(file);
  assert.deepEqual(
    cfg.shops.map((s) => s.provider),
    ["tabelog", "resy", "hotpepper", "pocketconcierge"],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a bare slug still defaults to tablecheck", () => {
  const { file, dir } = writeConfig({ shops: [{ shop: "ginza-x", targets: [target] }] });
  assert.equal(loadConfig(file).shops[0].provider, "tablecheck");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an explicit provider that contradicts the URL is rejected", () => {
  const { file, dir } = writeConfig({
    shops: [{ provider: "tablecheck", shop: "https://tabelog.com/en/tokyo/A1301/A130101/13277198/", targets: [target] }],
  });
  assert.throws(() => loadConfig(file), /does not match the tabelog shop URL/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unknown URL host is rejected instead of silently defaulting", () => {
  const { file, dir } = writeConfig({ shops: [{ shop: "https://example.com/shops/x", targets: [target] }] });
  assert.throws(() => loadConfig(file), /not a known platform/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("partySize accepts a range and watches each size", () => {
  const { file, dir } = writeConfig({
    shops: [{ shop: "ginza-x", partySize: { min: 1, max: 3 }, targets: [target] }],
  });
  const cfg = loadConfig(file);
  assert.deepEqual(cfg.shops[0].partySizes, [1, 2, 3]);
  assert.equal(cfg.shops[0].partySize, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("partySize accepts an array and dedupes it", () => {
  const { file, dir } = writeConfig({ shops: [{ shop: "ginza-x", partySize: [2, 1, 2], targets: [target] }] });
  assert.deepEqual(loadConfig(file).shops[0].partySizes, [1, 2]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("filters merge global into shop and reject what the provider cannot evaluate", () => {
  const { file, dir } = writeConfig({
    filter: { minNoticeHours: 2 },
    shops: [{ provider: "pocketconcierge", shop: "245550", filter: { meal: "dinner", maxPrice: 15000 }, targets: [target] }],
  });
  const filter = loadConfig(file).shops[0].filter;
  assert.deepEqual(filter.meal, ["dinner"]);
  assert.equal(filter.maxPrice, 15000);
  assert.equal(filter.minNoticeHours, 2);
  fs.rmSync(dir, { recursive: true, force: true });

  const bad = writeConfig({
    shops: [
      { provider: "tabelog", shop: "https://tabelog.com/en/tokyo/A1301/A130101/13277198/", filter: { meal: "dinner" }, targets: [target] },
    ],
  });
  assert.throws(() => loadConfig(bad.file), /does not expose a meal service/);
  fs.rmSync(bad.dir, { recursive: true, force: true });

  const price = writeConfig({
    shops: [{ provider: "resy", shop: "https://resy.com/venues/87134", filter: { maxPrice: 100 }, targets: [target] }],
  });
  assert.throws(() => loadConfig(price.file), /does not expose a price/);
  fs.rmSync(price.dir, { recursive: true, force: true });
});

function load(t, targets) {
  const { file, dir } = writeConfig({ shops: [{ shop: "one", targets }] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return loadConfig(file).shops[0].targets;
}

test("an exact date keeps its window and gains nothing else", (t) => {
  assert.deepEqual(load(t, [target]), [{ date: "2026-12-08" }]);
  assert.deepEqual(load(t, [{ date: "2026-12-08", after: "11:00", before: "13:00" }]), [
    { date: "2026-12-08", after: "11:00", before: "13:00" },
  ]);
});

test("a range is normalized with its window and weekday list", (t) => {
  assert.deepEqual(load(t, [{ from: "2026-12-24", to: "2026-12-26" }]), [{ from: "2026-12-24", to: "2026-12-26" }]);
  // Weekdays come out lowercase, unique and in week order whatever the input order.
  assert.deepEqual(load(t, [{ from: "2026-12-01", to: "2026-12-31", weekdays: ["Sun", "sat", "sun"], after: "18:00" }]), [
    { from: "2026-12-01", to: "2026-12-31", weekdays: ["sat", "sun"], after: "18:00" },
  ]);
});

test("a rolling window is normalized with its horizon, weekdays and window", (t) => {
  assert.deepEqual(load(t, [{ days: 14 }]), [{ days: 14 }]);
  assert.deepEqual(load(t, [{ days: 366, weekdays: ["fri"], before: "21:00" }]), [{ days: 366, weekdays: ["fri"], before: "21:00" }]);
});

test("an exact date inside a range is the exception; a repeated one is a mistake", (t) => {
  const selectors = [
    { date: "2026-12-25", before: "16:00" },
    { from: "2026-12-24", to: "2026-12-26" },
  ];
  assert.deepEqual(load(t, selectors), selectors);
  assert.throws(() => load(t, [target, { date: "2026-12-08", after: "18:00" }]), "shops[0]: duplicate target date 2026-12-08");
});

test("a target is exactly one of a date, a range, and a rolling window", (t) => {
  const cases = [
    [{}, 'targets[0]: needs "date", "from" with "to", or "days" (got none)'],
    [{ from: "2026-12-01" }, "(got from)"],
    [{ to: "2026-12-01" }, "(got to)"],
    [{ date: "2026-12-01", days: 3 }, "(got date, days)"],
    [{ from: "2026-12-01", to: "2026-12-03", days: 3 }, "(got from, to, days)"],
    [{ date: "2026-12-01", from: "2026-12-01", to: "2026-12-03" }, 'targets[0]: needs "date"'],
    [{ date: "2026-12-01", from: "2026-12-01" }, "(got date, from)"],
  ];
  for (const [shape, message] of cases) {
    assert.throws(() => load(t, shape), message);
  }
});

test("a date that does not exist is rejected, leap day included", (t) => {
  assert.throws(() => load(t, [{ date: "2026-02-30" }]), 'targets[0].date "2026-02-30" must be a real date, YYYY-MM-DD');
  assert.throws(() => load(t, [{ date: "2026-02-29" }]), "must be a real date");
  assert.throws(() => load(t, [{ from: "2027-02-29", to: "2027-03-01" }]), 'targets[0].from "2027-02-29" must be a real date');
  assert.throws(() => load(t, [{ from: "2027-03-01", to: "2026-13-01" }]), 'targets[0].to "2026-13-01" must be a real date');
  assert.deepEqual(load(t, [{ date: "2028-02-29" }]), [{ date: "2028-02-29" }]);
  assert.deepEqual(load(t, [{ from: "2024-02-29", to: "2024-02-29" }]), [{ from: "2024-02-29", to: "2024-02-29" }]);
});

test("a range must run forward and span at most 366 days", (t) => {
  assert.throws(() => load(t, [{ from: "2026-12-05", to: "2026-12-04" }]), "targets[0]: from must not be later than to");
  assert.equal(load(t, [{ from: "2026-01-01", to: "2027-01-01" }]).length, 1);
  assert.throws(() => load(t, [{ from: "2026-01-01", to: "2027-01-02" }]), "targets[0]: a range may span at most 366 days");
});

test("a rolling horizon is a whole number from 1 to 366", (t) => {
  for (const days of [0, -1, 367, 2.5, "7", null]) {
    assert.throws(() => load(t, [{ days }]), "targets[0].days must be a whole number from 1 to 366");
  }
});

test("weekdays name days of the week, and narrow only a range or a rolling window", (t) => {
  assert.throws(
    () => load(t, [{ days: 7, weekdays: ["sat", "son"] }]),
    'targets[0].weekdays: unknown weekday "son" (mon, tue, wed, thu, fri, sat, sun)',
  );
  assert.throws(() => load(t, [{ days: 7, weekdays: [] }]), "targets[0].weekdays must be a non-empty array");
  assert.throws(() => load(t, [{ days: 7, weekdays: "sat" }]), "weekdays must be a non-empty array");
  assert.throws(
    () => load(t, [{ date: "2026-12-08", weekdays: ["tue"] }]),
    'targets[0]: "weekdays" narrows a range or a rolling window, not one date',
  );
});

test("a mistyped key is an error, not a silently wider target", (t) => {
  assert.throws(() => load(t, [{ date: "2026-12-08", befor: "16:00" }]), 'targets[0]: unknown key "befor"');
  assert.throws(() => load(t, [{ days: 3, weekday: ["sat"] }]), 'targets[0]: unknown key "weekday"');
});

test("a window is a real local time, with after earlier than before", (t) => {
  for (const bad of ["24:00", "12:60", "9:00", "noon"]) {
    assert.throws(() => load(t, [{ days: 3, before: bad }]), `targets[0].before "${bad}" must be HH:MM from 00:00 to 23:59`);
    assert.throws(() => load(t, [{ from: "2026-12-01", to: "2026-12-03", after: bad }]), `targets[0].after "${bad}" must be`);
  }
  assert.throws(
    () => load(t, [{ from: "2026-12-01", to: "2026-12-03", after: "20:00", before: "20:00" }]),
    "targets[0]: after must be earlier than before",
  );
  assert.deepEqual(load(t, [{ days: 3, after: "00:00", before: "23:59" }]), [{ days: 3, after: "00:00", before: "23:59" }]);
});

test("validation leaves the config file's targets as they were", (t) => {
  const { file, dir } = writeConfig({
    shops: [{ shop: "one", targets: [{ from: "2026-12-01", to: "2026-12-03", weekdays: ["SAT"], after: "18:00" }] }],
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = fs.readFileSync(file, "utf8");
  loadConfig(file);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

// The checks a shop makes are its dates, once expanded, times its party sizes.
const today = localParts(Date.now(), "Asia/Tokyo").date;
const coming = (count, from = 0) => Array.from({ length: count }, (_, i) => ({ date: addDays(today, from + i) }));
const over = (checks, dates, parties) =>
  new RegExp(`shops\\[0\\]: targets make ${checks} checks per cycle \\(${dates} dates × ${parties} party sizes\\); at most 366`);

// A config of one shop with these targets, to load once.
function shop(targets, partySize, extra = {}) {
  const { file, dir } = writeConfig({ shops: [{ shop: "one", targets, partySize, ...extra }] });
  return () => {
    try {
      return loadConfig(file).shops[0];
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("a shop makes at most 366 checks per cycle, one per date and party size", () => {
  assert.doesNotThrow(shop(coming(366), 1));
  assert.throws(shop(coming(367), 1), over(367, 367, 1));

  // Eighteen dates at twenty party sizes fit; nineteen do not.
  assert.doesNotThrow(shop(coming(18), { min: 1, max: 20 }));
  assert.throws(shop(coming(19), { min: 1, max: 20 }), over(380, 19, 20));
});

test("a rolling window is held to the same limit as exact dates", () => {
  assert.doesNotThrow(shop([{ days: 366 }], 1));
  assert.throws(shop([{ days: 366 }], [1, 2]), over(732, 366, 2));
  assert.doesNotThrow(shop([{ days: 183 }], [1, 2]));
  assert.throws(shop([{ days: 184 }], [1, 2]), over(368, 184, 2));
});

test("Hot Pepper counts the date it keeps past midnight toward the limit at startup", () => {
  const hotpepper = { provider: "hotpepper", shop: "J001231778", course: "d04" };
  assert.doesNotThrow(shop([{ days: 365 }], 1, hotpepper));
  assert.throws(shop([{ days: 366 }], 1, hotpepper), over(367, 367, 1));
});

test("the limit is on what a shop's entries add up to", () => {
  // Two disjoint half-years make a year; a day more is over.
  const halves = [
    { from: today, to: addDays(today, 182) },
    { from: addDays(today, 183), to: addDays(today, 365) },
  ];
  assert.doesNotThrow(shop(halves, 1));
  assert.throws(shop([...halves, coming(1, 366)[0]], 1), over(367, 367, 1));
  const year = (from) => ({ from, to: addDays(from, 365) });
  assert.throws(shop([year(today), year(addDays(today, 366))], 1), over(732, 732, 1));
});

test("overlapping entries count once, and passed dates not at all", () => {
  assert.doesNotThrow(
    shop([{ days: 366 }, { from: today, to: addDays(today, 30) }, coming(1, 100)[0]], 1),
    "a date inside the window adds no check",
  );
  const passed = [
    { from: "2020-01-01", to: "2020-12-31" },
    { from: "2021-01-01", to: "2021-12-31" },
  ];
  assert.doesNotThrow(shop([...passed, ...coming(366)], 1));
});

test("Dutch platforms default to Europe/Amsterdam for the shop and the poll window", () => {
  const { file, dir } = writeConfig({
    shops: [
      { provider: "zenchef", shop: "366142", partySize: 2, targets: [target] },
      { provider: "guestplan", shop: "50315", accessKey: "1258f20c257ee97052075e628dc46b843c272410", partySize: 2, targets: [target] },
    ],
  });
  const cfg = loadConfig(file);
  assert.deepEqual(
    cfg.shops.map((s) => [s.provider, s.shop, s.timezone]),
    [
      ["zenchef", "366142", "Europe/Amsterdam"],
      ["guestplan", "50315", "Europe/Amsterdam"],
    ],
  );
  assert.equal(cfg.timezone, "Europe/Amsterdam");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Dutch platforms keep Europe/Amsterdam over a global timezone, which still sets the poll clock", () => {
  const { file, dir } = writeConfig({
    timezone: "Asia/Tokyo",
    shops: [
      { provider: "zenchef", shop: "366142", targets: [target] },
      { provider: "guestplan", shop: "50315", accessKey: "1258f20c257ee97052075e628dc46b843c272410", targets: [target] },
      { shop: "https://dishcult.com/restaurant/Stangl", targets: [target] },
    ],
  });
  const cfg = loadConfig(file);
  assert.equal(cfg.timezone, "Asia/Tokyo");
  assert.deepEqual(
    cfg.shops.map((s) => [s.provider, s.timezone]),
    [
      ["zenchef", "Europe/Amsterdam"],
      ["guestplan", "Europe/Amsterdam"],
      ["dishcult", "Europe/Prague"],
    ],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a Guestplan shop needs its access key, and a Zenchef shop a numeric venue id", () => {
  const noKey = writeConfig({ shops: [{ provider: "guestplan", shop: "50315", targets: [target] }] });
  assert.throws(() => loadConfig(noKey.file), /accessKey is required/);
  fs.rmSync(noKey.dir, { recursive: true, force: true });

  const badShop = writeConfig({ shops: [{ provider: "guestplan", shop: "restaurant-goud", accessKey: "abc123", targets: [target] }] });
  assert.throws(() => loadConfig(badShop.file), /not a numeric Guestplan venue id/);
  fs.rmSync(badShop.dir, { recursive: true, force: true });

  const badRid = writeConfig({ shops: [{ provider: "zenchef", shop: "gastrobar", targets: [target] }] });
  assert.throws(() => loadConfig(badRid.file), /not a numeric Zenchef venue id/);
  fs.rmSync(badRid.dir, { recursive: true, force: true });
});

test("a Zenchef venue id is inferred from its booking-page URL", () => {
  const { file, dir } = writeConfig({
    shops: [{ shop: "https://bookings.zenchef.com/results?rid=366142&day=2026-12-20", partySize: 2, targets: [target] }],
  });
  const cfg = loadConfig(file);
  assert.equal(cfg.shops[0].provider, "zenchef");
  assert.equal(cfg.shops[0].shop, "366142");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Zenchef reads a meal filter from the shift name; neither Dutch platform exposes a price", () => {
  const ok = writeConfig({
    shops: [{ provider: "zenchef", shop: "366142", filter: { meal: "diner" }, targets: [target] }],
  });
  assert.deepEqual(loadConfig(ok.file).shops[0].filter.meal, ["diner"]);
  fs.rmSync(ok.dir, { recursive: true, force: true });

  const guestplan = { provider: "guestplan", shop: "50315", accessKey: "abc123" };
  const meal = writeConfig({ shops: [{ ...guestplan, filter: { meal: "dinner" }, targets: [target] }] });
  assert.throws(() => loadConfig(meal.file), /does not expose a meal service/);
  fs.rmSync(meal.dir, { recursive: true, force: true });

  for (const shop of [{ provider: "zenchef", shop: "366142" }, guestplan]) {
    const price = writeConfig({ shops: [{ ...shop, filter: { maxPrice: 50 }, targets: [target] }] });
    assert.throws(() => loadConfig(price.file), /does not expose a price/, shop.provider);
    fs.rmSync(price.dir, { recursive: true, force: true });
  }
});

test("neither Dutch platform can enable checkout", () => {
  for (const shop of [
    { provider: "zenchef", shop: "366142" },
    { provider: "guestplan", shop: "50315", accessKey: "abc123" },
  ]) {
    const { file, dir } = writeConfig({ shops: [{ ...shop, booking: { enabled: true }, targets: [target] }] });
    assert.throws(() => loadConfig(file), /not available for .* \(monitor-only\)/, shop.provider);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Czech platforms default to Europe/Prague for the shop and the poll window", () => {
  const { file, dir } = writeConfig({
    shops: [
      { shop: "https://dishcult.com/restaurant/Stangl", partySize: 2, targets: [target] },
      { shop: "https://restaurant-week.cz/le-petit-beefbar-au-grand-cafe", partySize: 2, targets: [target] },
    ],
  });
  const cfg = loadConfig(file);
  assert.deepEqual(
    cfg.shops.map((s) => [s.provider, s.shop, s.timezone]),
    [
      ["dishcult", "stangl", "Europe/Prague"],
      ["restaurantweek", "le-petit-beefbar-au-grand-cafe", "Europe/Prague"],
    ],
  );
  assert.equal(cfg.timezone, "Europe/Prague");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Czech platforms keep Europe/Prague over a global timezone, which still sets the poll clock", () => {
  for (const zone of ["Asia/Tokyo", "Europe/London"]) {
    const { file, dir } = writeConfig({
      timezone: zone,
      shops: [
        { shop: "https://dishcult.com/restaurant/Stangl", targets: [target] },
        { provider: "restaurantweek", shop: "demo-restaurant", targets: [target] },
        { provider: "nesnezeno", shop: "50.0755,14.4378", targets: [] },
        { shop: "one", targets: [target] },
      ],
    });
    const cfg = loadConfig(file);
    assert.equal(cfg.timezone, zone, "the poll schedule follows the global zone");
    assert.deepEqual(
      cfg.shops.map((s) => [s.provider, s.timezone]),
      [
        ["dishcult", "Europe/Prague"],
        ["restaurantweek", "Europe/Prague"],
        ["nesnezeno", "Europe/Prague"],
        ["tablecheck", zone],
      ],
      zone,
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Japan-only platforms keep Asia/Tokyo over a global timezone", () => {
  const { file, dir } = writeConfig({
    timezone: "Europe/London",
    shops: [
      { provider: "pocketconcierge", shop: "123", targets: [target] },
      { shop: "https://tabelog.com/en/tokyo/A1301/A130101/13000001/", targets: [target] },
      { provider: "hotpepper", shop: "J000000003", course: "d04", times: ["18:00"], targets: [target] },
    ],
  });
  const cfg = loadConfig(file);
  assert.deepEqual(
    cfg.shops.map((s) => [s.provider, s.timezone]),
    [
      ["pocketconcierge", "Asia/Tokyo"],
      ["tabelog", "Asia/Tokyo"],
      ["hotpepper", "Asia/Tokyo"],
    ],
  );
  assert.equal(cfg.timezone, "Europe/London");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a per-shop timezone wins over the platform default and the global one", () => {
  const { file, dir } = writeConfig({
    timezone: "Asia/Tokyo",
    shops: [
      { provider: "dishcult", shop: "london-venue", timezone: "Europe/London", targets: [target] },
      { provider: "nesnezeno", shop: "50.0755,14.4378", timezone: "Europe/Berlin", targets: [] },
    ],
  });
  const cfg = loadConfig(file);
  assert.deepEqual(
    cfg.shops.map((s) => s.timezone),
    ["Europe/London", "Europe/Berlin"],
  );
  assert.equal(cfg.timezone, "Asia/Tokyo");
  fs.rmSync(dir, { recursive: true, force: true });

  // Mixed platforms without a global timezone keep the default for the poll window.
  const mixed = writeConfig({
    shops: [
      { shop: "one", targets: [target] },
      { provider: "restaurantweek", shop: "demo", targets: [target] },
    ],
  });
  const mixedCfg = loadConfig(mixed.file);
  assert.equal(mixedCfg.timezone, "Asia/Tokyo");
  assert.deepEqual(
    mixedCfg.shops.map((s) => s.timezone),
    ["Asia/Tokyo", "Europe/Prague"],
  );
  fs.rmSync(mixed.dir, { recursive: true, force: true });
});

test("Czech platforms cannot enable checkout and reject what their filters cannot evaluate", () => {
  const { file, dir } = writeConfig({
    shops: [{ provider: "dishcult", shop: "demo", booking: { enabled: true }, targets: [target] }],
  });
  assert.throws(() => loadConfig(file), /not available for dishcult/);
  fs.rmSync(dir, { recursive: true, force: true });

  for (const provider of ["dishcult", "restaurantweek"]) {
    for (const filter of [{ meal: "dinner" }, { maxPrice: 1000 }]) {
      const czech = writeConfig({ shops: [{ provider, shop: "demo-restaurant", filter, targets: [target] }] });
      assert.throws(() => loadConfig(czech.file), /does not expose a (meal service|price)/);
      fs.rmSync(czech.dir, { recursive: true, force: true });
    }
  }
});

test("the dateless provider accepts omitted or empty targets and keeps explicit geo identity", () => {
  const { file, dir } = writeConfig({
    shops: [
      { shop: "https://shop.nesnezeno.eco/?latitude=50.0755&longitude=14.4378", radius: 10, filter: { maxPrice: 99 } },
      { provider: "nesnezeno", shop: "49.1951,16.6068", radius: 5, targets: [] },
    ],
  });
  const cfg = loadConfig(file);
  assert.deepEqual(
    cfg.shops.map((shop) => [shop.provider, shop.shop, shop.targets, shop.timezone]),
    [
      ["nesnezeno", "50.0755,14.4378", [], "Europe/Prague"],
      ["nesnezeno", "49.1951,16.6068", [], "Europe/Prague"],
    ],
  );
  assert.equal(cfg.shops[0].filter.maxPrice, 99);
  assert.equal(cfg.shops[1].radius, 5);
  assert.equal(cfg.timezone, "Europe/Prague");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the dateless provider rejects dates, unsupported filters, and checkout", () => {
  for (const raw of [
    { provider: "nesnezeno", shop: "50.0755,14.4378", targets: [target] },
    { provider: "nesnezeno", shop: "50.0755,14.4378", filter: { minNoticeHours: 2 }, targets: [] },
    { provider: "nesnezeno", shop: "50.0755,14.4378", filter: { meal: "dinner" }, targets: [] },
    { provider: "nesnezeno", shop: "50.0755,14.4378", booking: { enabled: true }, targets: [] },
  ]) {
    const { file, dir } = writeConfig({ shops: [raw] });
    assert.throws(
      () => loadConfig(file),
      /dateless providers|no bookable slot time|does not expose a meal service|not available for nesnezeno/,
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a dateless shop changes neither its neighbours' target validation nor its own", (t) => {
  const area = { provider: "nesnezeno", shop: "50.0755,14.4378" };
  const beside = (shop) => {
    const { file, dir } = writeConfig({ shops: [shop, area] });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return () => loadConfig(file);
  };

  const rolling = beside({ shop: "one", targets: [{ days: 3, weekdays: ["SAT"] }] });
  assert.doesNotThrow(rolling);
  assert.deepEqual(
    rolling().shops.map((shop) => [shop.provider, shop.targets]),
    [
      ["tablecheck", [{ days: 3, weekdays: ["sat"] }]],
      ["nesnezeno", []],
    ],
  );
  // Beside a dateless shop the dated one is still validated and budgeted as anywhere else.
  assert.throws(() => beside({ shop: "one", targets: [{ days: 3, weekday: ["sat"] }] })(), 'targets[0]: unknown key "weekday"');
  assert.throws(() => beside({ shop: "one", partySize: [1, 2], targets: [{ days: 366 }] })(), /targets make 732 checks per cycle/);

  const { file, dir } = writeConfig({ shops: [{ ...area, targets: [{ days: 3 }] }] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => loadConfig(file), /dateless providers use targets: \[\]/);
});

test("Nesnezeno polling cannot run faster than once a minute, and a faster burst is held to that floor", () => {
  const shops = [{ provider: "nesnezeno", shop: "50.0755,14.4378", targets: [] }];
  const slow = writeConfig({ poll: { seconds: 30 }, shops });
  assert.throws(() => loadConfig(slow.file), /at least 60/);
  fs.rmSync(slow.dir, { recursive: true, force: true });

  const burst = writeConfig({ poll: { seconds: 60, burst: { seconds: 30 } }, shops });
  assert.equal(loadConfig(burst.file).poll.floor, 60);
  fs.rmSync(burst.dir, { recursive: true, force: true });
});
