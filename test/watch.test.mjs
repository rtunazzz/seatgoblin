// The real watcher against a local webhook and timetable. Checkout is a stub
// child, so every booking path here runs without a provider or a card.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { slotKey } from "../src/gate.mjs";
import { COLORS } from "../src/notify.mjs";
import { epochAt, humanDate, localParts, parseClock } from "../src/time.mjs";
import { EMPTY_STATE, writeState } from "./helpers/state.mjs";
import { preloadFile } from "./helpers/preload.mjs";

const WATCH = fileURLToPath(new URL("../src/watch.mjs", import.meta.url));
const SERVICE = fileURLToPath(new URL("../deploy/seatgoblin.service", import.meta.url));
const PRODUCT = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./fixtures/nesnezeno-products.json", import.meta.url)), "utf8")).data[0];
// Preloaded into the watcher and into the checkout it spawns. Every request
// goes to the hub below, and book.mjs is replaced by a stub that counts its
// runs, reports its pid and exits as the test asks: no provider is called, no
// hold is created. FAKE_NOW moves the clock to a fixed instant, so a date
// rollover is reproduced instead of waited for. An x-fake-rewind header on a
// hub reply steps the clock back, as a system clock adjustment would. Each
// checkout records the flags it was given.
const PRELOAD = preloadFile(String.raw`
import fs from "node:fs";

const origin = process.env.FAKE_ORIGIN;
if (!origin) throw new Error("FAKE_ORIGIN is not set; refusing to reach a live provider");

// The clock keeps running from the given instant: sleeps and timeouts still elapse.
const RealDate = Date;
let offset = process.env.FAKE_NOW ? RealDate.parse(process.env.FAKE_NOW) - RealDate.now() : 0;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [RealDate.now() + offset]));
  }
  static now() {
    return RealDate.now() + offset;
  }
};

const realFetch = globalThis.fetch;
if (process.env.FAKE_FAST_TIMERS) {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    offset += ms;
    return realSetTimeout(fn, 0, ...args);
  };
}
let rewound = false;
globalThis.fetch = async (url, options) => {
  const res = await realFetch(String(url).replace(/^https?:\/\/[^/]+/, origin), options);
  const rewind = res.headers.get("x-fake-rewind");
  if (rewind && !rewound) {
    rewound = true;
    offset = RealDate.parse(rewind) - RealDate.now();
  }
  return res;
};

if (process.argv[1]?.endsWith("/book.mjs")) {
  fs.appendFileSync(process.env.FAKE_CHECKOUT_LOG, "checkout " + process.argv.slice(2).join(" ") + "\n");
  // Card details or a payment switch the watcher did not pass on came from a .env.
  if (process.env.CARD_NUMBER || process.env.AUTO_PAY) fs.writeFileSync(process.env.FAKE_CHECKOUT_LOG + ".env", "");
  const exit = process.env.FAKE_CHECKOUT_EXIT;
  // Ignore SIGTERM before the pid file tells the test the child is up.
  if (exit === "ignore") process.on("SIGTERM", () => {});
  fs.writeFileSync(process.env.FAKE_CHECKOUT_PID, String(process.pid));
  if (exit === "hang" || exit === "ignore") {
    // A hanging checkout blocks here, so the real book.mjs never starts.
    await new Promise((resolve) => setInterval(resolve, 2 ** 31 - 1));
  }
  process.exit(Number(exit));
}
`);

const SHOP = "fake-shop";
const LINK = `https://www.tablecheck.com/en/shops/${SHOP}/reserve`;
const date = localParts(Date.now() + 86_400_000, "Asia/Tokyo").date;
const day = humanDate(date, "Asia/Tokyo");
const key = (party, time) => slotKey({ provider: "tablecheck", shop: SHOP }, date, parseClock(time), null, party);

// `on` is the date, or dates, the shop has seats: tomorrow in Tokyo unless said.
// `times` may be a function, asked again for each request. `zones` maps a shop
// slug to the timezone its timetable is answered in. `offers` is the Nesnězeno
// product inventory the hub answers.
async function startHub(times = ["19:00"], { on = date, zones = {}, offers = [], cult = [] } = {}) {
  // Every timetable request, as the shop and date it asked about.
  const queries = [];
  const posts = [];
  // `reply` is switched by a test: an error status, or `null` to leave the
  // request hanging so the watcher is stuck inside a delivery. `rewind` puts the
  // clock header on every reply. `delayMs` holds each timetable reply, and
  // `fail`, `disabled` and `malformed` name the (date, party) checks to answer
  // with an error, a disabled shop, or an unreadable timetable.
  const hub = { reply: 204, rewind: null, delayMs: 0, fail: null, disabled: null, malformed: null, inFlight: 0, maxInFlight: 0 };
  const server = http.createServer((req, res) => {
    if (req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        posts.push(JSON.parse(body));
        if (hub.reply === null) return;
        if (hub.rewind) res.setHeader("x-fake-rewind", hub.rewind);
        res.writeHead(hub.reply).end();
      });
      return;
    }
    if (req.url.includes("/CSP/psi060/ajaxCalendar")) {
      const url = new URL(req.url, "http://x");
      const month = url.searchParams.get("CDT");
      queries.push({ shop: url.searchParams.get("SP"), date, party: Number(url.searchParams.get("RPN")), operation: "hotpepper-calendar" });
      res.setHeader("content-type", "text/html");
      res.end(`<div class="calendarTitleDay">${month.slice(0, 4)}年 ${Number(month.slice(4))}月</div><table><p class="cellNumber">${Number(date.slice(8))}</p><p class="cellMark">◎</p></table>`);
      return;
    }
    if (req.url.includes("/CSP/imrCourseCalendar/ajaxCourseFullDateStock")) {
      const url = new URL(req.url, "http://x");
      const stamp = url.searchParams.get("RDT");
      queries.push({ shop: url.searchParams.get("SP"), date: `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6)}`, party: Number(url.searchParams.get("RPN")), operation: "hotpepper-stock" });
      res.setHeader("content-type", "text/html");
      res.end('<p class="seatListNotFoundTitle">No seats</p>');
      return;
    }
    if (req.url.includes("/available/timetable")) {
      const url = new URL(req.url, "http://x");
      const query = {
        shop: url.pathname.split("/shops/")[1].split("/")[0],
        date: url.searchParams.get("reservation[start_date]"),
        party: Number(url.searchParams.get("reservation[num_people_adult]")),
      };
      queries.push(query);
      hub.inFlight++;
      hub.maxInFlight = Math.max(hub.maxInFlight, hub.inFlight);
      const reply = () => {
        hub.inFlight--;
        if (hub.fail?.(query.date, query.party)) return res.writeHead(500).end();
        res.setHeader("content-type", "application/json");
        if (hub.disabled?.(query.date, query.party)) return res.end(JSON.stringify({ status: "disabled" }));
        if (hub.malformed?.(query.date, query.party)) return res.end(JSON.stringify({ data: { slots: { [query.date]: { 100: null } } } }));
        const serving = typeof times === "function" ? times(query) : times;
        const open = Object.fromEntries(
          [on].flat().map((day) => [
            day,
            Object.fromEntries(
              serving.map((time) => [epochAt(day, time, zones[query.shop] || "Asia/Tokyo") / 1000, { available: true, seconds: parseClock(time) }]),
            ),
          ]),
        );
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: { slots: open } }));
      };
      // A held reply is what keeps several checks in flight at once.
      if (hub.delayMs) setTimeout(reply, hub.delayMs);
      else reply();
      return;
    }
    // A disabled timetable asks the v2 hub; a legacy-mode shop answers disabled there too.
    if (req.url.includes("/v2/shops/")) {
      const slug = decodeURIComponent(req.url.split("/v2/shops/")[1].split(/[?/]/)[0]);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ shops: [{ slug, booking_page_mode: "legacy" }] }));
      return;
    }
    // Dish Cult: the Setup read once per process, then one AvailabilitySearch per date.
    if (req.url.includes("/api/Restaurant/")) {
      const url = new URL(req.url, "http://x");
      const [, , , slug, operation] = url.pathname.split("/");
      const date = url.searchParams.get("date");
      queries.push({ shop: slug, date, party: Number(url.searchParams.get("covers")), operation });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(operation === "Setup"
        ? { CurrencyCode: "CZK", Services: [{ Name: "Dinner", TimeFrom: "18:00:00", LastBookingTime: "23:00:00", TimeSlotInterval: 15 }] }
        : { TimeSlots: cult.map((time) => ({ TimeSlot: `${date}T${time}:00`, HasStandardAvailability: true, AvailablePromotions: [], StandardAvailabilityFeeAmount: 0 })) }));
      return;
    }
    if (req.url.includes("/products")) {
      const data = req.url.includes("/products/discover") ? offers : [];
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ meta: { page: 1, total_found: data.length }, data }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(hub, {
    origin: `http://127.0.0.1:${server.address().port}`,
    posts,
    queries,
    titles: () => posts.map((post) => post.embeds[0].title),
    // Every embed of every post, since one delivery carries several alerts.
    alerts: () => posts.flatMap((post) => post.embeds.map((item) => item.title)),
    // The dates a shop was asked about, in order.
    asked: (shop) => queries.filter((q) => q.shop === shop).map((q) => q.date).sort(),
    // The (date, party) checks a shop was asked about, sorted.
    checks: (shop) => queries.filter((q) => q.shop === shop).map((q) => `${q.date} ${q.party}`).sort(),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  });
}

function setup(t, { partySize = 2, booking, targets = [{ date }], shops } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sg-watch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ timezone: "Asia/Tokyo", partySize, booking, shops: shops || [{ shop: SHOP, name: "Fake Shop", targets }] }),
  );
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  return {
    dir,
    seen: () => state().seen,
    attempted: () => state().attempted,
    unknown: () => state().unknown,
    pending: () => state().pending,
    // The observation of one party's 19:00 seating, by default party 2.
    observation: (party = 2, time = "19:00") => (state().observations ?? []).find((record) => record.key === key(party, time)),
    state,
    values: () => state().values,
    checkouts: () => fs.existsSync(path.join(dir, "checkouts")) ? fs.readFileSync(path.join(dir, "checkouts"), "utf8").split("\n").length - 1 : 0,
    // What each checkout was asked to book, without the config path.
    dispatched: () =>
      (fs.existsSync(path.join(dir, "checkouts")) ? fs.readFileSync(path.join(dir, "checkouts"), "utf8") : "")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.replace(/^checkout --config \S+ /, "")),
  };
}

