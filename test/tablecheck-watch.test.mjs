import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeState } from "./helpers/state.mjs";
import { preloadFile } from "./helpers/preload.mjs";
import { guardSuite, OFFLINE, readChild } from "./helpers/offline.mjs";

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
    globalThis.fetch = async (url, init = {}) => {
      url = String(url);
      // The fake webhook: each delivered embed title as a log line.
      if (url.startsWith('https://webhook.test/')) {
        for (const item of JSON.parse(init.body).embeds) console.log(JSON.stringify({ event: 'fake-post', title: item.title, description: item.description }));
        return new Response(null, { status: 204 });
      }
      const kind = ['/available/timetable', '/v2/shops/', '/v2/hub/', '/api/Restaurant/'].find((part) => url.includes(part));
      ${trace ? "console.log(JSON.stringify({ event: 'fake-request', kind, url, at: Date.now() }));" : ""}
      if (kind === '/available/timetable') {
        return json(url.includes('/shops/fixture-legacy/') ? { data: { slots: legacy } } : { status: 'disabled' });
      }
      if (kind === '/v2/shops/') return json(${metadataStatus} === 200 ? metadata : { error: 'metadata unavailable' }, ${metadataStatus});
      if (kind === '/v2/hub/') {
        const reply = hubReplies.length > 1 ? hubReplies.shift() : hubReplies[0];
        return json(reply.body, reply.status || 200, reply.retryAfter ? { 'retry-after': String(reply.retryAfter) } : {});
      }
      // Dish Cult: a dinner service with no free table, or a "-down" shop that always fails.
      if (kind === '/api/Restaurant/') {
        if (url.includes('-down/')) return json({}, 500);
        return json(url.includes('/Setup')
          ? { CurrencyCode: 'CZK', Services: [{ Name: 'Dinner', TimeFrom: '18:00:00', LastBookingTime: '23:00:00', TimeSlotInterval: 15 }] }
          : { TimeSlots: [] });
      }
      if (url.includes('/menu_items')) return json({ menu_items: [] });
      if (url.includes('/reserve')) return new Response('<html></html>', { status: 200 });
      throw new Error('unexpected live fetch: ' + url);
    };
  `;
  // OFFLINE refuses every socket to another host and leaves the transport's
  // fetch in place.
  return preloadFile(OFFLINE + "\n" + source);
}

// A transport that answers no fetch at all: the provider's availability is
// replaced in the registry, so the watcher reads it without a request. OFFLINE
// beneath it still refuses every socket to another host, and keeps every
// fetch, were one made, on a loopback hub or refuses it.
function patchLoader(patch) {
  return preloadFile(OFFLINE + "\n" + patch);
}

// The registry patch of the "ok answer without a slot list" test, kept apart
// from its test so the proof can start a child with it.
const NO_SLOTS = `
  import { PROVIDERS } from ${JSON.stringify(path.join(root, "src/providers.mjs"))};
  PROVIDERS.tablecheck = { ...PROVIDERS.tablecheck, availability: async () => ({ status: "ok" }) };
