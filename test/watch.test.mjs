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
import { openCheckoutClaim } from "../src/claims.mjs";
import { openState } from "../src/state.mjs";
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

if (process.argv[1]?.endsWith("/watch.mjs") && process.env.FAKE_CHECKOUT_SPAWN_ERROR) {
  process.execPath = process.env.FAKE_CHECKOUT_SPAWN_ERROR;
}

if (process.argv[1]?.endsWith("/watch.mjs") && process.env.FAKE_CLAIM_ATTACH_ERROR) {
  const renameSync = fs.renameSync;
  let failed = false;
  fs.renameSync = (...args) => {
    if (!failed && args[0].includes("/claims/checkout.json.")) {
      failed = true;
      throw new Error("fake claim attachment failure");
    }
    return renameSync(...args);
  };
}

if (process.argv[1]?.endsWith("/watch.mjs") && process.env.FAKE_DELETE_CLAIM_BEFORE_TAKE) {
  const writeFileSync = fs.writeFileSync;
  let deleted = false;
  fs.writeFileSync = (file, data, options) => {
    // The operator reconciles the migrated claim after openState's queue check,
    // immediately before the watcher's fresh exclusive claim create.
    if (!deleted && String(file) === process.env.FAKE_DELETE_CLAIM_BEFORE_TAKE && options?.flag === "wx") {
      deleted = true;
      fs.rmSync(file, { force: true });
    }
    return writeFileSync(file, data, options);
  };
}

if (process.argv[1]?.endsWith("/watch.mjs") && process.env.FAKE_FAST_POLL) {
  const setTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay = 0, ...args) => {
    // Only the configured 15-second poll and this test's two failure backoffs;
    // leave provider request timeouts and other timers at their real durations.
    const fast = delay === 60_000 || delay === 120_000 || (delay >= 14_000 && delay <= 15_000);
    return setTimeout(callback, fast ? Number(process.env.FAKE_POLL_MS || 25) : delay, ...args);
  };
}

if (process.argv[1]?.endsWith("/book.mjs") && process.env.FAKE_REAL_BOOK) {
  fs.appendFileSync(process.env.FAKE_CHECKOUT_LOG, "checkout " + process.argv.slice(2).join(" ") + "\n");
  fs.writeFileSync(process.env.FAKE_CHECKOUT_PID, String(process.pid));
}

if (process.argv[1]?.endsWith("/book.mjs") && !process.env.FAKE_REAL_BOOK) {
  fs.appendFileSync(process.env.FAKE_CHECKOUT_LOG, "checkout " + process.argv.slice(2).join(" ") + "\n");
  // Card details or a payment switch the watcher did not pass on came from a .env.
  if (process.env.CARD_NUMBER || process.env.AUTO_PAY) fs.writeFileSync(process.env.FAKE_CHECKOUT_LOG + ".env", "");
  const exit = process.env.FAKE_CHECKOUT_EXIT;
  // Ignore SIGTERM before the pid file tells the test the child is up.
  if (exit === "ignore") process.on("SIGTERM", () => {});
  fs.writeFileSync(process.env.FAKE_CHECKOUT_PID, String(process.pid));
  // A waiting checkout exits with the code a test writes to its release file.
  if (exit === "wait") {
    const release = process.env.FAKE_CHECKOUT_LOG + ".release";
    while (!fs.existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 20));
    process.exit(Number(fs.readFileSync(release, "utf8")));
  }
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
async function startHub(times = ["19:00"], { on = date, zones = {}, offers = [], cult = [], resy = false } = {}) {
  // Every timetable request, as the shop and date it asked about.
  const queries = [];
  const posts = [];
  const bookings = [];
  const heldPosts = new Set();
  // `reply` is switched by a test: an error status, or `null` to leave the
  // request hanging so the watcher is stuck inside a delivery. `rewind` puts the
  // clock header on every reply. `delayMs` holds each timetable reply, and
  // `fail`, `disabled` and `malformed` name the (date, party) checks to answer
  // with an error, a disabled shop, or an unreadable timetable.
  const hub = { reply: 204, rewind: null, delayMs: 0, fail: null, disabled: null, malformed: null, inFlight: 0, maxInFlight: 0 };
  const server = http.createServer((req, res) => {
    if (resy && req.url.includes("/3/book")) {
      bookings.push(req.url);
      res.setHeader("content-type", "application/json");
      req.resume();
      return req.on("end", () => res.end(JSON.stringify({ reservation_id: 1 })));
    }
    if (resy && req.url.includes("/3/details")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ book_token: { value: "bt" }, payment: { config: { type: "free" } } }));
    }
    if (resy && req.url.includes("/4/find")) {
      const url = new URL(req.url, "http://x");
      const day = url.searchParams.get("day");
      const serving = typeof times === "function" ? times({ shop: "123", date: day }) : times;
      const slots = serving.map((time) => ({ date: { start: `${day} ${time}:00` }, size: { min: 1, max: 4 }, config: { type: "free", token: "cfg" } }));
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ results: { venues: [{ venue: { url_slug: "fake", location: { time_zone: "Asia/Tokyo" } }, slots }] } }));
    }
    if (req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const post = JSON.parse(body);
        posts.push(post);
        const reply = typeof hub.reply === "function" ? hub.reply(post) : hub.reply;
        if (reply === null) {
          heldPosts.add(res);
          res.on("close", () => heldPosts.delete(res));
          return;
        }
        if (hub.rewind) res.setHeader("x-fake-rewind", hub.rewind);
        res.writeHead(reply).end();
      });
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
      queries.push({ shop: slug, date, party: Number(url.searchParams.get("covers")) });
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
    bookings,
    releasePosts: () => {
      for (const res of heldPosts) if (!res.destroyed) res.writeHead(204).end();
      heldPosts.clear();
    },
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
    // The config's checkout claim, or null when no checkout holds it.
    claim: () => openCheckoutClaim(path.join(dir, "state.json")).read(),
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

// The stub checkout fails without paying unless a test says otherwise, so the
// checkout claim is released and only the seatings gate the next run.
function startWatcher(dir, hub, { checkout = "4", once = true, webhook = true, dry = false, now = null, config = "config.json", realBook = false, spawnError = false, attachError = false, deleteMigratedClaim = false, fastPoll = false } = {}) {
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
        ...(realBook ? { FAKE_REAL_BOOK: "1" } : {}),
        ...(spawnError ? { FAKE_CHECKOUT_SPAWN_ERROR: path.join(dir, "missing-runtime") } : {}),
        ...(attachError ? { FAKE_CLAIM_ATTACH_ERROR: "1" } : {}),
        ...(deleteMigratedClaim ? {
          FAKE_DELETE_CLAIM_BEFORE_TAKE: path.join(fs.realpathSync(dir), "claims", "checkout.json"),
        } : {}),
        ...(fastPoll ? { FAKE_FAST_POLL: "1", FAKE_POLL_MS: String(fastPoll === true ? 25 : fastPoll) } : {}),
        ...(now ? { FAKE_NOW: now } : {}),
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

async function waitFor(read, description, timeout = 10_000) {
  for (const deadline = Date.now() + timeout; Date.now() < deadline; ) {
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
const paused = "Automatic checkout paused — outcome unknown";
const off = "Automatic checkout off";
const running = "Automatic checkout waiting — a checkout is running";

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

/** Leave the checkout claim of an interrupted paid checkout of tomorrow's 19:00. */
function seedUnknown(dir) {
  openCheckoutClaim(path.join(dir, "state.json")).take({
    provider: "tablecheck", shop: SHOP, date, time: "19:00", epoch: epochAt(date, "19:00", "Asia/Tokyo") / 1000,
    timezone: "Asia/Tokyo", pay: true, status: "unknown",
  });
}

test("old unknown payments pause checkout one at a time through the documented delete and restart recovery", async (t) => {
  let open = ["19:00", "20:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });
  const file = path.join(dir, "state.json");
  const paid = { provider: "tablecheck", shop: SHOP, date, seconds: parseClock("19:00"), mode: null, epoch: 1, party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-10T00:00:00.000Z" };
  const later = { ...paid, shop: "later-shop", createdAt: "2026-12-11T00:00:00.000Z" };
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY_STATE, attempted: [key(2, "19:00")], unknown: [later, paid] }));

  for (const migrated of [true, false]) {
    hub.posts.length = 0;
    const run = await startWatcher(dir, hub, { checkout: "0" }).exited;
    assert.equal(run.code, 0, run.output);
    if (migrated) {
      assert.equal(run.output.match(/"event":"state-migrated"/g).length, 1, run.output);
      assert.match(run.output, /"event":"state-migration-deferred".*"shop":"later-shop"/);
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).unknown.length, 1, "the second unknown remains on disk");
    } else {
      assert.doesNotMatch(run.output, /state-migrat/, "a restart with a claim migrates nothing again");
    }
    // The attempted 19:00 is announced; the fresh 20:00 alerts once, without a checkout.
    assert.deepEqual(hub.titles(), [paused, migrated ? `Fake Shop — ${day} · 20:00 · party of 2` : noMatch]);
    assert.match(hub.posts[0].embeds[0].description, /Fake Shop.* · 19:00.*claims\/checkout\.json/s);
    assert.equal(claim().status, "unknown");
    assert.equal(claim().shop, SHOP, "the earliest record is the claim");
    assert.equal(checkouts(), 0);
  }

  // Reconcile the claim Discord names, delete it, and restart. The second old
  // unknown must become the next pause before any fresh slot can check out.
  fs.rmSync(path.join(dir, "claims", "checkout.json"));
  hub.posts.length = 0;
  const second = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(second.code, 0, second.output);
  assert.equal(claim().shop, "later-shop");
  assert.equal(claim().status, "unknown");
  assert.equal(checkouts(), 0, "resolving the first unknown did not re-arm checkout");
  assert.match(second.output, /"event":"state-migrated".*"shop":"later-shop"/);
  assert.deepEqual(hub.titles(), [paused, noMatch]);
  assert.equal("unknown" in JSON.parse(fs.readFileSync(file, "utf8")), false);

  // Only after both are reconciled does a new seating check out.
  fs.rmSync(path.join(dir, "claims", "checkout.json"));
  open = ["21:00"];
  hub.posts.length = 0;
  const rearmed = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(rearmed.code, 0, rearmed.output);
  assert.equal(checkouts(), 1);
  assert.equal(claim().status, "booked");
  assert.deepEqual(hub.titles(), [attempting]);
});

