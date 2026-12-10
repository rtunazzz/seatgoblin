import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";

function writeConfig(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify(body));
  return { file, dir };
}

const target = { date: "2026-12-08" };

test("legacy single-shop config is normalized to shops[]", () => {
  const { file, dir } = writeConfig({ shop: "one", partySize: 2, targets: [target] });
  const cfg = loadConfig(file);
  assert.equal(cfg.shops.length, 1);
  assert.equal(cfg.shops[0].shop, "one");
  assert.equal(cfg.shops[0].partySize, 2);
  assert.deepEqual(cfg.shops[0].targets, [target]);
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
  const { file, dir } = writeConfig({ shop: "one", timezone: "Mars/Olympus", targets: [target] });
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
  assert.deepEqual(cfg.shops.map((s) => s.provider), ["tablecheck", "tabelog"]);
  assert.equal(cfg.shops[0].booking.enabled, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("unknown providers are rejected", () => {
  const { file, dir } = writeConfig({ shops: [{ provider: "opentable", shop: "x", targets: [target] }] });
  assert.throws(() => loadConfig(file), /unknown \(tablecheck, tabelog, pocketconcierge, hotpepper, resy\)/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("tabelog shops cannot enable checkout", () => {
  const { file, dir } = writeConfig({
    shops: [{ provider: "tabelog", shop: tabelogUrl, booking: { enabled: true }, targets: [target] }],
  });
  assert.throws(() => loadConfig(file), /not available for tabelog/);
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
    shops: [{ shop: "one", targets: [target] }, { provider: "tabelog", shop: tabelogUrl, targets: [target] }],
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

  const bare = writeConfig({ shop: " Ginza-X ", targets: [target] });
  assert.equal(loadConfig(bare.file).shops[0].shop, "ginza-x");
  fs.rmSync(bare.dir, { recursive: true, force: true });

  const duplicate = writeConfig({ shops: [{ shop: "One", targets: [target] }, { shop: "one", targets: [target] }] });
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
  assert.deepEqual(cfg.shops.map((s) => s.provider), ["tabelog", "resy", "hotpepper", "pocketconcierge"]);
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
    shops: [
      { provider: "pocketconcierge", shop: "245550", filter: { meal: "dinner", maxPrice: 15000 }, targets: [target] },
    ],
  });
  const filter = loadConfig(file).shops[0].filter;
  assert.deepEqual(filter.meal, ["dinner"]);
  assert.equal(filter.maxPrice, 15000);
  assert.equal(filter.minNoticeHours, 2);
  fs.rmSync(dir, { recursive: true, force: true });

  const bad = writeConfig({
    shops: [{ provider: "tabelog", shop: "https://tabelog.com/en/tokyo/A1301/A130101/13277198/", filter: { meal: "dinner" }, targets: [target] }],
  });
  assert.throws(() => loadConfig(bad.file), /does not expose a meal service/);
  fs.rmSync(bad.dir, { recursive: true, force: true });

  const price = writeConfig({
    shops: [{ provider: "resy", shop: "https://resy.com/venues/87134", filter: { maxPrice: 100 }, targets: [target] }],
  });
  assert.throws(() => loadConfig(price.file), /does not expose a price/);
  fs.rmSync(price.dir, { recursive: true, force: true });
});