function startWatcher(dir, hub, { checkout = "1", once = true, webhook = true, dry = false, now = null, fast = false, config = "config.json" } = {}) {
  const child = spawn(
    process.execPath,
    ["--import", PRELOAD, WATCH, "--config", path.isAbsolute(config) ? config : path.join(dir, config), ...(once ? ["--once"] : []), ...(dry ? ["--dry-run"] : [])],
    {
      // A clean env: nothing from the operator's shell can switch payment on.
      env: {
        PATH: process.env.PATH,
        BUN_OPTIONS: `--preload=${PRELOAD}`,
        FAKE_ORIGIN: hub.origin,
        FAKE_CHECKOUT_PID: path.join(dir, "checkout.pid"),
        FAKE_CHECKOUT_LOG: path.join(dir, "checkouts"),
        FAKE_CHECKOUT_EXIT: checkout,
        ...(now ? { FAKE_NOW: now } : {}),
        ...(fast ? { FAKE_FAST_TIMERS: "1" } : {}),
        ...(webhook ? { DISCORD_WEBHOOK_URL: `${hub.origin}/webhook` } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  return { child, output: () => output, exited: new Promise((resolve) => child.on("exit", (code) => resolve({ code, output }))) };
}

async function waitFor(read, description) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${description}`);
}

// A hanging checkout: once it runs, it outlives the watcher unless killed.
async function hangingCheckout(t, dir) {
  const pid = Number(
    await waitFor(() => {
      try {
        return fs.readFileSync(path.join(dir, "checkout.pid"), "utf8");
      } catch {
        return null;
      }
    }, "the checkout child"),
  );
  t.after(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  });
  return pid;
}

const noMatch = "No matching slots right now";

function assertUnknownAlert(post) {
  const alert = post.embeds[0];
  assert.equal(alert.url, LINK);
  assert.equal(alert.color, COLORS.warn);
  assert.match(alert.description, /^\*\*Checkout not confirmed\*\* · <t:\d+:R>\nCheckout was not confirmed; availability is unknown\. Use the booking link to check\.$/);
}

// kill(pid, 0) still sees a zombie that nobody has reaped, so read its state.
function dead(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
  } catch {
    return false;
  }
}

const booking = { enabled: true };
const paidBooking = { enabled: true, pay: true };
const attempting = "Booking now — Fake Shop";
const paused = "Automatic booking paused — payment outcome unknown";

function assertPaidUnknownAlert(post) {
  const alert = post.embeds[0];
  assert.equal(alert.url, LINK);
  assert.equal(alert.color, COLORS.action);
  assert.match(alert.description, /may have created a reservation or payment/);
  assert.match(alert.description, /Automatic booking is paused/);
}

function setPartySizes(dir, sizes) {
  const file = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.partySize = sizes;
  fs.writeFileSync(file, JSON.stringify(config));
}

function seedUnknown(dir, over = {}) {
  writeState(dir, {
    seen: [],
    attempted: [],
    unknown: [{
      provider: "tablecheck",
      shop: SHOP,
      date,
      seconds: parseClock("19:00"),
      mode: null,
      epoch: epochAt(date, "19:00", "Asia/Tokyo") / 1000,
      party: 2,
      timezone: "Asia/Tokyo",
      createdAt: "2026-12-10T00:00:00.000Z",
      ...over,
    }],
  });
}

test("malformed state refuses startup, preserves the file, and blocks checkout", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { booking: paidBooking });
  const file = path.join(dir, "state.json");
  const paid = { provider: "tablecheck", shop: SHOP, date, seconds: parseClock("19:00"), mode: null, epoch: 1, party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-10T00:00:00.000Z" };
  const broken = [
    ['{"seen":[],"attempted":[],"unknown":[', /invalid JSON/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [key(2, "19:00")], attempted: {}, unknown: [] }), /attempted must be an array/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [], attempted: [7], unknown: [] }), /attempted\[0\] must be a non-empty string/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [], attempted: [], unknown: [null] }), /unknown\[0\] must be an object/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [], attempted: [], unknown: [{ ...paid, date: 2026 }] }), /unknown\[0\]\.date must be a non-empty string/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [], attempted: [], unknown: [{ ...paid, timezone: "Mars/Olympus" }] }), /unknown\[0\]\.timezone is invalid/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [`tablecheck:${SHOP}|${date}`] }), /seen\[0\] is not a supported slot key/],
    [JSON.stringify({ ...EMPTY_STATE, attempted: [`tablecheck:${SHOP}|${date}|68400|2|instant|extra`] }), /attempted\[0\] is not a supported slot key/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [`tablecheck:${SHOP}|2027-02-29|68400|2`] }), /seen\[0\] is not a supported slot key/],
    [JSON.stringify({ ...EMPTY_STATE, attempted: [`tablecheck:${SHOP}|${date}|68400|2|pending`] }), /attempted\[0\] is not a supported slot key/],
    [JSON.stringify({ ...EMPTY_STATE, unknown: [{ ...paid, seconds: 86400 }] }), /unknown\[0\]\.seconds/],
    [JSON.stringify({ ...EMPTY_STATE, unknown: [{ ...paid, party: 2.5 }] }), /unknown\[0\]\.party/],
    [JSON.stringify({ ...EMPTY_STATE, unknown: [{ ...paid, mode: "pending" }] }), /unknown\[0\]\.mode/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [], values: { "area|baseline": 1 } }), /values\["area\|baseline"\] is not a supported observation/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [], values: { "area|channels": "3" } }), /values\["area\|channels"\] is not a supported observation/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [], values: { "area|2026-12-20|offer": -1 } }), /is not a supported observation/],
    // A file an older watcher wrote: no attempted, unknown, pending, values or updatedAt.
    [JSON.stringify({ seen: [key(2, "19:00")] }), /attempted must be an array/],
  ];

  for (const [text, error] of broken) {
    fs.writeFileSync(file, text);
    hub.posts.length = 0;
    const run = await startWatcher(dir, hub, { checkout: "0" }).exited;
    assert.equal(run.code, 1, run.output);
    assert.match(run.output, error);
    // Nothing is reset or overwritten while the attempt ledger cannot be trusted.
    assert.equal(fs.readFileSync(file, "utf8"), text);
    assert.equal(checkouts(), 0);
    assert.deepEqual(hub.posts, []);
  }
});

test("a failed checkout sends a warning with its booking link, not an open-slot claim", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, attempted } = setup(t, { booking });

  const { code, output } = await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(code, 0, output);
  assert.deepEqual(hub.titles(), [attempting, `Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[1]);
  assert.deepEqual(seen(), [key(2, "19:00")]);
  assert.deepEqual(attempted(), [key(2, "19:00")]);
});

test("a .env beside the config never reaches the checkout", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, dispatched } = setup(t, { booking });
  fs.writeFileSync(path.join(dir, ".env"), `AUTO_PAY=1\nCARD_NUMBER=4111111111111111\nDISCORD_WEBHOOK_URL=${hub.origin}/env-webhook\n`);

  await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(dispatched().length, 1);
  assert.equal(fs.existsSync(path.join(dir, "checkouts.env")), false, "the checkout read the .env in its directory");
});

test("a missing session exits 3 and still links the slot", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir } = setup(t, { booking });

  await startWatcher(dir, hub, { checkout: "3" }).exited;
  // The sign-in notice is book.mjs's to send; the watcher only re-links the slot.
  assert.deepEqual(hub.titles(), [attempting, `Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[1]);
});

test("a hold-only checkout withholds the held seat and marks every party size", async (t) => {
  const hub = await startHub(["19:00", "20:00"]);
  t.after(() => hub.close());
  const { dir, seen, attempted } = setup(t, { partySize: [1, 2], booking });

  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.deepEqual(hub.titles(), [attempting, `Fake Shop — ${day} · 20:00 · party of 1 or 2`]);
  assert.deepEqual(seen(), [key(1, "19:00"), key(2, "19:00"), key(1, "20:00"), key(2, "20:00")]);
  assert.deepEqual(attempted(), [key(1, "19:00"), key(2, "19:00")]);
});

test("party sizes merged into one slot are attempted and announced once", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { partySize: [1, 2], booking });

  await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.deepEqual(hub.titles(), [attempting, `Fake Shop — ${day} · 19:00 · party of 1 or 2`]);
  assertUnknownAlert(hub.posts[1]);

  // A restart finds nothing left to attempt or announce for that seat.
  assert.equal(checkouts(), 1);
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.deepEqual(hub.titles(), [noMatch]);
  assert.equal(checkouts(), 1);
});

test("one previously attempted party size blocks checkout for the merged seating", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, attempted, checkouts } = setup(t, { partySize: 1, booking });

  await startWatcher(dir, hub, { webhook: false }).exited;
  assert.deepEqual(attempted(), [key(1, "19:00")]);

  const config = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  config.partySize = [1, 2];
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
  hub.posts.length = 0;
  await startWatcher(dir, hub).exited;

  assert.equal(checkouts(), 1);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 1 or 2`]);
  assertUnknownAlert(hub.posts[0]);
  assert.deepEqual(attempted(), [key(1, "19:00")]);
  assert.deepEqual(seen(), [key(1, "19:00"), key(2, "19:00")]);
});

test("a paid announced party blocks a newly configured party at the same seating", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { partySize: 1, booking: paidBooking });

  await startWatcher(dir, hub, { checkout: "0" }).exited;
  setPartySizes(dir, [1, 2]);
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;

  assert.equal(checkouts(), 1);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[0]);
});

test("a party that opens after another party was announced cannot check out the same seating", async (t) => {
  let secondPartyOpen = false;
  const hub = await startHub(({ party }) => party === 1 || secondPartyOpen ? ["19:00"] : []);
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { partySize: [1, 2], booking });

  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(checkouts(), 1);
  secondPartyOpen = true;
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;

  assert.equal(checkouts(), 1);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[0]);
});

test("a Tokyo global date cannot prune New York's current-day attempt", async (t) => {
  // 00:30 on Dec 12 in Tokyo is still 10:30 on Dec 11 in New York.
  const now = "2026-12-11T15:30:00Z";
  const ny = "ny-shop";
  const hub = await startHub(() => ["19:00"], { on: "2026-12-12", zones: { [ny]: "America/New_York" } });
  t.after(() => hub.close());
  const { dir, checkouts, state } = setup(t, { booking });
  const attemptedKey = slotKey({ provider: "tablecheck", shop: ny }, "2026-12-11", parseClock("19:00"), null, 2);
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({
      partySize: 2,
      booking,
      shops: [
        { shop: SHOP, name: "Fake Shop", targets: [{ date: "2026-12-12" }] },
        { shop: ny, name: "NY Shop", timezone: "America/New_York", targets: [{ date: "2026-12-11" }] },
      ],
    }),
  );
  writeState(dir, { seen: [attemptedKey], attempted: [attemptedKey], unknown: [] });

  // The first run saves the ledger; a second one reads it back after pruning.
  for (let run = 1; run <= 2; run++) {
    hub.posts.length = 0;
    const result = await startWatcher(dir, hub, { now }).exited;
    assert.equal(result.code, 0, result.output);
    // Only the Tokyo shop has work left: New York's 19:00 was already attempted.
    assert.deepEqual(
      hub.titles(),
      run === 1 ? [attempting, `Fake Shop — Sat, Dec 12 · 19:00 · party of 2`] : [noMatch],
      "New York's slot is neither re-announced nor re-attempted",
    );
    assert.equal(checkouts(), 1);
    assert.deepEqual(state().attempted, [slotKey({ provider: "tablecheck", shop: SHOP }, "2026-12-12", parseClock("19:00"), null, 2), attemptedKey]);
  }
});

test("a seating announced for another party blocks checkout but keeps the ordinary alert", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { booking });
  writeState(dir, { seen: [key(4, "19:00")] });

  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(checkouts(), 0, "an announced seating blocks checkout");
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  // Nothing proves a checkout ran, so the slot is not presented as a failed attempt.
  assert.equal(hub.posts[0].embeds[0].color, COLORS.slot);
  assert.match(hub.posts[0].embeds[0].description, /^\*\*New table\*\* · <t:\d+:R>$/);
  assert.equal(hub.posts[0].embeds[0].url, LINK);
});

const CULT = { provider: "dishcult", shop: SHOP, name: "Fake Cult", targets: [{ date }] };
const seatTitle = (name, party) => `${name} — ${day} · 19:00 · party of ${party}`;

test("the same shop id, date, time, and party on two providers alert and persist separately", async (t) => {
  const hub = await startHub(["19:00"], { cult: ["19:00"] });
  t.after(() => hub.close());
  const { dir, seen, attempted } = setup(t, { shops: [{ shop: SHOP, name: "Fake Shop", targets: [{ date }] }, CULT] });

  const run = await startWatcher(dir, hub).exited;
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(hub.alerts(), [seatTitle("Fake Shop", 2), seatTitle("Fake Cult", 2)]);
  assert.deepEqual(seen(), [slotKey({ provider: "dishcult", shop: SHOP }, date, parseClock("19:00"), "instant", 2), key(2, "19:00")]);
  assert.deepEqual(attempted(), []);

  hub.posts.length = 0;
  await startWatcher(dir, hub).exited;
  assert.deepEqual(hub.alerts(), [noMatch]);
});

test("a provider-qualified key blocks checkout and a second alert", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, attempted, checkouts } = setup(t, { booking });
  writeState(dir, { seen: [], attempted: [key(2, "19:00")], unknown: [] });

  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(checkouts(), 0);
  assert.deepEqual(hub.titles(), [seatTitle("Fake Shop", 2)]);
  assertUnknownAlert(hub.posts[0]);
  assert.deepEqual(attempted(), [key(2, "19:00")]);

  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.deepEqual(hub.alerts(), [noMatch]);
  assert.equal(checkouts(), 0);
  assert.deepEqual(seen(), [key(2, "19:00")]);
});

test("a paid booking is on record before the watcher exits, so a restart does not pay again", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  // The stub exits 0 without charging anything.
  const { dir, seen, attempted, unknown, checkouts } = setup(t, { booking: paidBooking });

  const first = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(first.code, 0, first.output);
  assert.deepEqual(seen(), [key(2, "19:00")]);
  assert.deepEqual(attempted(), [key(2, "19:00")]);
  assert.deepEqual(unknown(), [], "confirmed paid success clears its pre-ledger record");

  // Even a manual restart must not produce a later open-slot alert or pay again.
  hub.posts.length = 0;
  const second = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(second.code, 0, second.output);
  assert.deepEqual(hub.titles(), [noMatch]);
  assert.equal(checkouts(), 1);
});

