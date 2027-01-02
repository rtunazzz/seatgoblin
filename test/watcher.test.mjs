// Several watchers in one process, polled together: no child process, and
// every request answered by a swapped fetch.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { canonicalStateFile, openCheckoutClaim } from "../src/claims.mjs";
import { openState } from "../src/state.mjs";
import { openAlerts, readAlerts } from "../src/alerts.mjs";
import { createNotifier } from "../src/notify.mjs";
import { createWatcher } from "../src/watcher.mjs";
import { poll } from "../src/poll.mjs";
import { PROVIDERS } from "../src/providers.mjs";
import { slotKey } from "../src/gate.mjs";
import { addDays, epochAt, localParts, parseClock } from "../src/time.mjs";
import { against, fixture, json } from "./helpers/http.mjs";
import { writeAlerts, writeState } from "./helpers/state.mjs";

const SHOP = "fake-shop";
const date = localParts(Date.now() + 86_400_000, "Asia/Tokyo").date;
const key = (party, time) => slotKey({ provider: "tablecheck", shop: SHOP }, date, parseClock(time), null, party);
const at = (time) => epochAt(date, time, "Asia/Tokyo") / 1000;

/** A config directory holding `config`, loaded as the watcher loads it. */
function setup(t, config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sg-watcher-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ timezone: "Asia/Tokyo", partySize: 2, ...config }));
  return { dir, file };
}

/** A TableCheck config watching tomorrow in Tokyo. */
const shopConfig = (t, shop = {}, config = {}) =>
  setup(t, { shops: [{ shop: SHOP, name: "Fake Shop", targets: [{ date }], ...shop }], ...config });

// What a watcher here throws instead of starting a checkout; `cycle` rethrows it.
const REACHED_CHECKOUT = new Error("a test reached a checkout");

/**
 * A watcher of the config at `file`, as the CLI opens one. Its posts and log
 * events are kept; `send` replaces its one notification target, `targets` all of them.
 */
function open({ file }, { send, targets, claim: wrap = (claim) => claim, alerts: wrapAlerts = (alerts) => alerts, env = {} } = {}) {
  const cfg = loadConfig(file);
  const stateFile = path.join(cfg.dir, "state.json");
  const events = [];
  const log = Object.fromEntries(
    ["debug", "info", "warn", "error"].map((level) => [
      level,
      (event, data) => {
        // Logged just before a checkout child is spawned: no test here may get that far.
        if (event === "booking-attempt") throw REACHED_CHECKOUT;
        events.push({ level, event, ...data });
      },
    ]),
  );
  const claim = wrap(openCheckoutClaim(stateFile));
  const state = openState(canonicalStateFile(stateFile), claim, log);
  const alerts = wrapAlerts(openAlerts(stateFile, claim));
  const posts = [];
  const notifier = createNotifier(targets ?? [{ name: "discord", send: send ?? (async (embeds) => void posts.push(...embeds)) }]);
  // Backstop if the log guard above is ever bypassed: a checkout finds no config and exits before any request.
  const watcher = createWatcher({
    cfg,
    configFile: path.join(cfg.dir, "no-checkout-here.json"),
    notifier,
    state,
    alerts,
    claim,
    log,
    env,
    dryRun: false,
  });
  return { watcher, posts, events, stateFile, titles: () => posts.map((post) => post.title) };
}

// A poll log that keeps nothing.
const quiet = { info() {}, warn() {} };

const timetable = (times) =>
  json({
    data: {
      slots: { [date]: Object.fromEntries(times.map(([time, meal]) => [at(time), { available: true, seconds: parseClock(time), meal }])) },
    },
  });

/**
 * One cycle of `watchers` as one process would run it: one poll for all their
 * jobs, then each reads and alerts its own share, whatever another does.
 * `respond` answers every request, shop photos included.
 */
async function cycle(watchers, respond, { now = Date.now(), retryAt = new Map() } = {}) {
  const log = { ...quiet, warn: (event, data) => deferred.push({ event, ...data }) };
  const deferred = [];
  const { result, calls } = await against(respond, async () => {
    const jobs = watchers.map(({ watcher }) => watcher.jobs(now));
    const results = await poll(jobs.flat(), { now, retryAt, log });
    let next = 0;
    return Promise.allSettled(
      watchers.map(async ({ watcher }, i) => {
        const own = results.slice(next, (next += jobs[i].length));
        const checked = await watcher.interpret(jobs[i], own, now);
        await watcher.handle(checked.found);
        return checked;
      }),
    );
  });
  if (result.some((outcome) => outcome.reason === REACHED_CHECKOUT)) throw REACHED_CHECKOUT;
  return { outcomes: result, calls, deferred };
}

