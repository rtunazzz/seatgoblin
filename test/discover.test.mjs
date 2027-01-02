import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guardSuite, readChild, withOffline } from "./helpers/offline.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "tools/cli.mjs");
const offline = path.join(root, "test/helpers/setup-offline.mjs");
const fixtures = path.join(root, "test/helpers/discover-fetch.mjs");
const URL = "https://www.tablecheck.com/ja/shops/Ginza-X/reserve";
const DATE = "2027-01-15";

// Each transport, with OFFLINE after it, as the one --import a child is given.
const TRANSPORTS = new Map([
  [offline, withOffline(offline)],
  [fixtures, withOffline(fixtures)],
]);

// How the CLI is started: from `cwd`, on a clean env (nothing of the
// operator's shell, such as a BUN_OPTIONS, reaches it) plus what a test names.
// With `script`, that runs in place of the CLI and without a command.
function startCli(args, { cwd = root, preload = offline, env = {}, script = cli } = {}) {
  return spawn(
    process.execPath,
    ["--no-env-file", "--import", TRANSPORTS.get(preload), script, ...(script === cli ? ["discover", ...args] : [])],
    {
      cwd,
      env: { PATH: process.env.PATH, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

function launch(args, { cwd = root, preload = offline, env = {} } = {}) {
  const child = startCli(args, { cwd, preload, env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// Before any command starts: the preload holds through both transports a
// child is given, in the directories its commands start in, or no test here
// runs. Most commands here start in a scratch working directory, and one
// starts in the checkout. setup-offline refuses by throwing what a refused
// connection looks like; the fixtures refuse by answering an error status.
// Either is proof the transport ran: without it, the probe's fetch fails in
// the resolver. The socket leg is OFFLINE's own refusal.
{
  const cwd = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-discover-proof-"));
  const transport = (preload, fetched, dir) => [
    `${path.basename(preload)}'s --import, from ${dir === root ? "the checkout" : "a working directory"}`,
    (file, env) => readChild(startCli([], { preload, env, script: file, cwd: dir })),
    { fetched, cwd: dir },
  ];
  try {
    await guardSuite([
      transport(offline, /^private setup network detail$/, cwd),
      transport(fixtures, /^unexpected discovery request: \/offline-probe$/, cwd),
      transport(fixtures, /^unexpected discovery request: \/offline-probe$/, root),
    ]);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-discover-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fetchLog(t) {
  const file = path.join(scratch(t), "fetch.json");
  return {
    file,
    fixtureEnv: { SEATGOBLIN_TEST_DISCOVER_LOG: file },
    offlineEnv: { SEATGOBLIN_TEST_SETUP_FETCH_LOG: file },
    calls: () => JSON.parse(fs.readFileSync(file, "utf8")),
  };
}

function jsonResult(result, operation = "discover") {
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^\{.*\}\n$/s);
  assert.equal(result.stdout.indexOf("\n"), result.stdout.length - 1);
  const body = JSON.parse(result.stdout);
  assert.equal(body.version, 1);
  assert.equal(body.operation, operation);
  return body;
}

function success(result) {
  assert.equal(result.code, 0, result.stdout);
  const body = jsonResult(result);
  assert.equal(body.ok, true);
  assert.deepEqual(Object.keys(body).sort(), ["data", "ok", "operation", "version"]);
  return body.data;
}

function error(result, code, errorCode, message) {
  assert.equal(result.code, code, result.stdout);
  const body = jsonResult(result);
  assert.equal(body.ok, false);
  assert.deepEqual(Object.keys(body).sort(), ["error", "ok", "operation", "version"]);
  assert.equal(body.error.code, errorCode);
  if (message) assert.match(body.error.message, message);
}

const urlArgs = ["--url", URL, "--date", DATE, "--party", "2"];

test("URL discovery needs no config and preserves identity, locale, slots, courses and questions", async (t) => {
  const cwd = scratch(t);
  const log = fetchLog(t);
  const data = success(await launch([...urlArgs, "--json"], { cwd, preload: fixtures, env: log.fixtureEnv }));
  assert.equal(data.shop, "ginza-x");
  assert.equal(data.locale, "ja");
  assert.equal(data.date, DATE);
  assert.equal(data.partySize, 2);
  assert.equal(data.saved, undefined);
  assert.equal(data.reserve.commonForm, true);
  assert.deepEqual(
    data.reserve.menuItems.map((item) => item.id),
    ["course-lunch", "course-dinner"],
  );
  assert.deepEqual(
    data.reserve.questions.map((question) => [question.qid, question.required, question.kind]),
    [
      ["question-terms", true, "checkbox"],
      ["question-note", false, "textarea"],
    ],
  );
  assert.deepEqual(
    data.slots.map((slot) => [slot.epoch, slot.seconds, slot.meal]),
    [
      [1799978400, 39600, "lunch"],
      [1800005400, 66600, "dinner"],
    ],
  );
  assert.deepEqual(
    data.courses.map((course) => course.id),
    ["course-lunch", "course-dinner"],
  );
  assert.equal(data.timetable.queriedDate, DATE);
  assert.equal(data.menuItems.status, 200);
  assert.deepEqual(fs.readdirSync(cwd), [], "URL discovery wrote without --save");

  const calls = log.calls();
  assert.deepEqual(
    calls.map((call) => call.path),
    ["/ja/shops/ginza-x/reserve", "/ja/shops/ginza-x/available/timetable", "/ja/shops/ginza-x/menu_items"],
  );
  assert.ok(calls.every((call) => call.method === "GET"));
  assert.deepEqual(calls[1].query, [
    ["reservation[start_date]", DATE],
    ["reservation[num_people_adult]", "2"],
  ]);
  assert.deepEqual(calls[2].query.slice(0, 2), [
    ["num_people", "2"],
    ["date", DATE],
  ]);

  const human = await launch(urlArgs, { cwd, preload: fixtures, env: log.fixtureEnv });
  assert.equal(human.code, 0, human.stderr);
  assert.equal(human.stderr, "");
  assert.match(human.stdout, /shop      ginza-x \(ja\)/);
  assert.match(human.stdout, /18:30  epoch 1800005400/);
  assert.match(human.stdout, /course-dinner  steps 2/);
  assert.match(human.stdout, /questions 2 \(1 required\)/);
  assert.doesNotMatch(human.stdout, /saved/);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test("URL v2 discovery uses the venue timezone instead of the validator's fallback", async (t) => {
  const cwd = scratch(t);
  const log = fetchLog(t);
  const url = "https://www.tablecheck.com/en/shops/paris-shop/reserve";
  const args = ["--url", url, "--date", DATE, "--party", "2", "--json"];
  const data = success(await launch(args, { cwd, preload: fixtures, env: log.fixtureEnv }));
  assert.equal(data.hub.status, "ok");
  assert.equal(data.hub.timeZone, "Europe/Paris");
  assert.deepEqual(
    data.hub.slots.map((slot) => [slot.epoch, slot.seconds]),
    [[Date.parse("2027-01-15T18:00:00.000Z") / 1000, 19 * 3600]],
  );
  assert.deepEqual(data.hub.diagnostics, []);
  const posts = log.calls().filter((call) => call.method === "POST");
  assert.ok(posts.length > 0);
  assert.ok(posts.every((call) => call.path === "/v2/hub/availability_calendar_v2"));

  const explicitLog = fetchLog(t);
  const explicit = success(await launch([...args, "--timezone", "Europe/Paris"], { cwd, preload: fixtures, env: explicitLog.fixtureEnv }));
  assert.equal(explicit.hub.status, "ok");
  assert.ok(explicitLog.calls().some((call) => call.method === "POST"));
  const mismatchLog = fetchLog(t);
  const mismatch = success(await launch([...args, "--timezone", "Asia/Tokyo"], { cwd, preload: fixtures, env: mismatchLog.fixtureEnv }));
  assert.equal(mismatch.hub.status, "unsupported");
  assert.equal(mismatchLog.calls().filter((call) => call.method === "POST").length, 0);
});

test("URL mode requires date and party instead of loading a config", async (t) => {
  const cwd = scratch(t);
  const log = fetchLog(t);
  for (const args of [
    ["--url", URL],
    ["--url", URL, "--date", DATE],
    ["--url", URL, "--party", "2"],
  ]) {
    error(await launch([...args, "--json"], { cwd, env: log.offlineEnv }), 2, "INVALID_ARGUMENT", /--(date|party) is required with --url/);
  }
  assert.deepEqual(log.calls(), []);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test("malformed, unknown and other-provider URLs fail before any request", async (t) => {
  const cwd = scratch(t);
  const log = fetchLog(t);
  for (const url of [
    "not a url",
    "ftp://www.tablecheck.com/en/shops/ginza-x/reserve",
    "https://user:secret@www.tablecheck.com/en/shops/ginza-x/reserve",
    "https://example.com/shops/ginza-x",
    "https://resy.com/cities/tokyo-japan/venues/ginza-x",
    "https://www.tablecheck.com/en/not-shops/ginza-x/reserve",
  ]) {
    const result = await launch(["--url", url, "--date", DATE, "--party", "2", "--json"], { cwd, env: log.offlineEnv });
    error(result, 2, "INVALID_ARGUMENT");
    assert.doesNotMatch(result.stdout, /user:secret/);
  }
  assert.deepEqual(log.calls(), []);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test("selector conflicts and invalid flags are explicit and offline", async (t) => {
  const cwd = scratch(t);
  const log = fetchLog(t);
  for (const [args, message] of [
    [["--url", URL, "--shop", "ginza-x", "--date", DATE, "--party", "2"], /--url cannot be combined with --shop/],
    [["--url", URL, "--provider", "resy", "--date", DATE, "--party", "2"], /--provider conflicts with --url/],
    [["--url", URL, "--config", "elsewhere.json", "--date", DATE, "--party", "2"], /--url cannot be combined with --config/],
    [["--provider", "resy"], /--provider must be tablecheck/],
    [["--url", URL, "--date", "2027-02-30", "--party", "2"], /--date must be a real date/],
    [["--url", URL, "--date", DATE, "--party", "1.5"], /--party must be a positive integer/],
    [["--url", URL, "--date", DATE, "--party", "2", "--timezone", "Mars/Olympus"], /unknown timezone/],
    [["--url", URL, "--date", DATE, "--party", "2", "--timezone="], /--timezone must not be blank/],
    [["--timezone", "Asia/Tokyo"], /--timezone is only used with --url/],
  ]) {
    error(await launch([...args, "--json"], { cwd, env: log.offlineEnv }), 2, "INVALID_ARGUMENT", message);
  }
  assert.deepEqual(log.calls(), []);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test("configured discovery inherits its target and party and keeps its legacy save", async (t) => {
  const dir = scratch(t);
  const file = path.join(dir, "config.json");
  const raw = { shops: [{ shop: "configured-shop", partySize: 3, targets: [{ date: DATE }] }] };
  fs.writeFileSync(file, JSON.stringify(raw));
  const log = fetchLog(t);
  const data = success(
    await launch(["--config", file, "--shop", "configured-shop", "--provider", "tablecheck", "--json"], {
      cwd: root,
      preload: fixtures,
      env: log.fixtureEnv,
    }),
  );
  assert.equal(data.shop, "configured-shop");
  assert.equal(data.date, DATE);
  assert.equal(data.partySize, 3);
  const saved = path.join(dir, "data", `discover-configured-shop-${DATE}.json`);
  assert.equal(data.saved, saved);
  const { saved: ignored, ...report } = data;
  assert.deepEqual(JSON.parse(fs.readFileSync(saved, "utf8")), report);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), raw);
  assert.equal(fs.existsSync(path.join(dir, "state.json")), false);
  assert.equal(fs.existsSync(path.join(dir, "claims")), false);
  assert.equal(log.calls()[1].query[1][1], "3");
});

test("configured discovery prints why a v2 hub shop's meal filter is unsupported", async (t) => {
  const dir = scratch(t);
  const file = path.join(dir, "config.json");
  const raw = {
    shops: [{ shop: "paris-shop", timezone: "Europe/Paris", partySize: 2, filter: { meal: ["dinner"] }, targets: [{ date: DATE }] }],
  };
  fs.writeFileSync(file, JSON.stringify(raw));
  const result = await launch(["--config", file, "--shop", "paris-shop", "--provider", "tablecheck"], { cwd: root, preload: fixtures });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^ {2}coverage unknown: TableCheck v2 hub availability does not expose meal service; remove filter\.meal$/m);
});

test("--save opts URL discovery into ./data with the complete raw report", async (t) => {
  const cwd = scratch(t);
  const log = fetchLog(t);
  const data = success(await launch([...urlArgs, "--save", "--json"], { cwd, preload: fixtures, env: log.fixtureEnv }));
  const saved = path.join(cwd, "data", `discover-ginza-x-${DATE}.json`);
  assert.equal(data.saved, saved);
  const { saved: ignored, ...report } = data;
  assert.deepEqual(JSON.parse(fs.readFileSync(saved, "utf8")), report);
  assert.deepEqual(fs.readdirSync(cwd), ["data"]);
  assert.deepEqual(fs.readdirSync(path.join(cwd, "data")), [`discover-ginza-x-${DATE}.json`]);
});

test("provider failures use the stable JSON error envelope without diagnostics on stdout", async (t) => {
  const cwd = scratch(t);
  const log = fetchLog(t);
  const result = await launch(["--url", "https://www.tablecheck.com/en/shops/network/reserve", "--date", DATE, "--party", "2", "--json"], {
    cwd,
    preload: fixtures,
    env: log.fixtureEnv,
  });
  error(result, 5, "PROVIDER_REQUEST_FAILED", /^provider request failed$/);
  assert.doesNotMatch(result.stdout, /private/);
  assert.deepEqual(fs.readdirSync(cwd), []);
});