test("running watchers remigrate a queued unknown after claim deletion instead of checking out", { timeout: 50_000 }, async (t) => {
  let open = [];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.poll = { from: "00:00", to: "23:59", seconds: 15, jitter: 0, burst: null };
  fs.writeFileSync(configFile, JSON.stringify(config));
  const unknown = {
    provider: "tablecheck", shop: SHOP, date, seconds: parseClock("19:00"), mode: null,
    epoch: epochAt(date, "19:00", "Asia/Tokyo") / 1000, party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-10T00:00:00.000Z",
  };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ ...EMPTY_STATE, unknown: [unknown, { ...unknown, shop: "later-shop", createdAt: "2026-12-11T00:00:00.000Z" }] }));

  // Both daemons load the deferred queue, then the operator reconciles and
  // deletes the active claim without restarting either one.
  const daemons = [startWatcher(dir, hub, { once: false, checkout: "0" }), startWatcher(dir, hub, { once: false, checkout: "0" })];
  t.after(() => { for (const daemon of daemons) daemon.child.kill("SIGKILL"); });
  await waitFor(() => daemons.every((daemon) => daemon.output().includes('"event":"check"')), "both daemons' first checks");
  assert.equal(claim().shop, SHOP);
  fs.rmSync(path.join(dir, "claims", "checkout.json"));
  open = ["19:00"];

  await waitFor(() => checkouts() > 0 || claim()?.shop === "later-shop", "the queued migration or an unsafe checkout", 25_000);
  assert.equal(checkouts(), 0, "neither racing watcher checked out while an older unknown was queued");
  assert.equal(claim().shop, "later-shop");
  assert.equal(claim().status, "unknown");
  await waitFor(() => hub.titles().filter((title) => title === paused).length >= 3, "the mid-run migration warning");
  assert.equal(hub.titles().filter((title) => title === paused).length, 3, "two startup warnings and one mid-run migration warning");
  const checks = () => daemons.reduce((sum, daemon) => sum + (daemon.output().match(/"event":"check"/g) ?? []).length, 0);
  const before = checks();
  await waitFor(() => checks() > before, "another poll without a new migration", 25_000);
  assert.equal(hub.titles().filter((title) => title === paused).length, 3, "later polls do not repeat the migration warning");
  for (const daemon of daemons) daemon.child.kill("SIGTERM");
  for (const daemon of daemons) assert.ok([0, 143].includes((await daemon.exited).code));
});

test("a running daemon preserves runtime corruption and never checks out after claim deletion until the queue is repaired", { timeout: 70_000 }, async (t) => {
  let open = [];
  const hub = await startHub(() => open, { resy: true });
  t.after(() => hub.close());
  const shop = { provider: "resy", shop: "123", name: "Fake Resy", targets: [{ date }] };
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking, shops: [shop] });
  fs.writeFileSync(path.join(dir, "resy.session.json"), JSON.stringify({ token: "offline-fake-token" }), { mode: 0o600 });
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.poll = { from: "00:00", to: "23:59", seconds: 15, jitter: 0, burst: null };
  fs.writeFileSync(configFile, JSON.stringify(config));
  const file = path.join(dir, "state.json");
  const older = {
    provider: "resy", shop: "older", date, seconds: parseClock("19:00"), mode: null,
    epoch: epochAt(date, "19:00", "Asia/Tokyo") / 1000, party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-10T00:00:00.000Z",
  };
  const next = { ...older, shop: "next", createdAt: "2026-12-11T00:00:00.000Z" };
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY_STATE, unknown: [older, next] }));

  const daemon = startWatcher(dir, hub, { once: false, realBook: true, checkout: "0", fastPoll: true });
  t.after(() => daemon.child.kill("SIGKILL"));
  await waitFor(() => daemon.output().includes('"event":"check"') && claim()?.shop === "older", "the daemon's initial migration");
  const broken = JSON.stringify({ ...EMPTY_STATE, unknown: [next] }).slice(0, -1);
  fs.writeFileSync(file, broken);
  await waitFor(() => daemon.output().includes('"event":"check-failed"') && daemon.output().includes("invalid JSON"), "the first corrupt runtime save", 25_000);
  assert.equal(fs.readFileSync(file, "utf8"), broken, "the failed save did not overwrite the damaged queue");

  // Deleting the reconciled claim cannot turn an unreadable queue into a free
  // checkout window. The next poll reaches the same fail-closed save.
  fs.rmSync(path.join(dir, "claims", "checkout.json"));
  open = ["20:00"];
  const failures = () => daemon.output().match(/"event":"check-failed"/g)?.length ?? 0;
  const before = failures();
  await waitFor(() => failures() > before, "the post-deletion corrupt save", 25_000);
  assert.equal(fs.readFileSync(file, "utf8"), broken, "the unknown queue remains in the damaged file for repair");
  assert.equal(checkouts(), 0, "no checkout child started");
  assert.equal(hub.bookings.length, 0, "no provider reservation or payment mutation");
  assert.equal(claim(), null, "no fresh claim was taken before the readable queue check");

  fs.writeFileSync(file, JSON.stringify({ ...EMPTY_STATE, unknown: [next] }));
  await waitFor(() => checkouts() > 0 || claim()?.shop === "next", "recovery after queue repair", 25_000);
  assert.equal(checkouts(), 0, "repair remigrates the older unknown instead of checking out");
  assert.equal(hub.bookings.length, 0);
  assert.equal(claim().status, "unknown");
  daemon.child.kill("SIGTERM");
  assert.equal((await daemon.exited).code, 143);
});

test("an after-take queue check survives deletion stress and symlinked configs without a provider mutation", { timeout: 50_000 }, async (t) => {
  const hub = await startHub(["20:00"], { resy: true });
  t.after(() => hub.close());
  for (let run = 0; run < 8; run++) {
    const shop = { provider: "resy", shop: "123", name: "Fake Resy", targets: [{ date }] };
    const { dir, claim, checkouts, state } = setup(t, { booking: paidBooking, shops: [shop] });
    fs.writeFileSync(path.join(dir, "resy.session.json"), JSON.stringify({ token: "offline-fake-token" }), { mode: 0o600 });
    const file = path.join(dir, "state.json");
    const unknown = {
      provider: "resy", shop: "older", date, seconds: parseClock("19:00"), mode: null,
      epoch: epochAt(date, "19:00", "Asia/Tokyo") / 1000, party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-10T00:00:00.000Z",
    };
    const next = { ...unknown, shop: "next", createdAt: "2026-12-11T00:00:00.000Z" };
    fs.writeFileSync(file, JSON.stringify({ ...EMPTY_STATE, unknown: [unknown, next] }));
    const ledger = openCheckoutClaim(file);
    openState(file, ledger, { warn() {} });
    assert.equal(ledger.read().shop, "older");
    assert.deepEqual(state().unknown.map((record) => record.shop), ["next"]);

    let runDir = dir;
    if (run % 2) {
      runDir = `${dir}-alias`;
      fs.symlinkSync(dir, runDir, "dir");
      t.after(() => fs.rmSync(runDir, { force: true }));
    }
    hub.posts.length = 0;
    const result = await startWatcher(runDir, hub, {
      checkout: "0", realBook: true, deleteMigratedClaim: true, config: path.join(runDir, "config.json"),
    }).exited;
    assert.equal(result.code, 0, result.output);
    assert.equal(checkouts(), 0, `run ${run}: no checkout child started`);
    assert.equal(hub.bookings.length, 0, `run ${run}: no provider reservation or payment`);
    assert.equal(claim().shop, "next");
    assert.equal(claim().status, "unknown");
    assert.equal(claim().pid, null);
    assert.equal(claim().startedAt, next.createdAt);
    assert.equal("unknown" in state(), false);
    assert.deepEqual(hub.titles(), [paused, paused, `Fake Resy — ${day} · 20:00 · party of 2`], `run ${run}: startup and the next mid-run unknown each warn once`);
  }
});