const timetableCalls = (calls) => calls.filter((url) => url.includes("/available/timetable"));
const noPage = () => new Response(null, { status: 404 });

test("two watchers of one shop share one request and each alerts by its own filter and its own seen", async (t) => {
  const dinner = open(shopConfig(t, { filter: { meal: "dinner" } }));
  const known = shopConfig(t);
  writeState(known.dir, { seen: [key(2, "19:00")] });
  const lunch = open(known);

  const { calls, outcomes } = await cycle([dinner, lunch], (url) =>
    url.includes("/available/timetable")
      ? timetable([
          ["11:00", "lunch"],
          ["19:00", "dinner"],
        ])
      : noPage(),
  );
  assert.deepEqual(
    outcomes.map((outcome) => outcome.status),
    ["fulfilled", "fulfilled"],
  );
  assert.equal(timetableCalls(calls).length, 1, "one request answers both");
  assert.equal(dinner.posts.length, 1);
  assert.match(dinner.titles()[0], /19:00/);
  assert.equal(lunch.posts.length, 1);
  assert.match(lunch.titles()[0], /11:00/, "the seating it already announced stays quiet");

  // Each remembers what it alerted: the next shared answer is news to neither.
  await cycle([dinner, lunch], (url) =>
    url.includes("/available/timetable")
      ? timetable([
          ["11:00", "lunch"],
          ["19:00", "dinner"],
        ])
      : noPage(),
  );
  assert.equal(dinner.posts.length + lunch.posts.length, 2);
});

test("two watchers of one Nesnězeno area share its reads but each keeps its own baseline, restocks and channels", async (t) => {
  const area = { provider: "nesnezeno", shop: "50.0755,14.4378", name: "Prague", targets: [] };
  const pickup = localParts(Date.now() + 86_400_000, "Europe/Prague").date;
  const product = { ...fixture("nesnezeno-products.json").data[0], pickup_date: pickup };
  const channelProduct = { ...product, id: "channel-only", slug: "channel-only", vendor: { ...product.vendor, name: "Channel shop" } };
  const offerKey = (id) => `nesnezeno:50.0755,14.4378/10km|${pickup}|${id}|${product.pickup_intervals}`;
  const channels = "nesnezeno:50.0755,14.4378/10km|channels";

  // One watcher already knows the area, a channel discovery no longer lists,
  // and a stock of 1 for both offers; the other starts fresh.
  const old = setup(t, { shops: [area] });
  writeState(old.dir, {
    values: {
      "nesnezeno:50.0755,14.4378/10km|baseline": true,
      [channels]: ["10095"],
      [offerKey(product.id)]: 1,
      [offerKey("channel-only")]: 1,
    },
  });
  const known = open(old);
  const fresh = open(setup(t, { shops: [area] }));

  let stock = 3;
  const respond = (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/products/discover"))
      return json({ meta: { page: 1, total_found: 1 }, data: [{ ...product, stock_quantity: stock }] });
    if (pathname.endsWith("/products")) {
      assert.equal(searchParams.get("channelId"), "10095");
      return json({ meta: { page: 1, total_found: 1 }, data: [{ ...channelProduct, stock_quantity: stock }] });
    }
    return noPage();
  };

  const first = await cycle([fresh, known], respond);
  assert.equal(first.calls.filter((url) => url.includes("/products/discover")).length, 1, "one request answers both");
  assert.equal(first.calls.filter((url) => url.includes("channelId=10095")).length, 1, "the channel one watcher knows is asked once");
  assert.equal(known.posts.length, 2, "both offers restocked");
  assert.deepEqual(fresh.posts, [], "the first scan is a silent baseline");
  const values = (watcher) => JSON.parse(fs.readFileSync(watcher.stateFile, "utf8")).values;
  assert.deepEqual(values(known)[channels], ["10095"]);
  assert.deepEqual(values(fresh)[channels], [], "a channel only the other remembers is not this watcher's");
  for (const watcher of [known, fresh]) assert.equal(values(watcher)[offerKey(product.id)], 3);
  assert.equal(values(known)[offerKey("channel-only")], 3);
  assert.equal(values(fresh)[offerKey("channel-only")], undefined);

  stock = 5;
  await cycle([fresh, known], respond);
  assert.equal(known.posts.length, 4);
  assert.equal(fresh.posts.length, 1, "the fresh watcher alerts restocks past its baseline");
});