test("a paid pre-auth failure clears its unknown record", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, unknown } = setup(t, { booking: paidBooking });

  await startWatcher(dir, hub, { checkout: "3" }).exited;
  assert.deepEqual(unknown(), []);
  assertUnknownAlert(hub.posts[1]);
});

test("a known-unpaid paid checkout clears its unknown record and another time can book after restart", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, unknown, attempted, checkouts } = setup(t, { booking: paidBooking });

  await startWatcher(dir, hub, { checkout: "4" }).exited;
  assert.deepEqual(unknown(), [], "nothing was charged, so the shop/date is not paused");
  assert.deepEqual(attempted(), [key(2, "19:00")], "the failed seating itself stays attempted");
  assert.deepEqual(hub.titles(), [attempting, `Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[1]);

  hub.posts.length = 0;
  const sameSeat = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(sameSeat.code, 0, sameSeat.output);
  assert.equal(checkouts(), 1, "known-unpaid does not make the failed seating eligible again");
  assert.deepEqual(hub.titles(), [noMatch]);

  open = ["20:00"];
  hub.posts.length = 0;
  const restart = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(restart.code, 0, restart.output);
  assert.equal(checkouts(), 2, "a different time may check out again");
  assert.deepEqual(hub.titles(), [attempting]);
  assert.deepEqual(unknown(), []);
});

test("a multiline 3-D Secure contradiction keeps paid-unknown and blocks a second paid attempt after restart", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, unknown, checkouts } = setup(t, { booking: paidBooking });

  // The real local-fake book regression exits 2 for raw multiline innerText
  // containing both confirmation and decline/failure evidence, never 4 or 0.
  await startWatcher(dir, hub, { checkout: "2" }).exited;
  assert.equal(unknown().length, 1, "the contradictory challenge outcome is not resolved");
  assert.equal(checkouts(), 1);
  assertPaidUnknownAlert(hub.posts[1]);

  open = ["20:00"];
  hub.posts.length = 0;
  const restart = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(restart.code, 0, restart.output);
  assert.equal(checkouts(), 1, "the restart cannot start another paid checkout");
  assert.equal(unknown().length, 1);
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 20:00 · party of 2`]);
});

test("a complete URL with explicit not-yet-booked text keeps paid-unknown and blocks another time after restart", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, unknown, checkouts } = setup(t, { booking: paidBooking });

  // book.mjs exits 1 for /reserve/complete plus bare "not yet booked", never 4.
  await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(unknown().length, 1);
  assertPaidUnknownAlert(hub.posts[1]);

  open = ["19:00", "20:00"];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(checkouts(), 1, "the new time must not start a paid child");
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 20:00 · party of 2`]);
  assertPaidUnknownAlert(hub.posts[1]);
  assert.equal(unknown().length, 1, "Discord delivery is not payment resolution");

  open = [];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.deepEqual(hub.titles(), [paused, noMatch]);
  assert.equal(unknown().length, 1, "an absent slot does not resolve the attempt");
  assert.equal(checkouts(), 1);
});

test("confirmation plus contradictory payment failure keeps paid-unknown and blocks a second attempt", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, unknown, checkouts } = setup(t, { booking: paidBooking });

  // The real local-fake book regression exits 1 for this contradictory page.
  await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(unknown().length, 1);
  assert.equal(checkouts(), 1);

  open = ["20:00"];
  hub.posts.length = 0;
  const restart = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(restart.code, 0, restart.output);
  assert.equal(checkouts(), 1, "the contradictory outcome cannot clear the paid-unknown guard");
  assert.equal(unknown().length, 1);
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 20:00 · party of 2`]);
});

for (const signal of ["SIGTERM", "SIGKILL"]) {
  test(`${signal} during paid checkout leaves a shop/date block for a different time`, async (t) => {
    let open = ["19:00"];
    const hub = await startHub(() => open);
    t.after(() => hub.close());
    const { dir, unknown, checkouts } = setup(t, { booking: paidBooking });

    const run = startWatcher(dir, hub, { checkout: "hang" });
    await hangingCheckout(t, dir);
    run.child.kill(signal);
    const first = await run.exited;
    assert.equal(first.code, signal === "SIGKILL" ? null : 143, first.output);
    assert.equal(unknown().length, 1, "the unknown record predates the paid child");

    open = ["20:00"];
    hub.posts.length = 0;
    await startWatcher(dir, hub, { checkout: "0" }).exited;
    assert.equal(checkouts(), 1);
    assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 19:00 · party of 2`]);
    assert.deepEqual(hub.posts[1].embeds.map((item) => item.title), [
      `Fake Shop — ${day} · 19:00 · party of 2`,
      `Fake Shop — ${day} · 20:00 · party of 2`,
    ]);
    assertPaidUnknownAlert(hub.posts[1]);
    assert.match(hub.posts[1].embeds[1].description, /may have created a reservation or payment/);
    assert.equal(unknown().length, 1);
  });
}

test("removing only a verified unknown record restores booking for another time", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, state, unknown, checkouts } = setup(t, { booking: paidBooking });

  await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(unknown().length, 1);
  const recovered = state();
  recovered.unknown = [];
  writeState(dir, recovered);

  open = ["20:00"];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(checkouts(), 2);
  assert.deepEqual(unknown(), []);
  assert.deepEqual(hub.titles(), [attempting]);
});

test("an unknown paid attempt warns on startup even when its slot is absent", async (t) => {
  const hub = await startHub([]);
  t.after(() => hub.close());
  const { dir, unknown, checkouts } = setup(t, { booking: paidBooking });
  seedUnknown(dir);

  const run = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.match(run.output, /paid-outcome-unknown/);
  assert.deepEqual(hub.titles(), [paused, noMatch]);
  assert.match(hub.posts[0].embeds[0].description, /may have created a reservation or payment/);
  assert.match(hub.posts[0].embeds[0].description, /shop\/date is paused/);
  assert.equal(unknown().length, 1);
  assert.equal(checkouts(), 0);
});

test("an unknown paid attempt leaves another date eligible", async (t) => {
  const otherDate = localParts(Date.now() + 2 * 86_400_000, "Asia/Tokyo").date;
  const hub = await startHub(["19:00"], { on: [date, otherDate] });
  t.after(() => hub.close());
  const { dir, seen, unknown, checkouts } = setup(t, { booking: paidBooking });
  seedUnknown(dir);
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.shops[0].targets.push({ date: otherDate });
  fs.writeFileSync(configFile, JSON.stringify(config));

  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(checkouts(), 1);
  assert.ok(seen().includes(slotKey({ provider: "tablecheck", shop: SHOP }, otherDate, parseClock("19:00"), null, 2)));
  assert.equal(unknown().length, 1, "success on another date cannot resolve this attempt");
});

test("an unknown paid attempt leaves another shop eligible", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, unknown, checkouts } = setup(t, { booking: paidBooking });
  seedUnknown(dir);
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.shops.push({ shop: "other-shop", name: "Other Shop", targets: [{ date }] });
  fs.writeFileSync(configFile, JSON.stringify(config));

  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(checkouts(), 1);
  assert.ok(seen().includes(slotKey({ provider: "tablecheck", shop: "other-shop" }, date, parseClock("19:00"), null, 2)));
  assert.equal(unknown().length, 1, "success at another shop cannot resolve this attempt");
});

test("a failed checkout without a webhook retries only its alert after restart", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, attempted, checkouts } = setup(t, { booking });

  const run = await startWatcher(dir, hub, { webhook: false }).exited;
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /notify-skipped/);
  assert.deepEqual(seen(), []);
  assert.deepEqual(attempted(), [key(2, "19:00")]);

  hub.posts.length = 0;
  await startWatcher(dir, hub).exited;
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[0]);
  assert.equal(checkouts(), 1);
  assert.deepEqual(seen(), [key(2, "19:00")]);
});

test("a rejected failed-checkout alert retries after restart without a second checkout", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, attempted, checkouts } = setup(t, { booking });

  hub.reply = 404;
  const run = await startWatcher(dir, hub).exited;
  assert.equal(run.code, 1, run.output);
  assert.deepEqual(hub.titles(), [attempting, `Fake Shop — ${day} · 19:00 · party of 2`, "Watcher crashed"]);
  assert.deepEqual(seen(), []);
  assert.deepEqual(attempted(), [key(2, "19:00")]);

  hub.reply = 204;
  hub.posts.length = 0;
  await startWatcher(dir, hub).exited;
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[0]);
  assert.equal(checkouts(), 1);
  assert.deepEqual(seen(), [key(2, "19:00")]);

  hub.posts.length = 0;
  await startWatcher(dir, hub).exited;
  assert.deepEqual(hub.titles(), [noMatch]);
  assert.equal(checkouts(), 1);
});

test("a failed checkout alert retries after its slot closes and clears only after delivery", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, seen, attempted, pending, checkouts } = setup(t, { booking });

  hub.reply = 404;
  const first = await startWatcher(dir, hub).exited;
  assert.equal(first.code, 1, first.output);
  assert.equal(checkouts(), 1);
  assert.deepEqual(seen(), []);
  assert.deepEqual(attempted(), [key(2, "19:00")]);
  assert.equal(pending().length, 1);
  assert.equal(pending()[0].url, LINK, "only the public booking page is retained");

  // Checkout consumed the only visible slot. The durable warning must not rely
  // on another availability positive to be delivered.
  open = [];
  hub.reply = 204;
  hub.posts.length = 0;
  const retry = await startWatcher(dir, hub).exited;
  assert.equal(retry.code, 0, retry.output);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[0]);
  assert.equal(checkouts(), 1);
  assert.deepEqual(pending(), []);
  assert.deepEqual(seen(), [key(2, "19:00")]);

  hub.posts.length = 0;
  await startWatcher(dir, hub).exited;
  assert.deepEqual(hub.titles(), [noMatch], "successful delivery prevents a duplicate");
  assert.equal(checkouts(), 1);
});

const OFFER_SHOP = { provider: "nesnezeno", shop: "50.0755,14.4378", targets: [] };
const OFFER_KEY = "nesnezeno:50.0755,14.4378|2026-12-10|278679-eu1|17:00 - 19:45";
// The clock starts where the fixture offer's pickup window is still ahead of it.
const OFFER_NOW = "2026-12-10T12:00:00Z";
const offerTitle = `${PRODUCT.vendor.name.trim()}: ${PRODUCT.name}`;

// A Nesnězeno shop beside the TableCheck one, with the offer already baselined
// at a stock of 1 so the hub's stock of 3 is a restock, and `pending` on disk.
function setupMixed(t, booking, pending = [], targets = [{ date }]) {
  // Booking is per shop: the offer source is monitor-only. No global timezone,
  // so each shop keeps its platform's own clock.
  const ctx = setup(t, { booking, targets });
  const configFile = path.join(ctx.dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  const { booking: only } = config;
  delete config.booking;
  delete config.timezone;
  config.shops[0].booking = only;
  config.shops.push(OFFER_SHOP);
  fs.writeFileSync(configFile, JSON.stringify(config));
  writeState(ctx.dir, {
    seen: [],
    // A pending alert only ever follows an attempt its run recorded.
    attempted: pending.flatMap((record) => record.keys),
    unknown: [],
    pending,
    values: { "nesnezeno:50.0755,14.4378|baseline": true, [OFFER_KEY]: 1 },
  });
  return ctx;
}

const pendingAlert = {
  keys: [key(2, "19:00")],
  provider: "tablecheck",
  shop: SHOP,
  name: "Fake Shop",
  date,
  seconds: parseClock("19:00"),
  mode: null,
  epoch: epochAt(date, "19:00", "Asia/Tokyo") / 1000,
  parties: [2],
  timezone: "Asia/Tokyo",
  url: LINK,
  unknown: false,
};

test("a mixed batch delivers a pending checkout alert, a fresh failed checkout, and the offer", async (t) => {
  const hub = await startHub(["19:00", "20:00"], { offers: [PRODUCT] });
  t.after(() => hub.close());
  const { dir, seen, attempted, pending, values, checkouts } = setupMixed(t, booking, [pendingAlert]);

  const run = await startWatcher(dir, hub, { checkout: "1", now: OFFER_NOW }).exited;
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(hub.titles(), [
    `Fake Shop — ${day} · 19:00 · party of 2`,
    attempting,
    `Fake Shop — ${day} · 20:00 · party of 2`,
    offerTitle,
  ]);
  // Only the fresh seating ran a checkout; the pending one was alerted as unconfirmed.
  assert.equal(checkouts(), 1);
  assertUnknownAlert(hub.posts[0]);
  assertUnknownAlert(hub.posts[2]);
  assert.match(hub.posts[3].embeds[0].description, /Restocked\*\* · 1 → 3 left/);
  assert.deepEqual(pending(), []);
  assert.deepEqual(seen(), [key(2, "19:00"), key(2, "20:00")]);
  assert.deepEqual(attempted(), [key(2, "19:00"), key(2, "20:00")]);
  assert.equal(values()[OFFER_KEY], 3);
});

test("a rejected pending retry leaves the offer uncommitted and redelivers both after restart", async (t) => {
  const hub = await startHub(["19:00"], { offers: [PRODUCT] });
  t.after(() => hub.close());
  const { dir, seen, pending, values, checkouts } = setupMixed(t, booking, [pendingAlert]);

  hub.reply = 404;
  const first = await startWatcher(dir, hub, { checkout: "1", now: OFFER_NOW }).exited;
  assert.equal(first.code, 1, first.output);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`, "Watcher crashed"]);
  assert.equal(pending().length, 1);
  assert.deepEqual(seen(), []);
  assert.equal(values()[OFFER_KEY], 1, "an undelivered restock stays above its old stock");

  hub.reply = 204;
  hub.posts.length = 0;
  const retry = await startWatcher(dir, hub, { checkout: "1", now: OFFER_NOW }).exited;
  assert.equal(retry.code, 0, retry.output);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`, offerTitle]);
  assertUnknownAlert(hub.posts[0]);
  assert.deepEqual(pending(), []);
  assert.deepEqual(seen(), [key(2, "19:00")]);
  assert.equal(values()[OFFER_KEY], 3);
  assert.equal(checkouts(), 0, "the attempted seating is never checked out again");
});

test("a paid booking commits the batch's offer before the watcher exits", async (t) => {
  const hub = await startHub(["19:00"], { offers: [PRODUCT] });
  t.after(() => hub.close());
  const { dir, unknown, values } = setupMixed(t, paidBooking);

  const run = await startWatcher(dir, hub, { checkout: "0", now: OFFER_NOW }).exited;
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(hub.titles(), [attempting, offerTitle]);
  assert.match(run.output, /"event":"booked"/);
  assert.deepEqual(unknown(), []);
  assert.equal(values()[OFFER_KEY], 3);
});

test("a failed offer delivery after a paid booking still exits as a booked success", async (t) => {
  const hub = await startHub(["19:00"], { offers: [PRODUCT] });
  t.after(() => hub.close());
  const { dir, seen, values } = setupMixed(t, paidBooking);

  const run = startWatcher(dir, hub, { checkout: "0", now: OFFER_NOW });
  await waitFor(() => hub.posts.length >= 1, "the checkout attempt");
  hub.reply = 404;
  const { code, output } = await run.exited;
  assert.equal(code, 0, output);
  assert.match(output, /"event":"notify-failed"/);
  assert.deepEqual(hub.titles(), [attempting, offerTitle]);
  assert.deepEqual(seen(), [key(2, "19:00")], "the booking is on record");
  assert.equal(values()[OFFER_KEY], 1, "the offer stays uncommitted for the next run");
});

test("a rolling window and a dateless source are checked in the same cycle", async (t) => {
  const hub = await startHub(["19:00"], { on: ["2026-12-10", "2026-12-11"], offers: [PRODUCT] });
  t.after(() => hub.close());
  const { dir, values } = setupMixed(t, undefined, [], [{ days: 2, after: "18:00" }]);

  // 21:00 on the 10th in Tokyo: the window holds today and tomorrow, and
  // today's 19:00 seating has already passed.
  const run = await startWatcher(dir, hub, { now: OFFER_NOW }).exited;
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(hub.asked(SHOP), ["2026-12-10", "2026-12-11"]);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${humanDate("2026-12-11", "Asia/Tokyo")} · 19:00 · party of 2`, offerTitle]);
  assert.equal(values()[OFFER_KEY], 3);
});