test("a malformed state refuses startup, preserves the file, and blocks checkout", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { booking: paidBooking });
  const file = path.join(dir, "state.json");
  const broken = [
    ['{"seen":[],"attempted":[],"unknown":[', /invalid JSON/],
    // An old checkout entry that cannot be read is not dropped: it may be a payment.
    [JSON.stringify({ ...EMPTY_STATE, unknown: [{ provider: "tablecheck" }] }), /unknown\[0\]/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [`tablecheck:${SHOP}|${date}`] }), /seen\[0\] is not a supported slot key/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [`tablecheck:${SHOP}|2027-02-29|68400|2`] }), /seen\[0\] is not a supported slot key/],
    [JSON.stringify({ ...EMPTY_STATE, pending: {} }), /pending must be an array/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [], values: { "area|baseline": 1 } }), /values\["area\|baseline"\] is not a supported observation/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [], values: { "area|channels": "3" } }), /values\["area\|channels"\] is not a supported observation/],
    [JSON.stringify({ ...EMPTY_STATE, seen: [], values: { "area|2026-12-20|offer": -1 } }), /is not a supported observation/],
    // A file an older watcher wrote: no pending, values or updatedAt.
    [JSON.stringify({ seen: [key(2, "19:00")] }), /pending must be an array/],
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
  const { dir, seen, claim } = setup(t, { booking });

  const { code, output } = await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(code, 0, output);
  assert.deepEqual(hub.titles(), [attempting, `Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[1]);
  assert.deepEqual(seen(), [key(2, "19:00")]);
  assert.equal(claim().status, "unknown", "exit 1 keeps the claim");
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

test("only a paying shop passes --pay to its checkout", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const hold = setup(t, { booking });
  await startWatcher(hold.dir, hub).exited;
  assert.doesNotMatch(hold.dispatched()[0], /--pay/);
  const paid = setup(t, { booking: paidBooking });
  await startWatcher(paid.dir, hub).exited;
  assert.match(paid.dispatched()[0], / --pay$/);
});

test("the real watcher hands its claim to the real book CLI and settles only that checkout", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open, { resy: true });
  t.after(() => hub.close());
  const shop = { provider: "resy", shop: "123", name: "Fake Resy", targets: [{ date }] };
  const { dir, claim, checkouts, dispatched } = setup(t, { booking: paidBooking, shops: [shop] });
  fs.writeFileSync(path.join(dir, "resy.session.json"), JSON.stringify({ token: "offline-fake-token" }), { mode: 0o600 });

  const run = startWatcher(dir, hub, { checkout: "0", realBook: true });
  const first = await run.exited;
  assert.equal(first.code, 0, first.output);
  assert.equal(hub.bookings.length, 1, "the real book CLI confirmed against the loopback provider");
  assert.match(dispatched()[0], /--provider resy .*--pay$/);
  assert.equal(checkouts(), 1);
  assert.equal(claim().status, "booked");
  assert.equal(claim().pid, run.child.pid, "the watcher, not its child, owns settlement");
  assert.equal(claim().childPid, Number(fs.readFileSync(path.join(dir, "checkout.pid"), "utf8")));
  assert.ok(claim().childStart);
  assert.equal(claim().exitCode, 0);

  open = ["20:00"];
  hub.posts.length = 0;
  const second = await startWatcher(dir, hub, { checkout: "0", realBook: true }).exited;
  assert.equal(second.code, 0, second.output);
  assert.equal(hub.bookings.length, 1, "the kept claim blocks a second real checkout");
  assert.equal(checkouts(), 1);
  assert.deepEqual(hub.titles(), [off, `Fake Resy — ${day} · 20:00 · party of 2`]);
});

test("a failed checkout spawn settles its claim unknown instead of stranding it unsettled", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });

  const run = await startWatcher(dir, hub, { spawnError: true }).exited;
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /"event":"booking-spawn-failed"/);
  assert.equal(checkouts(), 0, "the checkout executable never started");
  assert.equal(claim().status, "unknown");
  assert.equal(claim().exitCode, null);
});

test("a claim attachment failure leaves the child supervised and settled", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });

  const run = await startWatcher(dir, hub, { checkout: "1", attachError: true }).exited;
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /"event":"booking-claim-attach-failed".*fake claim attachment failure/);
  assert.equal(checkouts(), 1);
  assert.equal(claim().status, "unknown");
  assert.equal(claim().exitCode, 1);
});

test("a real read-only provider prepare settles as prepared, not held", async (t) => {
  const hub = await startHub(["19:00"], { resy: true });
  t.after(() => hub.close());
  const shop = { provider: "resy", shop: "123", name: "Fake Resy", targets: [{ date }] };
  const { dir, claim } = setup(t, { booking, shops: [shop] });
  fs.writeFileSync(path.join(dir, "resy.session.json"), JSON.stringify({ token: "offline-fake-token" }), { mode: 0o600 });

  const first = await startWatcher(dir, hub, { realBook: true }).exited;
  assert.equal(first.code, 0, first.output);
  assert.equal(hub.bookings.length, 0, "prepare never confirms a reservation");
  assert.equal(claim().status, "prepared");

  hub.posts.length = 0;
  const second = await startWatcher(dir, hub, { realBook: true }).exited;
  assert.equal(second.code, 0, second.output);
  assert.deepEqual(hub.titles(), [off, noMatch]);
  assert.match(hub.posts[0].embeds[0].description, /prepared a checkout/);
  assert.doesNotMatch(hub.posts[0].embeds[0].description, /made a hold/);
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
  const { dir, seen, claim } = setup(t, { partySize: [1, 2], booking });

  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.deepEqual(hub.titles(), [attempting, `Fake Shop — ${day} · 20:00 · party of 1 or 2`]);
  assert.deepEqual(seen(), [key(1, "19:00"), key(2, "19:00"), key(1, "20:00"), key(2, "20:00")]);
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
  assert.deepEqual(hub.titles(), [paused, noMatch]);
  assert.equal(checkouts(), 1);
});

test("one previously attempted party size blocks checkout for the merged seating", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, claim, checkouts } = setup(t, { partySize: 1, booking });

  await startWatcher(dir, hub, { webhook: false }).exited;

  const config = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  config.partySize = [1, 2];
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
  hub.posts.length = 0;
  await startWatcher(dir, hub).exited;

  assert.equal(checkouts(), 1);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 1 or 2`]);
  assertUnknownAlert(hub.posts[0]);
  assert.deepEqual(seen(), [key(1, "19:00"), key(2, "19:00")]);
});

test("a paid announced party blocks a newly configured party at the same seating", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { partySize: 1, booking: paidBooking });

  await startWatcher(dir, hub, { checkout: "0" }).exited;
  setPartySizes(dir, [1, 2]);
  // Only the seating, not the kept claim, is what blocks it here.
  fs.rmSync(path.join(dir, "claims", "checkout.json"));
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;

  assert.equal(checkouts(), 1);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  assert.equal(hub.posts[0].embeds[0].color, COLORS.slot);
});

test("a party that opens after another party was announced cannot check out the same seating", async (t) => {
  let secondPartyOpen = false;
  const hub = await startHub(({ party }) => party === 1 || secondPartyOpen ? ["19:00"] : []);
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { partySize: [1, 2], booking });

  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(checkouts(), 1);
  secondPartyOpen = true;
  // Only the seating, not the kept claim, is what blocks it here.
  fs.rmSync(path.join(dir, "claims", "checkout.json"));
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;

  assert.equal(checkouts(), 1);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  assert.equal(hub.posts[0].embeds[0].color, COLORS.slot);
});

test("a Tokyo global date cannot prune New York's current-day attempt", async (t) => {
  // 00:30 on Dec 12 in Tokyo is still 10:30 on Dec 11 in New York.
  const now = "2026-12-11T15:30:00Z";
  const ny = "ny-shop";
  const hub = await startHub(() => ["19:00"], { on: "2026-12-12", zones: { [ny]: "America/New_York" } });
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { booking });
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
  writeState(dir, { seen: [attemptedKey] });

  // The first run saves the ledger; a second one reads it back after pruning.
  for (let run = 1; run <= 2; run++) {
    hub.posts.length = 0;
    // A known-unpaid exit releases the claim, so only the seatings gate the second run.
    const result = await startWatcher(dir, hub, { now, checkout: "4" }).exited;
    assert.equal(result.code, 0, result.output);
    // Only the Tokyo shop has work left: New York's 19:00 was already attempted.
    assert.deepEqual(
      hub.titles(),
      run === 1 ? [attempting, `Fake Shop — Sat, Dec 12 · 19:00 · party of 2`] : [noMatch],
      "New York's slot is neither re-announced nor re-attempted",
    );
    assert.equal(checkouts(), 1);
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
  const { dir, seen, claim } = setup(t, { shops: [{ shop: SHOP, name: "Fake Shop", targets: [{ date }] }, CULT] });

  const run = await startWatcher(dir, hub).exited;
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(hub.alerts(), [seatTitle("Fake Shop", 2), seatTitle("Fake Cult", 2)]);
  assert.deepEqual(seen(), [slotKey({ provider: "dishcult", shop: SHOP }, date, parseClock("19:00"), "instant", 2), key(2, "19:00")]);

  hub.posts.length = 0;
  await startWatcher(dir, hub).exited;
  assert.deepEqual(hub.alerts(), [noMatch]);
});