test("a Retry-After from one watcher's shop defers the provider for both", async (t) => {
  const limited = open(shopConfig(t, { shop: "busy-shop" }));
  const other = open(shopConfig(t));
  const retryAt = new Map();
  const respond = (url) => {
    if (!url.includes("/available/timetable")) return noPage();
    if (url.includes("/busy-shop/")) return json({ message: "slow down" }, 429, { "retry-after": "120" });
    return timetable([["19:00", "dinner"]]);
  };

  const first = await cycle([limited, other], respond, { retryAt });
  assert.equal(timetableCalls(first.calls).length, 2);
  assert.deepEqual(
    first.deferred.map(({ event, provider, retryAfterMs }) => [event, provider, retryAfterMs]),
    [["provider-deferred", "tablecheck", 120_000]],
  );
  assert.equal(other.posts.length, 1, "this cycle's answers still alert");

  const second = await cycle([limited, other], respond, { retryAt });
  assert.deepEqual(timetableCalls(second.calls), [], "neither watcher asks the deferred provider");
  for (const { events } of [limited, other]) {
    assert.deepEqual(events.filter((e) => e.event === "check").at(-1), {
      level: "info",
      event: "check",
      shops: 1,
      dates: 0,
      deferred: 1,
      open: 0,
      failed: 0,
      disabled: 0,
      incomplete: 0,
      unsupported: 0,
    });
  }
});

test("one watcher's failing notifier or failing check leaves the other's alerts alone", async (t) => {
  const answer = (url) => (url.includes("/available/timetable") ? timetable([["19:00", "dinner"]]) : noPage());
  const mute = open(shopConfig(t), {
    send: async () => {
      throw new Error("target down");
    },
  });
  const broken = open(shopConfig(t));
  const fine = open(shopConfig(t));
  // A state broken under a running watcher fails its check's save.
  fs.writeFileSync(broken.stateFile, "{broken");

  const { outcomes } = await cycle([mute, broken, fine], answer);
  assert.deepEqual(
    outcomes.map((outcome) => outcome.status),
    ["rejected", "rejected", "fulfilled"],
  );
  assert.match(String(outcomes[0].reason), /target down/);
  assert.match(String(outcomes[1].reason), /state:/);
  assert.equal(fine.posts.length, 1);
  assert.match(fine.titles()[0], /19:00/);
});

const pendingAlert = (epoch, keys) => ({
  keys,
  provider: "tablecheck",
  shop: SHOP,
  name: "Fake Shop",
  date,
  seconds: parseClock("19:00"),
  mode: null,
  epoch,
  parties: [2],
  timezone: "Asia/Tokyo",
  url: `https://www.tablecheck.com/en/shops/${SHOP}/reserve`,
});

/** A watcher of `config` whose one post is held: `posting` settles once it is sent, `release()` lands it. */
function heldPost(config) {
  let posting;
  const sent = new Promise((resolve) => (posting = resolve));
  let release;
  const opened = open(config, {
    send: () => {
      posting();
      return new Promise((resolve) => (release = resolve));
    },
  });
  return { ...opened, sent, release: () => release() };
}

test("a stop lets a post under way land; only an exit hands its alert file back", async (t) => {
  const alertsIn = (dir) => fs.readdirSync(path.join(dir, "claims", "alerts"));
  for (const signal of ["SIGTERM", undefined]) {
    const config = shopConfig(t);
    writeAlerts(config.dir, [pendingAlert(at("19:00"), [key(2, "19:00")])]);
    const { watcher, sent, release } = heldPost(config);

    const delivery = against(noPage, () => watcher.retryPending());
    await sent;
    assert.match(alertsIn(config.dir)[0], /\.json\.\d+-[0-9a-f]+$/, "the post holds the file");
    await watcher.stop(signal);
    if (signal) {
      assert.match(alertsIn(config.dir)[0], /\.json\.\d+-[0-9a-f]+$/, "a stop leaves the post its file");
      release();
      await delivery;
      assert.deepEqual(alertsIn(config.dir), [], "the post landed, so nothing is pending");
    } else {
      assert.deepEqual(
        alertsIn(config.dir).map((name) => name.endsWith(".json")),
        [true],
        "an exit hands it back",
      );
      release();
      await delivery;
      assert.deepEqual(
        alertsIn(config.dir).map((name) => name.endsWith(".json")),
        [true],
        "and it stays pending for the next start",
      );
    }
  }
});

