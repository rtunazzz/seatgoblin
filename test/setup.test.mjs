import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../src/config.mjs";
import { guardSuite, readChild, withOffline } from "./helpers/offline.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "tools/cli.mjs");
const offline = path.join(root, "test/helpers/setup-offline.mjs");
const tablecheckMock = path.join(root, "test/helpers/tablecheck-fetch.mjs");
const hotpepperMock = path.join(root, "test/helpers/hotpepper-fetch.mjs");
// Each transport, with OFFLINE after it, as the one --import a child is given.
const TRANSPORTS = new Map([
  [offline, withOffline(offline)],
  [tablecheckMock, withOffline(tablecheckMock)],
  [hotpepperMock, withOffline(hotpepperMock)],
]);

// How the CLI is started: from `cwd`, on a clean env (nothing of the
// operator's shell, such as a BUN_OPTIONS, reaches it) plus what a test names.
// With `script`, that runs in place of the CLI and without a command.
function startCli(args, { cwd = root, preload = offline, env = {}, script = cli } = {}) {
  return spawn(process.execPath, ["--no-env-file", "--import", TRANSPORTS.get(preload), script, ...(script === cli ? args : [])], {
    cwd,
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function launch(args, { cwd = root, preload = offline, env = {}, ...extraEnv } = {}) {
  const child = startCli(args, { cwd, preload, env: { ...extraEnv, ...env } });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        assert.equal(stderr, "");
        assert.match(stdout, /^\{.*\}\n$/s);
        assert.equal(stdout.indexOf("\n"), stdout.length - 1);
        const body = JSON.parse(stdout);
        assert.equal(body.version, 1);
        assert.equal(body.operation, "setup");
        resolve({ code, body, stdout });
      } catch (err) {
        reject(err);
      }
    });
  });
}

// Read a child the proof starts as the offline proof reads one.
const proofResult = readChild;

// Before any command starts: the preload holds through every transport a
// child can be given, in the directories its commands start in, or no test
// here runs. Each is proof the transport ran: without one, the probe's fetch
// fails in the resolver. setup-offline refuses by throwing what a refused
// connection looks like. The two fixtures answer a request they do not know
// with status 599 instead. The socket leg is OFFLINE's own refusal.
{
  const cwd = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-setup-proof-"));
  const transport = (preload, fetched, dir) => [
    `${path.basename(preload)}'s --import, from ${dir === root ? "the checkout" : "a working directory"}`,
    (file, env) => proofResult(startCli([], { preload, env, script: file, cwd: dir })),
    { fetched, cwd: dir },
  ];
  try {
    await guardSuite([
      transport(offline, /^private setup network detail$/, root),
      transport(tablecheckMock, /^answered with status 599, not by the hub$/, root),
      transport(hotpepperMock, /^answered with status 599, not by the hub$/, root),
      // The test with a config, a state and a session beside its command runs it in a working directory.
      transport(tablecheckMock, /^answered with status 599, not by the hub$/, cwd),
    ]);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-setup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fetchLog(t) {
  const file = path.join(scratch(t), "fetch.json");
  return {
    file,
    env: { SEATGOBLIN_TEST_SETUP_FETCH_LOG: file },
    calls: () => JSON.parse(fs.readFileSync(file, "utf8")),
  };
}

function success(result) {
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.body.ok, true);
  return result.body.data;
}

function error(result, code, errorCode, message) {
  assert.equal(result.code, code, result.stdout);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.error.code, errorCode);
  if (message) assert.match(result.body.error.message, message);
}

const dated = ["--date", "2027-01-15"];
const providers = [
  ["tablecheck", "https://www.tablecheck.com/en/shops/ginza-x/reserve", ["--timezone", "Asia/Tokyo"]],
  ["tabelog", "https://tabelog.com/en/tokyo/A1301/A130101/13277198/", []],
  ["pocketconcierge", "https://www.pocket-concierge.jp/restaurants/245672", []],
  ["hotpepper", "https://www.hotpepper.jp/strJ001266228/", ["--course", "d04"]],
  ["resy", "https://resy.com/cities/tokyo-japan/venues/example", ["--timezone", "Asia/Tokyo"]],
  ["dishcult", "https://dishcult.com/restaurant/Stangl", []],
  ["restaurantweek", "https://restaurant-week.cz/le-petit-beefbar-au-grand-cafe", []],
  ["zenchef", "https://bookings.zenchef.com/results?rid=366142&day=2027-01-15", []],
];

