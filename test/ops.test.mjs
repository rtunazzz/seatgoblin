import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "tools/ops.mjs");
const mockFetch = path.join(root, "test/helpers/resy-fetch.mjs");

function run(args, { mock = false, log = null } = {}) {
  const nodeArgs = [...(mock ? ["--import", mockFetch] : []), cli, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, {
      cwd: root,
      env: { ...process.env, ...(log ? { SEATGOBLIN_TEST_RESY_LOG: log } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        assert.equal(stderr, "");
        assert.match(stdout, /^\{.*\}\n$/s);
        assert.equal(stdout.indexOf("\n"), stdout.length - 1);
        resolve({ code, body: JSON.parse(stdout), stdout });
      } catch (err) {
        reject(err);
      }
    });
  });
}

function expectError(result, code, errorCode) {
  assert.equal(result.code, code, result.stdout);
  assert.equal(result.body.version, 1);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.error.code, errorCode);
  assert.equal(typeof result.body.error.message, "string");
}

function mockLog(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-ops-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "calls.json");
}

function calls(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("providers list is an offline capability matrix", async () => {
  const result = await run(["providers", "list"]);
  assert.equal(result.code, 0);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.operation, "providers.list");
  const providers = Object.fromEntries(result.body.data.providers.map((item) => [item.provider, item.capabilities]));
  assert.deepEqual(Object.keys(providers), ["tablecheck", "tabelog", "pocketconcierge", "hotpepper", "resy"]);
  assert.equal(providers.tablecheck["venues.search"].supported, false);
  assert.equal(providers.resy["venues.search"].supported, true);
  assert.match(providers.resy["venues.search"].limitations[0], /first 20/);
  assert.match(providers.resy["venues.get"].limitations[0], /direct slug detail is unsupported/);
});

test("command grammar and provider requirements have stable errors", async () => {
  const cases = [
    { args: [], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "search", "--query", "demo"], code: 3, error: "MISSING_REQUIREMENT" },
    { args: ["venues", "search", "--provider", "unknown", "--query", "demo"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "search", "--provider", "tablecheck", "--query", "demo"], code: 3, error: "UNSUPPORTED_CAPABILITY" },
    { args: ["venues", "get", "--provider", "resy"], code: 3, error: "MISSING_REQUIREMENT" },
    { args: ["venues", "get", "--provider", "resy", "--id", "101", "--slug", "demo"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "get", "--url", "https://unknown.example/venue"], code: 3, error: "MISSING_REQUIREMENT" },
    { args: ["venues", "get", "--url", "https://tabelog.com/en/"], code: 3, error: "UNSUPPORTED_CAPABILITY" },
    {
      args: ["venues", "get", "--provider", "tablecheck", "--url", "https://resy.com/venues/demo"],
      code: 2,
      error: "INVALID_ARGUMENT",
    },
    { args: ["venues", "get", "--provider", "resy", "--slug", "demo", "--slug", "demo"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "search", "--provider", "resy", "--query", "demo", "--cursor", "x"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["providers", "list", "--provider", "resy"], code: 2, error: "INVALID_ARGUMENT" },
  ];
  for (const item of cases) expectError(await run(item.args), item.code, item.error);
});

test("invalid availability arguments and unknown flags fail before network", async (t) => {
  const cases = [
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-02-30", "--party", "2"],
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "0"],
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "2", "--after", "24:00"],
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "2", "--after", "20:00", "--before", "19:00"],
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "2", "--meal", "dinner"],
  ];
  for (const args of cases) {
    const log = mockLog(t);
    expectError(await run(args, { mock: true, log }), 2, "INVALID_ARGUMENT");
    assert.deepEqual(calls(log), []);
  }
});

test("Resy search is bounded, empty search succeeds, and fields are projected", async () => {
  const empty = await run(["venues", "search", "--provider", "resy", "--query", "empty"], { mock: true });
  assert.equal(empty.code, 0);
  assert.deepEqual(empty.body.data.venues, []);
  assert.equal(empty.body.data.count, 0);

  const result = await run(["venues", "search", "--provider=resy", "--query=demo"], { mock: true });
  assert.equal(result.code, 0);
  assert.equal(result.body.data.count, 3);
  assert.equal(result.body.data.limit, 20);
  assert.equal(result.body.data.venues[0].id, "101");
  assert.equal(result.body.data.venues[0].url, "https://resy.com/cities/new-york-ny/venues/demo");
  assert.equal(result.body.data.venues[0].timezone, "America/New_York");
  assert.deepEqual(result.body.data.venues[0].cuisines, ["Japanese", "Sushi"]);
  assert.equal(result.body.data.venues[1].country, null);

  const limited = await run(["venues", "search", "--provider", "resy", "--query", "limit"], { mock: true });
  assert.equal(limited.body.data.count, 20);
  assert.equal(limited.body.data.venues.at(-1).id, "20");
});

