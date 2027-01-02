import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EMPTY_STATE, writeState } from "./helpers/state.mjs";
import { preloadFile } from "./helpers/preload.mjs";
import { guardSuite, OFFLINE } from "./helpers/offline.mjs";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const product = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/nesnezeno-products.json"), "utf8")).data[0];
const slotEpoch = Date.parse("2026-12-20T18:00:00+09:00") / 1000;
const scannedAt = Date.parse("2026-12-10T12:00:00Z");
const AREA = "nesnezeno:50.0755,14.4378/10km";
const OFFER = `${AREA}|2026-12-10|278679-eu1|17:00 - 19:45`;
const REMOVED = "nesnezeno:49.1951,16.6068/10km";

function config(shop) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-observation-watch-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ poll: { seconds: 60, burst: null }, shops: Array.isArray(shop) ? shop : [shop] }));
  return { dir, file };
}

// `row` is the discovered product and `now` the pinned clock. OFFLINE refuses
// every socket to another host and leaves the transport's fetch in place.
function loader(provider, { row = product, now = scannedAt } = {}) {
  const source = `
    Date.now = () => ${now};
    const product = ${JSON.stringify(row)};
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (['nesnezeno', 'mixed'].includes(${JSON.stringify(provider)}) && url.includes('/products/discover')) {
        return new Response(JSON.stringify({ meta: { page: 1, total_found: 1 }, data: [product] }), { status: 200 });
      }
      if (${JSON.stringify(provider)} === 'mixed' && url.includes('/available/timetable')) {
        return new Response(JSON.stringify({ data: { slots: { '2026-12-20': { ${slotEpoch}: { available: true, seconds: 64800, meal: 'dinner' } } } } }), { status: 200 });
      }
      throw new Error('unexpected live fetch: ' + url);
    };
  `;
  return preloadFile(OFFLINE + "\n" + source);
}

// Every run is offline: the loader answers the scan, and there is no webhook.
// `book` off keeps a writing run from ever reaching a checkout child.
async function watch(cfg, provider, { dry = true, row = product, now = scannedAt, book = true } = {}) {
  const { stdout } = await run(
    process.execPath,
    ["--import", loader(provider, { row, now }), "src/watch.mjs", "--config", cfg.file, "--once", ...(dry ? ["--dry-run"] : [])],
    {
      cwd: root,
      env: { PATH: process.env.PATH, DISCORD_WEBHOOK_URL: "", AUTO_BOOK: book ? "1" : "", AUTO_PAY: book ? "1" : "" },
    },
  );
  return stdout.trim().split("\n").map(JSON.parse);
}

const readValues = (file) => JSON.parse(fs.readFileSync(file, "utf8")).values;

// Before any watcher starts: the preload holds in it, or no test here runs.
// The transport replaces fetch and refuses what it does not know, so the
// fetch leg is that refusal (without the transport, the resolver fails the
// probe's host); the socket leg is OFFLINE's own refusal.
await guardSuite([
  [
    "the watcher's --import",
    (file, env) =>
      run(process.execPath, ["--import", loader("nesnezeno"), file], {
        cwd: root,
        env: { PATH: process.env.PATH, DISCORD_WEBHOOK_URL: "", ...env },
      }).then(
        (child) => ({ code: 0, stdout: child.stdout, stderr: child.stderr }),
        (err) => ({ code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? String(err) }),
      ),
    { fetched: /^unexpected live fetch: http:\/\/probe\.invalid:/, cwd: root },
  ],
]);