test("a dateless source keeps the watch alive once every dated shop has passed", async (t) => {
  const hub = await startHub([], { offers: [PRODUCT] });
  t.after(() => hub.close());
  const { dir } = setupMixed(t, undefined, [], [{ from: "2020-01-01", to: "2020-01-03" }]);

  const run = startWatcher(dir, hub, { once: false, now: OFFER_NOW });
  await waitFor(() => hub.titles().includes(offerTitle), "the offer alert");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(run.child.exitCode, null, "the offer source is still watched");
  assert.equal(hub.asked(SHOP).length, 0);

  run.child.kill("SIGINT");
  assert.equal((await run.exited).code, 130);
  assert.deepEqual(hub.titles(), ["Watcher started", offerTitle]);
});

test("a single offer area is named in the startup post", async (t) => {
  const hub = await startHub([], { offers: [] });
  t.after(() => hub.close());
  const { dir } = setup(t, {
    shops: [{ provider: "nesnezeno", shop: "50.1861,15.0417", name: "Nymburk", radius: 5, targets: [] }],
  });

  const run = startWatcher(dir, hub, { once: false, now: OFFER_NOW });
  await waitFor(() => hub.posts.length >= 1, "the startup post");
  assert.equal(hub.posts[0].embeds[0].description, "Watching **1** offer area (Nymburk).");

  run.child.kill("SIGINT");
  await run.exited;
});

test("the startup post counts offer areas instead of absent date targets and names every shop", async (t) => {
  const hub = await startHub([], { offers: [] });
  t.after(() => hub.close());
  const { dir } = setup(t, {
    shops: [
      { provider: "nesnezeno", shop: "50.1861,15.0417", name: "Nymburk", radius: 5, targets: [] },
      { provider: "nesnezeno", shop: "50.0755,14.4378", name: "Prague centre", radius: 10, targets: [] },
    ],
  });

  const run = startWatcher(dir, hub, { once: false, now: OFFER_NOW });
  await waitFor(() => hub.posts.length >= 1, "the startup post");
  assert.equal(hub.posts[0].embeds[0].description, "Watching **2** offer areas: Nymburk, Prague centre.");

  run.child.kill("SIGINT");
  await run.exited;
});

test("a disappeared shop's pending alert is delivered before another shop's paid success", async (t) => {
  let firstRun = true;
  const other = "other-shop";
  const hub = await startHub(({ shop }) => {
    if (shop === SHOP) return firstRun ? ["19:00"] : [];
    if (shop === other) return firstRun ? [] : ["20:00"];
    return [];
  });
  t.after(() => hub.close());
  const { dir, state, checkouts } = setup(t, { booking: paidBooking });

  hub.reply = 404;
  const first = await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(first.code, 1, first.output);
  assert.equal(checkouts(), 1);
  assert.equal(state().unknown.length, 1);
  assert.equal(state().pending.length, 1);

  // A's slot is gone and B can now pay, but A's durable alert still comes first.
  firstRun = false;
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.shops.push({ shop: other, name: "Other Shop", targets: [{ date }] });
  fs.writeFileSync(configFile, JSON.stringify(config));
  hub.posts.length = 0;
  const failedRetry = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(failedRetry.code, 1, failedRetry.output);
  assert.equal(checkouts(), 1, "failed pending delivery prevents B's paid dispatch");
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 19:00 · party of 2`, "Watcher crashed"]);
  assertPaidUnknownAlert(hub.posts[1]);
  assert.equal(state().pending.length, 1);
  assert.equal(state().unknown.length, 1);

  hub.reply = 204;
  hub.posts.length = 0;
  const delivered = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(delivered.code, 0, delivered.output);
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 19:00 · party of 2`, "Booking now — Other Shop"]);
  assertPaidUnknownAlert(hub.posts[1]);
  assert.equal(checkouts(), 2, "B checks out only after A's alert succeeds");
  assert.deepEqual(state().pending, []);
  assert.equal(state().unknown.length, 1, "B's success does not resolve A's unknown payment");
  assert.ok(state().seen.includes(key(2, "19:00")));
  assert.ok(state().seen.includes(slotKey({ provider: "tablecheck", shop: other }, date, parseClock("20:00"), null, 2)));

  hub.posts.length = 0;
  const quiet = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(quiet.code, 0, quiet.output);
  assert.deepEqual(hub.titles(), [paused, noMatch], "A's successful delivery is not duplicated");
  assert.equal(checkouts(), 2);
  assert.deepEqual(state().pending, []);
});

test("a changed-party pending retry merges its seating and still checks out fresh B", async (t) => {
  let firstRun = true;
  const other = "other-shop";
  const hub = await startHub(({ shop, party }) => {
    if (shop === SHOP) return party === (firstRun ? 1 : 2) ? ["19:00"] : [];
    if (shop === other) return firstRun ? [] : ["20:00"];
    return [];
  });
  t.after(() => hub.close());
  const { dir, state, checkouts } = setup(t, { partySize: [1, 2], booking: paidBooking });
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.shops.push({ shop: other, name: "Other Shop", targets: [{ date }] });
  fs.writeFileSync(configFile, JSON.stringify(config));

  hub.reply = 404;
  const first = await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(first.code, 1, first.output);
  assert.equal(checkouts(), 1);
  assert.deepEqual(state().seen, []);
  assert.deepEqual(state().attempted, [key(1, "19:00")]);
  assert.equal(state().pending.length, 1);
  assert.equal(state().unknown.length, 1);

  // Only A's party 2 is visible now. Its party-1 pending alert must merge into
  // that seating, while B remains a fresh, eligible paid checkout.
  firstRun = false;
  hub.reply = 204;
  hub.posts.length = 0;
  const retry = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(retry.code, 0, retry.output);
  assert.equal(checkouts(), 2, "fresh B checks out after A's pending alert");
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 19:00 · party of 1 or 2`, "Booking now — Other Shop"]);
  assertPaidUnknownAlert(hub.posts[1]);
  assert.deepEqual(state().pending, []);
  assert.deepEqual(state().seen, [
    key(1, "19:00"), key(2, "19:00"),
    slotKey({ provider: "tablecheck", shop: other }, date, parseClock("20:00"), null, 1), slotKey({ provider: "tablecheck", shop: other }, date, parseClock("20:00"), null, 2),
  ]);
  assert.deepEqual(state().attempted, [
    key(1, "19:00"),
    slotKey({ provider: "tablecheck", shop: other }, date, parseClock("20:00"), null, 1), slotKey({ provider: "tablecheck", shop: other }, date, parseClock("20:00"), null, 2),
  ]);
  assert.deepEqual(state().unknown.map((record) => record.shop), [SHOP], "B's success does not resolve A's unknown payment");

  hub.posts.length = 0;
  const quiet = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(quiet.code, 0, quiet.output);
  assert.equal(checkouts(), 2);
  assert.deepEqual(hub.titles(), [paused, noMatch], "neither party variant of A is announced twice");
  assert.deepEqual(state().pending, []);
});

test("a missing webhook fails a persisted pending retry without dispatching fresh paid B", async (t) => {
  let firstRun = true;
  const other = "other-shop";
  const hub = await startHub(({ shop }) => {
    if (shop === SHOP) return firstRun ? ["19:00"] : [];
    if (shop === other) return firstRun ? [] : ["20:00"];
    return [];
  });
  t.after(() => hub.close());
  const { dir, state, checkouts } = setup(t, { booking: paidBooking });
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.shops.push({ shop: other, name: "Other Shop", targets: [{ date }] });
  fs.writeFileSync(configFile, JSON.stringify(config));

  hub.reply = 404;
  const first = await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(first.code, 1, first.output);
  assert.equal(checkouts(), 1);
  assert.equal(state().pending.length, 1);
  assert.equal(state().unknown.length, 1);

  firstRun = false;
  hub.posts.length = 0;
  const retry = await startWatcher(dir, hub, { checkout: "0", webhook: false }).exited;
  assert.equal(retry.code, 1, retry.output);
  assert.match(retry.output, /pending.*DISCORD_WEBHOOK_URL|DISCORD_WEBHOOK_URL.*pending/);
  assert.equal(checkouts(), 1, "B cannot check out while A's delivery has no transport");
  assert.deepEqual(state().seen, []);
  assert.deepEqual(state().attempted, [key(2, "19:00")]);
  assert.equal(state().pending.length, 1);
  assert.equal(state().unknown.length, 1);
  assert.deepEqual(hub.posts, []);
});

test("SIGTERM during a failed checkout's alert leaves it eligible for alert retry only", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, attempted, checkouts } = setup(t, { booking });

  // The checkout is over and its slot is not yet announced when the stop lands.
  const run = startWatcher(dir, hub);
  await waitFor(() => hub.posts.length >= 1, "the checkout attempt");
  hub.reply = null;
  await waitFor(() => hub.posts.length >= 2, "the slot alert");
  run.child.kill("SIGTERM");
  const { code, output } = await run.exited;
  assert.equal(code, 143, output);
  assert.deepEqual(seen(), []);
  assert.deepEqual(attempted(), [key(2, "19:00")]);

  hub.reply = 204;
  hub.posts.length = 0;
  await startWatcher(dir, hub).exited;
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[0]);
  assert.equal(checkouts(), 1);
});

test("SIGKILL releases the mutex, leaves a stale pid, and never duplicates checkout", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, attempted, checkouts } = setup(t, { partySize: [1, 2], booking });

  const run = startWatcher(dir, hub, { checkout: "hang" });
  await hangingCheckout(t, dir);
  run.child.kill("SIGKILL");
  assert.equal((await run.exited).code, null, "the watcher survived SIGKILL");
  assert.equal(fs.readFileSync(path.join(dir, "seatgoblin.pid"), "utf8"), String(run.child.pid), "SIGKILL leaves stale information");
  assert.deepEqual(seen(), []);
  assert.deepEqual(attempted(), [key(1, "19:00"), key(2, "19:00")]);

  hub.posts.length = 0;
  const restarted = await startWatcher(dir, hub).exited;
  assert.equal(restarted.code, 0, restarted.output);
  assert.equal(fs.existsSync(path.join(dir, "seatgoblin.pid")), false, "the replacement cleans its own pid");
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 1 or 2`]);
  assertUnknownAlert(hub.posts[0]);
  assert.deepEqual(seen(), [key(1, "19:00"), key(2, "19:00")]);
  assert.equal(checkouts(), 1);
});