`;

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

// How a child of this suite is started: the frozen clock and the transport
// through --import, and the transport alone through BUN_OPTIONS, which is
// all a checkout child started by the watcher receives. With `script`, that
// runs in place of the one the test names; `checkout` starts it as the
// watcher starts a checkout, without the --import flags and in the directory
// the config is in (`dir`).
function startChild(script, configFile, loader, flags = ["--once", "--dry-run"], env = {}, { checkout = false, dir = root } = {}) {
  return spawn(
    process.execPath,
    [
      ...(checkout ? ["--no-env-file"] : ["--import", path.join(root, "test/helpers/clock.mjs"), "--import", loader]),
      script,
      ...(configFile ? ["--config", configFile] : []),
      ...flags,
    ],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        BUN_OPTIONS: `--preload=${loader}`,
        DISCORD_WEBHOOK_URL: "",
        SEATGOBLIN_TEST_NOW: String(START),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

// Read a child the proof starts as the offline proof reads one.

// A child as the tests run it, through the same launcher.
async function execute(script, configFile, loader, flags, env) {
  const child = startChild(script, configFile, loader, flags, env);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (code !== 0) throw Object.assign(new Error(`Command failed: exit ${code}`), { code, stdout, stderr });
  return { stdout, stderr };
}

const parseLines = (stdout) => stdout.trim().split("\n").map(JSON.parse);

// Before any child starts: each preload this suite gives a child holds
// through both ways one is started, or no test here runs. The transport
// replaces fetch and refuses what it does not know, so its fetch leg is that
// refusal; the registry patch replaces nothing, so OFFLINE's own fetch
// wrapper answers from the hub. The socket leg is OFFLINE's own either way:
// without OFFLINE beneath a preload, it fails here. Every child here starts
// in the checkout, except a checkout child, which starts beside its config.
{
  // The checkout runs beside the config it is given, as the watcher starts it.
  const cfg = config([]);
  const mock = /^unexpected live fetch: http:\/\/probe\.invalid:/;
  const loaders = [
    ["the transport", mockLoader(), mock],
    ["the registry patch", patchLoader(NO_SLOTS)],
  ];
  try {
    await guardSuite(
      loaders.flatMap(([name, loader, fetched]) => [
        [`${name}, through --import`, (file, env) => readChild(startChild(file, null, loader, [], env)), { fetched, cwd: root }],
        [
          `${name}, through the checkout's BUN_OPTIONS`,
          (file, env) => readChild(startChild(file, null, loader, [], env, { checkout: true, dir: cfg.dir })),
          { fetched, cwd: cfg.dir },
        ],
      ]),
    );
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
}

