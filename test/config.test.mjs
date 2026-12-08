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