test("a booking keeps the claim, so nothing on the config checks out again until it is deleted", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  // The stub exits 0 without charging anything.
  const { dir, seen, claim, checkouts } = setup(t, { booking: paidBooking });

  const first = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(first.code, 0, first.output);
  assert.deepEqual(seen(), [key(2, "19:00")]);
  assert.equal(claim().status, "booked");

  // Even a manual restart must not produce a later open-slot alert or pay again.
  hub.posts.length = 0;
  const second = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(second.code, 0, second.output);
  assert.deepEqual(hub.titles(), [off, noMatch]);
  assert.equal(checkouts(), 1);

  // A new time only alerts, and says once why it did not check out.
  open = ["20:00"];
  hub.posts.length = 0;
  const paused = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(paused.code, 0, paused.output);
  assert.deepEqual(hub.titles(), [off, `Fake Shop — ${day} · 20:00 · party of 2`]);
  assert.match(paused.output, /"event":"checkout-paused".*checkout\.json.*"status":"booked"/);
  assert.equal(checkouts(), 1);

  fs.rmSync(path.join(dir, "claims", "checkout.json"));
  open = ["21:00"];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.deepEqual(hub.titles(), [attempting]);
  assert.equal(checkouts(), 2, "deleting the claim re-arms checkout");
});

test("a paid pre-auth failure clears its unknown record", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, claim } = setup(t, { booking: paidBooking });

  await startWatcher(dir, hub, { checkout: "3" }).exited;
  assert.equal(claim(), null);
  assertUnknownAlert(hub.posts[1]);
});

test("a known-unpaid paid checkout releases the claim and another time can book after restart", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });

  await startWatcher(dir, hub, { checkout: "4" }).exited;
  assert.equal(claim(), null, "nothing was charged, so checkout is not paused");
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
  assert.equal(claim().status, "booked");
});

test("a multiline 3-D Secure contradiction keeps paid-unknown and blocks a second paid attempt after restart", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });

  // The real local-fake book regression exits 2 for raw multiline innerText
  // containing both confirmation and decline/failure evidence, never 4 or 0.
  await startWatcher(dir, hub, { checkout: "2" }).exited;
  assert.equal(claim()?.status, "unknown", "the contradictory challenge outcome is not resolved");
  assert.equal(checkouts(), 1);
  assertPaidUnknownAlert(hub.posts[1]);

  open = ["20:00"];
  hub.posts.length = 0;
  const restart = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(restart.code, 0, restart.output);
  assert.equal(checkouts(), 1, "the restart cannot start another paid checkout");
  assert.equal(claim()?.status, "unknown");
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 20:00 · party of 2`]);
});

test("a complete URL with explicit not-yet-booked text keeps paid-unknown and blocks another time after restart", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });

  // book.mjs exits 1 for /reserve/complete plus bare "not yet booked", never 4.
  await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(claim()?.status, "unknown");
  assertPaidUnknownAlert(hub.posts[1]);

  open = ["19:00", "20:00"];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(checkouts(), 1, "the new time must not start a paid child");
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 20:00 · party of 2`]);
  assert.equal(claim()?.status, "unknown", "Discord delivery is not payment resolution");

  open = [];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.deepEqual(hub.titles(), [paused, noMatch]);
  assert.equal(claim()?.status, "unknown", "an absent slot does not resolve the attempt");
  assert.equal(checkouts(), 1);
});

test("confirmation plus contradictory payment failure keeps paid-unknown and blocks a second attempt", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });

  // The real local-fake book regression exits 1 for this contradictory page.
  await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(claim()?.status, "unknown");
  assert.equal(checkouts(), 1);

  open = ["20:00"];
  hub.posts.length = 0;
  const restart = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(restart.code, 0, restart.output);
  assert.equal(checkouts(), 1, "the contradictory outcome cannot clear the paid-unknown guard");
  assert.equal(claim()?.status, "unknown");
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 20:00 · party of 2`]);
});

for (const signal of ["SIGTERM", "SIGKILL"]) {
  test(`${signal} during paid checkout keeps the claim as unknown and pauses a different time`, async (t) => {
    let open = ["19:00"];
    const hub = await startHub(() => open);
    t.after(() => hub.close());
    const { dir, claim, checkouts } = setup(t, { booking: paidBooking });

    const run = startWatcher(dir, hub, { checkout: "hang" });
    const checkoutPid = await hangingCheckout(t, dir);
    run.child.kill(signal);
    const first = await run.exited;
    assert.equal(first.code, signal === "SIGKILL" ? null : 143, first.output);
    // SIGTERM ends the child and settles the claim; SIGKILL leaves it as the checkout started it.
    assert.equal(claim()?.status, signal === "SIGKILL" ? "started" : "unknown");
    if (signal === "SIGKILL") {
      process.kill(checkoutPid, "SIGKILL");
      await waitFor(() => dead(checkoutPid), "the orphaned checkout to die");
    }

    open = ["20:00"];
    hub.posts.length = 0;
    await startWatcher(dir, hub, { checkout: "0" }).exited;
    assert.equal(checkouts(), 1);
    // The undelivered warning first, then the new time as a plain alert.
    assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 19:00 · party of 2`, `Fake Shop — ${day} · 20:00 · party of 2`]);
    assertPaidUnknownAlert(hub.posts[1]);
    assert.match(hub.posts[2].embeds[0].description, /New table/);
    assert.equal(checkouts(), 1);
  });
}

test("deleting the claim of a verified attempt restores booking for another time", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });

  await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(claim()?.status, "unknown");
  // The documented recovery: delete the claim the startup alert names.
  fs.rmSync(path.join(dir, "claims", "checkout.json"));

  open = ["20:00"];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "4" }).exited;
  assert.equal(checkouts(), 2);
  assert.equal(claim(), null);
  assert.deepEqual(hub.titles(), [attempting, `Fake Shop — ${day} · 20:00 · party of 2`]);
});

test("an unknown claim warns on startup even when its slot is absent", async (t) => {
  const hub = await startHub([]);
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });
  seedUnknown(dir);

  const run = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.match(run.output, /"event":"checkout-claimed".*"status":"unknown"/);
  assert.deepEqual(hub.titles(), [paused, noMatch]);
  assert.match(hub.posts[0].embeds[0].description, /may have created a reservation or payment/);
  assert.match(hub.posts[0].embeds[0].description, /Automatic checkout is off for this config/);
  assert.match(hub.posts[0].embeds[0].description, /check your bookings with the provider, then delete `[^`]*claims\/checkout\.json`/);
  assert.equal(claim()?.status, "unknown");
  assert.equal(checkouts(), 0);
});

test("an unknown claim pauses checkout for every shop and date on the config", async (t) => {
  const otherDate = localParts(Date.now() + 2 * 86_400_000, "Asia/Tokyo").date;
  const hub = await startHub(["20:00"], { on: [date, otherDate] });
  t.after(() => hub.close());
  const { dir, seen, claim, checkouts } = setup(t, { booking: paidBooking });
  seedUnknown(dir);
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.shops[0].targets.push({ date: otherDate });
  config.shops.push({ shop: "other-shop", name: "Other Shop", targets: [{ date }] });
  fs.writeFileSync(configFile, JSON.stringify(config));

  const run = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(run.code, 0, run.output);
  assert.equal(checkouts(), 0);
  assert.equal(hub.titles()[0], paused);
  assert.equal(seen().length, 3, "every new slot still alerts");
  assert.equal(run.output.match(/"event":"checkout-paused"/g).length, 1, "the pause is logged once");
  assert.equal(claim().status, "unknown");
});

test("a failed checkout without a webhook retries only its alert after restart", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, claim, checkouts } = setup(t, { booking });

  const run = await startWatcher(dir, hub, { webhook: false }).exited;
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /notify-skipped/);
  assert.deepEqual(seen(), [key(2, "19:00")], "a tried seating is announced when it is claimed");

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
  const { dir, seen, claim, checkouts } = setup(t, { booking });

  hub.reply = 404;
  const run = await startWatcher(dir, hub).exited;
  assert.equal(run.code, 1, run.output);
  assert.deepEqual(hub.titles(), [attempting, `Fake Shop — ${day} · 19:00 · party of 2`, "Watcher crashed"]);
  assert.deepEqual(seen(), [key(2, "19:00")], "a tried seating is announced when it is claimed");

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

test("a long-running watcher's save preserves another run's webhook-500 payment-unknown alert", { timeout: 40_000 }, async (t) => {
  let open = [];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, state, checkouts } = setup(t, { booking: paidBooking });
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.poll = { from: "00:00", to: "23:59", seconds: 15, jitter: 0, burst: null };
  fs.writeFileSync(configFile, JSON.stringify(config));

  const daemon = startWatcher(dir, hub, { once: false });
  t.after(() => daemon.child.kill("SIGKILL"));
  await waitFor(() => daemon.output().includes('"event":"check"'), "the daemon's first empty check");

  // A separate one-shot pays, then Discord rejects its durable unknown alert.
  open = ["19:00"];
  hub.reply = (post) => JSON.stringify(post).includes("Payment outcome unknown") ? 500 : 204;
  const failed = await startWatcher(dir, hub, { checkout: "1" }).exited;
  assert.equal(failed.code, 1, failed.output);
  assert.equal(checkouts(), 1);

  // The daemon started before that alert existed. Its next ordinary state save
  // must carry it forward instead of erasing it with its older in-memory state.
  open = ["20:00"];
  await waitFor(() => (state().observations ?? []).some((record) => record.key === key(2, "20:00")), "the daemon's next state save", 20_000);
  assert.equal(state().pending.length, 1);
  assert.equal(state().pending[0].unknown, true);
  assert.equal(state().pending[0].seconds, parseClock("19:00"));
  assert.equal(state().seen.includes(key(2, "20:00")), false, "the adopted alert's failed delivery blocks the fresh alert");
  daemon.child.kill("SIGTERM");
  assert.equal((await daemon.exited).code, 143);

  open = [];
  hub.reply = 204;
  hub.posts.length = 0;
  const retry = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(retry.code, 0, retry.output);
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 19:00 · party of 2`]);
  assertPaidUnknownAlert(hub.posts[1]);
  assert.deepEqual(state().pending, [], "delivery, not another writer, clears the alert");
  assert.equal(checkouts(), 1);
});