test("a stopped watcher starts no checkout and no post", async (t) => {
  const answer = (url) => (url.includes("/available/timetable") ? timetable([["19:00", "dinner"]]) : noPage());
  const watchers = [];
  for (const stopping of [false, true]) {
    let takes = 0;
    // A claim another checkout holds: a checkout that gets as far as taking it starts nothing.
    const claim = (real) => Object.create(real, { take: { value: () => (takes++, false) } });
    const opened = open(shopConfig(t, { booking: { enabled: true } }), { claim, env: { AUTO_BOOK: "1" } });
    if (stopping) await opened.watcher.stop("SIGTERM");
    watchers.push({ ...opened, takes: () => takes });
  }
  await cycle(watchers, answer);
  const [running, stopped] = watchers;
  assert.equal(running.takes(), 1);
  assert.equal(running.posts.length, 1);
  assert.equal(stopped.takes(), 0, "no checkout is tried");
  assert.deepEqual(stopped.posts, [], "nor anything posted");
});

test("a checkout whose attempt could not be recorded leaves another watcher's announcement of it alone", async (t) => {
  const answer = (url) => (url.includes("/available/timetable") ? timetable([["19:00", "dinner"]]) : noPage());
  // Only the first watcher may book (AUTO_BOOK), and recording any attempt
  // fails there, so no checkout can start in this test.
  const config = shopConfig(t);
  let records = 0;
  const failing = (alerts) =>
    Object.create(alerts, {
      pending: {
        value: () => ({
          ...alerts.pending(),
          defer: () => {
            records++;
            throw new Error("disk full");
          },
        }),
      },
    });
  const booking = open(config, { alerts: failing, env: { AUTO_BOOK: "1" } });
  const other = open(config);
  const stateFile = path.join(config.dir, "state.json");
  const seen = () => JSON.parse(fs.readFileSync(stateFile, "utf8")).seen;

  const [tried] = (await cycle([booking], answer)).outcomes;
  assert.match(String(tried.reason), /disk full/);
  assert.equal(records, 1);
  assert.deepEqual(seen(), [], "the failed attempt left nothing on record");

  // Meanwhile another watcher announces the seating.
  await cycle([other], answer);
  assert.deepEqual(seen(), [key(2, "19:00")]);

  // A later table gives the first watcher's check something of its own to save.
  await cycle([booking], (url) =>
    url.includes("/available/timetable")
      ? timetable([
          ["19:00", "dinner"],
          ["20:00", "dinner"],
        ])
      : noPage(),
  );
  assert.ok(seen().includes(key(2, "19:00")), "its save keeps the other's announcement");
  assert.equal(records, 1, "and it tries no checkout of an announced seating");
  assert.equal(openCheckoutClaim(stateFile).read(), null);
});

test("one request per Tabelog shop and session directory, and only Tabelog is handed a directory", async () => {
  const asked = [];
  const api = {
    features: {},
    availability: async (request, target, { dir }) => (asked.push([request.provider, dir]), { status: "ok", slots: [] }),
  };
  const target = { date };
  const job = (provider, dir) => ({
    shop: { provider, shop: "s", dir },
    request: { provider, shop: "s", partySize: 2 },
    target,
    size: 2,
    api,
  });
  const results = await poll(
    [job("tabelog", "/a"), job("tabelog", "/b"), job("tabelog", "/a"), job("tablecheck", "/a"), job("tablecheck", "/b")],
    { now: Date.now(), retryAt: new Map(), log: quiet },
  );
  assert.deepEqual(asked, [
    ["tabelog", "/a"],
    ["tabelog", "/b"],
    ["tablecheck", undefined],
  ]);
  assert.equal(results[0], results[2], "one config directory, one answer");
  assert.equal(results[3], results[4]);
});

