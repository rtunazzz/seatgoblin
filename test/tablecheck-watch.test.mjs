import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { writeState } from "./helpers/state.mjs";
import { preloadFile } from "./helpers/preload.mjs";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const metadata = {
  shops: [{ _id: "6841078bf5708312021a19fa", slug: "fixture-hub", booking_page_mode: "v2", time_zone: "Asia/Tokyo" }],
};
const calendar = {
  availability_calendar: { type: "success", time_zone: "Asia/Tokyo", closed_dates: [], data: {}, alternate_timeslots: {} },
};
const stamp = "2027-01-10T09:15:00.000Z";
// The frozen clock starts at 09:00 in Asia/Tokyo, inside the default poll
// window and before every fixture slot.
const START = Date.parse("2027-01-10T00:00:00.000Z");

// The fake and the frozen clock (test/helpers/clock.mjs) share the watcher's
// realm through --import.
function mockLoader({ metadataStatus = 200, hubReplies = [{ body: calendar }], legacy = null, trace = false } = {}) {
  const source = `
    import fs from "node:fs";
    if (process.argv[1]?.endsWith('/book.mjs')) {
      if (process.env.FAKE_BOOK_LOG) fs.appendFileSync(process.env.FAKE_BOOK_LOG, 'checkout\\n');
      process.exit(1);
    }
    const metadata = ${JSON.stringify(metadata)};
    const hubReplies = ${JSON.stringify(hubReplies)};
    const legacy = ${JSON.stringify(legacy)};
    const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
    globalThis.fetch = async (url) => {
      url = String(url);
      if (url.startsWith('http://webhook/')) return new Response(null, { status: 204 });
      const kind = ['/available/timetable', '/v2/shops/', '/v2/hub/'].find((part) => url.includes(part));
      ${trace ? "console.log(JSON.stringify({ event: 'fake-request', kind, shop: url.split('/shops/')[1]?.split('/')[0], at: Date.now() }));" : ""}
      if (kind === '/available/timetable') {
        return json(url.includes('/shops/fixture-legacy/') ? { data: { slots: legacy } } : { status: 'disabled' });
      }
      if (kind === '/v2/shops/') return json(${metadataStatus} === 200 ? metadata : { error: 'metadata unavailable' }, ${metadataStatus});
      if (kind === '/v2/hub/') {
        const reply = hubReplies.length > 1 ? hubReplies.shift() : hubReplies[0];
        return json(reply.body, reply.status || 200, reply.retryAfter ? { 'retry-after': String(reply.retryAfter) } : {});
      }
      if (url.includes('/menu_items')) return json({ menu_items: [] });
      if (url.includes('/reserve')) return new Response('<html></html>', { status: 200 });
      throw new Error('unexpected live fetch: ' + url);
    };
  `;
  return preloadFile(source);
}

function config(shops, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-hub-tool-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ ...extra, shops }));
  return { dir, file };
}

const hubShop = (targets, booking = false) => ({
  shop: "fixture-hub",
  partySize: 2,
  targets,
  booking: { enabled: booking, pay: false },
});
const window = (date) => ({ date, after: "18:10", before: "18:20" });

async function execute(script, configFile, loader, flags = ["--once", "--dry-run"], env = {}) {
  return run(
    process.execPath,
    ["--import", path.join(root, "test/helpers/clock.mjs"), "--import", loader, script, "--config", configFile, ...flags],
    // BUN_OPTIONS carries the loader into a checkout child, so one is always the stub.
    { cwd: root, env: { PATH: process.env.PATH, BUN_OPTIONS: `--preload=${loader}`, DISCORD_WEBHOOK_URL: "", SEATGOBLIN_TEST_NOW: String(START), ...env } },
  );
}

const parseLines = (stdout) => stdout.trim().split("\n").map(JSON.parse);