test("setup infers providers offline and every draft passes the watch validator", async (t) => {
  const log = fetchLog(t);
  for (const [provider, url, extra] of providers) {
    const result = await launch(["setup", url, ...dated, ...extra], log.env);
    const data = success(result);
    assert.equal(data.draft.provider, provider);
    assert.deepEqual(data.draft.targets, [{ date: "2027-01-15" }]);
    const checked = validateConfig({ shops: [data.draft] }, root).shops[0];
    assert.equal(checked.provider, provider);
    assert.deepEqual(checked.targets, data.draft.targets);
  }

  const area = success(
    await launch(
      ["setup", "https://shop.nesnezeno.eco/?latitude=50.0755&longitude=14.4378", "--party", "2"],
      log.env,
    ),
  );
  assert.equal(area.draft.provider, "nesnezeno");
  assert.deepEqual(area.draft.targets, []);
  assert.equal(validateConfig({ shops: [area.draft] }, root).shops[0].shop, "50.0755,14.4378");

  const guestplan = success(
    await launch(
      ["setup", "https://widget.guestplan.com/?ak=abc123", ...dated, "--venue-id", "50315", "--access-key", "abc123"],
      log.env,
    ),
  );
  assert.equal(guestplan.draft.provider, "guestplan");
  assert.equal(guestplan.draft.shop, "50315");
  assert.equal(guestplan.draft.accessKey, "abc123");
  assert.equal(validateConfig({ shops: [guestplan.draft] }, root).shops[0].shop, "50315");

  // Guestplan's widget URL has no venue id. Its own parser names the missing
  // key first, then the id; setup never invents either one.
  error(
    await launch(["setup", "https://widget.guestplan.com/?ak=abc123", ...dated], log.env),
    2,
    "INVALID_ARGUMENT",
    /accessKey is required/,
  );
  error(
    await launch(["setup", "https://widget.guestplan.com/?ak=abc123", ...dated, "--access-key", "abc123"], log.env),
    2,
    "INVALID_ARGUMENT",
    /not a numeric Guestplan venue id/,
  );
  assert.deepEqual(log.calls(), []);
});

test("exact, range and rolling targets keep explicit options and reject missing or mixed shapes", async (t) => {
  const log = fetchLog(t);
  const url = "https://www.tablecheck.com/en/shops/ginza-x/reserve";
  const exact = success(
    await launch(
      ["setup", url, ...dated, "--party", "2", "--after", "18:00", "--before", "21:00", "--name", "Dinner", "--timezone", "Asia/Tokyo"],
      log.env,
    ),
  );
  assert.deepEqual(exact.draft.targets, [{ date: "2027-01-15", after: "18:00", before: "21:00" }]);
  assert.equal(exact.draft.partySize, 2);
  assert.equal(exact.draft.name, "Dinner");
  assert.deepEqual(exact.needs, []);

  const range = success(
    await launch(["setup", url, "--from", "2027-01-10", "--to", "2027-01-20", "--timezone", "Asia/Tokyo"], log.env),
  );
  assert.deepEqual(range.draft.targets, [{ from: "2027-01-10", to: "2027-01-20" }]);

  const rolling = success(await launch(["setup", url, "--days", "14", "--timezone", "Asia/Tokyo"], log.env));
  assert.deepEqual(rolling.draft.targets, [{ days: 14 }]);

  const withoutZone = success(await launch(["setup", url, ...dated], log.env));
  assert.equal(Object.hasOwn(withoutZone.draft, "timezone"), false);
  assert.deepEqual(withoutZone.needs.map((need) => need.field), ["timezone"]);
  assert.doesNotThrow(() => validateConfig({ shops: [withoutZone.draft] }, root));

  // Only supplied fields: a config's global partySize and locale still reach the pasted entry.
  const bare = "https://www.tablecheck.com/shops/ginza-x/reserve";
  const supplied = success(await launch(["setup", bare, ...dated], log.env));
  assert.deepEqual(supplied.draft, { provider: "tablecheck", shop: bare, targets: [{ date: "2027-01-15" }] });
  const pasted = validateConfig({ partySize: 4, locale: "ja", shops: [supplied.draft] }, root).shops[0];
  assert.equal(pasted.partySize, 4);
  assert.equal(pasted.locale, "ja");

  for (const [args, message] of [
    [[], /targets must be a non-empty array/],
    [["--date", "2027-02-30"], /must be a real date/],
    [["--date", "2027-01-15", "--days", "3"], /needs "date", "from" with "to", or "days"/],
    [["--from", "2027-01-20", "--to", "2027-01-10"], /from must not be later than to/],
    [["--days", "0"], /days must be a whole number/],
    [["--days", "3", "--after", "20:00", "--before", "19:00"], /after must be earlier than before/],
  ]) {
    error(await launch(["setup", url, ...args], log.env), 2, "INVALID_ARGUMENT", message);
  }
  assert.deepEqual(log.calls(), []);
});