test("a running watcher prunes a carried expired disk alert so restart neither reposts it nor lets it block checkout", { timeout: 40_000 }, async (t) => {
  let open = [];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, state, pending, checkouts } = setup(t, { booking: paidBooking });
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.poll = { from: "00:00", to: "23:59", seconds: 15, jitter: 0, burst: null };
  fs.writeFileSync(configFile, JSON.stringify(config));

  const daemon = startWatcher(dir, hub, { once: false, checkout: "4", fastPoll: true });
  t.after(() => daemon.child.kill("SIGKILL"));
  await waitFor(() => daemon.output().includes('"event":"check"'), "the daemon's first empty check");

  // Another writer adds an already-expired durable alert after this daemon
  // opened state. Its next prune+save must not carry that disk record back.
  const expiredDate = localParts(Date.now() - 86_400_000, "Asia/Tokyo").date;
  const expired = {
    keys: [slotKey({ provider: "tablecheck", shop: SHOP }, expiredDate, parseClock("18:00"), null, 2)],
    provider: "tablecheck",
    shop: SHOP,
    name: "Fake Shop",
    date: expiredDate,
    seconds: parseClock("18:00"),
    mode: null,
    epoch: epochAt(expiredDate, "18:00", "Asia/Tokyo") / 1000,
    parties: [2],
    timezone: "Asia/Tokyo",
    url: LINK,
    unknown: true,
  };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ ...state(), pending: [expired] }));
  open = ["19:00"];
  await waitFor(() => hub.titles().includes(`Fake Shop — ${day} · 19:00 · party of 2`), "the fresh checkout alert", 20_000);
  assert.equal(checkouts(), 1);
  await waitFor(() => pending().length === 0, "the fresh alert's delivery save");
  assert.deepEqual(pending(), [], "prune expires the carried disk copy, not only the in-memory copy");

  daemon.child.kill("SIGTERM");
  assert.equal((await daemon.exited).code, 143);

  // With no webhook, a resurrected pending alert would fail before this fresh
  // checkout. A clean restart instead checks out normally and never reposts it.
  open = ["20:00"];
  hub.posts.length = 0;
  const restart = await startWatcher(dir, hub, { checkout: "4", webhook: false }).exited;
  assert.equal(restart.code, 0, restart.output);
  assert.equal(checkouts(), 2, "the expired alert does not block the next checkout");
  assert.deepEqual(pending().map((record) => record.date), [date], "only the fresh no-webhook checkout remains pending");
  assert.deepEqual(hub.posts, [], "no expired alert is reposted");
});

test("a failed checkout alert retries after its slot closes and clears only after delivery", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, seen, claim, pending, checkouts } = setup(t, { booking });

  hub.reply = 404;
  const first = await startWatcher(dir, hub).exited;
  assert.equal(first.code, 1, first.output);
  assert.equal(checkouts(), 1);
  assert.deepEqual(seen(), [key(2, "19:00")], "a tried seating is announced when it is claimed");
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
  const { dir, seen, claim, pending, values, checkouts } = setupMixed(t, booking, [pendingAlert]);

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
  const { dir, claim, values } = setupMixed(t, paidBooking);

  const run = await startWatcher(dir, hub, { checkout: "0", now: OFFER_NOW }).exited;
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(hub.titles(), [attempting, offerTitle]);
  assert.match(run.output, /"event":"booked"/);
  assert.equal(claim().status, "booked");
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
  const { dir, state, claim, checkouts } = setup(t, { booking: paidBooking });

  hub.reply = 404;
  // A known-unpaid exit releases the claim, so B may check out once A is alerted.
  const first = await startWatcher(dir, hub, { checkout: "4" }).exited;
  assert.equal(first.code, 1, first.output);
  assert.equal(checkouts(), 1);
  assert.equal(claim(), null);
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
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`, "Watcher crashed"]);
  assertUnknownAlert(hub.posts[0]);
  assert.equal(state().pending.length, 1);
  assert.equal(claim(), null);

  hub.reply = 204;
  hub.posts.length = 0;
  const delivered = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(delivered.code, 0, delivered.output);
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`, "Booking now — Other Shop"]);
  assertUnknownAlert(hub.posts[0]);
  assert.equal(checkouts(), 2, "B checks out only after A's alert succeeds");
  assert.deepEqual(state().pending, []);
  assert.equal(claim().status, "booked");
  assert.ok(state().seen.includes(key(2, "19:00")));
  assert.ok(state().seen.includes(slotKey({ provider: "tablecheck", shop: other }, date, parseClock("20:00"), null, 2)));

  hub.posts.length = 0;
  const quiet = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(quiet.code, 0, quiet.output);
  assert.deepEqual(hub.titles(), [off, noMatch], "A's successful delivery is not duplicated");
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
  const { dir, state, claim, checkouts } = setup(t, { partySize: [1, 2], booking: paidBooking });
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.shops.push({ shop: other, name: "Other Shop", targets: [{ date }] });
  fs.writeFileSync(configFile, JSON.stringify(config));

  hub.reply = 404;
  // A known-unpaid exit releases the claim, so B may check out once A is alerted.
  const first = await startWatcher(dir, hub, { checkout: "4" }).exited;
  assert.equal(first.code, 1, first.output);
  assert.equal(checkouts(), 1);
  assert.deepEqual(state().seen, [key(1, "19:00")], "a tried seating is announced when it is claimed");
  assert.equal(state().pending.length, 1);
  assert.equal(claim(), null);

  // Only A's party 2 is visible now. Its party-1 pending alert must merge into
  // that seating, while B remains a fresh, eligible paid checkout.
  firstRun = false;
  hub.reply = 204;
  hub.posts.length = 0;
  const retry = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(retry.code, 0, retry.output);
  assert.equal(checkouts(), 2, "fresh B checks out after A's pending alert");
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 1 or 2`, "Booking now — Other Shop"]);
  assertUnknownAlert(hub.posts[0]);
  assert.deepEqual(state().pending, []);
  assert.deepEqual(state().seen, [
    key(1, "19:00"), key(2, "19:00"),
    slotKey({ provider: "tablecheck", shop: other }, date, parseClock("20:00"), null, 1), slotKey({ provider: "tablecheck", shop: other }, date, parseClock("20:00"), null, 2),
  ]);
  assert.equal(claim().status, "booked");

  hub.posts.length = 0;
  const quiet = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(quiet.code, 0, quiet.output);
  assert.equal(checkouts(), 2);
  assert.deepEqual(hub.titles(), [off, noMatch], "neither party variant of A is announced twice");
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
  const { dir, state, claim, checkouts } = setup(t, { booking: paidBooking });
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.shops.push({ shop: other, name: "Other Shop", targets: [{ date }] });
  fs.writeFileSync(configFile, JSON.stringify(config));

  hub.reply = 404;
  // A known-unpaid exit releases the claim, so B may check out once A is alerted.
  const first = await startWatcher(dir, hub, { checkout: "4" }).exited;
  assert.equal(first.code, 1, first.output);
  assert.equal(checkouts(), 1);
  assert.equal(state().pending.length, 1);
  assert.equal(claim(), null);

  firstRun = false;
  hub.posts.length = 0;
  const retry = await startWatcher(dir, hub, { checkout: "0", webhook: false }).exited;
  assert.equal(retry.code, 1, retry.output);
  assert.match(retry.output, /pending.*DISCORD_WEBHOOK_URL|DISCORD_WEBHOOK_URL.*pending/);
  assert.equal(checkouts(), 1, "B cannot check out while A's delivery has no transport");
  assert.deepEqual(state().seen, [key(2, "19:00")], "a tried seating is announced when it is claimed");
  assert.equal(state().pending.length, 1);
  assert.equal(claim(), null);
  assert.deepEqual(hub.posts, []);
});

test("SIGTERM during a failed checkout's alert leaves it eligible for alert retry only", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, claim, checkouts } = setup(t, { booking });

  // The checkout is over and its slot is not yet announced when the stop lands.
  const run = startWatcher(dir, hub);
  await waitFor(() => hub.posts.length >= 1, "the checkout attempt");
  hub.reply = null;
  await waitFor(() => hub.posts.length >= 2, "the slot alert");
  run.child.kill("SIGTERM");
  const { code, output } = await run.exited;
  assert.equal(code, 143, output);
  assert.deepEqual(seen(), [key(2, "19:00")], "a tried seating is announced when it is claimed");

  hub.reply = 204;
  hub.posts.length = 0;
  await startWatcher(dir, hub).exited;
  assert.deepEqual(hub.titles(), [`Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[0]);
  assert.equal(checkouts(), 1);
});