test("real Nesnezeno dry-run baselines without creating state or repeating geo jobs per party", async () => {
  const cfg = config({ provider: "nesnezeno", shop: "50.0755,14.4378", partySize: [1, 2, 3], targets: [] });
  try {
    const lines = await watch(cfg, "nesnezeno");
    assert.equal(lines.find((line) => line.event === "check").dates, 1);
    assert.equal(lines.find((line) => line.event === "check").open, 0);
    assert.equal(
      lines.some((line) => line.event === "slot" || line.event === "booking-result"),
      false,
    );
    assert.equal(fs.existsSync(path.join(cfg.dir, "state.json")), false);
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("real restock dry-run logs an offer, never books, and leaves existing state untouched", async () => {
  const cfg = config({ provider: "nesnezeno", shop: "50.0755,14.4378", targets: [] });
  const file = path.join(cfg.dir, "state.json");
  const original = JSON.stringify({
    ...EMPTY_STATE,
    values: {
      // The last two belong to an area that is no longer configured.
      [`${AREA}|baseline`]: true,
      [OFFER]: 1,
      [`${REMOVED}|baseline`]: true,
      [`${REMOVED}|2026-12-10|278679-eu1|17:00 - 19:45`]: 2,
    },
  });
  fs.writeFileSync(file, original);
  try {
    const lines = await watch(cfg, "nesnezeno");
    const offers = lines.filter((line) => line.event === "offer");
    assert.equal(offers.length, 1);
    assert.equal(offers[0].change, "restock");
    assert.equal(offers[0].stock, 3);
    assert.equal(
      lines.some((line) => line.event === "slot" || line.event === "booking-result"),
      false,
    );
    assert.doesNotMatch(JSON.stringify(offers[0]), /table|party/i);
    assert.equal(fs.readFileSync(file, "utf8"), original, "not even the stale area is cleaned up");
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("a writing run drops a removed area's observations, so re-adding it baselines silently", async () => {
  const kept = { provider: "nesnezeno", shop: "50.0755,14.4378", targets: [] };
  const removed = { provider: "nesnezeno", shop: "49.1951,16.6068", targets: [] };
  const cfg = config(kept);
  const file = path.join(cfg.dir, "state.json");
  const poll = { seconds: 60, burst: null };
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...EMPTY_STATE,
      values: {
        [`${AREA}|baseline`]: true,
        [OFFER]: 1,
        [`${REMOVED}|baseline`]: true,
        [`${REMOVED}|2026-12-10|278679-eu1|17:00 - 19:45`]: 2,
      },
    }),
  );
  try {
    const first = await watch(cfg, "nesnezeno", { dry: false });
    assert.equal(
      first.some((line) => line.event === "fatal"),
      false,
    );
    assert.deepEqual(Object.keys(readValues(file)).sort(), [OFFER, `${AREA}|baseline`, `${AREA}|channels`].sort());
    assert.equal(readValues(file)[OFFER], 1, "an undelivered restock keeps its previous stock");

    // With its baseline gone, the returning area starts over without an alert.
    const restocked = `${REMOVED}|2026-12-10|278679-eu1|17:00 - 19:45`;
    fs.writeFileSync(cfg.file, JSON.stringify({ poll, shops: [removed] }));
    const again = await watch(cfg, "nesnezeno", { dry: false });
    assert.equal(
      again.some((line) => line.event === "fatal" || line.event === "notify-skipped"),
      false,
    );
    assert.deepEqual(readValues(file), { [`${REMOVED}|baseline`]: true, [`${REMOVED}|channels`]: [], [restocked]: 3 });
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("a changed distance, or a state file older than distances in keys, baselines its area silently", async () => {
  const cfg = config({ provider: "nesnezeno", shop: "50.0755,14.4378", targets: [] });
  const file = path.join(cfg.dir, "state.json");
  const legacy = "nesnezeno:50.0755,14.4378";
  // A stock of 1 would alert the fixture's 3 as a restock, were this still the area's baseline.
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...EMPTY_STATE,
      values: { [`${legacy}|baseline`]: true, [`${legacy}|channels`]: ["10095"], [`${legacy}|2026-12-10|278679-eu1|17:00 - 19:45`]: 1 },
    }),
  );
  try {
    const upgraded = await watch(cfg, "nesnezeno", { dry: false });
    assert.equal(
      upgraded.some((line) => line.event === "offer" || line.event === "fatal"),
      false,
    );
    assert.deepEqual(readValues(file), { [`${AREA}|baseline`]: true, [`${AREA}|channels`]: [], [OFFER]: 3 });

    const narrow = "nesnezeno:50.0755,14.4378/3km";
    fs.writeFileSync(
      cfg.file,
      JSON.stringify({
        poll: { seconds: 60, burst: null },
        shops: [{ provider: "nesnezeno", shop: "50.0755,14.4378", radius: 3, targets: [] }],
      }),
    );
    const narrowed = await watch(cfg, "nesnezeno", { dry: false });
    assert.equal(
      narrowed.some((line) => line.event === "offer" || line.event === "fatal"),
      false,
    );
    assert.deepEqual(readValues(file), {
      [`${narrow}|baseline`]: true,
      [`${narrow}|channels`]: [],
      [`${narrow}|2026-12-10|278679-eu1|17:00 - 19:45`]: 3,
    });
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("a writing run of a reservation-only config also clears leftover observations", async () => {
  const cfg = config({ provider: "tablecheck", shop: "fixture", targets: [{ date: "2026-12-20" }] });
  const file = path.join(cfg.dir, "state.json");
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY_STATE, values: { [`${AREA}|baseline`]: true, [OFFER]: 2 } }));
  try {
    const lines = await watch(cfg, "mixed", { dry: false, book: false });
    assert.equal(
      lines.some((line) => line.event === "fatal" || line.event === "booking-result"),
      false,
    );
    assert.deepEqual(readValues(file), {});
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("a global Tokyo timezone neither ends a live Prague pickup window nor moves the poll clock", async () => {
  const cfg = config({ provider: "nesnezeno", shop: "50.0755,14.4378", targets: [] });
  fs.writeFileSync(
    cfg.file,
    JSON.stringify({
      timezone: "Asia/Tokyo",
      poll: { seconds: 60, burst: null },
      shops: [{ provider: "nesnezeno", shop: "50.0755,14.4378", targets: [] }],
    }),
  );
  writeState(cfg.dir, { seen: [], values: { [`${AREA}|baseline`]: true } });
  try {
    // 19:00 in Prague on the pickup day: the window is still open there, though Tokyo is past it.
    const lines = await watch(cfg, "nesnezeno", {
      row: { ...product, pickup_intervals: "23:00 - 23:30" },
      now: Date.parse("2026-12-10T18:00:00Z"),
    });
    assert.equal(lines.find((line) => line.event === "start").timezone, "Asia/Tokyo");
    const offers = lines.filter((line) => line.event === "offer");
    assert.equal(offers.length, 1);
    assert.equal(offers[0].window, "23:00 - 23:30");
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("mixed offers precede duplicate party slots without crashing or cross-kind dedupe", async () => {
  const cfg = config([
    { provider: "nesnezeno", shop: "50.0755,14.4378", targets: [] },
    { provider: "tablecheck", shop: "fixture", partySize: [1, 2], targets: [{ date: "2026-12-20" }] },
  ]);
  writeState(cfg.dir, {
    seen: [],
    values: { [`${AREA}|baseline`]: true, [OFFER]: 1 },
  });
  try {
    const lines = await watch(cfg, "mixed");
    assert.equal(lines.find((line) => line.event === "check").open, 2);
    assert.equal(lines.filter((line) => line.event === "offer").length, 1);
    const slots = lines.filter((line) => line.event === "slot");
    assert.equal(slots.length, 1);
    assert.deepEqual(slots[0].party, [1, 2]);
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});
