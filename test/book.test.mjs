// The checkout CLI's exit contract, run against local fake Resy, Pocket
// Concierge, and TableCheck servers: which failures are known to be unpaid (4),
// which are sign-in failures before any write (3), and which leave the outcome
// unknown (1). No provider is called and no hold or payment is created.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { epochAt } from "../src/time.mjs";
import { openCheckoutClaim } from "../src/claims.mjs";
import { openState } from "../src/state.mjs";
import { preloadFile } from "./helpers/preload.mjs";
import { EMPTY_STATE } from "./helpers/state.mjs";

const BOOK = fileURLToPath(new URL("../src/book.mjs", import.meta.url));
// Preloaded into the CLI: every request goes to the fake server below. With
// FAKE_3DS_TEXT, `import("playwright")` gets a page that reads that text.
const BROWSER = preloadFile(`
let reads = 0;
const page = {
  goto: async () => {},
  setContent: async () => {},
  url: () => "https://www.tablecheck.com/en/shops/fake-shop/reserve/review",
  isClosed: () => reads > 1,
  evaluate: async () => { reads++; return process.env.FAKE_3DS_TEXT; },
};
export const chromium = { launch: async () => ({
  newContext: async () => ({ addCookies: async () => {}, newPage: async () => page }),
  close: async () => {},
}) };
`);
const PRELOAD = preloadFile(String.raw`
import fs from "node:fs";

const realFetch = globalThis.fetch;
const origin = process.env.FAKE_ORIGIN;
if (!origin) throw new Error("FAKE_ORIGIN is not set; refusing to reach a live provider");
globalThis.fetch = (url, options) => realFetch(String(url).replace(/^https?:\/\/[^/]+/, origin), options);

if (process.env.FAKE_DELETE_CLAIM_BEFORE_TAKE) {
  const writeFileSync = fs.writeFileSync;
  let deleted = false;
  fs.writeFileSync = (file, data, options) => {
    if (!deleted && String(file) === process.env.FAKE_DELETE_CLAIM_BEFORE_TAKE && options?.flag === "wx") {
      deleted = true;
      fs.rmSync(file, { force: true });
    }
    return writeFileSync(file, data, options);
  };
}

if (process.env.FAKE_3DS_TEXT) {
  const { chromium } = await import(${JSON.stringify(BROWSER)});
  Bun.plugin({ name: "fake-playwright", setup: (build) => build.module("playwright", () => ({ exports: { chromium }, loader: "object" })) });
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay = 0, ...args) => realSetTimeout(callback, Math.min(Number(delay) || 0, 5), ...args);
}
`);

const DATE = "2027-01-10";
const EPOCH = epochAt(DATE, "19:00", "Asia/Tokyo") / 1000;
const RESY_SLOT = { date: { start: `${DATE} 19:00:00` }, size: { min: 1, max: 4 }, config: { type: "free", token: "cfg" } };
const venue = (slots) => ({ results: { venues: [{ venue: { url_slug: "fake", location: { time_zone: "Asia/Tokyo" } }, slots }] } });
const DETAILS = { book_token: { value: "bt" }, payment: { config: { type: "free" } } };
const RESY_SESSION = { token: "fake-token" };
// Pocket Concierge credential canaries: none may reach the output or the log.
const PC_SESSION = { cookies: {}, csrf: null, credentials: { accessToken: "pc-secret-access-token", uid: "pc-secret-uid", tokenType: "Bearer", expiry: 4102444800, client: "pc-secret-client" } };
// The shape availabilitySearch answers with, as the strict slot parser reads it.
const PC_SEAT = {
  __typename: "ReservableAvailability",
  id: "seat-1",
  startTime: `${DATE}T19:00:00+09:00`,
  minPartySize: 1,
  maxPartySize: 4,
  seatingType: "SEAT",
  course: { id: "7", name: "Dinner set", serviceType: "DINNER", fixedPrice: 3000 },
};
const RESERVE_PAGE = `<html><head><meta name="csrf-token" content="tok"></head><body>
<div class="menu-item-data" data-id="m1" data-name="Regular" data-payment-type="prepay_required"></div>
<form id="new_reservation"><input type="hidden" name="reservation[orders_attributes][0][menu_item_id]" value="m1"></form>
</body></html>`;
const REVIEW_PAGE = `<form id="resreview-form"><input type="hidden" name="authenticity_token" value="tok"><input type="hidden" name="reservation_draft[orders_attributes][0][id]" value="order-1"></form>`;

