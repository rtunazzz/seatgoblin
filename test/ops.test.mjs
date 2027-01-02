import test from "node:test";
import assert from "node:assert/strict";
import { calls, expectError, guardCliSuite, mockLog, run } from "./helpers/cli.mjs";
import { notFound, providerError } from "../src/operations-contract.mjs";

// Before any command starts: the preload holds through every way this suite
// starts one, or no command here runs.
await guardCliSuite();

test("providers list is an offline capability matrix", async () => {
  const result = await run(["providers", "list"]);
  assert.equal(result.code, 0);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.operation, "providers.list");
  const providers = Object.fromEntries(result.body.data.providers.map((item) => [item.provider, item.capabilities]));
  assert.deepEqual(Object.keys(providers), [
    "tablecheck",
    "tabelog",
    "pocketconcierge",
    "hotpepper",
    "resy",
    "dishcult",
    "restaurantweek",
    "zenchef",
    "guestplan",
    "nesnezeno",
  ]);
  assert.equal(providers.tablecheck["venues.search"].supported, true);
  assert.equal(providers.hotpepper["venues.search"].supported, false);
  assert.deepEqual(providers.hotpepper["venues.get"].options, ["id", "url"]);
  assert.deepEqual(providers.hotpepper["availability.search"].options, ["id", "url", "course", "date", "party", "after", "before"]);
  assert.equal(providers.resy["venues.search"].supported, true);
  assert.match(providers.resy["venues.search"].limitations[0], /first 20/);
  assert.match(providers.resy["venues.get"].limitations[0], /direct slug detail is unsupported/);
  assert.deepEqual(providers.pocketconcierge["venues.search"], {
    supported: true,
    options: ["query", "area", "cuisine", "page"],
    limitations: [
      "Only one page of up to 50 Pocket Concierge venues is returned per call; continue with --page. Absence from search does not prove a venue does not exist.",
      "Unpublished venues are returned with a limitedScopeHash and a null url. They have no public page, and the watcher cannot select one by hash: a numeric id is accepted, and availability reads do not check the published flag.",
    ],
  });
  assert.deepEqual(providers.pocketconcierge["venues.get"].options, ["id", "url"]);
  assert.equal(providers.pocketconcierge["availability.search"].supported, true);
});

test("a client error is a failed request for the transport or a status, and an invalid response otherwise", () => {
  const code = (err) => providerError(err).code;
  assert.equal(code(Object.assign(new Error("Resy HTTP 500"), { status: 500 })), "PROVIDER_REQUEST_FAILED");
  for (const failed of ["ECONNREFUSED", "ENOTFOUND", "ECONNRESET"]) {
    assert.equal(code(Object.assign(new TypeError(failed), { code: failed })), "PROVIDER_REQUEST_FAILED");
  }
  // Reading a field of an answer that lacks it is the answer's fault, not the network's.
  assert.equal(
    code(
      (() => {
        try {
          null.slots;
        } catch (err) {
          return err;
        }
      })(),
    ),
    "PROVIDER_RESPONSE_INVALID",
  );
  for (const name of ["TimeoutError", "AbortError"]) assert.equal(code(new DOMException("stopped", name)), "PROVIDER_REQUEST_FAILED");
  assert.equal(code(new Error("unexpected Resy response")), "PROVIDER_RESPONSE_INVALID");
  // An unparseable link the provider sent is what it read, not the transport.
  assert.equal(
    code(
      (() => {
        try {
          new URL("https://[/x");
        } catch (err) {
          return err;
        }
      })(),
    ),
    "PROVIDER_RESPONSE_INVALID",
  );
  const missing = notFound();
  assert.equal(providerError(missing), missing);
});