test("a restaurant that times out three times in a row is asked nothing more this cycle; its other checks fail as timed out, and the others are asked", async () => {
  const asked = [];
  const timeout = () => Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
  const api = (provider, answer) => ({
    features: {},
    availability: async (request, target) => (asked.push([provider, request.shop, target.date]), answer(request)),
  });
  const hanging = api("tabelog", () => {
    throw timeout();
  });
  const fine = api("tablecheck", () => ({ status: "ok", slots: [] }));
  const job = (provider, day, a, shop = "s") => ({
    shop: { provider, shop },
    request: { provider, shop, partySize: 2 },
    target: { date: addDays(date, day) },
    size: 2,
    api: a,
  });
  const warned = [];
  const results = await poll([...[0, 1, 2, 3, 4, 5, 6].map((day) => job("tabelog", day, hanging)), job("tablecheck", 0, fine)], {
    now: Date.now(),
    retryAt: new Map(),
    log: { info() {}, warn: (event, fields) => warned.push({ event, ...fields }) },
  });
  // Four ask at once, so all four were on their way before the third timed out.
  assert.equal(asked.filter(([provider]) => provider === "tabelog").length, 4);
  assert.deepEqual(
    results.slice(0, 7).map((r) => [r.status, r.reason.name]),
    Array(7).fill(["rejected", "TimeoutError"]),
    "not asked, yet failed as if it had been",
  );
  assert.equal(results[7].status, "fulfilled");
  assert.deepEqual(warned, [{ event: "provider-skipped", provider: "tabelog", requests: 3, timeouts: 3 }]);

  // One hanging restaurant leaves the provider's others asked.
  asked.length = 0;
  const one = api("tabelog", (request) => {
    if (request.shop === "hung") throw timeout();
    return { status: "ok", slots: [] };
  });
  const mixed = await poll([...[0, 1, 2, 3, 4, 5].map((day) => job("tabelog", day, one, "hung")), job("tabelog", 0, one, "fine")], {
    now: Date.now(),
    retryAt: new Map(),
    log: quiet,
  });
  assert.ok(asked.some(([, shop]) => shop === "fine"));
  assert.equal(mixed[6].status, "fulfilled");

  // While more than one restaurant times out, each is asked again only by what was already on its way: every one is asked, not every request.
  asked.length = 0;
  const all = await poll(
    [..."abcdef"].flatMap((shop) => [0, 1, 2].map((day) => job("tabelog", day, hanging, shop))),
    { now: Date.now(), retryAt: new Map(), log: quiet },
  );
  assert.deepEqual([...new Set(asked.map(([, shop]) => shop))].sort(), [..."abcdef"]);
  assert.ok(asked.length < 18, `${asked.length} asked`);
  assert.ok(all.every((r) => r.status === "rejected" && r.reason.name === "TimeoutError"));

  // An answer, or another error, between timeouts starts the count again.
  for (const between of [
    () => ({ status: "ok", slots: [] }),
    () => {
      throw new Error("500");
    },
  ]) {
    asked.length = 0;
    let n = 0;
    const flaky = api("tabelog", () => {
      if (++n % 3 === 0) return between();
      throw timeout();
    });
    await poll(
      [0, 1, 2, 3, 4, 5, 6].map((day) => job("tabelog", day, flaky)),
      { now: Date.now(), retryAt: new Map(), log: quiet },
    );
    assert.equal(asked.length, 7);
  }
});