test("watch dry-run preserves off-grid positives and reports partial coverage and checkout once per shop", async () => {
  const body = structuredClone(calendar);
  for (const [date, at] of [["2027-01-10", "2027-01-10T09:15:00.000Z"], ["2027-01-11", "2027-01-11T09:15:00.000Z"]]) {
    body.availability_calendar.data[date] = { [at]: { is_available: true } };
    body.availability_calendar.alternate_timeslots[date] = [at];
  }
  const cfg = config([hubShop([window("2027-01-10"), window("2027-01-11")], true)]);
  try {
    const { stdout } = await execute("src/watch.mjs", cfg.file, mockLoader({ hubReplies: [{ body }] }));
    const lines = parseLines(stdout);
    const check = lines.find((line) => line.event === "check");
    assert.equal(check.failed, 0);
    assert.equal(check.complete, 0);
    assert.equal(check.partial, 2);
    assert.equal(check.deferred, 0);
    assert.equal(check.open, 2);
    assert.equal(check.incomplete, 2);
    assert.equal(lines.filter((line) => line.event === "slot" && line.time === "18:15").length, 2);
    assert.equal(lines.filter((line) => line.event === "availability-diagnostic" && line.code === "coverage-partial").length, 1);
    assert.equal(lines.filter((line) => line.event === "availability-diagnostic" && line.code === "checkout-unsupported").length, 1);
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("a booking-enabled hub shop is reported monitor-only before any slot appears", async () => {
  const cfg = config([hubShop([window("2027-01-10")], true)]);
  try {
    const { stdout } = await execute("src/watch.mjs", cfg.file, mockLoader());
    const lines = parseLines(stdout);
    assert.equal(lines.find((line) => line.event === "check").open, 0);
    assert.equal(lines.filter((line) => line.event === "availability-diagnostic" && line.code === "checkout-unsupported").length, 1);
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("epoch-qualified hub state suppresses a duplicate", async () => {
  const cfg = config([hubShop([window("2027-01-10")])]);
  try {
    const epoch = Date.parse(stamp) / 1000;
    const key = `tablecheck:fixture-hub|2027-01-10|65700|2|${epoch}`;
    writeState(cfg.dir, { seen: [key] });
    const { stdout } = await execute("src/watch.mjs", cfg.file, mockLoader({ hubReplies: [{ body: available() }] }));
    const lines = parseLines(stdout);
    assert.equal(lines.find((line) => line.event === "check").open, 0);
    assert.equal(lines.filter((line) => line.event === "slot").length, 0);
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("partial hub coverage never turns an empty answer into a disappearance", async () => {
  const cfg = config([hubShop([window("2027-01-10")])]);
  try {
    const key = `tablecheck:fixture-hub|2027-01-10|65700|2|${Date.parse(stamp) / 1000}`;
    writeState(cfg.dir, { seen: [key] });
    const observation = () => JSON.parse(fs.readFileSync(path.join(cfg.dir, "state.json"), "utf8")).observations[0];
    await execute("src/watch.mjs", cfg.file, mockLoader({ hubReplies: [{ body: available() }] }), ["--once"]);
    assert.equal(observation().status, "available");
    for (const offset of [1000, 61_000]) {
      await execute("src/watch.mjs", cfg.file, mockLoader({ hubReplies: [{ body: calendar }] }), ["--once"], { SEATGOBLIN_TEST_NOW: String(START + offset) });
      assert.equal(observation().status, "available");
    }
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("a booking-enabled hub-only watcher never spawns checkout", async () => {
  const cfg = config([hubShop([window("2027-01-10")], true)]);
  const checkoutLog = path.join(cfg.dir, "checkouts");
  try {
    const { stdout } = await execute(
      "src/watch.mjs",
      cfg.file,
      mockLoader({ hubReplies: [{ body: available() }] }),
      ["--once"],
      { FAKE_BOOK_LOG: checkoutLog },
    );
    const lines = parseLines(stdout);
    assert.equal(lines.filter((line) => line.event === "booking-attempt").length, 0);
    assert.equal(lines.filter((line) => line.event === "notify-skipped").length, 1);
    assert.equal(fs.existsSync(checkoutLog), false, "bookingSupported === false blocks the checkout child");
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

const available = () => {
  const body = structuredClone(calendar);
  body.availability_calendar.data["2027-01-10"] = { [stamp]: { is_available: true } };
  return body;
};
const legacyShop = {
  shop: "fixture-legacy",
  partySize: 2,
  targets: [window("2027-01-10")],
};
const limited = { status: 429, body: { error: "limited" }, retryAfter: 20 };

// Runs the real polling watcher under the fixed clock for `seconds` and returns
// the traced request times and each slot alert stamped with its cycle's time.
async function poll(shops, hubReplies, seconds, legacy = null) {
  const cfg = config(shops, {
    poll: { seconds: 15, jitter: 0, burst: null },
    stopAt: new Date(START + seconds * 1000).toISOString(),
  });
  try {
    const { stdout } = await execute("src/watch.mjs", cfg.file, mockLoader({ legacy, trace: true, hubReplies }), ["--dry-run"]);
    const lines = parseLines(stdout);
    const requests = lines.filter((line) => line.event === "fake-request");
    // Every request of a cycle precedes that cycle's results, so a line belongs
    // to the latest traced request.
    const cycleOf = (index) => requests.filter((line) => lines.indexOf(line) <= index).at(-1)?.at;
    const slots = lines.flatMap((line, index) => (line.event === "slot" ? [{ ...line, cycle: cycleOf(index) }] : []));
    const hubs = requests.filter((line) => line.kind === "/v2/hub/").map((line) => (line.at - START) / 1000);
    return { lines, requests, hubs, slots };
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
}

test("a real failure-to-partial transition clears stale retry in degraded status", { timeout: 30_000 }, async () => {
  const cfg = config([hubShop([window("2027-01-10")])], {
    poll: { seconds: 15, jitter: 0, burst: null },
    stopAt: new Date(START + 80_000).toISOString(),
  });
  try {
    const { stdout } = await execute(
      "src/watch.mjs",
      cfg.file,
      mockLoader({ hubReplies: [{ status: 500 }, { body: calendar }] }),
      ["--no-test"],
      { DISCORD_WEBHOOK_URL: "http://webhook/" },
    );
    assert.equal(parseLines(stdout).filter((line) => line.event === "stop")[0].reason, "deadline");
    const status = JSON.parse(fs.readFileSync(path.join(cfg.dir, "status.json"), "utf8"));
    assert.equal(status.summary.partial, 1);
    assert.equal(status.shops[0].health, "degraded");
    assert.equal(status.shops[0].consecutiveUnsuccessfulRounds, 3);
    assert.equal(status.shops[0].retryAt, null);
    assert.equal(status.providers[0].retryAt, null);
    assert.equal(status.nextCheckAt, null);
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("a hub 429 backs off only its provider for at least 60 s and keeps every sibling cycle's alerts", { timeout: 30_000 }, async () => {
  const legacy = { "2027-01-10": { [Date.parse(stamp) / 1000]: { available: true, seconds: 65_700 } } };
  const { lines, requests, hubs, slots } = await poll([hubShop([window("2027-01-10")]), legacyShop], [limited, { body: available() }], 80, legacy);

  assert.deepEqual(hubs, [0, 60, 75]);
  const legacyChecks = requests.filter((line) => line.kind === "/available/timetable" && line.shop === "fixture-legacy").map((line) => (line.at - START) / 1000);
  assert.deepEqual(legacyChecks, [0, 60, 75]);
  const shopsAt = (second) => slots.filter((slot) => slot.cycle === START + second * 1000).map((slot) => slot.shop).sort();
  assert.deepEqual(shopsAt(0), ["fixture-legacy"]);
  assert.deepEqual(shopsAt(60), ["fixture-hub", "fixture-legacy"]);
  const warns = lines.filter((line) => line.event === "availability-failed");
  assert.equal(warns.length, 1);
  assert.equal(warns[0].retryAfterMs, 20_000);
  assert.equal(lines.filter((line) => line.event === "check-failed").length, 0);
});

test("a hub failure backs off only that shop while a healthy shop keeps the poll interval", { timeout: 30_000 }, async () => {
  const legacy = { "2027-01-10": { [Date.parse(stamp) / 1000]: { available: true, seconds: 65_700 } } };
  const { lines, hubs, slots } = await poll([hubShop([window("2027-01-10")]), legacyShop], [{ status: 500 }], 80, legacy);

  assert.deepEqual(hubs, [0, 60]);
  assert.ok(slots.filter((slot) => slot.shop === "fixture-legacy").length >= 5);
  assert.equal(lines.filter((line) => line.event === "check-partial-failed" || line.event === "check-failed").length, 0);
});

test("a long Retry-After remains a hard minimum beyond the exponential ceiling", { timeout: 30_000 }, async () => {
  const legacy = { "2027-01-10": { [Date.parse(stamp) / 1000]: { available: true, seconds: 65_700 } } };
  const { hubs } = await poll([hubShop([window("2027-01-10")]), legacyShop], [{ ...limited, retryAfter: 3600 }, { body: available() }], 3610, legacy);

  assert.deepEqual(hubs, [0, 3600]);
});

test("a total failure keeps the exponential backoff floor above a shorter Retry-After", { timeout: 30_000 }, async () => {
  const { lines, hubs, slots } = await poll([hubShop([window("2027-01-10")])], [limited], 400);

  assert.deepEqual(hubs, [0, 60, 180]);
  assert.deepEqual(slots, []);
  assert.deepEqual(
    lines.filter((line) => line.event === "availability-failed").map((line) => line.failed),
    [1, 1, 1],
  );
});

test("discover saves partial off-grid results from the real command surface", async () => {
  const body = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/tablecheck-v2-capture-alternates.json"), "utf8"));
  const cfg = config([hubShop([{ date: "2026-12-12", after: "15:15", before: "15:50" }])]);
  try {
    const { stdout } = await execute("tools/discover.mjs", cfg.file, mockLoader({ hubReplies: [{ body }] }), []);
    assert.match(stdout, /coverage partial/);
    const report = JSON.parse(fs.readFileSync(path.join(cfg.dir, "data/discover-fixture-hub-2026-12-12.json"), "utf8"));
    assert.equal(report.hub.status, "ok");
    assert.equal(report.hub.coverage, "partial");
    assert.deepEqual(report.hub.slots.map((slot) => slot.seconds), [54_900, 55_800, 56_700]);
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("discover saves safe metadata, HTTP, and normalization errors with anonymous evidence", async () => {
  const malformed = structuredClone(calendar);
  malformed.availability_calendar.data["2027-01-10"] = null;
  for (const scenario of [
    { name: "metadata", options: { metadataStatus: 500 }, status: 500, match: /shop metadata HTTP 500/ },
    {
      name: "rate-limit",
      options: { hubReplies: [{ status: 429, body: { error: "limited" }, retryAfter: 17 }] },
      status: 429,
      match: /rate limited/,
    },
    { name: "normalization", options: { hubReplies: [{ body: malformed }] }, status: 200, match: /malformed v2 hub slots/ },
  ]) {
    const cfg = config([hubShop([{ date: "2027-01-10", after: "18:00", before: "19:00" }])]);
    try {
      const { stdout } = await execute("tools/discover.mjs", cfg.file, mockLoader(scenario.options), []);
      assert.match(stdout, scenario.match);
      assert.match(stdout, /saved/);
      const report = JSON.parse(fs.readFileSync(path.join(cfg.dir, "data/discover-fixture-hub-2027-01-10.json"), "utf8"));
      assert.equal(report.hub.status, "error", scenario.name);
      assert.match(report.hub.error.message, scenario.match);
      assert.equal(report.hub.evidence.response.status, scenario.status);
      assert.equal(report.hub.evidence.response.headers, undefined);
      if (scenario.name === "rate-limit") {
        assert.equal(report.hub.error.retryAfterMs, 17_000);
        assert.equal(report.hub.evidence.request.body.num_people, 2);
      }
    } finally {
      fs.rmSync(cfg.dir, { recursive: true, force: true });
    }
  }
});