test("a stopped checkout that ignores the signal is killed after the grace period", { timeout: 30_000 }, async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir } = setup(t, { booking });

  const run = startWatcher(dir, hub, { checkout: "ignore" });
  const checkoutPid = await hangingCheckout(t, dir);
  const started = Date.now();
  run.child.kill("SIGTERM");
  const { code, output } = await run.exited;
  assert.equal(code, 143, output);
  assert.match(output, /booking-killed/);
  assert.ok(Date.now() - started >= 4000, "the checkout was not given its grace period");
  assert.equal(dead(checkoutPid), true, "the checkout child outlived the watcher");
});

test("a second signal skips the grace period", { timeout: 30_000 }, async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir } = setup(t, { booking });

  const run = startWatcher(dir, hub, { checkout: "ignore" });
  const checkoutPid = await hangingCheckout(t, dir);
  run.child.kill("SIGTERM");
  // Signals sent together are merged into one, so wait for the first to land.
  await waitFor(() => run.output().includes("booking-interrupted"), "the first signal");
  run.child.kill("SIGTERM");
  const { code, output } = await run.exited;
  assert.equal(code, 143, output);
  // Reaching the grace timer would emit this even on a heavily loaded box.
  assert.doesNotMatch(output, /booking-killed/);
  assert.equal(dead(checkoutPid), true, "the checkout child outlived the watcher");
});

test("SIGTERM during a checkout stops the checkout before the watcher exits", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, attempted } = setup(t, { partySize: [1, 2], booking });
  const run = startWatcher(dir, hub, { checkout: "hang" });
  const pidFile = path.join(dir, "checkout.pid");
  const checkoutPid = Number(
    await waitFor(() => {
      try {
        return fs.readFileSync(pidFile, "utf8");
      } catch {
        return null;
      }
    }, "the checkout child"),
  );

  run.child.kill("SIGTERM");
  const { code, output } = await run.exited;
  assert.equal(code, 143, output);
  assert.equal(dead(checkoutPid), true, "the checkout child outlived the watcher");
  // A stopped payment has an unknown outcome: a restart must not charge again.
  assert.deepEqual(seen(), []);
  assert.deepEqual(attempted(), [key(1, "19:00"), key(2, "19:00")]);
  assert.deepEqual(hub.titles(), [attempting]);
});

test("SIGINT outside a checkout exits with its code and releases the config mutex", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir } = setup(t);

  const run = startWatcher(dir, hub, { once: false });
  await waitFor(() => hub.posts.length >= 2, "the slot alert");
  run.child.kill("SIGINT");
  assert.equal((await run.exited).code, 130);
  assert.equal(fs.existsSync(path.join(dir, "seatgoblin.pid")), false);
});

test("a writing one-shot run takes the daemon's config mutex and refuses to run beside it", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts, state } = setup(t, { booking });
  const lock = path.join(dir, "seatgoblin.pid");

  const holder = startWatcher(dir, hub, { checkout: "hang" });
  t.after(() => holder.child.kill("SIGKILL"));
  const checkoutPid = await hangingCheckout(t, dir);
  assert.equal(fs.readFileSync(lock, "utf8"), String(holder.child.pid));

  // A second one-shot run on the same state.json stops before writing it.
  const before = state();
  const second = await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(second.code, 1);
  assert.match(second.output, /already running as pid \d+/);
  assert.deepEqual(hub.titles(), [attempting]);
  assert.deepEqual(state(), before, "the refused run did not touch the ledger");

  holder.child.kill("SIGTERM");
  assert.equal((await holder.exited).code, 143);
  assert.equal(dead(checkoutPid), true, "the checkout child outlived the watcher");
  assert.equal(fs.existsSync(lock), false);
});

test("a stale pid file is atomically replaced once the kernel mutex is held", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { booking });
  const lock = path.join(dir, "seatgoblin.pid");
  fs.writeFileSync(lock, "not-a-pid");

  const run = startWatcher(dir, hub, { checkout: "hang" });
  const checkoutPid = await hangingCheckout(t, dir);
  assert.equal(fs.readFileSync(lock, "utf8"), String(run.child.pid));
  assert.equal(checkouts(), 1);
  run.child.kill("SIGTERM");
  assert.equal((await run.exited).code, 143);
  assert.equal(dead(checkoutPid), true);
  assert.equal(fs.existsSync(lock), false);
});

test("concurrent one-shot writers have one mutex holder and one checkout", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts, attempted } = setup(t, { booking });
  const runs = Array.from({ length: 4 }, () => startWatcher(dir, hub, { checkout: "hang" }));
  const results = Array(runs.length).fill(null);
  runs.forEach((run, i) => void run.exited.then((result) => (results[i] = result)));

  const checkoutPid = await hangingCheckout(t, dir);
  t.after(() => {
    for (const run of runs) run.child.kill("SIGKILL");
  });
  await waitFor(() => results.filter(Boolean).length === 3, "three refused writers");
  const winner = results.findIndex((result) => result === null);
  assert.notEqual(winner, -1);
  for (const [i, result] of results.entries()) {
    if (i === winner) continue;
    assert.equal(result.code, 1);
    assert.match(result.output, /already running/);
  }
  assert.equal(fs.readFileSync(path.join(dir, "seatgoblin.pid"), "utf8"), String(runs[winner].child.pid));
  assert.equal(checkouts(), 1);

  runs[winner].child.kill("SIGTERM");
  assert.equal((await runs[winner].exited).code, 143);
  assert.equal(dead(checkoutPid), true);
  assert.deepEqual(attempted(), [key(2, "19:00")]);
});

test("different config names and a symlinked directory share the paid-writer mutex", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { booking: paidBooking });
  const real = path.join(dir, "real");
  fs.mkdirSync(real);
  const source = fs.readFileSync(path.join(dir, "config.json"), "utf8");
  fs.writeFileSync(path.join(real, "a.json"), source);
  fs.writeFileSync(path.join(real, "b.json"), source);
  fs.writeFileSync(path.join(real, "c.json"), source);
  const alias = path.join(dir, "alias");
  fs.symlinkSync(real, alias, "dir");

  const runs = [
    startWatcher(dir, hub, { checkout: "hang", config: path.join(real, "a.json") }),
    startWatcher(dir, hub, { checkout: "hang", config: path.join(alias, "b.json") }),
  ];
  const results = [null, null];
  runs.forEach((run, i) => void run.exited.then((result) => (results[i] = result)));
  const checkoutPid = await hangingCheckout(t, dir);
  t.after(() => {
    for (const run of runs) run.child.kill("SIGKILL");
  });
  await waitFor(() => results.filter(Boolean).length === 1, "the other config writer to be refused");

  const winner = results.findIndex((result) => result === null);
  assert.notEqual(winner, -1);
  const loser = results[1 - winner];
  assert.equal(loser.code, 1, loser.output);
  assert.match(loser.output, /already running/);
  assert.doesNotMatch(loser.output, /"event":"start"/, "the loser stopped before watcher side effects");
  assert.equal(checkouts(), 1);
  assert.deepEqual(hub.titles(), [attempting], "only the holder queried availability or notified");
  assert.equal(fs.readFileSync(path.join(real, "seatgoblin.pid"), "utf8"), String(runs[winner].child.pid));

  // Once the holder has loaded state, make it invalid. A third writer must hit
  // the mutex first, not parse/reset the file or emit its own lifecycle posts.
  const stateFile = path.join(real, "state.json");
  fs.writeFileSync(stateFile, '{"seen":[');
  const refused = await startWatcher(dir, hub, { config: path.join(alias, "c.json") }).exited;
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.output, /already running as pid \d+/);
  assert.doesNotMatch(refused.output, /invalid JSON/);
  assert.equal(fs.readFileSync(stateFile, "utf8"), '{"seen":[');
  assert.deepEqual(hub.titles(), [attempting]);

  runs[winner].child.kill("SIGTERM");
  assert.equal((await runs[winner].exited).code, 143);
  assert.equal(dead(checkoutPid), true);
});

test("state-file symlinks share one lock and survive ledger writes", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { booking: paidBooking });
  const shared = path.join(dir, "shared-state.json");
  fs.writeFileSync(shared, JSON.stringify(EMPTY_STATE));
  const configs = [];
  for (const name of ["one", "two"]) {
    const subdir = path.join(dir, name);
    fs.mkdirSync(subdir);
    const file = path.join(subdir, "config.json");
    fs.copyFileSync(path.join(dir, "config.json"), file);
    fs.symlinkSync(shared, path.join(subdir, "state.json"));
    configs.push(file);
  }

  const holder = startWatcher(dir, hub, { checkout: "hang", config: configs[0] });
  t.after(() => holder.child.kill("SIGKILL"));
  const checkoutPid = await hangingCheckout(t, dir);
  const refused = await startWatcher(dir, hub, { config: configs[1] }).exited;
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.output, /already running/);
  assert.equal(checkouts(), 1);
  assert.equal(fs.lstatSync(path.join(dir, "one/state.json")).isSymbolicLink(), true, "saving did not replace the link");
  assert.equal(fs.lstatSync(path.join(dir, "two/state.json")).isSymbolicLink(), true);
  assert.equal(JSON.parse(fs.readFileSync(shared, "utf8")).attempted.length, 1);

  holder.child.kill("SIGTERM");
  assert.equal((await holder.exited).code, 143);
  assert.equal(dead(checkoutPid), true);
});