test("Resy get requires an exact slug and rejects ambiguity", async () => {
  const exact = await run(["venues", "get", "--provider", "resy", "--slug", "demo"], { mock: true });
  assert.equal(exact.code, 0);
  assert.equal(exact.body.data.venue.id, "101");
  assert.equal(exact.body.data.venue.slug, "demo");

  const fuzzy = await run(["venues", "get", "--provider", "resy", "--slug", "dem"], { mock: true });
  expectError(fuzzy, 4, "NOT_FOUND");

  const ambiguous = await run(["venues", "get", "--provider", "resy", "--slug", "ambiguous"], { mock: true });
  expectError(ambiguous, 2, "AMBIGUOUS_VENUE");

  const limited = await run(["venues", "get", "--provider", "resy", "--slug", "limited"], { mock: true });
  expectError(limited, 3, "VENUE_LOOKUP_LIMITED");
  assert.match(limited.body.error.message, /inconclusive/);

  const beyondLimit = await run(["venues", "get", "--provider", "resy", "--slug", "truncated-exact"], { mock: true });
  assert.equal(beyondLimit.code, 0, beyondLimit.stdout);
  assert.equal(beyondLimit.body.data.venue.id, "999");

  const duplicateBeyondLimit = await run(["venues", "get", "--provider", "resy", "--slug", "truncated-ambiguous"], { mock: true });
  expectError(duplicateBeyondLimit, 2, "AMBIGUOUS_VENUE");

  const inferred = await run(["venues", "get", "--url", "https://resy.com/cities/new-york-ny/venues/demo"], { mock: true });
  assert.equal(inferred.code, 0);
  assert.equal(inferred.body.data.provider, "resy");
  assert.equal(inferred.body.data.venue.id, "101");
});

test("Resy exact slug lookup treats a malformed search page as invalid, never missing or limited", async (t) => {
  const pages = ["empty-hit", "null-slug", "numeric-slug", "full-empty-hit", "full-numeric-slug", "beside-exact"];
  for (const name of pages) {
    const result = await run(["venues", "get", "--provider", "resy", "--slug", `malformed-${name}`], { mock: true });
    assert.equal(result.code, 5, `${name}: ${result.stdout}`);
    expectError(result, 5, "PROVIDER_RESPONSE_INVALID");
    assert.equal(result.body.error.message, "provider returned an invalid response");
    assert.doesNotMatch(result.stdout, /private-malformed-hit-token/);
  }

  const byUrl = await run(["venues", "get", "--url", "https://resy.com/venues/malformed-empty-hit"], { mock: true });
  expectError(byUrl, 5, "PROVIDER_RESPONSE_INVALID");

  const log = mockLog(t);
  const byAvailability = await run(
    ["availability", "search", "--provider", "resy", "--slug", "malformed-full-numeric-slug", "--date", "2026-12-20", "--party", "2"],
    { mock: true, log },
  );
  expectError(byAvailability, 5, "PROVIDER_RESPONSE_INVALID");
  assert.deepEqual(calls(log).map((call) => call.path), ["/3/venuesearch/search"]);

  // Search only projects hits, so a slug-less hit stays a null field there.
  const search = await run(["venues", "search", "--provider", "resy", "--query", "malformed-beside-exact"], { mock: true });
  assert.equal(search.code, 0, search.stdout);
  assert.equal(search.body.data.count, 2);
  assert.doesNotMatch(search.stdout, /private-malformed-hit-token/);
});

test("Resy numeric detail uses its real locale, price range, and cuisine fields", async () => {
  const result = await run(["venues", "get", "--provider", "resy", "--id", "63138"], { mock: true });
  assert.equal(result.code, 0);
  assert.equal(result.body.data.venue.id, "63138");
  assert.equal(result.body.data.venue.name, "Motunabe Ooyama Ginza 博多もつ鍋おおやま 銀座");
  assert.equal(result.body.data.venue.timezone, "Asia/Tokyo");
  assert.equal(result.body.data.venue.priceRange, 2);
  assert.deepEqual(result.body.data.venue.cuisines, ["Japanese"]);
  assert.equal(result.body.data.venue.locality, "Chuo-ku 中央区");
  assert.doesNotMatch(result.stdout, /detail-config-secret|detail-book-secret|configToken|book_token/);
});