test("SIGKILL during a checkout keeps a live orphan blocked, then recovers a dead one as unknown", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, seen, claim, checkouts } = setup(t, { partySize: [1, 2], booking: paidBooking });

  const run = startWatcher(dir, hub, { checkout: "hang" });
  const checkoutPid = await hangingCheckout(t, dir);
  run.child.kill("SIGKILL");
  assert.equal((await run.exited).code, null, "the watcher survived SIGKILL");
  assert.deepEqual(seen(), [key(1, "19:00"), key(2, "19:00")], "a tried seating is announced when it is claimed");
  assert.equal(claim()?.status, "started", "the paid attempt outlives the process that made it");
  assert.equal(claim()?.childPid, checkoutPid);
  assert.ok(claim()?.childStart, "the child's kernel start identity survives the watcher");

  hub.posts.length = 0;
  const orphan = await startWatcher(dir, hub).exited;
  assert.equal(orphan.code, 0, orphan.output);
  assert.deepEqual(hub.titles(), [running, noMatch]);
  assert.match(hub.posts[0].embeds[0].description, new RegExp(`is running \\(pid ${checkoutPid}\\)`));
  assert.doesNotMatch(hub.posts[0].embeds[0].description, /delete/i, "a live orphan never gets delete advice");
  assert.equal(checkouts(), 1, "the restarted watcher did not charge beside the orphan");

  process.kill(checkoutPid, "SIGKILL");
  await waitFor(() => dead(checkoutPid), "the orphaned checkout to die");
  hub.posts.length = 0;
  const deadOrphan = await startWatcher(dir, hub).exited;
  assert.equal(deadOrphan.code, 0, deadOrphan.output);
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 19:00 · party of 1 or 2`]);
  assertPaidUnknownAlert(hub.posts[1]);
  assert.equal(checkouts(), 1);
});

test("an orphaned hold-only pending alert survives a live orphan and is adopted after its child dies", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, pending, checkouts } = setup(t, { booking });

  const holder = startWatcher(dir, hub, { checkout: "hang" });
  const checkoutPid = await hangingCheckout(t, dir);
  holder.child.kill("SIGKILL");
  assert.equal((await holder.exited).code, null);
  assert.equal(pending().length, 1);
  assert.equal(pending()[0].unknown, false);

  // The live orphan still owns delivery. Another watcher neither adopts nor
  // drops its ordinary hold-only alert while saving its own observations.
  hub.posts.length = 0;
  const live = await startWatcher(dir, hub).exited;
  assert.equal(live.code, 0, live.output);
  assert.deepEqual(hub.titles(), [running, noMatch]);
  assert.equal(pending().length, 1, "the live orphan's alert survives another writer");
  assert.equal(checkouts(), 1);

  process.kill(checkoutPid, "SIGKILL");
  await waitFor(() => dead(checkoutPid), "the orphaned hold-only checkout to die");
  hub.posts.length = 0;
  const adopted = await startWatcher(dir, hub).exited;
  assert.equal(adopted.code, 0, adopted.output);
  assert.deepEqual(hub.titles(), [paused, `Fake Shop — ${day} · 19:00 · party of 2`]);
  assertUnknownAlert(hub.posts[1]);
  assert.deepEqual(pending(), [], "adoption delivers and clears the orphaned alert");
  assert.equal(checkouts(), 1);
});

for (const claimChange of ["keep", "delete", "unknown"]) {
  test(`a replacement daemon adopts a stopped orphan's alert without restart when its claim is ${claimChange}`, { timeout: 40_000 }, async (t) => {
    const { dir, claim, pending, checkouts } = setup(t, { booking: paidBooking });
    let replacement = false;
    let siblingInjected = false;
    const hub = await startHub(() => {
      if (replacement && claimChange === "keep" && !siblingInjected) {
        siblingInjected = true;
        const disk = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
        const sibling = {
          ...disk.pending[0],
          keys: [key(2, "20:00")],
          seconds: parseClock("20:00"),
          epoch: epochAt(date, "20:00", "Asia/Tokyo") / 1000,
        };
        fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ ...disk, pending: [...disk.pending, sibling] }));
      }
      return ["19:00"];
    });
    t.after(() => hub.close());

    const holder = startWatcher(dir, hub, { checkout: "hang" });
    const checkoutPid = await hangingCheckout(t, dir);
    holder.child.kill("SIGKILL");
    assert.equal((await holder.exited).code, null);
    assert.equal(pending().length, 1);
    hub.posts.length = 0;

    const configFile = path.join(dir, "config.json");
    const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
    config.poll = { from: "00:00", to: "23:59", seconds: 15, jitter: 0, burst: null };
    fs.writeFileSync(configFile, JSON.stringify(config));
    replacement = true;
    const daemon = startWatcher(dir, hub, { once: false, checkout: "0", fastPoll: true });
    t.after(() => daemon.child.kill("SIGKILL"));
    await waitFor(() => daemon.output().includes('"event":"check"') && (claimChange !== "keep" || siblingInjected), "the replacement's first poll");
    assert.equal(hub.titles().filter((title) => title === running).length, 1, "the live orphan is reported at startup");
    assert.equal(pending().length, claimChange === "keep" ? 2 : 1, "the live orphan and an unrelated sibling remain on disk");
    assert.equal(hub.titles().filter((title) => title.includes("20:00")).length, 0, "the sibling is not broadly adopted");

    process.kill(checkoutPid, "SIGKILL");
    if (claimChange === "delete") fs.rmSync(path.join(dir, "claims", "checkout.json"));
    if (claimChange === "unknown") fs.writeFileSync(path.join(dir, "claims", "checkout.json"), JSON.stringify({ ...claim(), status: "unknown" }));
    await waitFor(() => dead(checkoutPid), "the orphaned checkout to die");

    const originalTitle = `Fake Shop — ${day} · 19:00 · party of 2`;
    await waitFor(() => hub.titles().filter((title) => title === originalTitle).length === 1 &&
      pending().length === (claimChange === "keep" ? 1 : 0), "the stopped orphan's delivery", 20_000);
    assertPaidUnknownAlert(hub.posts.find((post) => post.embeds[0].title === originalTitle));
    assert.equal(hub.titles().filter((title) => title === paused).length, claimChange === "delete" ? 0 : 1, "the stopped claim warns once");
    assert.equal(hub.titles().filter((title) => title.includes("20:00")).length, 0, "only the stopped checkout's alert is delivered");
    if (claimChange === "keep") {
      assert.equal(pending()[0].seconds, parseClock("20:00"), "the unrelated sibling remains pending");
      assert.equal(claim().status, "started", "the dead orphan's claim remains fail-closed");
      assert.equal(claim().childPid, checkoutPid);
    } else if (claimChange === "unknown") {
      assert.equal(claim().status, "unknown");
    } else {
      assert.equal(claim(), null);
    }
    assert.equal(checkouts(), 1, "no replacement checkout starts beside or after the orphan");

    const checks = () => daemon.output().match(/"event":"check"/g)?.length ?? 0;
    const before = checks();
    await waitFor(() => checks() > before, "a later poll without another transition", 20_000);
    assert.equal(hub.titles().filter((title) => title === originalTitle).length, 1, "delivery is not duplicated");
    assert.equal(hub.titles().filter((title) => title === paused).length, claimChange === "delete" ? 0 : 1, "the paused warning is not repeated");
    daemon.child.kill("SIGTERM");
    assert.equal((await daemon.exited).code, 143);
  });
}