test("two restaurants that hang never keep a third of the same site from being asked and alerting, in any order", async (t) => {
  const dates = [1, 2, 3, 4].map((d) => addDays(date, d - 1));
  const shop = (name) => ({ shop: name, name, targets: dates.map((day) => ({ date: day })) });
  const orders = [
    ["hang-a", "hang-b", "fine-c"],
    ["hang-a", "fine-c", "hang-b"],
    ["hang-b", "hang-a", "fine-c"],
    ["hang-b", "fine-c", "hang-a"],
    ["fine-c", "hang-a", "hang-b"],
    ["fine-c", "hang-b", "hang-a"],
  ];
  for (const order of orders) {
    const watcher = open(setup(t, { shops: order.map(shop) }));
    const { calls, outcomes } = await cycle([watcher], (url) => {
      if (!url.includes("/available/timetable")) return noPage();
      if (url.includes("/fine-c/")) return timetable([["19:00", "dinner"]]);
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    const asked = (name) => timetableCalls(calls).filter((url) => url.includes(`/${name}/`)).length;
    assert.equal(asked("fine-c"), 4, order.join());
    assert.ok(asked("hang-a") >= 1 && asked("hang-b") >= 1, order.join());
    assert.equal(outcomes[0].status, "fulfilled", `${order.join()}: the cycle did not fail`);
    assert.deepEqual(outcomes[0].value.failures.length, 8, "every request of the hanging two failed, asked or not");
    assert.equal(watcher.posts.length, 1, `${order.join()}: fine-c alerted`);
  }
});

test("asks that differ only in their time window share a request, unless the provider reads the window", async () => {
  const windows = [{ date }, { date, after: "18:00" }, { date, after: "11:00", before: "14:00" }];
  const tabelog = {
    provider: "tabelog",
    shop: "13277198",
    url: "https://tabelog.com/en/tokyo/A1301/A130101/13277198/",
    timezone: "Asia/Tokyo",
    partySize: 2,
  };
  const tabelogJob = (target) => ({ shop: tabelog, request: tabelog, target, size: 2, api: PROVIDERS.tabelog });
  const answer = (url) =>
    json(
      String(url).includes("initial_vacancy")
        ? {
            date_with_status: {
              dateList: [{ year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)), day: Number(date.slice(8)), available: 2 }],
            },
          }
        : { members: 2, selection: {} },
    );
  const three = await against(answer, () => poll(windows.map(tabelogJob), { now: Date.now(), retryAt: new Map(), log: quiet }));
  // One shop's calendar (it reads both of Tabelog's paths) and one vacancy read: what a single window asks.
  assert.deepEqual(
    three.calls.map((url) => (url.includes("initial_vacancy") ? "calendar" : "vacancy")),
    ["calendar", "calendar", "vacancy"],
  );
  assert.equal(new Set(three.result).size, 1, "one answer, read by each window");

  // TableCheck's hub fallback reads the window, so each window is its own ask, but its timetable is read once.
  const tablecheck = { provider: "tablecheck", shop: SHOP, locale: "en", timezone: "Asia/Tokyo", partySize: 2 };
  const tablecheckJob = (target, shop = tablecheck) => ({ shop, request: shop, target, size: 2, api: PROVIDERS.tablecheck });
  // Another locale of the same shop, date and party is its own read.
  const japanese = { ...tablecheck, locale: "ja" };
  const { result: read, calls } = await against(
    (url) =>
      url.includes("/available/timetable")
        ? timetable([
            ["11:00", "lunch"],
            ["19:00", "dinner"],
          ])
        : noPage(),
    () =>
      poll([...windows.map((target) => tablecheckJob(target)), tablecheckJob(windows[0], japanese)], {
        now: Date.now(),
        retryAt: new Map(),
        log: quiet,
      }),
  );
  assert.deepEqual(
    timetableCalls(calls)
      .map((url) => new URL(url).pathname.split("/")[1])
      .sort(),
    ["en", "ja"],
  );
  assert.deepEqual(
    read.map((answer) => answer.value?.slots.length),
    [2, 2, 2, 2],
  );

  // Hot Pepper's request reads the window: each is its own ask, and is handed it.
  const asked = [];
  const hotpepper = { ...PROVIDERS.hotpepper, availability: async (request, target) => (asked.push(target), { status: "ok", slots: [] }) };
  await poll(
    windows.map((target) => ({
      shop: { provider: "hotpepper", shop: "s" },
      request: { provider: "hotpepper", shop: "s" },
      target,
      size: 2,
      api: hotpepper,
    })),
    { now: Date.now(), retryAt: new Map(), log: quiet },
  );
  assert.deepEqual(asked, windows);
});