test("dangling relative and absolute state symlink chains share one lock and persist through restart", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { booking: paidBooking });
  const shared = path.join(dir, "shared-state.json");
  const intermediate = path.join(dir, "intermediate-state.json");
  fs.symlinkSync("shared-state.json", intermediate);
  const configs = [];
  for (const name of ["one", "two"]) {
    const subdir = path.join(dir, name);
    fs.mkdirSync(subdir);
    const file = path.join(subdir, "config.json");
    fs.copyFileSync(path.join(dir, "config.json"), file);
    fs.symlinkSync(name === "one" ? "../intermediate-state.json" : shared, path.join(subdir, "state.json"));
    configs.push(file);
  }

  const holder = startWatcher(dir, hub, { checkout: "hang", config: configs[0] });
  t.after(() => holder.child.kill("SIGKILL"));
  const checkoutPid = await hangingCheckout(t, dir);
  const refused = await startWatcher(dir, hub, { config: configs[1] }).exited;
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.output, /already running/);
  assert.equal(checkouts(), 1, "both dangling links resolve to the future shared target");

  holder.child.kill("SIGTERM");
  assert.equal((await holder.exited).code, 143);
  assert.equal(dead(checkoutPid), true);
  assert.equal(fs.lstatSync(path.join(dir, "one/state.json")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(dir, "two/state.json")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(intermediate).isSymbolicLink(), true);
  assert.equal(JSON.parse(fs.readFileSync(shared, "utf8")).attempted.length, 1, "the atomic write renamed the resolved target");

  hub.posts.length = 0;
  const restart = await startWatcher(dir, hub, { checkout: "0", config: configs[1] }).exited;
  assert.equal(restart.code, 0, restart.output);
  assert.equal(checkouts(), 1, "the restart reads the attempt through the other link");
  const persisted = JSON.parse(fs.readFileSync(shared, "utf8"));
  assert.deepEqual(persisted.pending, []);
  assert.equal(persisted.seen.length, 1);
  assert.equal(fs.lstatSync(path.join(dir, "one/state.json")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(dir, "two/state.json")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(intermediate).isSymbolicLink(), true);
});

test("a dry one-shot run takes no lock", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir } = setup(t);
  fs.writeFileSync(path.join(dir, "seatgoblin.pid"), String(process.pid));

  const run = await startWatcher(dir, hub, { dry: true }).exited;
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /"dryRun":true/);
  assert.deepEqual(hub.posts, []);
  assert.equal(fs.readFileSync(path.join(dir, "seatgoblin.pid"), "utf8"), String(process.pid), "a dry run leaves even a stale pid alone");
  assert.equal(fs.existsSync(path.join(dir, "state.json")), false, "a dry run writes no ledger");
});

test("systemd retains the failure backstop without restarting paid, stopAt, or intentional signal exits", () => {
  const unit = fs.readFileSync(SERVICE, "utf8");
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^SuccessExitStatus=130 143$/m);
  assert.doesNotMatch(unit, /^Restart=always$/m);
});

// 15:30 UTC on the 11th is already the 12th in Tokyo and still the 11th in Los Angeles.
const straddle = "2026-12-11T15:30:00Z";

test("a rolling window follows each shop's own calendar day", async (t) => {
  const hub = await startHub(["19:00"], { on: "2026-12-12" });
  t.after(() => hub.close());
  const { dir } = setup(t, {
    shops: [
      { shop: SHOP, name: "Fake Shop", timezone: "Asia/Tokyo", targets: [{ days: 2 }] },
      { shop: "fake-shop-la", name: "LA Shop", timezone: "America/Los_Angeles", targets: [{ days: 2 }] },
    ],
  });

  const { code, output } = await startWatcher(dir, hub, { now: straddle }).exited;
  assert.equal(code, 0, output);
  assert.deepEqual(hub.asked(SHOP), ["2026-12-12", "2026-12-13"]);
  assert.deepEqual(hub.asked("fake-shop-la"), ["2026-12-11", "2026-12-12"]);
  // The 12th is open and lies in both windows, so both shops announce it.
  assert.deepEqual(hub.posts[0].embeds.map((post) => post.title), [
    `Fake Shop — ${humanDate("2026-12-12", "Asia/Tokyo")} · 19:00 · party of 2`,
    `LA Shop — ${humanDate("2026-12-12", "America/Los_Angeles")} · 19:00 · party of 2`,
  ]);
});

test("a window comes from the first selector that names the date", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  // The general rule starts at 20:00; the exact date before it opens at 18:00.
  const { dir } = setup(t, { targets: [{ date, after: "18:00" }, { days: 3, after: "20:00" }] });

  const { code, output } = await startWatcher(dir, hub).exited;
  assert.equal(code, 0, output);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  const window = hub.posts[0].embeds[0].fields.find((field) => field.name === "Window");
  assert.equal(window.value, "from 18:00");
});

test("a rolling window moves on at the shop's midnight and never asks for a passed date again", async (t) => {
  const hub = await startHub(["19:00"], { on: ["2026-12-12", "2026-12-13"] });
  t.after(() => hub.close());
  const { dir, seen } = setup(t, { targets: [{ days: 1 }] });

  // 18:00 in Tokyo on the 12th, then on the 13th: the same watch, one day on.
  const first = await startWatcher(dir, hub, { now: "2026-12-12T09:00:00Z" }).exited;
  assert.equal(first.code, 0, first.output);
  assert.deepEqual(hub.asked(SHOP), ["2026-12-12"]);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${humanDate("2026-12-12", "Asia/Tokyo")} · 19:00 · party of 2`]);
  assert.deepEqual(seen(), [slotKey({ provider: "tablecheck", shop: SHOP }, "2026-12-12", parseClock("19:00"), null, 2)]);

  hub.posts.length = 0;
  const second = await startWatcher(dir, hub, { now: "2026-12-13T09:00:00Z" }).exited;
  assert.equal(second.code, 0, second.output);
  assert.deepEqual(hub.asked(SHOP), ["2026-12-12", "2026-12-13"]);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${humanDate("2026-12-13", "Asia/Tokyo")} · 19:00 · party of 2`]);
  // The alert for the 13th is new, and the passed 12th no longer needs a record.
  assert.deepEqual(seen(), [slotKey({ provider: "tablecheck", shop: SHOP }, "2026-12-13", parseClock("19:00"), null, 2)]);
});

test("a shop whose last date has passed ends the watch", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir } = setup(t, { targets: [{ from: "2020-01-01", to: "2020-01-03" }] });

  const { code, output } = await startWatcher(dir, hub, { once: false }).exited;
  assert.equal(code, 0, output);
  assert.deepEqual(hub.titles(), ["Watcher started", "Watcher finished"]);
  assert.match(hub.posts[1].embeds[0].description, /Every configured date has passed/);
  assert.equal(hub.asked(SHOP).length, 0);
});

test("a rolling window with nothing to ask today keeps waiting", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  // A Thursday in Tokyo: the window holds today only, and today is not a Saturday.
  const { dir } = setup(t, { targets: [{ days: 1, weekdays: ["sat"] }] });

  const run = startWatcher(dir, hub, { once: false, now: "2026-12-10T03:00:00Z" });
  await waitFor(() => hub.titles().includes("Watcher started"), "the startup embed");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(run.child.exitCode, null, "the watcher left a watch that still has dates coming");
  assert.equal(hub.asked(SHOP).length, 0);

  run.child.kill("SIGINT");
  assert.equal((await run.exited).code, 130);
  assert.deepEqual(hub.titles(), ["Watcher started"]);
});

// Noon in Tokyo on Thursday 2026-12-10: every window below starts on that day.
const noon = "2026-12-10T03:00:00Z";
const december = (day) => `2026-12-${day}`;

test("at most four availability checks are in flight at once, and every one of them runs", async (t) => {
  const hub = await startHub([]);
  hub.delayMs = 20;
  t.after(() => hub.close());
  const { dir } = setup(t, { partySize: [1, 2, 3, 4], targets: [{ days: 10 }] });

  const { code, output } = await startWatcher(dir, hub, { now: noon }).exited;
  assert.equal(code, 0, output);
  // Every date from the 10th to the 19th, for each party size, exactly once.
  const expected = Array.from({ length: 10 }, (_, d) => Array.from({ length: 4 }, (_, party) => `${december(10 + d)} ${party + 1}`)).flat();
  assert.equal(new Set(hub.checks(SHOP)).size, 40, "a check ran twice");
  assert.deepEqual(hub.checks(SHOP), expected.sort(), "a check was skipped");
  assert.ok(hub.maxInFlight > 1, "the checks did not overlap");
  assert.ok(hub.maxInFlight <= 4, `${hub.maxInFlight} checks were in flight at once`);
});

test("a failed check is counted in its own place: the rest keep their date and party size", async (t) => {
  const hub = await startHub(["19:00"], { on: ["2026-12-11", "2026-12-14"] });
  hub.delayMs = 10;
  t.after(() => hub.close());
  const failed = new Set(["2026-12-10 1", "2026-12-11 2", "2026-12-13 1", "2026-12-14 1", "2026-12-15 2"]);
  hub.fail = (date, party) => failed.has(`${date} ${party}`);
  const { dir } = setup(t, { partySize: [1, 2], targets: [{ days: 6 }] });

  const { code, output } = await startWatcher(dir, hub, { now: noon }).exited;
  assert.equal(code, 0, output);
  // The 11th lost its party of 2 to a failure, and the 14th its party of 1.
  const [alert] = hub.posts[0].embeds;
  assert.equal(hub.posts[0].embeds.length, 1, "one shop's slots are one alert");
  assert.equal(alert.title, `Fake Shop — 2 tables from ${humanDate("2026-12-11", "Asia/Tokyo")}`);
  assert.deepEqual(alert.description.split("\n").filter((line) => !line.startsWith("**")), ["19:00 — party of 1", "19:00 — party of 2"]);
  assert.match(output, /"failed":5/);
});

test("a slow provider lane does not delay another provider's real watcher checks", async (t) => {
  const hub = await startHub([]);
  hub.delayMs = 100;
  t.after(() => hub.close());
  const { dir } = setup(t, {
    partySize: [1, 2, 3, 4, 5],
    shops: [
      { shop: SHOP, name: "Slow TableCheck", partySize: [1, 2, 3, 4, 5], targets: [{ date }] },
      { ...CULT, partySize: 2 },
    ],
  });

  const run = await startWatcher(dir, hub).exited;
  assert.equal(run.code, 0, run.output);
  const tablecheck = hub.queries.filter((query) => !query.operation);
  const cult = hub.queries.findIndex((query) => query.operation === "AvailabilitySearch");
  assert.ok(cult >= 0, "Dish Cult was checked");
  assert.ok(cult < hub.queries.indexOf(tablecheck[2]), "Dish Cult finished before the third delayed TableCheck request could start");
  assert.ok(hub.maxInFlight > 1, "a provider lane still overlaps its own shops");
  assert.ok(hub.maxInFlight <= 2, "a provider cannot consume all four global workers");
});

test("--once reports mixed observation counts and writes status, while dry-run writes neither status nor state", async (t) => {
  const hub = await startHub([]);
  hub.fail = (_date, party) => party === 1;
  t.after(() => hub.close());
  const { dir } = setup(t, { partySize: [1, 2] });
  const status = () => JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));

  const dry = await startWatcher(dir, hub, { dry: true }).exited;
  assert.equal(dry.code, 0, dry.output);
  const dryCheck = dry.output.trim().split("\n").map(JSON.parse).find((line) => line.event === "check");
  assert.deepEqual(
    Object.fromEntries(["planned", "complete", "partial", "failed", "disabled", "deferred"].map((key) => [key, dryCheck[key]])),
    { planned: 2, complete: 1, partial: 0, failed: 1, disabled: 0, deferred: 0 },
  );
  assert.equal(fs.existsSync(path.join(dir, "status.json")), false);
  assert.equal(fs.existsSync(path.join(dir, "state.json")), false);

  const run = await startWatcher(dir, hub).exited;
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(hub.titles(), ["Availability check incomplete"]);
  assert.match(hub.posts[0].embeds[0].description, /planned 2, complete 1, partial 0, failed 1, disabled 0, deferred 0/);
  assert.deepEqual(status().summary, { planned: 2, complete: 1, partial: 0, failed: 1, disabled: 0, deferred: 0 });
  assert.equal(status().version, 1);
  assert.equal(status().shops[0].health, "degraded");
  assert.equal(status().shops[0].consecutiveUnsuccessfulRounds, 1);
  assert.ok(Date.parse(status().freshUntil) > Date.parse(status().updatedAt));
  const text = fs.readFileSync(path.join(dir, "status.json"), "utf8");
  assert.doesNotMatch(text, /timetable HTTP|errors|webhook|cookie|booking_token|config\.json/);
});

test("a disabled --once observation is counted and never called a confirmed empty result", async (t) => {
  const hub = await startHub([]);
  hub.disabled = () => true;
  t.after(() => hub.close());
  const { dir } = setup(t);

  const run = await startWatcher(dir, hub).exited;
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(hub.titles(), ["Availability check incomplete"]);
  assert.match(hub.posts[0].embeds[0].description, /planned 1, complete 0, partial 0, failed 0, disabled 1, deferred 0/);
});