test("command grammar and provider requirements have stable errors", async () => {
  const cases = [
    { args: [], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "search", "--query", "demo"], code: 3, error: "MISSING_REQUIREMENT" },
    { args: ["venues", "search", "--provider", "unknown", "--query", "demo"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "search", "--provider", "tablecheck", "--query", "demo"], code: 3, error: "UNSUPPORTED_OPTION" },
    { args: ["venues", "get", "--provider", "resy"], code: 3, error: "MISSING_REQUIREMENT" },
    { args: ["venues", "get", "--provider", "resy", "--id", "101", "--slug", "demo"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "get", "--url", "https://unknown.example/venue"], code: 3, error: "MISSING_REQUIREMENT" },
    // The URL names Hot Pepper, which reads it: a URL that is not a shop page is invalid before any request.
    { args: ["venues", "get", "--url", "https://hotpepper.jp/"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "search", "--provider", "hotpepper", "--query", "sushi"], code: 3, error: "UNSUPPORTED_CAPABILITY" },
    // The URL names Tabelog, which reads it: a URL that is not a restaurant page is invalid before any request.
    { args: ["venues", "get", "--url", "https://tabelog.com/en/"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "get", "--provider", "tablecheck", "--id", "647ea7571d18a9019778a695"], code: 3, error: "UNSUPPORTED_OPTION" },
    {
      args: ["venues", "get", "--provider", "tablecheck", "--url", "https://resy.com/venues/demo"],
      code: 2,
      error: "INVALID_ARGUMENT",
    },
    { args: ["venues", "get", "--provider", "resy", "--slug", "demo", "--slug", "demo"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "search", "--provider", "resy", "--query", "demo", "--budget-min", "5000"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["venues", "search", "--provider", "pocketconcierge", "--area", "4", "--slug", "demo"], code: 2, error: "INVALID_ARGUMENT" },
    { args: ["providers", "list", "--provider", "resy"], code: 2, error: "INVALID_ARGUMENT" },
  ];
  for (const item of cases) expectError(await run(item.args), item.code, item.error);
});

test("a flag that is not repeatable is rejected the second time, before any provider request", async (t) => {
  const cases = [
    ["venues", "search", "--provider", "resy", "--query", "demo", "--query=demo"],
    ["venues", "get", "--provider", "resy", "--slug", "demo", "--slug", "other"],
    ["venues", "get", "--provider", "resy", "--id", "101", "--id=102"],
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--date", "2026-12-21", "--party", "2"],
  ];
  for (const args of cases) {
    const log = mockLog(t);
    const result = await run(args, { mock: "resy", log });
    expectError(result, 2, "INVALID_ARGUMENT");
    assert.match(result.body.error.message, /was provided more than once$/);
    assert.deepEqual(calls(log), []);
  }
});

test("a flag another provider accepts is UNSUPPORTED_OPTION for Resy, before any provider request", async (t) => {
  const flags = [
    [["--area", "4"], "--area"],
    [["--area=4"], "--area"],
    [["--cuisine", "sushi"], "--cuisine"],
    [["--page", "2"], "--page"],
    [["--cursor", "x"], "--cursor"],
    [["--lat", "35.68", "--lon", "139.77", "--radius", "1000"], "--lat"],
    [["--area", "4", "--area", "10"], "--area"],
  ];
  for (const [flag, option] of flags) {
    const log = mockLog(t);
    const result = await run(["venues", "search", "--provider", "resy", "--query", "demo", ...flag], { mock: "resy", log });
    expectError(result, 3, "UNSUPPORTED_OPTION");
    assert.equal(result.body.error.message, `resy does not support ${option}`);
    assert.deepEqual(calls(log), []);
  }
});

test("invalid availability arguments and unknown flags fail before network", async (t) => {
  const cases = [
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-02-30", "--party", "2"],
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "0"],
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "2", "--after", "24:00"],
    [
      "availability",
      "search",
      "--provider",
      "resy",
      "--id",
      "101",
      "--date",
      "2026-12-20",
      "--party",
      "2",
      "--after",
      "20:00",
      "--before",
      "19:00",
    ],
    ["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "2", "--meal", "dinner"],
  ];
  for (const args of cases) {
    const log = mockLog(t);
    expectError(await run(args, { mock: "resy", log }), 2, "INVALID_ARGUMENT");
    assert.deepEqual(calls(log), []);
  }
});