test("a delivery reads the claim once: a checkout that ends meanwhile keeps its own alert", async (t) => {
  // Two watchers of one config. The first's paid checkout of 19:00 is
  // running, with its alert on disk; the second has not seen its attempt.
  const config = shopConfig(t);
  const stateFile = path.join(config.dir, "state.json");
  const first = openCheckoutClaim(stateFile);
  assert.equal(
    first.take({ provider: "tablecheck", shop: SHOP, date, time: "19:00", epoch: at("19:00"), timezone: "Asia/Tokyo", pay: true }),
    true,
  );
  writeAlerts(config.dir, [pendingAlert(at("19:00"), [key(2, "19:00")])]);
  // The checkout ends, payment unknown, as soon as the second watcher has read the claim.
  let ended = false;
  const second = open(config, {
    claim: (claim) =>
      Object.create(claim, {
        read: {
          value() {
            const held = claim.read();
            if (!ended) first.settle(1, true);
            ended = true;
            return held;
          },
        },
      }),
  });

  await cycle([second], (url) => (url.includes("/available/timetable") ? timetable([["19:00", "dinner"]]) : noPage()));
  assert.ok(ended);
  assert.equal(second.posts.length, 1);
  assert.doesNotMatch(second.posts[0].description, /Payment outcome unknown|Checkout not confirmed/, "it posts the table as new");
  assert.equal(readAlerts(stateFile).length, 1, "and leaves the checkout's alert to go out as one");

  await against(noPage, () => second.watcher.retryPending());
  assert.equal(second.posts.length, 2);
  assert.match(second.posts[1].description, /Payment outcome unknown/);
  assert.deepEqual(readAlerts(stateFile), []);
});

test("a slot at the other instant of a repeated clock time never takes a checkout's alert", async (t) => {
  // 01:30 on the day New York leaves daylight saving time happens twice.
  const fold = "2027-11-07";
  const zone = "America/New_York";
  const early = Date.parse(`${fold}T05:30:00Z`) / 1000;
  const late = Date.parse(`${fold}T06:30:00Z`) / 1000;
  const shop = { provider: "tablecheck", shop: SHOP };
  const config = setup(t, { timezone: zone, shops: [{ shop: SHOP, name: "Fake Shop", targets: [{ date: fold }] }] });
  // A checkout tried the later 01:30 and its alert is still pending.
  writeState(config.dir, { seen: [slotKey(shop, fold, 5400, null, 2, late)] });
  writeAlerts(config.dir, [
    { ...pendingAlert(late, [slotKey(shop, fold, 5400, null, 2, late)]), date: fold, seconds: 5400, timezone: zone },
  ]);
  const { watcher, posts, events, stateFile } = open(config);

  // The hub lists the earlier 01:30 by its instant.
  const now = Date.now();
  const jobs = watcher.jobs(now);
  const results = jobs.map(() => ({
    status: "fulfilled",
    value: { status: "ok", slots: [{ epoch: early, seconds: 5400, meal: null, bookingSupported: false, epochKey: true }] },
  }));
  const { found } = await watcher.interpret(jobs, results, now);
  assert.equal(found.length, 1);
  await against(noPage, () => watcher.handle(found));

  assert.deepEqual(
    events.filter((e) => e.event === "alert-skipped"),
    [],
  );
  assert.deepEqual(
    events.filter((e) => e.event === "notified").map((e) => e.epoch),
    [early, late],
  );
  assert.equal(posts.length, 2, "the new table and the checkout's alert each go out");
  assert.match(posts[1].description, /Checkout not confirmed/);
  assert.deepEqual(readAlerts(stateFile), []);
});

test("a batch that fails as a whole is retried, after Check failed and over several rounds, without repeating what each target took", async (t) => {
  const config = setup(t, {
    shops: [
      { shop: SHOP, name: "One", targets: [{ date }] },
      { shop: "other-shop", name: "Two", targets: [{ date }] },
    ],
  });
  const answer = (url) => (url.includes("/available/timetable") ? timetable([["19:00", "dinner"]]) : noPage());
  // Who took what. While failing, Discord refuses every post and ntfy takes One but refuses Two.
  const took = [];
  let failing = true;
  const target = (name, refuses) => ({
    name,
    send: async (embeds, { accepted }) => {
      for (const [i, e] of embeds.entries()) {
        if (failing && refuses(e.title)) throw new Error(`${name} post failed: HTTP 400`);
        took.push([name, e.title]);
        accepted?.(i);
      }
    },
  });
  const watched = open(config, {
    targets: [target("discord", (title) => title !== "Check failed"), target("ntfy", (title) => /^Two/.test(title))],
  });
  // As the CLI's loop does: a delivery that fails is a failed check, which retries the pending alerts and posts "Check failed".
  for (let round = 0; round < 4; round++) {
    if (round === 3) failing = false;
    const { outcomes } = await cycle([watched], answer);
    if (outcomes[0].status === "rejected") {
      await watched.watcher.checkFailed(outcomes[0].reason, 60_000);
      await watched.watcher.reportCheckFailed(outcomes[0].reason, 60_000).catch(() => {});
    }
  }
  const alerts = (name) =>
    took
      .filter(([who, title]) => who === name && title !== "Check failed")
      .map(([, title]) => title.split(" ")[0])
      .sort();
  assert.deepEqual(alerts("discord"), ["One", "Two"]);
  assert.deepEqual(alerts("ntfy"), ["One", "Two"], "One went out once, though three rounds and their retries failed");
  assert.ok(took.some(([who, title]) => who === "ntfy" && title === "Check failed"));
  // Delivered, the alerts leave: nothing is remembered once they are no longer found.
  await cycle([watched], (url) => (url.includes("/available/timetable") ? timetable([]) : noPage()));
  assert.deepEqual([watched.watcher.retry.took.size, watched.watcher.retry.items.size], [0, 0]);
});