test("a wholly failed --once is incomplete and nonzero, not a crash or an empty result", async (t) => {
  const hub = await startHub([]);
  hub.fail = () => true;
  t.after(() => hub.close());
  const { dir } = setup(t);

  const run = await startWatcher(dir, hub).exited;
  assert.equal(run.code, 1, run.output);
  assert.deepEqual(hub.titles(), ["Availability check incomplete"]);
  assert.doesNotMatch(hub.posts[0].embeds[0].title, /No matching slots/);
  assert.match(hub.posts[0].embeds[0].description, /planned 1, complete 0, partial 0, failed 1, disabled 0, deferred 0/);
});

test("two real filtered Hot Pepper rounds stay healthy, --once is complete, and a terminal stop has no next check", async (t) => {
  const hub = await startHub([]);
  t.after(() => hub.close());
  const now = "2026-12-10T03:00:00Z";
  const { dir } = setup(t, {
    shops: [{ provider: "hotpepper", shop: "J123456789", name: "Filtered Shop", course: "d04", times: ["19:00"], targets: [{ date }] }],
  });
  const file = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.poll = { seconds: 120, jitter: 0, burst: null };
  config.stopAt = new Date(Date.parse(now) + 200_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(config));

  const run = await startWatcher(dir, hub, { once: false, now, fast: true }).exited;
  assert.equal(run.code, 0, run.output);
  assert.equal(hub.queries.filter((query) => query.operation === "hotpepper-stock").length, 2);
  assert.equal(hub.titles().includes("Availability degraded"), false);
  const status = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
  assert.deepEqual(status.summary, { planned: 1, complete: 1, partial: 0, failed: 0, disabled: 0, deferred: 0 });
  assert.equal(status.shops[0].health, "healthy");
  assert.equal(status.shops[0].consecutiveUnsuccessfulRounds, 0);
  assert.equal(status.shops[0].lastSuccessAt, status.shops[0].lastAttemptAt);
  assert.equal(status.shops[0].retryAt, null);
  assert.equal(status.nextCheckAt, null, "the terminal deadline is not advertised as another poll");

  hub.posts.length = 0;
  const once = await startWatcher(dir, hub, { now }).exited;
  assert.equal(once.code, 0, once.output);
  assert.deepEqual(hub.titles(), [noMatch]);
  assert.match(hub.posts[0].embeds[0].description, /planned 1, complete 1, partial 0, failed 0, disabled 0, deferred 0/);
});

test("persistent failures coalesce into one health digest, deferred rounds are counted, and recovery is reported", async (t) => {
  const other = "other-shop";
  const hub = await startHub([]);
  hub.fail = () => true;
  t.after(() => hub.close());
  const now = "2026-12-10T03:00:00Z";
  const { dir } = setup(t, {
    shops: [
      { shop: SHOP, name: "Fake Shop", targets: [{ date }] },
      { shop: other, name: "Other Shop", targets: [{ date }] },
    ],
  });
  const file = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.poll = { seconds: 15, jitter: 0, burst: null };
  config.stopAt = new Date(Date.parse(now) + 400_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(config));

  const run = startWatcher(dir, hub, { once: false, now, fast: true });
  t.after(() => run.child.kill("SIGKILL"));
  await waitFor(() => run.output().includes('"deferred":2'), "deferred observation counts");
  await waitFor(() => hub.titles().includes("Availability degraded"), "the coalesced degradation digest");
  const degraded = hub.posts.filter((post) => post.embeds[0].title === "Availability degraded");
  assert.equal(degraded.length, 1);
  assert.match(degraded[0].embeds[0].description, /Fake Shop/);
  assert.match(degraded[0].embeds[0].description, /Other Shop/);
  assert.equal(hub.titles().filter((title) => title === "Check failed" || title === "Watcher crashed").length, 0);
  const status = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
  assert.equal(status.summary.failed + status.summary.deferred, 2);
  assert.ok(Date.parse(status.nextCheckAt) > Date.parse(status.updatedAt), "ordinary rounds still publish their next check");
  assert.ok(status.shops.every((shop) => shop.health === "degraded" && shop.consecutiveUnsuccessfulRounds === 2));

  hub.fail = null;
  await waitFor(() => hub.titles().includes("Availability recovered"), "the recovery notice");
  const recovered = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
  assert.ok(recovered.shops.every((shop) => shop.health === "healthy"));
  assert.equal(hub.titles().filter((title) => title === "Availability recovered").length, 1);
  run.child.kill("SIGINT");
  assert.equal((await run.exited).code, 130);
});

test("a check that has grown past the shop's limit is refused before any request", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  // Loaded on the 10th, the 10th of December 2027 is the year-long window's last day: 366 checks.
  const { dir } = setup(t, { targets: [{ days: 366 }, { date: "2027-12-10" }] });
  // The clock steps back a day: the window leaves that date behind, for 367.
  hub.rewind = "2026-12-09T03:00:00Z";

  const run = startWatcher(dir, hub, { once: false, now: noon });
  await waitFor(() => hub.titles().includes("Check failed"), "the refused check");
  run.child.kill("SIGINT");
  assert.equal((await run.exited).code, 130);
  assert.equal(hub.asked(SHOP).length, 0);
  assert.match(
    hub.posts[1].embeds[0].description,
    /shops\[0\]: targets make 367 checks per cycle \(367 dates × 1 party sizes\); at most 366/,
  );
});

const evening = (day) => String(epochAt(day, "19:00", "Asia/Tokyo") / 1000);
const seat = (day) => slotKey({ provider: "tablecheck", shop: SHOP }, day, parseClock("19:00"), null, 2);
const eveningTitle = (day) => `Fake Shop — ${humanDate(day, "Asia/Tokyo")} · 19:00 · party of 2`;

test("checkout follows a rolling window as its dates come due, and attempts a date once", async (t) => {
  let open = ["2026-12-11", "2026-12-12"];
  const hub = await startHub(({ date: asked }) => (open.includes(asked) ? ["19:00"] : []), { on: ["2026-12-11", "2026-12-12", "2026-12-13"] });
  t.after(() => hub.close());
  const { dir, seen, attempted, checkouts, dispatched } = setup(t, { booking, targets: [{ days: 3 }] });

  // Noon on the 10th: the window holds the 10th, the 11th and the 12th. The
  // earliest open date is the one checked out; the rest are announced with it.
  const first = await startWatcher(dir, hub, { now: noon }).exited;
  assert.equal(first.code, 0, first.output);
  assert.deepEqual(hub.asked(SHOP), ["2026-12-10", "2026-12-11", "2026-12-12"]);
  assert.deepEqual(hub.alerts(), [attempting, eveningTitle("2026-12-11"), eveningTitle("2026-12-12")]);
  assertUnknownAlert(hub.posts[1]);
  assert.equal(hub.posts[1].embeds[1].color, COLORS.slot, "the 12th is an ordinary open-slot alert");
  assert.deepEqual(dispatched(), [`--provider tablecheck --shop ${SHOP} --date 2026-12-11 --epoch ${evening("2026-12-11")} --party 2`]);
  assert.deepEqual(attempted(), [seat("2026-12-11")]);
  assert.deepEqual(seen(), [seat("2026-12-11"), seat("2026-12-12")]);

  // The same day again: every date was announced or attempted.
  hub.posts.length = 0;
  const again = await startWatcher(dir, hub, { now: noon }).exited;
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(hub.titles(), [noMatch]);
  assert.equal(checkouts(), 1);

  // Noon on the 11th: the 13th has come due and is the only date left to attempt.
  open = [...open, "2026-12-13"];
  hub.posts.length = 0;
  const nextDay = await startWatcher(dir, hub, { now: "2026-12-11T03:00:00Z" }).exited;
  assert.equal(nextDay.code, 0, nextDay.output);
  assert.deepEqual(hub.asked(SHOP), [
    "2026-12-10", "2026-12-10",
    "2026-12-11", "2026-12-11", "2026-12-11",
    "2026-12-12", "2026-12-12", "2026-12-12",
    "2026-12-13",
  ]);
  assert.deepEqual(hub.titles(), [attempting, eveningTitle("2026-12-13")]);
  assertUnknownAlert(hub.posts[1]);
  assert.deepEqual(dispatched(), [
    `--provider tablecheck --shop ${SHOP} --date 2026-12-11 --epoch ${evening("2026-12-11")} --party 2`,
    `--provider tablecheck --shop ${SHOP} --date 2026-12-13 --epoch ${evening("2026-12-13")} --party 2`,
  ]);
  assert.equal(checkouts(), 2, "the 11th was not attempted twice");
  assert.deepEqual(attempted(), [seat("2026-12-11"), seat("2026-12-13")]);
  assert.deepEqual(seen(), [seat("2026-12-11"), seat("2026-12-12"), seat("2026-12-13")]);
});

test("checkout follows a range's remaining dates, after an undelivered warning", async (t) => {
  let open = ["2026-12-10", "2026-12-11"];
  const hub = await startHub(({ date: asked }) => (open.includes(asked) ? ["12:00", "19:00"] : []), { on: ["2026-12-10", "2026-12-11", "2026-12-12"] });
  t.after(() => hub.close());
  // The window applies to every date the range stands for: lunch is never a slot.
  const { dir, seen, attempted, pending, checkouts, dispatched } = setup(t, {
    booking,
    targets: [{ from: "2026-12-10", to: "2026-12-12", after: "18:00" }],
  });

  // Noon on the 10th. The checkout fails, and Discord rejects the warning.
  hub.reply = 404;
  const first = await startWatcher(dir, hub, { now: noon }).exited;
  assert.equal(first.code, 1, first.output);
  assert.deepEqual(hub.asked(SHOP), ["2026-12-10", "2026-12-11", "2026-12-12"]);
  assert.deepEqual(hub.alerts(), [attempting, eveningTitle("2026-12-10"), eveningTitle("2026-12-11"), "Watcher crashed"]);
  assertUnknownAlert(hub.posts[1]);
  assert.deepEqual(dispatched(), [`--provider tablecheck --shop ${SHOP} --date 2026-12-10 --epoch ${evening("2026-12-10")} --party 2`]);
  assert.deepEqual(attempted(), [seat("2026-12-10")]);
  assert.deepEqual(pending().map((record) => record.date), ["2026-12-10"]);

  // Noon on the 11th: the 10th is no longer asked for, the 11th has lost its
  // seat, the 12th has one, and the warning left over from the 10th is
  // delivered before that checkout.
  hub.reply = 204;
  open = ["2026-12-12"];
  hub.posts.length = 0;
  const nextDay = await startWatcher(dir, hub, { now: "2026-12-11T03:00:00Z" }).exited;
  assert.equal(nextDay.code, 0, nextDay.output);
  assert.deepEqual(hub.asked(SHOP), ["2026-12-10", "2026-12-11", "2026-12-11", "2026-12-12", "2026-12-12"]);
  assert.deepEqual(hub.titles(), [eveningTitle("2026-12-10"), attempting, eveningTitle("2026-12-12")]);
  assertUnknownAlert(hub.posts[0]);
  assertUnknownAlert(hub.posts[2]);
  assert.deepEqual(dispatched(), [
    `--provider tablecheck --shop ${SHOP} --date 2026-12-10 --epoch ${evening("2026-12-10")} --party 2`,
    `--provider tablecheck --shop ${SHOP} --date 2026-12-12 --epoch ${evening("2026-12-12")} --party 2`,
  ]);
  assert.deepEqual(pending(), []);
  // The passed 10th leaves the ledger once its warning is delivered.
  assert.deepEqual(attempted(), [seat("2026-12-12")]);
  assert.deepEqual(seen(), [seat("2026-12-12")]);

  hub.posts.length = 0;
  const again = await startWatcher(dir, hub, { now: "2026-12-11T03:00:00Z" }).exited;
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(hub.titles(), [noMatch], "neither the warning nor the attempt repeats");
  assert.equal(checkouts(), 2);
});

// Slot lifecycle: a seating seen, then missing, then gone after a second
// absence at least 60 s later, alerts once more when it returns.
const iso = (ms) => new Date(ms).toISOString();
const title = (party = 2) => `Fake Shop — ${day} · 19:00 · party of ${party}`;
const AGAIN = /^\*\*Available again\*\*/;