test("Resy search is bounded, empty search succeeds, and fields are projected", async () => {
  const empty = await run(["venues", "search", "--provider", "resy", "--query", "empty"], { mock: "resy" });
  assert.equal(empty.code, 0);
  assert.deepEqual(empty.body.data.venues, []);
  assert.equal(empty.body.data.count, 0);

  const result = await run(["venues", "search", "--provider=resy", "--query=demo"], { mock: "resy" });
  assert.equal(result.code, 0);
  assert.equal(result.body.data.count, 3);
  assert.equal(result.body.data.limit, 20);
  assert.equal(result.body.data.venues[0].id, "101");
  assert.equal(result.body.data.venues[0].url, "https://resy.com/cities/new-york-ny/venues/demo");
  assert.equal(result.body.data.venues[0].timezone, "America/New_York");
  assert.deepEqual(result.body.data.venues[0].cuisines, ["Japanese", "Sushi"]);
  assert.equal(result.body.data.venues[1].country, null);

  const limited = await run(["venues", "search", "--provider", "resy", "--query", "limit"], { mock: "resy" });
  assert.equal(limited.body.data.count, 20);
  assert.equal(limited.body.data.venues.at(-1).id, "20");
});

test("Resy get requires an exact slug and rejects ambiguity", async () => {
  const exact = await run(["venues", "get", "--provider", "resy", "--slug", "demo"], { mock: "resy" });
  assert.equal(exact.code, 0);
  assert.equal(exact.body.data.venue.id, "101");
  assert.equal(exact.body.data.venue.slug, "demo");

  const fuzzy = await run(["venues", "get", "--provider", "resy", "--slug", "dem"], { mock: "resy" });
  expectError(fuzzy, 4, "NOT_FOUND");

  const ambiguous = await run(["venues", "get", "--provider", "resy", "--slug", "ambiguous"], { mock: "resy" });
  expectError(ambiguous, 2, "AMBIGUOUS_VENUE");

  const limited = await run(["venues", "get", "--provider", "resy", "--slug", "limited"], { mock: "resy" });
  expectError(limited, 3, "VENUE_LOOKUP_LIMITED");
  assert.match(limited.body.error.message, /inconclusive/);

  const beyondLimit = await run(["venues", "get", "--provider", "resy", "--slug", "truncated-exact"], { mock: "resy" });
  assert.equal(beyondLimit.code, 0, beyondLimit.stdout);
  assert.equal(beyondLimit.body.data.venue.id, "999");

  const duplicateBeyondLimit = await run(["venues", "get", "--provider", "resy", "--slug", "truncated-ambiguous"], { mock: "resy" });
  expectError(duplicateBeyondLimit, 2, "AMBIGUOUS_VENUE");

  const inferred = await run(["venues", "get", "--url", "https://resy.com/cities/new-york-ny/venues/demo"], { mock: "resy" });
  assert.equal(inferred.code, 0);
  assert.equal(inferred.body.data.provider, "resy");
  assert.equal(inferred.body.data.venue.id, "101");
});

test("Resy exact slug lookup treats a malformed search page as invalid, never missing or limited", async (t) => {
  const pages = ["empty-hit", "null-slug", "numeric-slug", "full-empty-hit", "full-numeric-slug", "beside-exact"];
  for (const name of pages) {
    const result = await run(["venues", "get", "--provider", "resy", "--slug", `malformed-${name}`], { mock: "resy" });
    assert.equal(result.code, 5, `${name}: ${result.stdout}`);
    expectError(result, 5, "PROVIDER_RESPONSE_INVALID");
    assert.equal(result.body.error.message, "provider returned an invalid response");
    assert.doesNotMatch(result.stdout, /private-malformed-hit-token/);
  }

  const byUrl = await run(["venues", "get", "--url", "https://resy.com/venues/malformed-empty-hit"], { mock: "resy" });
  expectError(byUrl, 5, "PROVIDER_RESPONSE_INVALID");

  const log = mockLog(t);
  const byAvailability = await run(
    ["availability", "search", "--provider", "resy", "--slug", "malformed-full-numeric-slug", "--date", "2026-12-20", "--party", "2"],
    { mock: "resy", log },
  );
  expectError(byAvailability, 5, "PROVIDER_RESPONSE_INVALID");
  assert.deepEqual(
    calls(log).map((call) => call.path),
    ["/3/venuesearch/search"],
  );

  // Search only projects hits, so a slug-less hit stays a null field there.
  const search = await run(["venues", "search", "--provider", "resy", "--query", "malformed-beside-exact"], { mock: "resy" });
  assert.equal(search.code, 0, search.stdout);
  assert.equal(search.body.data.count, 2);
  assert.doesNotMatch(search.stdout, /private-malformed-hit-token/);
});