test("opaque provider fields are validated and never silently ignored", async (t) => {
  const log = fetchLog(t);
  const hotpepper = "https://www.hotpepper.jp/strJ001266228/";
  error(await launch(["setup", hotpepper, ...dated], log.env), 2, "INVALID_ARGUMENT", /course is required/);
  error(await launch(["setup", hotpepper, ...dated, "--course", "bad id"], log.env), 2, "INVALID_ARGUMENT", /not a course id/);
  error(
    await launch(["setup", hotpepper, ...dated, "--course", "d04", "--times", "9:00"], log.env),
    2,
    "INVALID_ARGUMENT",
    /times contains/,
  );
  const pinned = success(
    await launch(
      ["setup", hotpepper, ...dated, "--course", "d04", "--times", "19:00", "--times", "18:30", "--times", "19:00"],
      log.env,
    ),
  );
  assert.deepEqual(pinned.draft.times, ["19:00", "18:30", "19:00"]);
  assert.deepEqual(validateConfig({ shops: [pinned.draft] }, root).shops[0].times, ["18:30", "19:00"]);

  const pocket = success(
    await launch(["setup", "https://www.pocket-concierge.jp/restaurants/245672", ...dated, "--course", "182401"], log.env),
  );
  assert.equal(pocket.draft.course, "182401");

  for (const option of [["--course", "d04"], ["--times", "18:00"], ["--access-key", "abc"], ["--venue-id", "50315"]]) {
    error(
      await launch(["setup", "https://www.tablecheck.com/en/shops/ginza-x/reserve", ...dated, ...option], log.env),
      2,
      "INVALID_ARGUMENT",
      /is not a tablecheck setup option/,
    );
  }
  // A URL that names no venue does not let --venue-id pick one for another provider.
  error(
    await launch(["setup", "https://www.tablecheck.com/en/japan", ...dated, "--venue-id", "other-slug"], log.env),
    2,
    "INVALID_ARGUMENT",
    /--venue-id is not a tablecheck setup option/,
  );
  error(
    await launch(["setup", "https://shop.nesnezeno.eco/?latitude=50.0755&longitude=14.4378", ...dated], log.env),
    2,
    "INVALID_ARGUMENT",
    /dateless providers/,
  );
  assert.deepEqual(log.calls(), []);
});

test("unknown hosts and malformed URLs fail instead of defaulting to TableCheck", async (t) => {
  const log = fetchLog(t);
  for (const url of ["https://example.com/shops/x", "not a url", "https://user:secret@tablecheck.com/en/shops/x/reserve"]) {
    const result = await launch(["setup", url, ...dated], log.env);
    error(result, 2, "INVALID_ARGUMENT");
    assert.doesNotMatch(result.stdout, /user:secret/);
  }
  assert.deepEqual(log.calls(), []);
});