/** Announce the 19:00 seating, then confirm it gone over two empty polls; returns the start instant. */
async function seenThenGone(dir, hub, setOpen, { checkout } = {}) {
  const now = Date.now();
  setOpen(["19:00"]);
  await startWatcher(dir, hub, { now: iso(now), checkout }).exited;
  setOpen([]);
  await startWatcher(dir, hub, { now: iso(now + 1000) }).exited;
  await startWatcher(dir, hub, { now: iso(now + 65_000) }).exited;
  return now;
}

test("a confirmed reopening alerts once as available again, persisted across restarts, and a dry run writes nothing", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, observation } = setup(t);
  // A state saved before observations existed loads as none yet.
  writeState(dir, {});
  const file = path.join(dir, "state.json");
  const now = Date.now();

  await startWatcher(dir, hub, { now: iso(now) }).exited;
  assert.deepEqual(hub.titles(), [title()]);
  assert.equal(observation().status, "available");

  open = [];
  const beforeDry = fs.readFileSync(file, "utf8");
  await startWatcher(dir, hub, { dry: true, now: iso(now + 500) }).exited;
  assert.equal(fs.readFileSync(file, "utf8"), beforeDry, "a dry absence does not touch the state");

  hub.posts.length = 0;
  await startWatcher(dir, hub, { now: iso(now + 1000) }).exited;
  assert.equal(observation().status, "missing", "an empty one-shot persists its absence");
  await startWatcher(dir, hub, { now: iso(now + 65_000) }).exited;
  assert.equal(observation().status, "gone", "a restarted watcher confirms the earlier absence");
  assert.deepEqual(hub.titles(), [noMatch, noMatch]);

  open = ["19:00"];
  hub.posts.length = 0;
  const reopened = await startWatcher(dir, hub, { now: iso(now + 66_000) }).exited;
  assert.equal(reopened.code, 0, reopened.output);
  assert.deepEqual(hub.titles(), [title()]);
  assert.match(hub.posts[0].embeds[0].description, AGAIN);
  assert.equal(hub.posts[0].embeds[0].color, COLORS.slot);
  assert.deepEqual(observation(), { key: key(2, "19:00"), status: "available", absentSince: null, reopenPending: false });

  hub.posts.length = 0;
  await startWatcher(dir, hub, { now: iso(now + 67_000) }).exited;
  assert.deepEqual(hub.titles(), [noMatch], "the delivered reopening does not repeat");
});

test("two absences less than 60 seconds apart do not make a slot reopen", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, observation } = setup(t);
  const now = Date.now();

  await startWatcher(dir, hub, { now: iso(now) }).exited;
  open = [];
  for (const at of [now + 1000, now + 30_000]) {
    await startWatcher(dir, hub, { now: iso(at) }).exited;
    assert.equal(observation().status, "missing");
  }
  open = ["19:00"];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { now: iso(now + 31_000) }).exited;
  assert.deepEqual(hub.titles(), [noMatch]);
  assert.equal(observation().status, "available");
  assert.equal(observation().reopenPending, false);
});

test("a failed reopening delivery retries without resetting its observation", async (t) => {
  let open;
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, observation, seen } = setup(t);
  const now = await seenThenGone(dir, hub, (times) => (open = times));

  open = ["19:00"];
  hub.reply = 404;
  hub.posts.length = 0;
  const rejected = await startWatcher(dir, hub, { now: iso(now + 66_000) }).exited;
  assert.equal(rejected.code, 1, rejected.output);
  assert.match(hub.posts[0].embeds[0].description, AGAIN);
  assert.equal(observation().reopenPending, true);
  assert.deepEqual(seen(), [key(2, "19:00")]);

  hub.reply = 204;
  hub.posts.length = 0;
  await startWatcher(dir, hub, { now: iso(now + 67_000) }).exited;
  assert.deepEqual(hub.titles(), [title()]);
  assert.match(hub.posts[0].embeds[0].description, AGAIN);
  assert.equal(observation().reopenPending, false);
});

// A delivered, attempted seating that is now gone, with its checkout warning
// for `parties` still undelivered.
function seedGoneWithPendingWarning(dir, parties) {
  const keys = parties.map((party) => key(party, "19:00"));
  writeState(dir, {
    seen: keys,
    attempted: [key(parties[0], "19:00")],
    pending: [{ ...pendingAlert, keys: [keys[0]], parties: [parties[0]] }],
    observations: keys.map((k) => ({ key: k, status: "gone", absentSince: Date.now(), reopenPending: false })),
  });
}

test("delivering an old pending warning does not acknowledge an undelivered reopening, which never re-enables checkout", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, observation, pending, checkouts } = setup(t, { booking });
  seedGoneWithPendingWarning(dir, [2]);
  const now = Date.now();

  hub.reply = 404;
  assert.equal((await startWatcher(dir, hub, { now: iso(now) }).exited).code, 1);
  assert.match(hub.posts.findLast((post) => post.embeds[0].title === title()).embeds[0].description, /^\*\*Available again\*\* · Checkout not confirmed/);
  assert.equal(observation().reopenPending, true);

  // The seating is missing again when the webhook recovers: only the old warning goes out.
  open = [];
  hub.reply = 204;
  hub.posts.length = 0;
  assert.equal((await startWatcher(dir, hub, { now: iso(now + 1000) }).exited).code, 0);
  assert.deepEqual(hub.titles(), [title()]);
  assertUnknownAlert(hub.posts[0]);
  assert.deepEqual(pending(), []);
  assert.equal(observation().reopenPending, true, "the old warning presented no reopening");

  open = ["19:00"];
  hub.posts.length = 0;
  assert.equal((await startWatcher(dir, hub, { now: iso(now + 2000) }).exited).code, 0);
  assert.match(hub.posts[0].embeds[0].description, /^\*\*Available again\*\* · Checkout not confirmed/);
  assert.equal(observation().reopenPending, false);
  assert.equal(checkouts(), 0, "reopening never re-enables checkout");
});

test("a merged pending party cannot acknowledge an absent party's reopening", async (t) => {
  let parties = [1];
  const hub = await startHub(({ party }) => (parties.includes(party) ? ["19:00"] : []));
  t.after(() => hub.close());
  const { dir, observation, pending } = setup(t, { partySize: [1, 2], booking });
  seedGoneWithPendingWarning(dir, [1, 2]);
  const now = Date.now();

  // Party 1 reopens while the webhook refuses.
  hub.reply = 404;
  await startWatcher(dir, hub, { now: iso(now) }).exited;
  assert.equal(observation(1).reopenPending, true);

  // Party 2 reopens and carries party 1's pending key; party 1 is absent.
  parties = [2];
  hub.reply = 204;
  hub.posts.length = 0;
  assert.equal((await startWatcher(dir, hub, { now: iso(now + 1000) }).exited).code, 0);
  assert.match(hub.posts[0].embeds[0].description, /^\*\*Checkout not confirmed\*\* · available again for party of 2/);
  assert.deepEqual(pending(), []);
  assert.equal(observation(2).reopenPending, false);
  assert.equal(observation(1).reopenPending, true, "party 2 did not present party 1's reopening");

  parties = [1, 2];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { now: iso(now + 2000) }).exited;
  assert.match(hub.posts[0].embeds[0].description, AGAIN);
  assert.equal(observation(1).reopenPending, false);
  hub.posts.length = 0;
  await startWatcher(dir, hub, { now: iso(now + 3000) }).exited;
  assert.deepEqual(hub.titles(), [noMatch]);
});

test("a failed party request cannot make that party's slot gone", async (t) => {
  let open;
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, observation } = setup(t, { partySize: [1, 2] });
  const now = Date.now();
  open = ["19:00"];
  await startWatcher(dir, hub, { now: iso(now) }).exited;
  open = [];
  hub.fail = (date, party) => party === 1;
  await startWatcher(dir, hub, { now: iso(now + 1000) }).exited;
  await startWatcher(dir, hub, { now: iso(now + 65_000) }).exited;
  assert.equal(observation(1).status, "available");
  assert.equal(observation(2).status, "gone");

  open = ["19:00"];
  hub.fail = null;
  hub.posts.length = 0;
  await startWatcher(dir, hub, { now: iso(now + 66_000) }).exited;
  assert.deepEqual(hub.titles(), [title()], "only party 2 reopened");
  assert.match(hub.posts[0].embeds[0].description, AGAIN);
});

test("a new party merged with a reopened one names the party that came back", async (t) => {
  let open;
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, observation } = setup(t, { partySize: 1 });
  const now = await seenThenGone(dir, hub, (times) => (open = times));

  // Party 2 is newly configured and sorts first; party 1 carries the reopening.
  setPartySizes(dir, [2, 1]);
  open = ["19:00"];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { now: iso(now + 66_000) }).exited;
  assert.deepEqual(hub.titles(), [title("1 or 2")]);
  assert.match(hub.posts[0].embeds[0].description, /^\*\*New table\*\* · available again for party of 1 ·/);
  for (const party of [1, 2]) assert.equal(observation(party).reopenPending, false);
});

for (const kind of ["fail", "disabled", "malformed"]) {
  test(`a ${kind} answer never counts as an absence`, async (t) => {
    let open = ["19:00"];
    const hub = await startHub(() => open);
    t.after(() => hub.close());
    const { dir, observation } = setup(t);
    const now = Date.now();
    await startWatcher(dir, hub, { now: iso(now) }).exited;

    open = [];
    hub[kind] = () => true;
    for (const at of [now + 1000, now + 65_000]) {
      const run = await startWatcher(dir, hub, { now: iso(at) }).exited;
      assert.equal(run.code, kind === "disabled" ? 0 : 1, run.output);
      assert.equal(observation().status, "available");
    }
    hub[kind] = null;
    open = ["19:00"];
    hub.posts.length = 0;
    await startWatcher(dir, hub, { now: iso(now + 66_000) }).exited;
    assert.deepEqual(hub.titles(), [noMatch], "an uninterrupted positive is not a reopening");
  });
}

test("a seating outside the window or held back by a filter is not absent", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, observation } = setup(t, { targets: [{ date, after: "18:00", before: "20:00" }] });
  const file = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  const now = Date.now();
  await startWatcher(dir, hub, { now: iso(now) }).exited;

  for (const shop of [
    { ...config.shops[0], targets: [{ date, after: "20:00", before: "21:00" }] },
    { ...config.shops[0], filter: { minNoticeHours: 1000 } },
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...config, shops: [shop] }));
    for (const at of [now + 1000, now + 65_000]) await startWatcher(dir, hub, { now: iso(at) }).exited;
    assert.equal(observation().status, "available");
  }
  fs.writeFileSync(file, JSON.stringify(config));
  hub.posts.length = 0;
  await startWatcher(dir, hub, { now: iso(now + 66_000) }).exited;
  assert.deepEqual(hub.titles(), [noMatch]);
});

test("reopening keeps the attempted and paid-unknown booking guards", async (t) => {
  let open;
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, attempted, unknown, checkouts } = setup(t, { booking: paidBooking });
  const now = await seenThenGone(dir, hub, (times) => (open = times), { checkout: "1" });
  assert.equal(checkouts(), 1);
  assert.equal(unknown().length, 1);

  open = ["19:00"];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0", now: iso(now + 66_000) }).exited;
  assert.equal(checkouts(), 1, "a reopened seating cannot trigger another checkout");
  assert.deepEqual(attempted(), [key(2, "19:00")]);
  assert.equal(unknown().length, 1);
  assert.deepEqual(hub.titles(), [paused, title()]);
  assert.match(hub.posts[1].embeds[0].description, /^\*\*Available again\*\* · Payment outcome unknown/);
});

test("dateless offer scans never create or age slot observations", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open, { offers: [PRODUCT] });
  t.after(() => hub.close());
  const { dir, state, values } = setupMixed(t);
  const now = Date.parse(OFFER_NOW);
  const statuses = () => state().observations.map((record) => [record.key, record.status]);

  await startWatcher(dir, hub, { now: OFFER_NOW }).exited;
  assert.deepEqual(statuses(), [[key(2, "19:00"), "available"]]);
  open = [];
  for (const [at, status] of [[now + 1000, "missing"], [now + 65_000, "gone"]]) {
    await startWatcher(dir, hub, { now: iso(at) }).exited;
    assert.deepEqual(statuses(), [[key(2, "19:00"), status]]);
    assert.equal(values()[OFFER_KEY], 3);
  }
});