test("Resy numeric detail uses its real locale, price range, and cuisine fields", async () => {
  const result = await run(["venues", "get", "--provider", "resy", "--id", "63138"], { mock: "resy" });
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
    const missing = await run(["venues", "get", "--provider", "resy", "--id", id], { mock: "resy" });
    expectError(missing, 4, "NOT_FOUND");
    assert.equal(missing.body.error.message, "venue not found");
    assert.doesNotMatch(missing.stdout, /private missing detail/);
  }

  for (const id of ["205", "206", "207", "208"]) {
    const invalid = await run(["venues", "get", "--provider", "resy", "--id", id], { mock: "resy" });
    expectError(invalid, 5, "PROVIDER_RESPONSE_INVALID");
    assert.equal(invalid.body.error.message, "provider returned an invalid response");
    assert.doesNotMatch(invalid.stdout, /private non-json detail|private":/);
  }

  const failed = await run(["venues", "get", "--provider", "resy", "--id", "500"], { mock: "resy" });
  expectError(failed, 5, "PROVIDER_REQUEST_FAILED");
  assert.doesNotMatch(failed.stdout, /private provider detail/);
});

test("Resy availability emits local times, epochs, prices, and safe URLs only", async () => {
  const result = await run(["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "2"], {
    mock: "resy",
  });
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
      "availability",
      "search",
      "--provider",
      "resy",
      "--id",
      "101",
      "--date",
      "2026-12-20",
      "--party",
      "2",
      "--after",
      "18:00",
      "--before",
      "20:00",
    ],
    { mock: "resy" },
  );
  assert.deepEqual(
    window.body.data.slots.map((slot) => slot.time),
    ["19:00"],
  );

  const solo = await run(["availability", "search", "--provider", "resy", "--id", "101", "--date", "2026-12-20", "--party", "1"], {
    mock: "resy",
  });
  assert.deepEqual(
    solo.body.data.slots.map((slot) => slot.time),
    ["17:00", "20:00"],
  );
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
    const result = await run(["availability", "search", "--provider", "resy", "--id", "101", "--date", item.date, "--party", "2"], {
      mock: "resy",
    });
    assert.equal(result.code, item.code, result.stdout);
    if (item.error) expectError(result, item.code, item.error);
    else assert.deepEqual(result.body.data.slots, []);
    assert.equal(result.body.ok, item.code === 0);
    if (item.error)
      assert.equal(
        result.body.error.message,
        {
          PROVIDER_RESPONSE_INVALID: "provider returned an invalid response",
          AVAILABILITY_DISABLED: "availability is disabled for this venue",
          AVAILABILITY_INCOMPLETE: "provider returned incomplete availability",
          PROVIDER_REQUEST_FAILED: "provider request failed",
        }[item.error],
      );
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
    const result = await run(args, { mock: "resy", log });
    assert.equal(result.code, 0, result.stdout);
    const paths = calls(log).map((call) => call.path);
    assert.ok(paths.length > 0);
    assert.ok(
      paths.every((name) => ["/3/venuesearch/search", "/3/venue", "/4/find"].includes(name)),
      paths.join(", "),
    );
  }
});