/**
 * Two shops, One and Two, each with a table at 19:00 unless `rounds[i]` says
 * otherwise ("fail" for a failed request). While failing, ntfy takes One and
 * refuses Two. Returns how often ntfy took each.
 */
async function retryRounds(t, rounds, fixedAt) {
  const config = setup(t, {
    shops: [
      { shop: SHOP, name: "One", targets: [{ date }] },
      { shop: "other-shop", name: "Two", targets: [{ date }] },
    ],
  });
  const took = [];
  let failing = true;
  const watched = open(config, {
    targets: [
      {
        name: "ntfy",
        send: async (embeds, { accepted }) => {
          for (const [i, e] of embeds.entries()) {
            if (failing && /^Two/.test(e.title)) throw new Error("ntfy post failed: HTTP 400");
            took.push(e.title.split(" ")[0]);
            accepted(i);
          }
        },
      },
    ],
  });
  const start = Date.now();
  for (const [i, round] of rounds.entries()) {
    if (i === fixedAt) failing = false;
    const { outcomes } = await cycle(
      [watched],
      (url) => {
        if (!url.includes("/available/timetable")) return noPage();
        const times = round[url.includes("other-shop") ? "two" : "one"] ?? ["19:00"];
        return times === "fail" ? new Response("down", { status: 500 }) : timetable(times.map((time) => [time, "dinner"]));
      },
      { now: start + i * 300_000 },
    );
    if (outcomes[0].status === "rejected") await watched.watcher.checkFailed(outcomes[0].reason, 60_000);
  }
  return Object.groupBy(
    took.filter((title) => title !== "Check"),
    (title) => title,
  );
}

test("a retried alert is not repeated when the batch around it changes its button's wording", async (t) => {
  // Two leaves the batch: One's button no longer names its shop, but it is the same alert.
  const took = await retryRounds(t, [{}, {}, { two: [] }, {}], 3);
  assert.equal(took.One.length, 1);
  assert.equal(took.Two.length, 1);
});

test("a failed request for a shop does not end the retry memory of its alerts", async (t) => {
  // One's request fails in between: that says nothing about its table, so One is not sent again.
  const took = await retryRounds(t, [{}, { one: "fail" }, {}, { one: "fail" }, {}], 4);
  assert.equal(took.One.length, 1);
  assert.equal(took.Two.length, 1);
});

test("a target that takes an alert after its memory ended does not skip the next one", async (t) => {
  const config = shopConfig(t);
  const took = [];
  let slow = null;
  const target = (name) => ({
    name,
    send: async (embeds, { accepted }) => {
      if (name === "slow" && slow) await slow.promise;
      for (const [i, e] of embeds.entries()) {
        took.push(name);
        accepted(i);
      }
    },
  });
  const watched = open(config, { targets: [target("fast"), target("slow")] });
  const start = Date.now();
  let i = 0;
  const round = (open) =>
    cycle([watched], (url) => (url.includes("/available/timetable") ? timetable(open ? [["19:00", "dinner"]] : []) : noPage()), {
      now: start + i++ * 300_000,
    });
  const gone = async () => {
    for (let k = 0; k < 3; k++) await round(false);
  };
  await round(true);
  await gone();
  // Back while the slow target hangs: the fast one delivers it, and the next check ends its memory.
  slow = Promise.withResolvers();
  await round(true);
  await round(true);
  slow.resolve();
  slow = null;
  await Bun.sleep(10);
  took.length = 0;
  await gone();
  await round(true);
  await Bun.sleep(10);
  assert.deepEqual(took.sort(), ["fast", "slow"], "back again, it is a new alert on both");
});