test("a live owner keeps exclusive delivery after settling unknown; its death permits one adoption", { timeout: 40_000 }, async (t) => {
  const hub = await startHub(["19:00"]);
  t.after(() => hub.close());
  const { dir, claim, pending, checkouts } = setup(t, { booking: paidBooking });
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.poll = { from: "00:00", to: "23:59", seconds: 15, jitter: 0, burst: null };
  fs.writeFileSync(configFile, JSON.stringify(config));

  const owner = startWatcher(dir, hub, { once: false, checkout: "wait", fastPoll: true });
  const checkoutPid = await hangingCheckout(t, dir);
  const sibling = startWatcher(dir, hub, { once: false, checkout: "0", fastPoll: true });
  t.after(() => {
    owner.child.kill("SIGKILL");
    sibling.child.kill("SIGKILL");
  });
  await waitFor(() => sibling.output().includes('"event":"check"') && hub.titles().includes(running), "the sibling's first poll beside the live checkout");
  assert.equal(claim().pid, owner.child.pid);
  assert.ok(claim().ownerStart, "the claiming watcher's exact identity is durable");
  hub.posts.length = 0;

  // The owner settles unknown, then remains alive with Discord holding its only
  // pending alert request. A sibling must neither adopt it nor warn about it.
  hub.reply = (post) => post.embeds.some((item) => /Payment outcome unknown|Checkout not confirmed/.test(item.description)) ? null : 204;
  fs.writeFileSync(path.join(dir, "checkouts.release"), "1");
  const originalTitle = `Fake Shop — ${day} · 19:00 · party of 2`;
  await waitFor(() => claim()?.status === "unknown" && hub.titles().includes(originalTitle), "the owner's held Discord delivery");
  const checks = () => sibling.output().match(/"event":"check"/g)?.length ?? 0;
  let before = checks();
  await waitFor(() => checks() > before + 1, "two sibling polls while the owner is alive");
  assert.equal(owner.child.exitCode, null, "the claiming watcher is still alive");
  assert.equal(hub.titles().filter((title) => title === paused).length, 0, "the sibling emits no paused warning");
  assert.equal(hub.titles().filter((title) => title === originalTitle).length, 1, "only the owner attempts delivery");
  assert.equal(pending().length, 1);
  assert.equal(checkouts(), 1);
  assert.equal(dead(checkoutPid), true, "the checkout has exited; only its watcher remains alive");

  // Once the owner dies, the same sibling adopts without needing a running edge.
  // Its paused lifecycle post succeeds; its one alert delivery remains held
  // until Discord recovers, proving no duplicate successful delivery.
  hub.posts.length = 0;
  owner.child.kill("SIGKILL");
  assert.equal((await owner.exited).code, null);
  await waitFor(() => hub.titles().includes(paused) && hub.titles().includes(originalTitle), "the sibling's adoption and held delivery", 20_000);
  assert.equal(hub.titles().filter((title) => title === paused).length, 1);
  assert.equal(hub.titles().filter((title) => title === originalTitle).length, 1);
  hub.reply = 204;
  hub.releasePosts();
  await waitFor(() => pending().length === 0, "the adopted alert's successful delivery");
  before = checks();
  await waitFor(() => checks() > before + 1, "later polls after adoption");
  assert.equal(hub.titles().filter((title) => title === paused).length, 1, "the paused warning is not repeated");
  assert.equal(hub.titles().filter((title) => title === originalTitle).length, 1, "the alert is delivered exactly once");
  assert.equal(checkouts(), 1, "no second checkout runs");
  sibling.child.kill("SIGTERM");
  assert.equal((await sibling.exited).code, 143);
});

test("a checkout created and orphaned during one sibling sleep is adopted on the next poll", { timeout: 40_000 }, async (t) => {
  let open = [];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, claim, pending, checkouts } = setup(t, { booking: paidBooking });
  const configFile = path.join(dir, "config.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.poll = { from: "00:00", to: "23:59", seconds: 15, jitter: 0, burst: null };
  fs.writeFileSync(configFile, JSON.stringify(config));

  const sibling = startWatcher(dir, hub, { once: false, checkout: "0", fastPoll: 2000 });
  t.after(() => sibling.child.kill("SIGKILL"));
  await waitFor(() => sibling.output().includes('"event":"check"'), "the sibling's first poll");
  assert.equal(claim(), null);

  // No poll sees this checkout running. Its whole creation, parent death and
  // child death happen inside the sibling's single sleep.
  open = ["19:00"];
  const owner = startWatcher(dir, hub, { checkout: "hang" });
  const checkoutPid = await hangingCheckout(t, dir);
  owner.child.kill("SIGKILL");
  assert.equal((await owner.exited).code, null);
  process.kill(checkoutPid, "SIGKILL");
  await waitFor(() => dead(checkoutPid), "the short-window orphan to die");
  assert.equal(pending().length, 1);
  hub.posts.length = 0;

  const originalTitle = `Fake Shop — ${day} · 19:00 · party of 2`;
  await waitFor(() => hub.titles().includes(originalTitle) && pending().length === 0, "adoption without an observed running transition", 20_000);
  assertPaidUnknownAlert(hub.posts.find((post) => post.embeds[0].title === originalTitle));
  assert.equal(hub.titles().filter((title) => title === paused).length, 1, "the dead claim warns once");
  assert.equal(checkouts(), 1);
  const checks = () => sibling.output().match(/"event":"check"/g)?.length ?? 0;
  const before = checks();
  await waitFor(() => checks() > before + 1, "later polls after the short-window adoption", 20_000);
  assert.equal(hub.titles().filter((title) => title === paused).length, 1, "no repeated warning");
  assert.equal(hub.titles().filter((title) => title === originalTitle).length, 1, "no duplicate delivery");
  sibling.child.kill("SIGTERM");
  assert.equal((await sibling.exited).code, 143);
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
  const { dir, seen, claim } = setup(t, { partySize: [1, 2], booking });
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
  assert.deepEqual(seen(), [key(1, "19:00"), key(2, "19:00")], "a tried seating is announced when it is claimed");
  assert.deepEqual(hub.titles(), [attempting]);
});

test("SIGINT outside a checkout exits with its code and leaves no stale claim", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, claim } = setup(t);

  const run = startWatcher(dir, hub, { once: false });
  await waitFor(() => hub.posts.length >= 2, "the slot alert");
  run.child.kill("SIGINT");
  assert.equal((await run.exited).code, 130);
});

test("an armed one-shot run beside an in-flight checkout alerts but checks out nothing", async (t) => {
  let open = ["19:00"];
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, checkouts, claim, pending } = setup(t, { booking: paidBooking });

  const holder = startWatcher(dir, hub, { checkout: "hang" });
  t.after(() => holder.child.kill("SIGKILL"));
  const checkoutPid = await hangingCheckout(t, dir);
  assert.deepEqual([claim().status, claim().pid, claim().time], ["started", holder.child.pid, "19:00"]);

  // A different seating, which a per-seating claim would have let through.
  open = ["20:00"];
  hub.posts.length = 0;
  const second = await startWatcher(dir, hub, { checkout: "0" }).exited;
  assert.equal(second.code, 0, second.output);
  assert.doesNotMatch(second.output, /"event":"booking-attempt"/, "the second run did not attempt a checkout");
  assert.match(second.output, /"event":"checkout-paused".*checkout\.json/);
  // The running checkout is reported without delete advice, and its pending
  // warning is the holder's to deliver: the second run neither posts nor drops it.
  assert.deepEqual(hub.titles(), [running, `Fake Shop — ${day} · 20:00 · party of 2`]);
  assert.match(hub.posts[0].embeds[0].description, new RegExp(`is running \\(pid ${checkoutPid}\\)`));
  assert.doesNotMatch(hub.posts[0].embeds[0].description, /delete/i);
  assert.match(hub.posts[0].embeds[0].description, /checkout\.json/);
  assert.equal(pending().length, 1);
  assert.equal(checkouts(), 1, "only the holder's checkout ran");

  holder.child.kill("SIGTERM");
  assert.equal((await holder.exited).code, 143);
  assert.equal(dead(checkoutPid), true, "the checkout child outlived the watcher");
  assert.equal(claim().status, "unknown", "a stopped checkout has an unknown outcome");
});

// A watcher whose check is held by the hub until another process has claimed,
// so it acts on the state it read before that process's checkout.
async function lateWatcher(t, dir, hub) {
  hub.delayMs = 8000;
  const late = startWatcher(dir, hub, { checkout: "0" });
  t.after(() => late.child.kill("SIGKILL"));
  await waitFor(() => hub.checks(SHOP).length === 1, "the late watcher's check");
  hub.delayMs = 0;
  return late;
}

test("a watcher that read the state earlier does not take over an in-flight checkout's pending alert", { timeout: 30_000 }, async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts, pending } = setup(t, { booking: paidBooking });
  const late = await lateWatcher(t, dir, hub);

  const holder = startWatcher(dir, hub, { checkout: "wait" });
  t.after(() => holder.child.kill("SIGKILL"));
  await hangingCheckout(t, dir);
  assert.equal(pending().length, 1, "the holder's alert is on record");
  const before = hub.posts.length;

  const { code, output } = await late.exited;
  assert.equal(code, 0, output);
  // At most a duplicate of the open table; never the holder's checkout warning.
  for (const post of hub.posts.slice(before)) {
    for (const item of post.embeds) assert.doesNotMatch(item.description, /Checkout not confirmed|Payment outcome unknown/);
  }
  assert.equal(pending().length, 1, "the late watcher's save kept the holder's pending alert");
  assert.equal(checkouts(), 1);

  fs.writeFileSync(path.join(dir, "checkouts.release"), "1");
  assert.equal((await holder.exited).code, 0);
  assert.deepEqual(pending(), [], "the holder delivered its own alert");
});

test("a seating another process tried stays blocked for a watcher that read the state earlier", { timeout: 30_000 }, async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts, claim } = setup(t, { booking: paidBooking });
  const late = await lateWatcher(t, dir, hub);

  // The first checkout fails without paying, which releases the claim.
  const first = await startWatcher(dir, hub, { checkout: "4" }).exited;
  assert.equal(first.code, 0, first.output);
  assert.equal(claim(), null);

  const { code, output } = await late.exited;
  assert.equal(code, 0, output);
  assert.doesNotMatch(output, /"event":"booking-attempt"/, "the free claim did not re-arm a tried seating");
  assert.equal(checkouts(), 1);
  assert.equal(claim(), null, "the claim taken to check the seating was released");
});