test("Resy get distinguishes missing venues from invalid and failed responses", async () => {
  for (const id of ["404", "209"]) {
    const missing = await run(["venues", "get", "--provider", "resy", "--id", id], { mock: true });
    expectError(missing, 4, "NOT_FOUND");
    assert.equal(missing.body.error.message, "venue not found");
    assert.doesNotMatch(missing.stdout, /private missing detail/);
  }

  for (const id of ["205", "206", "207", "208"]) {
    const invalid = await run(["venues", "get", "--provider", "resy", "--id", id], { mock: true });
    expectError(invalid, 5, "PROVIDER_RESPONSE_INVALID");
    assert.equal(invalid.body.error.message, "provider returned an invalid response");
    assert.doesNotMatch(invalid.stdout, /private non-json detail|private":/);
  }

  const failed = await run(["venues", "get", "--provider", "resy", "--id", "500"], { mock: true });
  expectError(failed, 5, "PROVIDER_REQUEST_FAILED");
  assert.doesNotMatch(failed.stdout, /private provider detail/);
});

test("Resy availability emits local times, epochs, prices, and safe URLs only", async () => {
  const result = await run(
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "2"],
    { mock: true },
  );
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.body.data.slots.length, 3);
  assert.deepEqual(result.body.data.slots[0], {
    date: "2026-12-20",
    time: "17:00",
    timezone: "America/New_York",
    epoch: Date.parse("2026-12-20T17:00:00-05:00") / 1000,
    course: "Counter",
    mode: "instant",
    price: "25.00",
    cancellationFee: null,
    url: "https://resy.com/cities/new-york-ny/venues/demo",
  });
  assert.equal(result.body.data.slots[1].price, null);
  assert.deepEqual(result.body.data.slots[1].cancellationFee, { amount: 50, currency: "USD", display: "$50.00" });
  assert.doesNotMatch(
    result.stdout,
    /rgs:\/\/|book-token-secret|nested-fee-token-secret|payment-token-secret|configToken|configId|book_token|auth_token/,
  );
});

test("Resy availability filters party size and the after-inclusive/before-exclusive window", async () => {
  const window = await run(
    [
      "availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "2",
      "--after", "18:00", "--before", "20:00",
    ],
    { mock: true },
  );
  assert.deepEqual(window.body.data.slots.map((slot) => slot.time), ["19:00"]);

  const solo = await run(
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "1"],
    { mock: true },
  );
  assert.deepEqual(solo.body.data.slots.map((slot) => slot.time), ["17:00", "20:00"]);
});

test("empty, malformed, disabled, incomplete, rate-limited, and failed availability stay distinct", async () => {
  const cases = [
    { date: "2026-12-21", code: 0, error: null },
    { date: "2026-12-22", code: 5, error: "PROVIDER_RESPONSE_INVALID" },
    { date: "2026-12-23", code: 5, error: "AVAILABILITY_DISABLED" },
    { date: "2026-12-24", code: 5, error: "AVAILABILITY_INCOMPLETE" },
    { date: "2026-12-25", code: 5, error: "PROVIDER_REQUEST_FAILED" },
    { date: "2026-12-26", code: 5, error: "PROVIDER_REQUEST_FAILED" },
    { date: "2026-12-27", code: 5, error: "PROVIDER_RESPONSE_INVALID" },
    { date: "2026-12-28", code: 5, error: "PROVIDER_RESPONSE_INVALID" },
    { date: "2026-12-29", code: 5, error: "PROVIDER_RESPONSE_INVALID" },
    { date: "2026-12-30", code: 5, error: "PROVIDER_RESPONSE_INVALID" },
    { date: "2026-12-31", code: 5, error: "PROVIDER_RESPONSE_INVALID" },
    { date: "2027-01-01", code: 5, error: "PROVIDER_RESPONSE_INVALID" },
    { date: "2027-01-02", code: 5, error: "PROVIDER_RESPONSE_INVALID" },
    { date: "2027-01-03", code: 5, error: "PROVIDER_RESPONSE_INVALID" },
  ];
  for (const item of cases) {
    const result = await run(
      ["availability", "search", "--provider", "resy", "--id", "101", "--date", item.date, "--party", "2"],
      { mock: true },
    );
    assert.equal(result.code, item.code, result.stdout);
    if (item.error) expectError(result, item.code, item.error);
    else assert.deepEqual(result.body.data.slots, []);
    assert.equal(result.body.ok, item.code === 0);
    if (item.error) assert.equal(result.body.error.message, {
      PROVIDER_RESPONSE_INVALID: "provider returned an invalid response",
      AVAILABILITY_DISABLED: "availability is disabled for this venue",
      AVAILABILITY_INCOMPLETE: "provider returned incomplete availability",
      PROVIDER_REQUEST_FAILED: "provider request failed",
    }[item.error]);
    assert.doesNotMatch(
      result.stdout,
      /private rate-limit detail|private network detail|nested-invalid-fee-secret|private non-json availability|private":/,
    );
  }
});

test("all read operations avoid Resy booking endpoints", async (t) => {
  const commands = [
    ["venues", "search", "--provider", "resy", "--query", "demo"],
    ["venues", "get", "--provider", "resy", "--slug", "demo"],
    ["venues", "get", "--provider", "resy", "--id", "63138"],
    ["availability", "search", "--url", "https://resy.com/venues/demo", "--date", "2026-12-20", "--party", "2"],
  ];
  for (const args of commands) {
    const log = mockLog(t);
    const result = await run(args, { mock: true, log });
    assert.equal(result.code, 0, result.stdout);
    const paths = calls(log).map((call) => call.path);
    assert.ok(paths.length > 0);
    assert.ok(paths.every((name) => ["/3/venuesearch/search", "/3/venue", "/4/find"].includes(name)), paths.join(", "));
  }
});