async function startFake() {
  const requests = [];
  // `reply(path)` is switched by a test to choose each route's answer.
  const fake = { replies: {}, slotsDates: [], paymentText: "Your reservation is not yet booked.", paymentReview: false, paymentForm: false, payment3ds: false };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://fake");
    const respond = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const route = (name, ok) => {
      requests.push(name);
      const reply = fake.replies[name];
      return reply ? reply(respond, req) : ok();
    };
    if (url.pathname === "/4/find") return route("find", () => respond(200, venue([RESY_SLOT])));
    if (url.pathname === "/3/details") return route("details", () => respond(200, DETAILS));
    if (url.pathname === "/3/book") return route("book", () => respond(200, { resy_token: "resy-secret-token", reservation_id: 1 }));
    if (url.pathname === "/graphql") {
      let body = "";
      return req.on("data", (chunk) => (body += chunk)).on("end", () => {
        const [, query, mutation] = /query (\w+)|mutation (\w+)/.exec(JSON.parse(body).query);
        const operation = { Slots: "slots", Secret: "secret", Cards: "cards", Terms: "terms", createReservation: "create" }[query || mutation];
        if (operation === "slots") fake.slotsDates.push(JSON.parse(body).variables?.date);
        return route(operation, () => {
          const data = {
            slots: { availabilitySearch: [PC_SEAT] },
            secret: { secretAvailabilitySearch: [] },
            cards: { creditCardSearch: [{ id: 9, cardBrand: "visa", cardLast4: "4242", defaultCard: true }] },
            terms: { venue: { reservationTerms: "Free cancellation" } },
            create: { reservationCreate: { reservation: { id: 5 } } },
          };
          respond(200, { data: data[operation] });
        });
      });
    }
    if (url.pathname.endsWith("/reserve/create") && req.method === "POST") {
      requests.push("create-hold");
      res.writeHead(302, { location: "/en/shops/fake-shop/reserve/review" });
      return res.end();
    }
    if (url.pathname.endsWith("/reserve/review") && req.method === "GET") {
      requests.push("review");
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(REVIEW_PAGE);
    }
    if (url.pathname.endsWith("/reserve/review") && req.method === "PUT") {
      requests.push("pay");
      if (fake.payment3ds) {
        res.writeHead(302, { location: "https://acs.example.com/challenge" });
        return res.end();
      }
      if (fake.paymentReview) {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(`<html><body>${fake.paymentForm ? REVIEW_PAGE : ""}${fake.paymentText}</body></html>`);
      }
      res.writeHead(302, { location: "/en/shops/fake-shop/reserve/complete" });
      return res.end();
    }
    if (url.pathname.endsWith("/reserve/complete")) {
      requests.push("complete");
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<html><body>${fake.paymentText}</body></html>`);
    }
    if (url.pathname.endsWith("/reserve/expire")) {
      requests.push("expire");
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("expired");
    }
    if (url.pathname.endsWith("/payment_gateways_v2")) {
      requests.push("gateway");
      return respond(200, { payment_gateway: { gateway: "gmo", id: "gateway-1", encryption_public_key: "9200008019306" } });
    }
    if (url.pathname === "/ext/api/getToken") {
      requests.push("tokenize");
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end('SeatGoblin.gmoResponseHandler({"resultCode":"000","tokenObject":{"token":"fake-token"}});');
    }
    if (url.pathname.endsWith("/menu_items")) {
      requests.push("menu");
      return respond(200, { menu_items: [{ id: "m1", online_time_steps: [[EPOCH, "19:00"]] }] });
    }
    if (url.pathname.endsWith("/reserve")) {
      requests.push("reserve");
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(RESERVE_PAGE);
    }
    if (url.pathname.includes("/available/timetable")) {
      return route("timetable", () => respond(200, { data: { slots: {} } }));
    }
    requests.push(`unexpected ${req.method} ${url.pathname}`);
    respond(500, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(fake, {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  });
}

const rejected = (respond) => respond(401, {});

function setup(t, shop, session) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sg-book-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [shop] }));
  if (session) fs.writeFileSync(path.join(dir, `${shop.provider}.session.json`), JSON.stringify(session));
  const claimFile = path.join(fs.realpathSync(dir), "claims", "checkout.json");
  const run = (flags, env = {}) =>
    new Promise((resolve) => {
      // Each run stands in for the watcher's child: this process holds the
      // claim and passes it down. The claim tests below opt out.
      if (!("SEATGOBLIN_CHECKOUT_CLAIM" in env)) {
        fs.mkdirSync(path.dirname(claimFile), { recursive: true });
        fs.writeFileSync(claimFile, JSON.stringify({ pid: process.pid, status: "started" }));
      }
      // A clean env: nothing from the operator's shell can supply a card.
      const child = spawn(process.execPath, ["--no-env-file", "--import", PRELOAD, BOOK, "--config", path.join(dir, "config.json"), ...flags], {
        cwd: dir,
        env: { PATH: process.env.PATH, FAKE_ORIGIN: fake.origin, SEATGOBLIN_CHECKOUT_CLAIM: claimFile, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("exit", (code) => resolve({ code, output }));
    });
  return { dir, run, claimFile };
}

let fake;
test.before(async () => (fake = await startFake()));
test.after(() => fake.close());
test.beforeEach(() => {
  fake.requests.length = 0;
  fake.slotsDates.length = 0;
  fake.replies = {};
  fake.paymentText = "Your reservation is not yet booked.";
  fake.paymentReview = false;
  fake.paymentForm = false;
  fake.payment3ds = false;
});

const resy = { provider: "resy", shop: "123", targets: [{ date: DATE }] };
const resyFlags = ["--shop", "123", "--date", DATE, "--epoch", String(EPOCH), "--pay"];
const pocketconcierge = { provider: "pocketconcierge", shop: "123", url: "https://www.pocket-concierge.jp/restaurants/123", targets: [{ date: DATE }] };
const pcFlags = ["--shop", "123", "--date", DATE, "--epoch", String(EPOCH), "--pay"];
const tablecheck = { provider: "tablecheck", shop: "fake-shop", targets: [{ date: DATE }] };
const tcFlags = ["--shop", "fake-shop", "--date", DATE, "--epoch", String(EPOCH)];

function openTableCheckSlot() {
  fake.replies.timetable = (respond) => respond(200, {
    data: { slots: { [DATE]: { [EPOCH]: { available: true, seconds: 68400 } } } },
  });
}

test("a missing session exits 3 before any provider request", async (t) => {
  const { run } = setup(t, resy, null);
  const result = await run(resyFlags);
  assert.equal(result.code, 3, result.output);
  assert.deepEqual(fake.requests, []);
});

test("an id configured on two providers needs --provider, which picks the shop", async (t) => {
  const { dir, run } = setup(t, resy, null);
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [pocketconcierge, resy] }));
  const ambiguous = await run(resyFlags);
  assert.equal(ambiguous.code, 1, ambiguous.output);
  assert.match(ambiguous.output, /shop "123" is configured on pocketconcierge and resy; pass --provider/);
  const picked = await run(["--provider", "resy", ...resyFlags]);
  assert.equal(picked.code, 3, picked.output);
  assert.match(picked.output, /Resy has no saved session/);
  assert.deepEqual(fake.requests, []);
});

test("a slot gone in a read-only prepare exits 4 and never dispatches the booking", async (t) => {
  const { run } = setup(t, resy, RESY_SESSION);
  fake.replies.find = (respond) => respond(200, venue([]));
  const result = await run(resyFlags);
  assert.equal(result.code, 4, result.output);
  assert.deepEqual(fake.requests, ["find"]);

  const pc = setup(t, pocketconcierge, PC_SESSION);
  fake.requests.length = 0;
  fake.replies.slots = (respond) => respond(200, { data: { availabilitySearch: [] } });
  const pcResult = await pc.run(pcFlags);
  assert.equal(pcResult.code, 4, pcResult.output);
  assert.deepEqual(fake.requests, ["slots", "secret"]);
});

test("an unreadable availability answer in prepare is reported as such, not as a gone slot", async (t) => {
  const { run } = setup(t, resy, RESY_SESSION);
  fake.replies.find = (respond) => respond(200, { results: {} });
  const result = await run(resyFlags);
  assert.equal(result.code, 4, result.output);
  assert.match(result.output, /invalid response/);
  assert.doesNotMatch(result.output, /slot is gone/);
  assert.deepEqual(fake.requests, ["find"]);

  const pc = setup(t, pocketconcierge, PC_SESSION);
  fake.requests.length = 0;
  fake.replies.slots = (respond) => respond(200, { data: { availabilitySearch: null } });
  const pcResult = await pc.run(pcFlags);
  assert.equal(pcResult.code, 4, pcResult.output);
  assert.match(pcResult.output, /unexpected availability payload/);
  assert.doesNotMatch(pcResult.output, /seat is gone/);
  assert.deepEqual(fake.requests, ["slots"]);
});

test("TableCheck exits 4 for a missing card and for a slot gone before the hold", async (t) => {
  const { run } = setup(t, tablecheck, null);
  const customer = Object.fromEntries(["FIRST", "LAST", "PHONE", "EMAIL"].map((k) => [`CUSTOMER_${k}`, "x"]));
  const missing = await run([...tcFlags, "--pay"], customer);
  assert.equal(missing.code, 4, missing.output);
  assert.match(missing.output, /missing card env/);
  assert.deepEqual(fake.requests, [], "no request leaves before the card is checked");

  // A card in the environment reaches the storefront, which has no slot.
  const gone = await run([...tcFlags, "--pay"], { ...customer, CARD_NUMBER: "x", CARD_EXP_MONTH: "1", CARD_EXP_YEAR: "2030", CARD_CVC: "1" });
  assert.equal(gone.code, 4, gone.output);
  assert.match(gone.output, /slot-gone/);
  assert.deepEqual(fake.requests, ["reserve", "timetable"], "no hold was submitted");
});

test("an unsupported card exits 4 before tokenization or payment dispatch", async (t) => {
  const { run } = setup(t, tablecheck, null);
  openTableCheckSlot();
  const customer = Object.fromEntries(["FIRST", "LAST", "PHONE", "EMAIL"].map((k) => [`CUSTOMER_${k}`, "x"]));
  const result = await run([...tcFlags, "--pay", "--no-notify"], {
    ...customer,
    CARD_NUMBER: "9999999999999999",
    CARD_EXP_MONTH: "12",
    CARD_EXP_YEAR: "2030",
    CARD_CVC: "123",
  });

  assert.equal(result.code, 4, result.output);
  assert.match(result.output, /unsupported card brand/);
  assert.deepEqual(fake.requests, ["reserve", "timetable", "menu", "create-hold", "review", "expire"]);
  assert.ok(!fake.requests.includes("gateway"));
  assert.ok(!fake.requests.includes("tokenize"));
  assert.ok(!fake.requests.includes("pay"));
});

test("TableCheck contradictory confirmation stays unknown; only unambiguous gateway failure exits 4", async (t) => {
  const { run } = setup(t, tablecheck, null);
  openTableCheckSlot();

  const ambiguous = await run([...tcFlags, "--pay", "--mock", "--no-notify"]);
  assert.equal(ambiguous.code, 1, ambiguous.output);
  assert.match(ambiguous.output, /"event":"payment-failed".*"status":"unconfirmed"/);
  assert.ok(fake.requests.includes("complete"));
  assert.ok(fake.requests.includes("expire"));

  fake.requests.length = 0;
  fake.paymentText = "Your reservation is confirmed. Failed to create Payment.";
  const contradictory = await run([...tcFlags, "--pay", "--mock", "--no-notify"]);
  assert.equal(contradictory.code, 1, contradictory.output);
  assert.match(contradictory.output, /"event":"payment-failed".*"status":"unconfirmed"/);
  assert.ok(fake.requests.includes("expire"));

  fake.requests.length = 0;
  fake.paymentReview = true;
  fake.paymentText = "Failed to create Payment.";
  const declined = await run([...tcFlags, "--pay", "--mock", "--no-notify"]);
  assert.equal(declined.code, 4, declined.output);
  assert.match(declined.output, /"status":"failed"/);
});

test("an explicitly incomplete reservation never exits booked and expires its fake hold", async (t) => {
  const { run } = setup(t, tablecheck, null);
  openTableCheckSlot();
  fake.paymentText = "Your reservation could not be completed.";

  const result = await run([...tcFlags, "--pay", "--mock", "--no-notify"]);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /"event":"payment-failed".*"status":"unconfirmed"/);
  assert.doesNotMatch(result.output, /"event":"booked"/);
  assert.ok(fake.requests.includes("complete"), "the complete URL cannot override negative text");
  assert.ok(fake.requests.includes("expire"), "best-effort hold expiry is preserved");
});

test("a success URL and unrecognized English negations stay unknown in the real CLI", async (t) => {
  const { run } = setup(t, tablecheck, null);
  openTableCheckSlot();
  const wordings = [
    "",
    "Reservation successfully finalized.",
    "Your reservation has not yet been confirmed.",
    "Your reservation hasn't been confirmed.",
    "Your booking isn't confirmed.",
    "Your reservation wasn't confirmed.",
  ];

  for (const text of wordings) {
    fake.requests.length = 0;
    fake.paymentText = text;
    const result = await run([...tcFlags, "--pay", "--mock", "--no-notify"]);
    assert.equal(result.code, 1, `${JSON.stringify(text)}: ${result.output}`);
    assert.match(result.output, /"event":"payment-failed".*"status":"unconfirmed"/);
    assert.doesNotMatch(result.output, /"event":"booked"/);
    assert.ok(fake.requests.includes("complete"));
    assert.ok(fake.requests.includes("expire"), JSON.stringify(text));
  }
});

test("Japanese payment failures are definite alone and contradictory with confirmation", async (t) => {
  const { run } = setup(t, tablecheck, null);
  openTableCheckSlot();

  for (const failure of ["決済に失敗しました。", "お支払いに失敗しました。", "カードが拒否されました。"]) {
    fake.requests.length = 0;
    fake.paymentReview = true;
    fake.paymentText = failure;
    const failed = await run([...tcFlags, "--pay", "--mock", "--no-notify"]);
    assert.equal(failed.code, 4, `${failure}: ${failed.output}`);
    assert.match(failed.output, /"event":"payment-failed".*"status":"failed"/);
    assert.ok(fake.requests.includes("expire"), failure);

    fake.requests.length = 0;
    fake.paymentReview = false;
    fake.paymentText = `予約が完了しました。${failure}`;
    const contradictory = await run([...tcFlags, "--pay", "--mock", "--no-notify"]);
    assert.equal(contradictory.code, 1, `${failure}: ${contradictory.output}`);
    assert.match(contradictory.output, /"event":"payment-failed".*"status":"unconfirmed"/);
    assert.doesNotMatch(contradictory.output, /"event":"booked"/);
    assert.ok(fake.requests.includes("complete"));
    assert.ok(fake.requests.includes("expire"), failure);
  }
});

test("negated payment failures stay unknown on review and complete URLs and never block explicit confirmation", async (t) => {
  const { run } = setup(t, tablecheck, null);
  openTableCheckSlot();

  for (const paymentReview of [true, false]) {
    fake.paymentReview = paymentReview;
    for (const negation of [
      "Your payment has not failed.",
      "Your payment was not declined.",
      "Your card has not expired.",
      "No payment failed.",
    ]) {
      fake.requests.length = 0;
      fake.paymentText = negation;
      const unknown = await run([...tcFlags, "--pay", "--mock", "--no-notify"]);
      assert.equal(unknown.code, 1, `${negation}: ${unknown.output}`);
      assert.match(unknown.output, /"event":"payment-failed".*"status":"unconfirmed"/);
      assert.ok(fake.requests.includes("expire"), negation);

      fake.requests.length = 0;
      fake.paymentText = `${negation} Your reservation is confirmed.`;
      const booked = await run([...tcFlags, "--pay", "--mock", "--no-notify"]);
      assert.equal(booked.code, 0, `${negation}: ${booked.output}`);
      assert.match(booked.output, /"event":"booked"/);
      assert.ok(!fake.requests.includes("expire"), "a booked hold must not be expired");
    }
  }
});

test("explicit outcomes precede the review-form fallback in the real CLI", async (t) => {
  const { run } = setup(t, tablecheck, null);
  openTableCheckSlot();
  fake.paymentReview = true;
  fake.paymentForm = true;
  const cases = [
    ["Failed to create Payment.", 4, "failed", /gateway rejected the payment/],
    ["Your reservation is confirmed. Failed to create Payment.", 1, "unconfirmed", null],
    ["Your reservation is not yet booked.", 1, "unconfirmed", null],
    ["Your booking is complete. 決済に失敗しました。", 1, "unconfirmed", null],
    ["", 1, "failed", /still on the review page/],
    ["Your reservation is confirmed.", 0, "booked", null],
  ];

  for (const [text, code, status, reason] of cases) {
    fake.requests.length = 0;
    fake.paymentText = text;
    const result = await run([...tcFlags, "--pay", "--mock", "--no-notify"]);
    assert.equal(result.code, code, `${JSON.stringify(text)}: ${result.output}`);
    assert.match(result.output, code === 0 ? /"event":"booked"/ : new RegExp(`"status":"${status}"`));
    if (reason) assert.match(result.output, reason);
    assert.equal(fake.requests.includes("expire"), code !== 0, JSON.stringify(text));
  }
});

for (const text of [
  "Your reservation\nis confirmed.\nFailed to create Payment.",
  "Your booking\nis complete.\nYour payment was declined.",
]) {
  test(`multiline 3-D Secure contradiction stays unknown: ${JSON.stringify(text)}`, async (t) => {
    const { run } = setup(t, tablecheck, null);
    openTableCheckSlot();
    fake.payment3ds = true;

    const result = await run([...tcFlags, "--pay", "--mock", "--no-notify"], { FAKE_3DS_TEXT: text });
    assert.equal(result.code, 2, result.output);
    assert.match(result.output, /"event":"3ds-incomplete"/);
    assert.doesNotMatch(result.output, /"event":"booked"/);
    assert.doesNotMatch(result.output, /payment failed after 3-D Secure/, "contradiction is not definite unpaid");
    assert.doesNotMatch(result.output, /playwright is not installed|could not open a browser/, "the fake browser read the page");
    assert.ok(fake.requests.includes("pay"));
    assert.ok(fake.requests.includes("expire"), "best-effort hold expiry is preserved");
  });
}

test("a session rejected during prepare exits 3 because nothing was written", async (t) => {
  const { run } = setup(t, resy, RESY_SESSION);
  fake.replies.details = rejected;
  const result = await run(resyFlags);
  assert.equal(result.code, 3, result.output);
  assert.deepEqual(fake.requests, ["find", "details"]);

  const pc = setup(t, pocketconcierge, PC_SESSION);
  fake.requests.length = 0;
  fake.replies.slots = rejected;
  const pcResult = await pc.run(pcFlags);
  assert.equal(pcResult.code, 3, pcResult.output);
  assert.deepEqual(fake.requests, ["slots"]);
});

test("local validation just before dispatch exits 4 without sending the booking", async (t) => {
  const { run } = setup(t, resy, RESY_SESSION);
  fake.replies.details = (respond) => respond(200, { payment: { config: { type: "card_required" } } });
  const noToken = await run(resyFlags);
  assert.equal(noToken.code, 4, noToken.output);
  fake.replies.details = (respond) => respond(200, { ...DETAILS, payment: { config: { type: "card_required" } } });
  const noCard = await run(resyFlags);
  assert.equal(noCard.code, 4, noCard.output);
  assert.deepEqual(fake.requests, ["find", "details", "find", "details"]);
});

test("Pocket Concierge without a default card exits 4 without sending the booking", async (t) => {
  const { run } = setup(t, pocketconcierge, PC_SESSION);
  fake.replies.cards = (respond) => respond(200, { data: { creditCardSearch: [{ id: 3, cardBrand: "visa", cardLast4: "1111", defaultCard: false }] } });
  const result = await run(pcFlags);
  assert.equal(result.code, 4, result.output);
  assert.deepEqual(fake.requests, ["slots", "cards", "terms"]);
});

test("a manual run confirms only with --pay, whatever booking.pay or AUTO_PAY say", async (t) => {
  const { run } = setup(t, { ...pocketconcierge, booking: { enabled: true, pay: true } }, PC_SESSION);
  const result = await run(pcFlags.filter((flag) => flag !== "--pay"), { AUTO_PAY: "1" });
  assert.equal(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /"event":"booked"/);
  assert.deepEqual(fake.requests, ["slots", "cards", "terms"]);
});

test("a session rejected by the confirm call exits 1: the booking may have gone through", async (t) => {
  const { run } = setup(t, resy, RESY_SESSION);
  fake.replies.book = rejected;
  const result = await run(resyFlags);
  assert.equal(result.code, 1, result.output);
  assert.deepEqual(fake.requests, ["find", "details", "book"]);

  const pc = setup(t, pocketconcierge, PC_SESSION);
  fake.requests.length = 0;
  fake.replies.create = rejected;
  const pcResult = await pc.run(pcFlags);
  assert.equal(pcResult.code, 1, pcResult.output);
  assert.deepEqual(fake.requests, ["slots", "cards", "terms", "create"]);
});

test("a malformed confirm response is not a confirmation", async (t) => {
  const { run } = setup(t, resy, RESY_SESSION);
  for (const body of [
    {},
    { reservation: { id: 1 } },
    { reservation_id: "   " },
    { reservation_id: 0 },
    { reservation_id: -1 },
    { reservation_id: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    fake.replies.book = (respond) => respond(200, body);
    const result = await run(resyFlags);
    assert.equal(result.code, 1, `${JSON.stringify(body)}: ${result.output}`);
    assert.match(result.output, /did not return a reservation id/);
    assert.doesNotMatch(result.output, /"event":"booked"/);
  }

  const pc = setup(t, pocketconcierge, PC_SESSION);
  fake.requests.length = 0;
  fake.replies.create = (respond) => respond(200, { reservationCreate: { reservation: null } });
  const pcResult = await pc.run(pcFlags);
  assert.equal(pcResult.code, 1, pcResult.output);
});

test("a confirmed reservation exits 0 without logging provider tokens", async (t) => {
  const { dir, run } = setup(t, resy, RESY_SESSION);
  const result = await run(resyFlags);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /"event":"booked"/);
  assert.doesNotMatch(result.output, /resy-secret-token/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "booking.log"), "utf8"), /resy-secret-token/);
  const pc = setup(t, pocketconcierge, PC_SESSION);
  const pcResult = await pc.run(pcFlags);
  assert.equal(pcResult.code, 0, pcResult.output);
  assert.match(pcResult.output, /"event":"booked"/);
  assert.deepEqual(fake.slotsDates, [DATE], "prepare asks availability for the requested date");
  assert.doesNotMatch(pcResult.output, /pc-secret-/);
  assert.doesNotMatch(fs.readFileSync(path.join(pc.dir, "booking.log"), "utf8"), /pc-secret-/);
});

// A manual run, not the watcher's child: no claim is passed down.
const manual = { SEATGOBLIN_CHECKOUT_CLAIM: "" };
const readClaim = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("a manual --pay run refuses with exit 4 while the checkout claim exists", async (t) => {
  const { run, claimFile } = setup(t, resy, RESY_SESSION);
  fs.mkdirSync(path.dirname(claimFile));
  const held = JSON.stringify({ provider: "resy", shop: "123", status: "unknown" });
  fs.writeFileSync(claimFile, held);

  const result = await run(resyFlags, manual);
  assert.equal(result.code, 4, result.output);
  assert.match(result.output, /another checkout on this config holds .*checkout\.json \(unknown\)/);
  assert.deepEqual(fake.requests, []);
  assert.equal(fs.readFileSync(claimFile, "utf8"), held, "the refusal leaves the other checkout's claim alone");
});

test("a manual --pay run migrates every older unknown before any provider request", async (t) => {
  const { dir, run, claimFile } = setup(t, resy, RESY_SESSION);
  const file = path.join(dir, "state.json");
  const unknown = {
    provider: "resy", shop: "old", date: DATE, seconds: 68400, mode: null, epoch: EPOCH,
    party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-01T00:00:00.000Z",
  };
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY_STATE, unknown: [unknown, { ...unknown, shop: "older", createdAt: "2026-11-01T00:00:00.000Z" }] }));
  const claim = openCheckoutClaim(file);
  openState(file, claim, { warn() {} });
  assert.equal(claim.read().shop, "older");
  fs.rmSync(claimFile);

  const blocked = await run(resyFlags, manual);
  assert.equal(blocked.code, 4, blocked.output);
  assert.match(blocked.output, /another checkout.*\(unknown\)/);
  assert.deepEqual(fake.requests, [], "the queued unknown became a claim instead of a checkout");
  assert.equal(readClaim(claimFile).shop, "old");
  assert.equal(readClaim(claimFile).status, "unknown");

  fs.rmSync(claimFile);
  const rearmed = await run(resyFlags, manual);
  assert.equal(rearmed.code, 0, rearmed.output);
  assert.deepEqual(fake.requests, ["find", "details", "book"], "checkout resumes only after the queue is reconciled");
});

test("manual after-take recovery survives deletion stress and state symlinks without any provider request", async (t) => {
  for (let run = 0; run < 8; run++) {
    const { dir, run: book, claimFile } = setup(t, resy, RESY_SESSION);
    const file = path.join(dir, "state.json");
    const unknown = {
      provider: "resy", shop: "older", date: DATE, seconds: 68400, mode: null, epoch: EPOCH,
      party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-01T00:00:00.000Z",
    };
    const next = { ...unknown, shop: "next", createdAt: "2026-12-02T00:00:00.000Z" };
    fs.writeFileSync(file, JSON.stringify({ ...EMPTY_STATE, unknown: [unknown, next] }));
    const claim = openCheckoutClaim(file);
    openState(file, claim, { warn() {} });
    assert.equal(claim.read().shop, "older");
    if (run % 2) {
      fs.renameSync(file, path.join(dir, "shared-state.json"));
      fs.symlinkSync("shared-state.json", file);
    }

    fake.requests.length = 0;
    const blocked = await book(resyFlags, { ...manual, FAKE_DELETE_CLAIM_BEFORE_TAKE: claimFile });
    assert.equal(blocked.code, 4, blocked.output);
    assert.match(blocked.output, /older unknown payment.*\(unknown\)/);
    assert.deepEqual(fake.requests, [], `run ${run}: no prepare, mutation, or payment`);
    assert.deepEqual(readClaim(claimFile), {
      provider: "resy", shop: "next", date: DATE, time: "19:00", epoch: EPOCH,
      timezone: "Asia/Tokyo", pay: true, pid: null, startedAt: next.createdAt, status: "unknown",
    });
    assert.equal("unknown" in JSON.parse(fs.readFileSync(file, "utf8")), false);
  }
});

test("a manual --pay run takes the claim and keeps or clears it by its exit", async (t) => {
  const { run, claimFile } = setup(t, resy, RESY_SESSION);

  // Without --pay nothing can be paid, so no claim is taken.
  assert.equal((await run(resyFlags.filter((flag) => flag !== "--pay"), manual)).code, 0);
  assert.equal(fs.existsSync(claimFile), false);

  fake.replies.find = (respond) => respond(200, venue([]));
  assert.equal((await run(resyFlags, manual)).code, 4);
  assert.equal(fs.existsSync(claimFile), false, "a known-unpaid exit releases the claim");

  fake.replies = { book: rejected };
  assert.equal((await run(resyFlags, manual)).code, 1);
  const settled = readClaim(claimFile);
  assert.ok(settled.ownerStart, "the manual claimant records its kernel identity");
  assert.deepEqual({ ...settled, pid: 0, startedAt: "", ownerStart: "" }, {
    provider: "resy", shop: "123", date: DATE, time: settled.time, epoch: EPOCH,
    timezone: settled.timezone, pay: true, pid: 0, startedAt: "", ownerStart: "", status: "unknown", exitCode: 1,
  });

  fs.rmSync(claimFile);
  fake.replies = {};
  assert.equal((await run(resyFlags, manual)).code, 0);
  assert.equal(readClaim(claimFile).status, "booked", "a booking keeps the claim until a human clears it");
});

test("a passed-down claim is trusted only from the process that holds it", async (t) => {
  const { run, claimFile } = setup(t, resy, RESY_SESSION);
  fs.mkdirSync(path.dirname(claimFile));
  const foreign = JSON.stringify({ pid: 1, status: "started" });
  fs.writeFileSync(claimFile, foreign);
  const result = await run(resyFlags, { SEATGOBLIN_CHECKOUT_CLAIM: claimFile });
  assert.equal(result.code, 4, result.output);
  assert.deepEqual(fake.requests, []);
  assert.equal(fs.readFileSync(claimFile, "utf8"), foreign);
});

test("a --mock rehearsal never takes or settles the live claim", async (t) => {
  const tc = setup(t, tablecheck, null);
  openTableCheckSlot();
  const rehearsal = await tc.run([...tcFlags, "--pay", "--mock", "--no-notify"], manual);
  assert.equal(rehearsal.code, 1, rehearsal.output);
  assert.ok(fake.requests.includes("pay"), "the rehearsal ran even with no claim");
  assert.equal(fs.existsSync(tc.claimFile), false, "an unknown mock outcome leaves no claim");

  // The provider-only refusal comes before any claim.
  const { run, claimFile } = setup(t, resy, RESY_SESSION);
  const refused = await run([...resyFlags, "--mock"], manual);
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.output, /--mock is TableCheck-only/);
  assert.equal(fs.existsSync(claimFile), false);
});