test("watch dry-run preserves off-grid positives and reports partial coverage and checkout once per shop", async () => {
  const body = structuredClone(calendar);
  for (const [date, at] of [
    ["2027-01-10", "2027-01-10T09:15:00.000Z"],
    ["2027-01-11", "2027-01-11T09:15:00.000Z"],
  ]) {
    body.availability_calendar.data[date] = { [at]: { is_available: true } };
    body.availability_calendar.alternate_timeslots[date] = [at];
  }
  const cfg = config([hubShop([window("2027-01-10"), window("2027-01-11")], true)]);
  try {
    const { stdout } = await execute("src/watch.mjs", cfg.file, mockLoader({ hubReplies: [{ body }] }));
    const lines = parseLines(stdout);
    const check = lines.find((line) => line.event === "check");
    assert.equal(check.failed, 0);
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
      await execute("src/watch.mjs", cfg.file, mockLoader({ hubReplies: [{ body: calendar }] }), ["--once"], {
        SEATGOBLIN_TEST_NOW: String(START + offset),
      });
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
    const { stdout } = await execute("src/watch.mjs", cfg.file, mockLoader({ hubReplies: [{ body: available() }] }), ["--once"], {
      FAKE_BOOK_LOG: checkoutLog,
    });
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
// With `post`, alerts go to the fake webhook instead of a dry run.
async function poll(shops, hubReplies, seconds, legacy = null, { post = false } = {}) {
  const cfg = config(shops, {
    poll: { seconds: 15, jitter: 0, burst: null },
    stopAt: new Date(START + seconds * 1000).toISOString(),
  });
  try {
    const { stdout } = await execute(
      "src/watch.mjs",
      cfg.file,
      mockLoader({ legacy, trace: true, hubReplies }),
      post ? ["--no-test"] : ["--dry-run"],
      post ? { DISCORD_WEBHOOK_URL: "https://webhook.test/hook" } : {},
    );
    const lines = parseLines(stdout);
    const requests = lines.filter((line) => line.event === "fake-request" && line.kind !== "/api/Restaurant/");
    // Every request of a cycle precedes that cycle's results, so a line belongs
    // to the latest traced request.
    const cycleOf = (index) => requests.filter((line) => lines.indexOf(line) <= index).at(-1)?.at;
    const slots = lines.flatMap((line, index) => (line.event === "slot" ? [{ ...line, cycle: cycleOf(index) }] : []));
    const hubs = requests.filter((line) => line.kind === "/v2/hub/").map((line) => (line.at - START) / 1000);
    const cult = lines
      .filter((line) => line.event === "fake-request" && line.kind === "/api/Restaurant/")
      .map((line) => (line.at - START) / 1000);
    return { lines, hubs, slots, cult };
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
}

test("a hub 429 defers the provider's shops until Retry-After and keeps this cycle's alerts", { timeout: 30_000 }, async () => {
  const legacy = { "2027-01-10": { [Date.parse(stamp) / 1000]: { available: true, seconds: 65_700 } } };
  const { lines, hubs, slots } = await poll([hubShop([window("2027-01-10")]), legacyShop], [limited, { body: available() }], 50, legacy);

  // The 15 s cycle makes no TableCheck request at all: the limit is the provider's.
  assert.deepEqual(hubs, [0, 30, 45]);
  const requestedAt = [...new Set(lines.filter((line) => line.event === "fake-request").map((line) => (line.at - START) / 1000))];
  assert.deepEqual(requestedAt, [0, 30, 45]);
  const shopsAt = (second) =>
    slots
      .filter((slot) => slot.cycle === START + second * 1000)
      .map((slot) => slot.shop)
      .sort();
  assert.deepEqual(shopsAt(0), ["fixture-legacy"]);
  assert.deepEqual(shopsAt(30), ["fixture-hub", "fixture-legacy"]);
  const deferred = lines.filter((line) => line.event === "provider-deferred");
  assert.deepEqual(
    deferred.map((line) => [line.provider, line.retryAfterMs]),
    [["tablecheck", 20_000]],
  );
  assert.equal(lines.filter((line) => line.event === "check-failed").length, 0);
});

test("a hub failure without a Retry-After hint beside a successful shop keeps the poll interval", { timeout: 30_000 }, async () => {
  const legacy = { "2027-01-10": { [Date.parse(stamp) / 1000]: { available: true, seconds: 65_700 } } };
  const { lines, hubs, slots } = await poll([hubShop([window("2027-01-10")]), legacyShop], [{ status: 500 }], 50, legacy);

  assert.deepEqual(hubs, [0, 15, 30, 45]);
  assert.deepEqual([...new Set(slots.map((slot) => slot.shop))], ["fixture-legacy"]);
  assert.equal(lines.filter((line) => line.event === "provider-deferred" || line.event === "check-failed").length, 0);
});

test(
  "a shop failing beside a healthy one is posted once at three failed checks and again when it recovers",
  { timeout: 30_000 },
  async () => {
    const legacy = { "2027-01-10": { [Date.parse(stamp) / 1000]: { available: true, seconds: 65_700 } } };
    const failing = Array.from({ length: 4 }, () => ({ status: 500 }));
    const { lines, hubs } = await poll([hubShop([window("2027-01-10")]), legacyShop], [...failing, { body: available() }], 65, legacy, {
      post: true,
    });

    assert.deepEqual(hubs, [0, 15, 30, 45, 60]);
    const posts = lines.filter((line) => line.event === "fake-post" && line.title.startsWith("Shop checks"));
    assert.deepEqual(
      posts.map((line) => line.title),
      ["Shop checks failing", "Shop checks recovered"],
    );
    assert.match(
      posts[0].description,
      /^\*\*fixture-hub\*\* \(TableCheck\): .*500.*\nFailed 3 checks in a row; the other shops keep polling\.$/s,
    );
    assert.equal(posts[1].description, "**fixture-hub** (TableCheck) answers again.");
    assert.equal(lines.filter((line) => line.event === "check-failed").length, 0);
  },
);

test("a deferred provider never turns another provider's failures into a failed cycle", { timeout: 30_000 }, async () => {
  const cultShop = { provider: "dishcult", shop: "fixture-cult-down", partySize: 2, targets: [{ date: "2027-01-10" }] };
  const legacy = { "2027-01-10": { [Date.parse(stamp) / 1000]: { available: true, seconds: 65_700 } } };
  // The hub is rate limited at once while the legacy shop answers, and Dish Cult
  // always fails: while TableCheck sits out, Dish Cult's failures are its own,
  // not a reason to back off the loop.
  const { lines, hubs, cult } = await poll(
    [hubShop([window("2027-01-10")]), legacyShop, cultShop],
    [{ ...limited, retryAfter: 40 }, { body: available() }],
    50,
    legacy,
  );

  assert.deepEqual(hubs, [0, 45]);
  assert.deepEqual(cult, [0, 15, 30, 45]);
  assert.equal(lines.filter((line) => line.event === "check-failed").length, 0);
  assert.deepEqual(
    lines.filter((line) => line.event === "shop-failing").map((line) => line.shop),
    ["fixture-cult-down"],
  );
});

test("a wholly failed cycle posts Check failed and never counts toward a shop report", { timeout: 30_000 }, async () => {
  // A lone shop: every failed check is a whole failed cycle, which is "Check failed", not a shop report.
  // Four failed cycles, then an answer: no "recovered" for a failure never reported.
  const failing = Array.from({ length: 4 }, () => ({ status: 500 }));
  const { lines, hubs } = await poll([hubShop([window("2027-01-10")])], [...failing, { body: available() }], 905, null, { post: true });
  assert.deepEqual(hubs, [0, 60, 180, 420, 900]);
  const titles = lines.filter((line) => line.event === "fake-post").map((line) => line.title);
  assert.equal(titles.filter((title) => title === "Check failed").length, 4);
  assert.equal(titles.filter((title) => title.startsWith("Shop checks")).length, 0);
});

test("a long Retry-After defers the provider up to the backoff ceiling", { timeout: 30_000 }, async () => {
  const legacy = { "2027-01-10": { [Date.parse(stamp) / 1000]: { available: true, seconds: 65_700 } } };
  const { hubs } = await poll(
    [hubShop([window("2027-01-10")]), legacyShop],
    [{ ...limited, retryAfter: 3600 }, { body: available() }],
    915,
    legacy,
  );

  assert.deepEqual(hubs, [0, 900]);
});

test("a total failure keeps the exponential backoff floor above a shorter Retry-After", { timeout: 30_000 }, async () => {
  const { lines, hubs, slots } = await poll([hubShop([window("2027-01-10")])], [limited], 400);

  assert.deepEqual(hubs, [0, 60, 180]);
  assert.deepEqual(slots, []);
  assert.deepEqual(
    lines.filter((line) => line.event === "check-failed").map((line) => line.backoffMs),
    [60_000, 120_000, 240_000],
  );
});

test("an ok answer without a slot list fails the check instead of proving every seat gone", async () => {
  const loader = patchLoader(NO_SLOTS);
  const cfg = config([legacyShop]);
  try {
    await assert.rejects(execute("src/watch.mjs", cfg.file, loader), (err) => err.code === 1 && /"event":"fatal"/.test(err.stdout));
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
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
    assert.deepEqual(
      report.hub.slots.map((slot) => slot.seconds),
      [54_900, 55_800, 56_700],
    );
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test("discover says a timetable it cannot read is unreadable, never zero slots", async () => {
  const legacy = { "2027-01-10": { [Date.parse("2027-01-10T09:15:00Z") / 1000]: { available: "yes", seconds: 65_700 } } };
  const cfg = config([legacyShop]);
  try {
    const { stdout } = await execute("tools/discover.mjs", cfg.file, mockLoader({ legacy }), []);
    assert.match(stdout, /slots: unreadable \(unexpected timetable payload\)/);
    const report = JSON.parse(fs.readFileSync(path.join(cfg.dir, "data/discover-fixture-legacy-2027-01-10.json"), "utf8"));
    assert.equal(report.timetable.error, "unexpected timetable payload");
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