test("an explicit probe enriches only canonical fields over one anonymous read", async (t) => {
  const log = fetchLog(t);
  const result = await launch(
    ["setup", "https://www.tablecheck.com/ja/shops/sushi-tokyo81/reserve", ...dated, "--probe"],
    { preload: tablecheckMock, env: { SEATGOBLIN_TEST_TABLECHECK_LOG: log.file } },
  );
  const data = success(result);
  assert.equal(data.draft.name, "SUSHI TOKYO 81");
  assert.equal(data.draft.shop, "https://www.tablecheck.com/ja/sushi-tokyo81/reserve/landing");
  assert.equal(data.draft.timezone, "Asia/Tokyo");
  assert.deepEqual(data.needs, []);
  assert.deepEqual(data.probe, { enriched: ["name", "url", "timezone"], missing: [] });
  assert.equal(data.draft.serviceCategories, undefined);
  assert.equal(data.draft.description, undefined);
  assert.equal(validateConfig({ shops: [data.draft] }, root).shops[0].name, "SUSHI TOKYO 81");
  assert.equal(log.calls().length, 1);
  assert.equal(log.calls()[0].method, "GET");
  assert.equal(log.calls()[0].path, "/v2/shops/sushi-tokyo81");
  assert.deepEqual(log.calls()[0].headers, ["user-agent", "accept"]);

  const partial = success(
    await launch(["setup", "https://www.hotpepper.jp/strJ001266228/", ...dated, "--course", "d04", "--probe"], {
      preload: hotpepperMock,
      env: { SEATGOBLIN_TEST_HOTPEPPER_LOG: log.file },
    }),
  );
  assert.deepEqual(partial.probe, { enriched: ["url", "timezone"], missing: ["name"] });
  assert.ok(partial.limitations.length > 0);
});

test("probe unsupported and provider failure are stable JSON errors", async (t) => {
  const offlineLog = fetchLog(t);
  error(
    await launch(["setup", "https://dishcult.com/restaurant/Stangl", ...dated, "--probe"], offlineLog.env),
    3,
    "UNSUPPORTED_CAPABILITY",
    /dishcult does not support venues.get/,
  );
  assert.deepEqual(offlineLog.calls(), []);

  const failedLog = fetchLog(t);
  const failed = await launch(["setup", "https://www.tablecheck.com/en/shops/network/reserve", ...dated, "--probe"], {
    preload: tablecheckMock,
    env: { SEATGOBLIN_TEST_TABLECHECK_LOG: failedLog.file },
  });
  error(failed, 5, "PROVIDER_REQUEST_FAILED", /^provider request failed$/);
  assert.doesNotMatch(failed.stdout, /private/);
});

test("setup writes no config, state, claim or session files and needs no config for help", async (t) => {
  const dir = scratch(t);
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd);
  const originals = {
    "config.json": "{not json",
    "state.json": '{"seen":["keep"]}',
    "tabelog.session.json": '{"cookies":{"keep":"secret"}}',
    "claims/checkout.json": '{"pid":123}',
  };
  for (const [name, contents] of Object.entries(originals)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), contents);
  }
  const log = fetchLog(t);
  const result = await launch(
    ["setup", "https://www.tablecheck.com/en/shops/ginza-x/reserve", ...dated, "--timezone", "Asia/Tokyo"],
    { cwd, env: log.env },
  );
  success(result);
  for (const [name, contents] of Object.entries(originals)) {
    assert.equal(fs.readFileSync(path.join(cwd, name), "utf8"), contents);
  }
  assert.deepEqual(fs.readdirSync(cwd).sort(), ["claims", "config.json", "state.json", "tabelog.session.json"]);
  assert.deepEqual(log.calls(), []);

  const help = spawn(process.execPath, ["--no-env-file", cli, "setup", "--bogus", "--help"], { cwd, env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  help.stdout.on("data", (chunk) => (stdout += chunk));
  help.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolve, reject) => {
    help.on("error", reject);
    help.on("close", resolve);
  });
  assert.equal(code, 0);
  assert.equal(stderr, "");
  assert.match(stdout, /^usage: bun tools\/setup.mjs/);
});