test("a booked or held claim turns checkout off in the startup post", async (t) => {
  const hub = await startHub([]);
  t.after(() => hub.close());
  const { dir, checkouts } = setup(t, { booking: paidBooking });
  openCheckoutClaim(path.join(dir, "state.json")).take({
    provider: "tablecheck", shop: SHOP, date, time: "19:00", timezone: "Asia/Tokyo", pay: false, status: "held",
  });

  const run = startWatcher(dir, hub, { once: false });
  await waitFor(() => hub.posts.length >= 2, "the startup posts");
  run.child.kill("SIGINT");
  assert.equal((await run.exited).code, 130);
  assert.deepEqual(hub.titles(), [off, "Watcher started"]);
  assert.match(hub.posts[0].embeds[0].description, /made a hold, so `[^`]*claims\/checkout\.json` keeps automatic checkout off .* Delete it/);
  assert.match(hub.posts[1].embeds[0].description, /Auto-checkout is \*\*off\*\* while the checkout claim `[^`]*claims\/checkout\.json` exists \(held\)/);
  assert.equal(checkouts(), 0);
});

test("concurrent one-shot writers have one claim recipient and one checkout", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir, checkouts, claim } = setup(t, { booking });
  const runs = Array.from({ length: 4 }, () => startWatcher(dir, hub, { checkout: "hang" }));
  const results = Array(runs.length).fill(null);
  runs.forEach((run, i) => void run.exited.then((result) => (results[i] = result)));

  const checkoutPid = await hangingCheckout(t, dir);
  t.after(() => {
    for (const run of runs) run.child.kill("SIGKILL");
  });
  // The holder is blocked inside its hanging checkout; the other three exit.
  await waitFor(() => results.filter(Boolean).length === runs.length - 1, "the three refused writers");
  const winner = results.findIndex((result) => result === null);
  assert.notEqual(winner, -1, "exactly one process still holds the claim");
  for (const [i, result] of results.entries()) {
    if (i === winner) continue;
    assert.equal(result.code, 0, result.output);
    // A loser either finds the claim at check time or loses the create; neither attempts a checkout.
    assert.doesNotMatch(result.output, /"event":"booking-attempt"/);
  }
  assert.equal(checkouts(), 1, "one claim, so one checkout");

  runs[winner].child.kill("SIGTERM");
  assert.equal((await runs[winner].exited).code, 143);
  assert.equal(dead(checkoutPid), true);
});

test("different config names and a symlinked directory share one claim ledger", async (t) => {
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
  await waitFor(() => results.filter(Boolean).length === 1, "the writer that lost the claim");
  const holder = results.findIndex((result) => result === null);
  assert.notEqual(holder, -1, "one process still holds the claim");
  const loser = results[1 - holder];
  assert.equal(loser.code, 0, loser.output);
  assert.doesNotMatch(loser.output, /"event":"booking-attempt"/);
  assert.equal(checkouts(), 1);
  assert.equal(hub.titles().filter((title) => title === attempting).length, 1, "only the holder announced a checkout");

  // Once the holder has claimed, the config being invalid cannot re-enable a
  // second checkout: the third writer must stop before it reaches a claim.
  fs.writeFileSync(path.join(real, "c.json"), "{not json");
  const refused = await startWatcher(dir, hub, { config: path.join(real, "c.json") }).exited;
  assert.equal(refused.code, 1);
  assert.match(refused.output, /not valid JSON/);
  assert.equal(checkouts(), 1);

  runs[holder].child.kill("SIGTERM");
  assert.equal((await runs[holder].exited).code, 143);
  assert.equal(dead(checkoutPid), true);
});

test("state-file symlinks share one claim ledger and survive ledger writes", async (t) => {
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
  // The second config resolves to the same ledger, so it loses the claim.
  const second = await startWatcher(dir, hub, { config: configs[1] }).exited;
  assert.equal(second.code, 0, second.output);
  assert.doesNotMatch(second.output, /"event":"booking-attempt"/);
  assert.equal(checkouts(), 1);
  assert.equal(fs.lstatSync(path.join(dir, "one/state.json")).isSymbolicLink(), true, "saving did not replace the link");
  assert.equal(fs.lstatSync(path.join(dir, "two/state.json")).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(dir, "claims", "checkout.json")), true, "the two links share one claim");

  holder.child.kill("SIGTERM");
  assert.equal((await holder.exited).code, 143);
  assert.equal(dead(checkoutPid), true);
});

test("dangling relative and absolute state symlink chains share one claim ledger and persist through restart", async (t) => {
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
  const second = await startWatcher(dir, hub, { config: configs[1] }).exited;
  assert.equal(second.code, 0, second.output);
  assert.doesNotMatch(second.output, /"event":"booking-attempt"/);
  assert.equal(checkouts(), 1, "both dangling links resolve to the future shared target");

  holder.child.kill("SIGTERM");
  assert.equal((await holder.exited).code, 143);
  assert.equal(dead(checkoutPid), true);
  assert.equal(fs.lstatSync(path.join(dir, "one/state.json")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(dir, "two/state.json")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(intermediate).isSymbolicLink(), true);

  hub.posts.length = 0;
  const restart = await startWatcher(dir, hub, { checkout: "0", config: configs[1] }).exited;
  assert.equal(restart.code, 0, restart.output);
  assert.equal(checkouts(), 1, "the restart reads the claim through the other link");
  const persisted = JSON.parse(fs.readFileSync(shared, "utf8"));
  assert.deepEqual(persisted.pending, []);
  assert.equal(persisted.seen.length, 1);
  assert.equal(fs.lstatSync(path.join(dir, "one/state.json")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(dir, "two/state.json")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(intermediate).isSymbolicLink(), true);
});

test("a dry one-shot run writes no state and takes no claim", async (t) => {
  const hub = await startHub();
  t.after(() => hub.close());
  const { dir } = setup(t);

  const run = await startWatcher(dir, hub, { dry: true }).exited;
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /"dryRun":true/);
  assert.deepEqual(hub.posts, []);
  assert.equal(fs.existsSync(path.join(dir, "claims")), false, "a dry run claims nothing");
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
  const { dir, seen, claim, checkouts, dispatched } = setup(t, { booking, targets: [{ days: 3 }] });

  // Noon on the 10th: the window holds the 10th, the 11th and the 12th. The
  // earliest open date is the one checked out; the rest are announced with it.
  const first = await startWatcher(dir, hub, { now: noon }).exited;
  assert.equal(first.code, 0, first.output);
  assert.deepEqual(hub.asked(SHOP), ["2026-12-10", "2026-12-11", "2026-12-12"]);
  assert.deepEqual(hub.alerts(), [attempting, eveningTitle("2026-12-11"), eveningTitle("2026-12-12")]);
  assertUnknownAlert(hub.posts[1]);
  assert.equal(hub.posts[1].embeds[1].color, COLORS.slot, "the 12th is an ordinary open-slot alert");
  assert.deepEqual(dispatched(), [`--provider tablecheck --shop ${SHOP} --date 2026-12-11 --epoch ${evening("2026-12-11")} --party 2`]);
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
  assert.deepEqual(seen(), [seat("2026-12-11"), seat("2026-12-12"), seat("2026-12-13")]);
});

test("checkout follows a range's remaining dates, after an undelivered warning", async (t) => {
  let open = ["2026-12-10", "2026-12-11"];
  const hub = await startHub(({ date: asked }) => (open.includes(asked) ? ["12:00", "19:00"] : []), { on: ["2026-12-10", "2026-12-11", "2026-12-12"] });
  t.after(() => hub.close());
  // The window applies to every date the range stands for: lunch is never a slot.
  const { dir, seen, claim, pending, checkouts, dispatched } = setup(t, {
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
  // A claim is durable: the passed 10th keeps its claim until every timezone
  // has left the date, so nothing can re-claim that seating by accident.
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
  // The delivered warning already said checkout was tried; the reopening alerts as itself.
  assert.match(hub.posts[0].embeds[0].description, /^\*\*Available again\*\* · <t:/);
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

test("reopening keeps the announced-seating and checkout-claim guards", async (t) => {
  let open;
  const hub = await startHub(() => open);
  t.after(() => hub.close());
  const { dir, claim, checkouts } = setup(t, { booking: paidBooking });
  const now = await seenThenGone(dir, hub, (times) => (open = times), { checkout: "1" });
  assert.equal(checkouts(), 1);
  assert.equal(claim()?.status, "unknown");

  open = ["19:00"];
  hub.posts.length = 0;
  await startWatcher(dir, hub, { checkout: "0", now: iso(now + 66_000) }).exited;
  assert.equal(checkouts(), 1, "a reopened seating cannot trigger another checkout");
  assert.equal(claim()?.status, "unknown");
  assert.deepEqual(hub.titles(), [paused, title()]);
  assert.match(hub.posts[1].embeds[0].description, /^\*\*Available again\*\*/);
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
