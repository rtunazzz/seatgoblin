// The hosted runner in process: several users' watchers polled together, every
// request answered by a swapped fetch.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOST_EVERY_SECONDS, createHostRunner, hostInterval } from "../src/host-runner.mjs";
import { confirmTarget, inviteUser, loadHosted, readUsers, revokeUser, saveUser, targetSpec, testedTarget } from "../src/host-store.mjs";
import { loadPushKeys } from "../src/webpush.mjs";
import { browserSubscription, decrypt } from "./helpers/push.mjs";
import { PROVIDERS } from "../src/providers.mjs";
import { addDays, epochAt, localParts, parseClock } from "../src/time.mjs";
import { weekdayOf } from "../src/targets.mjs";
import { against, json } from "./helpers/http.mjs";
import { writeState } from "./helpers/state.mjs";

const NTFY = "https://ntfy.example";
const date = localParts(Date.now() + 86_400_000, "Asia/Tokyo").date;
const at = (time) => epochAt(date, time, "Asia/Tokyo") / 1000;
const slots = (...times) => ({ [date]: Object.fromEntries(times.map(([time, meal]) => [at(time), { available: true, seconds: parseClock(time), meal }])) });
const timetable = () => json({ data: { slots: slots(["11:00", "lunch"], ["19:00", "dinner"]) } });

// Logged just before a checkout child is spawned: a hosted watcher that gets
// that far throws here, before any child starts, and the cycle fails the test.
const REACHED_CHECKOUT = "booking-attempt";

/** A data directory and a runner over it; its log keeps every event. */
function setup(t) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "sg-host-runner-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const events = [];
  const reached = [];
  const log = Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (event, fields) => {
    if (event === REACHED_CHECKOUT) {
      reached.push(fields);
      throw new Error("a hosted watcher reached a checkout");
    }
    events.push({ level, event, ...fields });
  }]));
  const runner = createHostRunner({ data, ntfy: NTFY, log });
  return { data, events, runner: { ...runner, reached } };
}

/** A user named `name` whose alerts go to `alerts` and who watches `shops`; returns their directory. */
function user(data, name, alerts, shops) {
  inviteUser(data, name);
  const { dir, user: stored } = readUsers(data).find((entry) => entry.user?.name === name);
  saveUser(dir, { ...stored, ...alerts });
  if (shops) fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops }));
  return dir;
}

const fakeShop = (target = {}, shop = "fake-shop") => ({ shop, name: "Fake Shop", partySize: 2, targets: [JSON.parse(JSON.stringify({ date, ...target }))] });
const ntfyTopic = (name) => `${NTFY}/seatgoblin-${name.padEnd(24, "a")}`;
const DISCORD = "https://discord.com/api/webhooks/123/secret-token";

// Providers answer `answer`, alert targets accept, and anything else (a shop photo) is not found.
const answering = (answer) => (url) => {
  if (url.includes("/available/timetable")) return answer(url);
  if (url.startsWith(NTFY) || url.startsWith("https://discord.com/")) return new Response(null, { status: 204 });
  return new Response(null, { status: 404 });
};

/** One runner cycle with fetch answered by `respond(url)`; returns every request and its body. */
async function cycle(runner, respond = answering(timetable)) {
  const { calls } = await against((request) => respond(request.url, request), () => runner.cycle(), (url, init) => ({ url: String(url), body: init?.body, redirect: init?.redirect, headers: init?.headers }));
  assert.deepEqual(runner.reached, [], "a hosted watcher reached a checkout");
  const posts = calls.filter(({ url }) => !url.includes("/available/timetable") && !url.includes("tablecheck.com/en/shops"));
  return {
    calls,
    timetables: calls.filter(({ url }) => url.includes("/available/timetable")),
    posts,
    ntfy: calls.filter(({ url }) => url.startsWith(NTFY)).map(({ body }) => JSON.parse(body)),
    discord: calls.filter(({ url }) => url.startsWith("https://discord.com/")).map(({ body }) => JSON.parse(body)),
  };
}
const shopsAsked = (result) => new Set(result.timetables.map(({ url }) => new URL(url).pathname.split("/")[3]));

test("two users of one shop share the requests they have in common, and each is alerted on their own target by their own filter", async (t) => {
  const { data, runner } = setup(t);
  const after = addDays(date, 1);
  // Every day of the next three, and only tomorrow's weekday of them.
  user(data, "every day", { ntfy: ntfyTopic("everyday") }, [fakeShop({ date: undefined, days: 3 })]);
  user(data, "one day", { discord: DISCORD }, [fakeShop({ date: undefined, days: 3, weekdays: [weekdayOf(date)] })]);
  const twoDays = () => json({ data: { slots: Object.fromEntries([date, after].map((day) => [day, { [epochAt(day, "19:00", "Asia/Tokyo") / 1000]: { available: true, seconds: parseClock("19:00"), meal: "dinner" } }])) } });

  const first = await cycle(runner, answering(twoDays));
  const asked = first.timetables.map(({ url }) => new URL(url).searchParams.get("reservation[start_date]"));
  assert.equal(asked.length, 3, "tomorrow is asked once for both");
  assert.deepEqual(new Set(asked).size, 3);
  assert.deepEqual(first.ntfy.map((post) => post.topic), ["seatgoblin-everydayaaaaaaaaaaaaaaaa"]);
  assert.match(first.ntfy[0].title, /2 tables/, "a table on each day");
  assert.equal(first.discord.length, 1, "only the day this user watches");
  assert.match(first.discord[0].embeds[0].title, /19:00/);
  // A hosted post never follows a redirect off the host it was addressed to.
  assert.deepEqual([...new Set(first.posts.map((post) => post.redirect))], ["error"]);

  const second = await cycle(runner, answering(twoDays));
  assert.equal(second.ntfy.length + second.discord.length, 0, "each remembers what it alerted");
});

test("one user's failing target or failing check leaves the others alone, and only they hear of it", async (t) => {
  const { data, events, runner } = setup(t);
  user(data, "mute", { ntfy: ntfyTopic("mute") }, [fakeShop()]);
  const broken = user(data, "broken", { discord: "https://discord.com/api/webhooks/9/broken" }, [fakeShop()]);
  user(data, "fine", { discord: DISCORD }, [fakeShop()]);
  // A state broken under a running watcher fails its check's save.
  await cycle(runner, answering(() => json({ data: { slots: {} } })));
  fs.writeFileSync(path.join(broken, "state.json"), "{broken");

  const { posts } = await cycle(runner, (url) => (url.startsWith(NTFY) ? new Response(null, { status: 404 }) : answering(timetable)(url)));
  const to = (url) => posts.filter((post) => post.url.startsWith(url)).map((post) => JSON.parse(post.body).embeds[0].title);
  assert.equal(to(DISCORD).length, 1);
  assert.match(to(DISCORD)[0], /2 tables/, "the fine user's tables go out");
  assert.deepEqual(to("https://discord.com/api/webhooks/9/broken"), ["Check failed"], "the broken user hears of their own failure");
  const failed = events.filter((event) => event.event === "check-failed").map((event) => readUsers(data).find((u) => u.id === event.user).user.name);
  assert.deepEqual(failed.sort(), ["broken", "mute"]);
  // Its error named the state file; the post names no path of the server's.
  for (const dir of [data, fs.realpathSync(data)]) assert.ok(!posts.some((post) => post.body.includes(dir)), "a post names the data directory");
  assert.ok(events.some((event) => event.event === "check-failed" && String(event.error).includes("state.json")), "the log keeps the whole error");
});

test("a failing user backs off on their own, an edit keeps the backoff, and the others are polled every cycle", async (t) => {
  const { data, runner } = setup(t);
  const broken = user(data, "broken", { discord: "https://discord.com/api/webhooks/9/broken" }, [fakeShop({}, "broken-shop")]);
  user(data, "fine", { discord: DISCORD }, [fakeShop()]);
  // Their webhook is gone: every alert of theirs fails, which fails their check.
  const respond = (url) => (url.includes("/webhooks/9/") ? new Response(null, { status: 404 }) : answering(timetable)(url));
  const failing = await cycle(runner, respond);
  assert.deepEqual([...shopsAsked(failing)].sort(), ["broken-shop", "fake-shop"]);

  const next = await cycle(runner, respond);
  assert.deepEqual([...shopsAsked(next)], ["fake-shop"], "the failed user waits out their backoff");
  fs.writeFileSync(path.join(broken, "config.json"), JSON.stringify({ shops: [fakeShop({ after: "10:00" }, "broken-shop")] }));
  assert.deepEqual([...shopsAsked(await cycle(runner, respond))], ["fake-shop"], "an edit does not cut the backoff short");
});

test("each user's last check is kept for their page, against the list on disk now: a failure is of the list it failed on", async (t) => {
  const { data, runner } = setup(t);
  const fine = user(data, "fine", { discord: DISCORD }, [fakeShop()]);
  const broken = user(data, "broken", { discord: "https://discord.com/api/webhooks/9/broken" }, [fakeShop({}, "broken-shop")]);
  const unset = user(data, "unset", {}, [fakeShop()]);
  const text = (dir) => fs.readFileSync(path.join(dir, "config.json"), "utf8");
  const last = (dir) => runner.lastCheck(path.basename(dir), text(dir));
  const config = path.join(fine, "config.json");
  assert.deepEqual(last(fine), { check: null, stale: false, failed: false, idle: false }, "nothing is checked before a cycle");
  const respond = (url) => (url.includes("/webhooks/9/") ? new Response(null, { status: 404 }) : answering(timetable)(url));

  const before = Date.now();
  await cycle(runner, respond);
  const first = last(fine);
  assert.deepEqual([first.stale, first.failed], [false, false]);
  assert.ok(first.check.at >= before);
  assert.deepEqual([first.check.text, first.check.partial], [text(fine), false], "the check names the list it checked");
  assert.deepEqual(last(broken), { check: null, stale: false, failed: true, idle: false }, "a failed check is not a check");
  assert.deepEqual(last(unset), { check: null, stale: false, failed: false, idle: false }, "a user with nowhere to send alerts is not checked");

  fs.writeFileSync(config, JSON.stringify({ shops: [fakeShop({ after: "10:00" })] }));
  assert.deepEqual(last(fine), { ...first, stale: true }, "until the next cycle, the check is of the old list");
  await cycle(runner, respond);
  assert.deepEqual([last(fine).check.text, last(fine).stale], [text(fine), false]);

  // A later failure keeps when the list was last checked, and says the latest failed.
  const checked = last(fine).check;
  fs.writeFileSync(path.join(fine, "state.json"), "{broken");
  await cycle(runner, respond);
  assert.deepEqual(last(fine), { check: checked, stale: false, failed: true, idle: false });
  // An edit since is a list that failure never checked.
  fs.writeFileSync(config, JSON.stringify({ shops: [fakeShop({ after: "11:00" })] }));
  assert.deepEqual(last(fine), { check: checked, stale: true, failed: false, idle: false });
});

test("only answers received are a check: a list wholly deferred for a provider's Retry-After is not checked, one partly deferred is partial, and neither clears a failure", async (t) => {
  const { data, runner } = setup(t);
  const area = { provider: "nesnezeno", shop: "50.0755,14.4378", name: "Karlín", radius: 3, targets: [] };
  user(data, "loud", { discord: DISCORD }, [fakeShop({}, "loud-shop")]);
  // Two lists whose watcher could not open this round: a failure of the list as it is.
  const failedDeferred = user(data, "failed-deferred", { discord: DISCORD }, [fakeShop({}, "failed-deferred-shop")]);
  const failedMixed = user(data, "failed-mixed", { discord: DISCORD }, [fakeShop({}, "failed-mixed-shop"), { ...area, shop: "49.1951,16.6068" }]);
  for (const dir of [failedDeferred, failedMixed]) fs.writeFileSync(path.join(dir, "state.json"), "{broken");
  const limited = (url) => (url.includes("/available/timetable") ? new Response(null, { status: 429, headers: { "Retry-After": "600" } }) : answering(timetable)(url));
  await cycle(runner, limited);
  for (const dir of [failedDeferred, failedMixed]) fs.rmSync(path.join(dir, "state.json"));
  // TableCheck now sits out its Retry-After for everyone.
  const deferred = user(data, "deferred", { discord: DISCORD }, [fakeShop({}, "deferred-shop")]);
  const mixed = user(data, "mixed", { discord: DISCORD }, [fakeShop({}, "mixed-shop"), area]);
  const freshFailing = user(data, "fresh-failing", { discord: DISCORD }, [fakeShop({}, "fresh-failing-shop"), { ...area, shop: "49.1951,16.6068" }]);
  const last = (dir) => runner.lastCheck(path.basename(dir), fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  assert.equal(last(failedDeferred).failed, true);
  // Nesnězeno fails for the list whose other request is deferred, and answers the other.
  const offers = (url) => {
    if (!url.includes("/products/discover")) return answering(timetable)(url);
    return url.includes("49.19") ? new Response(null, { status: 500 }) : json({ meta: { page: 1, total_found: 0 }, data: [] });
  };
  const result = await cycle(runner, offers);
  assert.equal(result.timetables.length, 0, "TableCheck is not asked inside its Retry-After");
  assert.ok(result.calls.some(({ url }) => url.includes("/products/discover")), "Nesnězeno is");
  assert.deepEqual(last(deferred), { check: null, stale: false, failed: false, idle: false }, "nothing answered is no check, and no list without dates");
  assert.equal(last(mixed).check.partial, true, "a list with an unanswered request is checked in part");
  assert.deepEqual(last(failedDeferred), { check: null, stale: false, failed: true, idle: false }, "a wholly deferred round leaves the failure");
  assert.deepEqual(last(failedMixed), { check: null, stale: false, failed: true, idle: false }, "so does one whose only answer failed");
  assert.deepEqual(last(freshFailing), { check: null, stale: false, failed: true, idle: false }, "a round whose only answer failed is a failure");
});

test("each watch's page sees what its last answer matched, by the alerts' own rules, for that exact version only", async (t) => {
  const { data, runner } = setup(t);
  const tomorrow = localParts(Date.now() + 86_400_000, "Europe/Prague").date;
  const offer = (id, { stock = 3, price = 4900, ...rest } = {}) => ({
    __typename: "Product", id, slug: `offer-${id}`, name: `Bag <${id}>`, currency: "CZK", pickup_date: tomorrow, pickup_intervals: "10:00 - 12:00",
    stock_quantity: stock, price_formatted: String(price), regular_price_formatted: "15000", vendor: { name: "Pekárna" }, ...rest,
  });
  const products = [offer("cheap"), offer("sold-out", { stock: 0 }), offer("dear", { price: 20000 })];
  const area = { provider: "nesnezeno", shop: "50.08,14.44", name: "Karlín", radius: 3, targets: [], filter: { maxPrice: 150 } };
  const table = fakeShop();
  const seer = user(data, "seer", { discord: DISCORD }, [table, area]);
  const late = user(data, "late", { ntfy: ntfyTopic("late") }, [fakeShop({ after: "18:00" })]);
  const id = (dir) => path.basename(dir);
  let timetables = timetable;
  const respond = (url) => (url.includes("/products/discover") ? json({ meta: { page: 1, total_found: products.length }, data: products }) : answering(timetables)(url));
  assert.equal(runner.sight(id(seer), table), null, "nothing is seen before a round");

  const first = await cycle(runner, respond);
  const seen = runner.sight(id(seer), table);
  assert.deepEqual(seen.items.map((item) => [item.kind, item.date, item.time, item.party]), [["slot", date, "11:00", 2], ["slot", date, "19:00", 2]]);
  assert.deepEqual([seen.total, seen.partial, seen.failed, seen.old], [2, false, undefined, false]);
  assert.match(seen.items[0].url, /^https:\/\//);
  assert.deepEqual(runner.sight(id(late), fakeShop({ after: "18:00" })).items.map((item) => item.time), ["19:00"], "each list by its own window");
  // The area's first answer is a silent baseline: no alert, and still seen, minus what is sold out or over the cap.
  const food = runner.sight(id(seer), area);
  assert.deepEqual(food.items.map(({ name, price, originalPrice, stock, pickupWindow }) => [name, price, originalPrice, stock, pickupWindow]), [["Bag <cheap>", 49, 150, 3, "10:00 - 12:00"]]);
  assert.equal(food.items[0].url, "https://shop.nesnezeno.eco/product/offer-cheap");
  assert.ok(first.discord.every((post) => !/Bag/.test(JSON.stringify(post))), "the baseline alerts nothing");
  assert.equal(runner.sight(id(late), area), null, "never another list's watch");

  // An edit is another version: until it is checked, nothing is shown for it; the unchanged watch keeps its sight.
  const edited = fakeShop({ after: "18:00" });
  fs.writeFileSync(path.join(seer, "config.json"), JSON.stringify({ shops: [edited, area] }));
  await cycle(runner, (url) => (url.includes("/available/timetable") ? new Response(null, { status: 500 }) : respond(url)));
  assert.equal(runner.sight(id(seer), table), null, "the old version's sight is gone");
  assert.deepEqual(runner.sight(id(seer), edited), { failed: true, idle: false, old: false }, "a failed first answer is no answer");
  assert.equal(runner.sight(id(seer), area).failed, undefined, "the other watch answered");

  await cycle(runner, respond);
  const answered = runner.sight(id(seer), edited);
  assert.deepEqual(answered.items.map((item) => item.time), ["19:00"]);
  // A later failure keeps that answer with its age, marked failed; a round deferred for a Retry-After changes nothing.
  timetables = () => new Response(null, { status: 429, headers: { "Retry-After": "600" } });
  await cycle(runner, respond);
  const failed = runner.sight(id(seer), edited);
  assert.deepEqual([failed.failed, failed.at, failed.items], [true, answered.at, answered.items]);
  await cycle(runner, respond);
  assert.deepEqual(runner.sight(id(seer), edited), failed);
});

test("a match's opening time is known only from a complete answer before it that lacked it, and an offer keeps its photo", async (t) => {
  const { data, runner } = setup(t);
  const tomorrow = localParts(Date.now() + 86_400_000, "Europe/Prague").date;
  const product = { __typename: "Product", id: "bag", slug: "bag", name: "Bag", currency: "CZK", pickup_date: tomorrow, pickup_intervals: "10:00 - 12:00",
    stock_quantity: 3, price_formatted: "4900", regular_price_formatted: "15000", vendor: { name: "Pekárna" }, thumbnail: "https://ecommerce-assets.service.munch.eco/preview/bag.jpg" };
  const area = { provider: "nesnezeno", shop: "50.08,14.44", name: "Karlín", radius: 3, targets: [] };
  const table = fakeShop();
  const dir = user(data, "seer", { discord: DISCORD }, [table, area]);
  let times = [["11:00", "lunch"]];
  let down = false;
  const respond = (url) => (url.includes("/products/discover")
    ? json({ meta: { page: 1, total_found: 1 }, data: [product] })
    : answering(() => (down ? new Response(null, { status: 500 }) : json({ data: { slots: slots(...times) } })))(url));
  const opened = () => Object.fromEntries(runner.sight(path.basename(dir), table).items.map((item) => [item.time, item.opened]));

  await cycle(runner, respond);
  assert.deepEqual(opened(), { "11:00": null }, "the first answer can't tell when anything opened");
  assert.equal(runner.sight(path.basename(dir), area).items[0].image, product.thumbnail);
  times = [["11:00", "lunch"], ["19:00", "dinner"]];
  await cycle(runner, respond);
  const at = runner.sight(path.basename(dir), table).at;
  assert.deepEqual(opened(), { "11:00": null, "19:00": at }, "new since a complete answer: opened at this round");
  await cycle(runner, respond);
  assert.deepEqual(opened(), { "11:00": null, "19:00": at }, "a match still there keeps its time");
  down = true;
  await cycle(runner, respond);
  down = false;
  times = [["11:00", "lunch"], ["19:00", "dinner"], ["21:00", "dinner"]];
  await cycle(runner, respond);
  assert.deepEqual(opened(), { "11:00": null, "19:00": at, "21:00": null }, "after a failed round, when it opened is not known");
  // A round long after the one before (a backoff, a Retry-After) can't date what appeared meanwhile.
  await cycle(runner, respond);
  times = [["11:00", "lunch"], ["19:00", "dinner"], ["21:00", "dinner"], ["22:00", "dinner"]];
  const realNow = Date.now;
  Date.now = () => realNow() + 3_600_000;
  try {
    await cycle(runner, respond);
  } finally {
    Date.now = realNow;
  }
  assert.equal(opened()["22:00"], null, "an hour since the last answer: no time");
});

test("a date the rolling window reaches for the first time holds no openings: only a date the answer before asked too", async (t) => {
  const { data, runner } = setup(t);
  const shop = { shop: "rolling", name: "Rolling", partySize: 2, targets: [{ days: 3 }] };
  const dir = user(data, "roller", { discord: DISCORD }, [shop]);
  const now = Date.now();
  const day = (n) => localParts(now + n * 86_400_000, "Asia/Tokyo").date;
  let open = {};
  // Every date asked is listed, so each answer is complete.
  const respond = answering(() => json({ data: { slots: Object.fromEntries([0, 1, 2, 3, 4].map((n) => [day(n), Object.fromEntries((open[n] ?? []).map((time) => [epochAt(day(n), time, "Asia/Tokyo") / 1000, { available: true, seconds: parseClock(time), meal: "dinner" }]))])) } }));
  const round = async (shift) => {
    const { calls } = await against((request) => respond(request.url), () => runner.cycle(now + shift * 86_400_000), (url) => ({ url: String(url) }));
    return calls;
  };
  const opened = () => Object.fromEntries(runner.sight(path.basename(dir), shop).items.map((item) => [`${item.date} ${item.time}`, item.opened]));
  await round(0);
  open = { 2: ["19:00"] };
  await round(0);
  const at = runner.sight(path.basename(dir), shop).at;
  assert.deepEqual(opened(), { [`${day(2)} 19:00`]: at }, "new on a date asked before: opened");
  // A day later the window ends a day later too, on a date never asked before.
  open = { 2: ["19:00", "20:00"], 3: ["18:00"] };
  await round(1);
  assert.deepEqual(opened(), { [`${day(2)} 19:00`]: at, [`${day(2)} 20:00`]: runner.sight(path.basename(dir), shop).at, [`${day(3)} 18:00`]: null });
});

test("a round in which some of a restaurant's dates answered and some didn't dates what is new on the answered ones, and nothing in the round after it", async (t) => {
  const { data, runner } = setup(t);
  const day = (n) => localParts(Date.now() + n * 86_400_000, "Asia/Tokyo").date;
  const shop = { shop: "split", name: "Split", partySize: 2, targets: [{ date: day(1) }, { date: day(2) }] };
  const dir = user(data, "splitter", { discord: DISCORD }, [shop]);
  let open = { 1: ["19:00"], 2: ["19:00"] };
  let down = null;
  // Each request answers for its own date, or fails when that date is down.
  const respond = answering((url) => {
    const asked = new URL(url).searchParams.get("reservation[start_date]");
    const n = [1, 2].find((m) => day(m) === asked);
    if (n === down) return new Response(null, { status: 500 });
    return json({ data: { slots: { [asked]: Object.fromEntries((open[n] ?? []).map((time) => [epochAt(asked, time, "Asia/Tokyo") / 1000, { available: true, seconds: parseClock(time), meal: "dinner" }])) } } });
  });
  const sight = () => runner.sight(path.basename(dir), shop);
  const opened = () => Object.fromEntries(sight().items.map((item) => [`${item.date === day(1) ? 1 : 2} ${item.time}`, item.opened]));
  await cycle(runner, respond);
  await cycle(runner, respond);
  // Day 2 fails; day 1 answers with a new table.
  open = { 1: ["19:00", "20:00"], 2: ["19:00"] };
  down = 2;
  await cycle(runner, respond);
  const split = sight();
  assert.equal(split.partial, true);
  assert.equal(opened()["1 20:00"], split.at, "new on a date that answered, after a complete answer: opened");
  // Both answer again: what day 2 shows new may have come while it was down.
  open = { 1: ["19:00", "20:00"], 2: ["19:00", "21:00"] };
  down = null;
  await cycle(runner, respond);
  assert.equal(sight().partial, false);
  assert.equal(opened()["2 21:00"], null, "after a partial round, when it opened is not known");
  assert.equal(opened()["1 20:00"], split.at, "a table still there keeps its time");
  open = { 1: ["19:00", "20:00"], 2: ["19:00", "21:00", "22:00"] };
  await cycle(runner, respond);
  assert.equal(opened()["2 22:00"], sight().at, "complete again: dated again");
});

test("a list with no date in range asks nothing and says so, until it has one", async (t) => {
  const { data, runner } = setup(t);
  const today = weekdayOf(localParts(Date.now(), "Asia/Tokyo").date);
  const other = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].find((day) => day !== today);
  const dir = user(data, "idle", { discord: DISCORD }, [{ shop: "idle-shop", name: "Idle", partySize: 2, targets: [{ days: 1, weekdays: [other] }] }]);
  const config = path.join(dir, "config.json");
  const last = () => runner.lastCheck(path.basename(dir), fs.readFileSync(config, "utf8"));
  const result = await cycle(runner);
  assert.equal(result.timetables.length, 0);
  assert.deepEqual(last(), { check: null, stale: false, failed: false, idle: true });
  fs.writeFileSync(config, JSON.stringify({ shops: [{ shop: "idle-shop", name: "Idle", partySize: 2, targets: [{ days: 1 }] }] }));
  assert.equal(last().idle, false, "an edit is a list that was never found idle");
  await cycle(runner);
  assert.deepEqual([last().idle, Boolean(last().check)], [false, true]);
});

test("a user's unreadable files refuse only that user, and a watcher that failed to open is tried again", async (t) => {
  const { data, events, runner } = setup(t);
  const nulled = user(data, "nulled", { discord: DISCORD }, [fakeShop({}, "nulled-shop")]);
  fs.writeFileSync(path.join(nulled, "user.json"), "null");
  const dirConfig = user(data, "dir-config", { discord: DISCORD });
  fs.mkdirSync(path.join(dirConfig, "config.json"));
  const stale = user(data, "stale", { discord: "https://discord.com/api/webhooks/5/stale" }, [fakeShop({}, "stale-shop")]);
  fs.writeFileSync(path.join(stale, "state.json"), "{broken");
  user(data, "fine", { discord: DISCORD }, [fakeShop()]);

  const first = await cycle(runner);
  assert.deepEqual([...shopsAsked(first)], ["fake-shop"]);
  assert.equal(first.discord.length, 1, "the fine user is alerted");
  const refused = events.filter((event) => event.event === "user-refused").map((event) => event.user);
  assert.equal(refused.length, 3);

  // Repaired outside the page, with no edit: picked up at the next cycle.
  fs.rmSync(path.join(stale, "state.json"));
  assert.deepEqual([...shopsAsked(await cycle(runner))].sort(), ["fake-shop", "stale-shop"]);
  assert.equal(events.filter((event) => event.event === "user-refused").length, 3, "a refusal is logged once while it lasts");
});

test("a user with nowhere to send alerts, or a stored target off the allowlist, is not polled", async (t) => {
  const { data, events, runner } = setup(t);
  user(data, "unset", {}, [fakeShop({}, "unset-shop")]);
  user(data, "elsewhere", { ntfy: "https://ntfy.evil.example/seatgoblin-aaaaaaaaaaaaaaaaaaaaaaaa" }, [fakeShop({}, "elsewhere-shop")]);
  user(data, "forged", { discord: "https://discord.com.evil.example/api/webhooks/1/x" }, [fakeShop({}, "forged-shop")]);
  user(data, "fine", { discord: DISCORD }, [fakeShop()]);
  const result = await cycle(runner);
  assert.deepEqual([...shopsAsked(result)], ["fake-shop"]);
  assert.deepEqual([...new Set(result.posts.map((post) => new URL(post.url).host))], ["discord.com"]);
  assert.ok(!result.posts.some((post) => post.url.includes("/webhooks/1/")));
  assert.deepEqual(events.filter((event) => event.event === "notify-skipped"), []);
});

test("a revoked user is dropped, and one revoked mid-cycle hears nothing", async (t) => {
  const { data, events, runner } = setup(t);
  user(data, "leaving", { discord: "https://discord.com/api/webhooks/8/leaving" }, [fakeShop({}, "leaving-shop")]);
  user(data, "fine", { discord: DISCORD }, [fakeShop()]);
  await cycle(runner, answering(() => json({ data: { slots: {} } })));

  // Revoked while their shop is being read: their save fails, and no "Check failed" goes out.
  const mid = await cycle(runner, answering((url) => {
    if (url.includes("leaving-shop")) revokeUser(data, "leaving");
    return timetable();
  }));
  assert.ok(events.some((event) => event.event === "check-failed"));
  assert.ok(!mid.posts.some((post) => post.url.includes("/webhooks/8/")), "a revoked user gets no post");

  const after = await cycle(runner);
  assert.deepEqual([...shopsAsked(after)], ["fake-shop"]);
  assert.ok(events.some((event) => event.event === "user-removed"));

  // A user revoked between cycles, with nothing failing, is not polled again.
  user(data, "healthy", { discord: "https://discord.com/api/webhooks/6/healthy" }, [fakeShop({}, "healthy-shop")]);
  assert.deepEqual([...shopsAsked(await cycle(runner))].sort(), ["fake-shop", "healthy-shop"]);
  revokeUser(data, "healthy");
  assert.deepEqual([...shopsAsked(await cycle(runner))], ["fake-shop"]);
});

test("an edit takes effect at the next cycle, with the state kept", async (t) => {
  const { data, runner } = setup(t);
  const dir = user(data, "editor", { discord: DISCORD }, [fakeShop({ before: "12:00" })]);
  assert.match((await cycle(runner)).discord[0].embeds[0].title, /11:00/);

  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [fakeShop()] }));
  const edited = await cycle(runner);
  assert.equal(edited.discord.length, 1);
  assert.doesNotMatch(edited.discord[0].embeds[0].title, /11:00/, "the table it already alerted stays quiet");
  assert.match(edited.discord[0].embeds[0].title, /19:00/);

  // A friend's new alert target is picked up too.
  saveUser(dir, { ...readUsers(data)[0].user, discord: undefined, ntfy: ntfyTopic("editor") });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [fakeShop({ after: "20:00" })] }));
  writeState(dir, {});
  const moved = await cycle(runner, answering(() => json({ data: { slots: slots(["21:00", "dinner"]) } })));
  assert.equal(moved.discord.length, 0);
  assert.equal(moved.ntfy.length, 1);
});

test("a new alert channel alone replaces the watcher: the next alert goes there", async (t) => {
  const { data, runner } = setup(t);
  user(data, "rotating", { ntfy: ntfyTopic("first") }, [fakeShop({ before: "12:00" })]);
  assert.deepEqual((await cycle(runner)).ntfy.map((post) => post.topic), ["seatgoblin-firstaaaaaaaaaaaaaaaaaaa"]);
  // A re-invite replaces the topic and nothing else.
  inviteUser(data, "rotating");
  const { topic } = new URL(readUsers(data)[0].user.ntfy).pathname.match(/\/(?<topic>[^/]+)$/).groups;
  const next = await cycle(runner, answering(() => json({ data: { slots: slots(["11:30", "lunch"]) } })));
  assert.deepEqual(next.ntfy.map((post) => post.topic), [topic]);
});

test("only a failed check's own error is cut short of the data directory: alerts go out as written", async (t) => {
  const { data, runner } = setup(t);
  user(data, "named", { discord: DISCORD }, [{ ...fakeShop(), name: `Bistro ${data}` }]);
  const { discord } = await cycle(runner);
  assert.ok(discord[0].embeds[0].title.startsWith(`Bistro ${data} — `), "an alert's own text is not rewritten");
});

test("the cycle is the fixed interval, raised to the slowest watched provider's minimum", (t) => {
  assert.equal(hostInterval([]), HOST_EVERY_SECONDS * 1000);
  assert.equal(hostInterval([{ provider: "nesnezeno" }, { provider: "tablecheck" }]), HOST_EVERY_SECONDS * 1000);
  const { features } = PROVIDERS.tabelog;
  const before = features.minPollSeconds;
  features.minPollSeconds = HOST_EVERY_SECONDS + 180;
  t.after(() => (features.minPollSeconds = before));
  assert.equal(hostInterval([{ provider: "tablecheck" }, { provider: "tabelog" }]), (HOST_EVERY_SECONDS + 180) * 1000);
});

test("no hosted watcher reaches a checkout: no env, no booking, no session directory", async (t) => {
  // The process env would turn checkout on for a single-config watcher.
  const env = { AUTO_BOOK: process.env.AUTO_BOOK, AUTO_PAY: process.env.AUTO_PAY };
  t.after(() => {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.AUTO_BOOK = "1";
  process.env.AUTO_PAY = "1";
  const { data, events, runner } = setup(t);
  // A watch list written past the page with booking on is refused whole.
  const smuggled = user(data, "smuggler", { discord: DISCORD }, [{ ...fakeShop(), booking: { enabled: true, pay: true } }]);
  const plain = user(data, "plain", { discord: "https://discord.com/api/webhooks/7/plain" }, [fakeShop()]);

  const { discord } = await cycle(runner);
  assert.equal(discord.length, 1, "the plain user is alerted");
  assert.doesNotMatch(JSON.stringify(discord[0]), /Booking now/);
  assert.ok(events.some((event) => event.event === "user-refused" && /booking is not available in hosted mode/.test(event.error)));
  for (const dir of [smuggled, plain]) assert.equal(fs.existsSync(path.join(dir, "claims", "checkout.json")), false);

  // Shops reach the providers without the config directory, so a Tabelog read is anonymous.
  fs.writeFileSync(path.join(plain, "config.json"), JSON.stringify({ shops: [{ shop: "https://tabelog.com/en/tokyo/A1301/A130101/13000001/", targets: [{ date }] }] }));
  assert.deepEqual(loadHosted(path.join(plain, "config.json")).shops.map((shop) => "dir" in shop), [false]);
});

test("page notifications go to each of a friend's devices: a dead one leaves the list, a failing one holds back no other, and none hears an alert twice", async (t) => {
  const { data, events } = setup(t);
  const keys = loadPushKeys(data);
  const log = Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (event, fields) => events.push({ level, event, ...fields })]));
  const runner = { ...createHostRunner({ data, ntfy: NTFY, push: { keys, subject: "https://alerts.example" }, log }), reached: [] };
  const [good, dead, failing] = ["https://fcm.googleapis.com/fcm/send/good", "https://web.push.apple.com/dead", "https://updates.push.services.mozilla.com/wpush/v2/failing"].map(browserSubscription);
  const device = (sub, id) => ({ id, label: id, kind: "other", endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: keys.id, confirmed: true });
  // Their ntfy topic stays stored, unused: a test arrived on a device, so the page took their alerts over.
  const dir = user(data, "paged", { ntfy: ntfyTopic("paged"), page: true, devices: [device(good, "good"), device(dead, "dead"), device(failing, "failing")] }, [fakeShop()]);
  const push = (url) => {
    if (url === dead.endpoint) return new Response(null, { status: 410 });
    if (url === failing.endpoint) return new Response(null, { status: 400 });
    if (url === good.endpoint) return new Response(null, { status: 201 });
    return answering(timetable)(url);
  };
  const first = await cycle(runner, push);
  assert.equal(first.ntfy.length, 0, "no doubles in the ntfy app");
  const to = (result, sub) => result.calls.filter((call) => call.url === sub.endpoint);
  assert.equal(to(first, good).length, 1);
  const message = JSON.parse(decrypt(to(first, good)[0].body, good));
  assert.match(message.title, /2 tables/);
  assert.match(message.url, /^https:\/\//, "tapping it opens the booking page");
  assert.equal(to(first, dead).length, 1);
  assert.equal(to(first, failing).length, 1, "a client error is not retried");
  const stored = JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8"));
  assert.deepEqual(stored.devices.map((d) => d.id), ["good", "failing"], "the dead device left the list");
  assert.deepEqual(stored.devices.map((d) => Boolean(d.failing)), [false, true], "the refusing one is marked, so its row says so");
  assert.deepEqual(stored.lost, [{ id: "dead", label: "dead", kind: "other", confirmed: true }], "the page can say which stopped, and it can come back");
  assert.equal(stored.dead.length, 1, "its address is never taken again");
  assert.ok(Number.isFinite(message.found), "when it was found, which the device shows in its own time");
  const ttl = Number(to(first, good)[0].headers.TTL);
  assert.ok(ttl > 0 && ttl <= 12 * 3600 && ttl <= at("19:00") - Date.now() / 1000 + 1, `at most 12 hours, and never past the table: ${ttl}`);
  assert.ok(events.some((event) => event.event === "push-device-gone" && event.device === "dead"));
  for (const sub of [good, dead, failing]) assert.ok(!JSON.stringify(events).includes(sub.endpoint), "no endpoint is logged");

  const second = await cycle(runner, push);
  assert.equal(to(second, good).length + to(second, failing).length, 0, "nothing is sent twice");

  // The last device gone: nothing is polled, and the page can say which one stopped.
  saveUser(dir, { ...JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8")), devices: [device(dead, "phone")] });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [fakeShop({ after: "20:00" })] }));
  writeState(dir, {});
  await cycle(runner, (url) => (url.includes("/available/timetable") ? json({ data: { slots: slots(["21:00", "dinner"]) } }) : push(url)));
  const after = JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8"));
  assert.deepEqual([after.devices, after.lost.map((entry) => entry.label)], [[], ["dead", "phone"]]);
  assert.equal(targetSpec(after, NTFY), null, "not the ntfy topic either: notifications are off, and the page says so");
  assert.deepEqual([...shopsAsked(await cycle(runner, push))], [], "not polled");
});

test("a device saved under another key pair is dropped at once, as nothing can reach it", async (t) => {
  const { data, events } = setup(t);
  const keys = loadPushKeys(data);
  const runner = { ...createHostRunner({ data, ntfy: NTFY, push: { keys, subject: "https://alerts.example" }, log: { debug() {}, info() {}, error() {}, warn: (event, fields) => events.push({ event, ...fields }) } }), reached: [] };
  const sub = browserSubscription();
  const dir = user(data, "rekeyed", { devices: [{ id: "old", label: "iPhone", endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: "another-key" }] }, [fakeShop()]);
  const result = await cycle(runner);
  assert.equal(result.calls.filter((call) => call.url === sub.endpoint).length, 0);
  assert.deepEqual([...shopsAsked(result)], []);
  const after = JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8"));
  assert.deepEqual([after.devices, after.lost], [[], [{ id: "old", label: "iPhone", confirmed: false }]], "kept without its address, so it can renew itself");
  assert.deepEqual(events.map((event) => event.event), ["push-devices-dropped"]);
});

test("a friend whose directory can't be written loses only their own round when a stale device is dropped", async (t) => {
  const { data, events } = setup(t);
  const keys = loadPushKeys(data);
  const log = Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (event, fields) => events.push({ level, event, ...fields })]));
  const runner = { ...createHostRunner({ data, ntfy: NTFY, push: { keys, subject: "https://alerts.example" }, log }), reached: [] };
  const sub = browserSubscription();
  const stuck = user(data, "stuck", { devices: [{ id: "old", label: "iPhone", endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: "another-key" }] }, [fakeShop()]);
  user(data, "fine", { ntfy: ntfyTopic("fine") }, [fakeShop({}, "other-shop")]);
  fs.chmodSync(stuck, 0o500);
  let result;
  try {
    result = await cycle(runner);
  } finally {
    fs.chmodSync(stuck, 0o700);
  }
  assert.equal(result.ntfy.length, 1, "the other friend is still alerted");
  assert.ok(events.some((event) => event.event === "user-refused"), "the stuck one is reported");
});

test("an address renewed while the old one was being sent to stays, and a device whose service refuses is marked until one goes through", async (t) => {
  const { data } = setup(t);
  const keys = loadPushKeys(data);
  const fresh_ = () => ({ ...createHostRunner({ data, ntfy: NTFY, push: { keys, subject: "https://alerts.example" }, log: { debug() {}, info() {}, warn() {}, error() {} } }), reached: [] });
  let runner = fresh_();
  const [old, fresh] = ["https://web.push.apple.com/old", "https://web.push.apple.com/new"].map(browserSubscription);
  const device = (sub) => ({ id: "phone", label: "iPhone", kind: "iphone", endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: keys.id, confirmed: true });
  const dir = user(data, "renewing", { devices: [device(old)] }, [fakeShop()]);
  const file = path.join(dir, "user.json");
  await cycle(runner, (url) => {
    if (url === old.endpoint) {
      // The phone's page renewed it meanwhile.
      saveUser(dir, { ...JSON.parse(fs.readFileSync(file, "utf8")), devices: [device(fresh)] });
      return new Response(null, { status: 410 });
    }
    return answering(timetable)(url);
  });
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual([after.devices.map((d) => d.endpoint), after.lost], [[fresh.endpoint], undefined], "only the address that failed is dropped");

  // A service refusing (403) marks the device; the next alert that goes through clears it.
  // (A new runner each time: the failed round above backs this friend off.)
  runner = fresh_();
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [fakeShop({ after: "20:00" })] }));
  await cycle(runner, (url) => (url === fresh.endpoint ? new Response(null, { status: 403 }) : url.includes("/available/timetable") ? json({ data: { slots: slots(["21:00", "dinner"]) } }) : answering(timetable)(url)));
  assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).devices[0].failing, "marked failing");
  writeState(dir, {});
  runner = fresh_();
  await cycle(runner, (url) => (url === fresh.endpoint ? new Response(null, { status: 201 }) : url.includes("/available/timetable") ? json({ data: { slots: slots(["21:00", "dinner"]) } }) : answering(timetable)(url)));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).devices[0].failing, undefined, "cleared once one went through");
});

test("a friend trying the page keeps their ntfy topic, tested or not, beside the device until a test arrives on one", async (t) => {
  const { data } = setup(t);
  const keys = loadPushKeys(data);
  const runner = { ...createHostRunner({ data, ntfy: NTFY, push: { keys, subject: "https://alerts.example" }, log: { debug() {}, info() {}, warn() {}, error() {} } }), reached: [] };
  const sub = browserSubscription();
  const device = { id: "new", label: "iPhone", kind: "iphone", endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: keys.id };
  user(data, "trying", { ntfy: ntfyTopic("trying"), devices: [device] }, [fakeShop()]);
  const result = await cycle(runner, (url) => (url === sub.endpoint ? new Response(null, { status: 201 }) : answering(timetable)(url)));
  assert.equal(result.ntfy.length, 1, "the ntfy app still gets the alert");
  assert.equal(result.calls.filter((call) => call.url === sub.endpoint).length, 1, "and so does the device");
});

test("a batch that fails as a whole is retried round after round without repeating what each target took, across a rebuilt watcher and Check failed posts", async (t) => {
  const { data } = setup(t);
  const keys = loadPushKeys(data);
  const runner = { ...createHostRunner({ data, ntfy: NTFY, push: { keys, subject: "https://alerts.example" }, log: { debug() {}, info() {}, warn() {}, error() {} } }), reached: [] };
  const [good, refusing, other] = ["https://fcm.googleapis.com/fcm/send/good", "https://web.push.apple.com/refusing", "https://fcm.googleapis.com/fcm/send/other"].map(browserSubscription);
  const device = (sub, id) => ({ id, label: id, kind: "other", endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: keys.id });
  const shops = [{ ...fakeShop({}, "shop-one"), name: "One" }, { ...fakeShop({}, "shop-two"), name: "Two" }];
  // Neither has confirmed a device, so ntfy and Discord keep getting alerts beside them.
  const ntfyDir = user(data, "n", { ntfy: ntfyTopic("n"), devices: [device(good, "good"), device(refusing, "refusing")] }, shops);
  user(data, "d", { discord: DISCORD, devices: [device(other, "other")] }, shops);
  // Who took what: [target, title] for every post a target accepted.
  const took = [];
  let failing = true;
  const subs = { [good.endpoint]: good, [refusing.endpoint]: refusing, [other.endpoint]: other };
  const respond = ({ url, body }) => {
    if (url.includes("/available/timetable")) return timetable();
    let target, titles;
    if (url.startsWith(NTFY)) [target, titles] = ["ntfy", [JSON.parse(body).title]];
    else if (url.startsWith("https://discord.com/")) [target, titles] = ["discord", JSON.parse(body).embeds.map((e) => e.title)];
    else if (subs[url]) [target, titles] = [url, [JSON.parse(decrypt(body, subs[url])).title]];
    else return new Response(null, { status: 404 });
    const lifecycle = titles.every((title) => title === "Check failed");
    // While failing: everyone takes One and refuses Two, Discord refuses the whole post; the refusing device refuses always.
    const refuse = url === refusing.endpoint || (failing && !lifecycle && (target === "discord" || titles.some((title) => /Two/.test(title))));
    if (refuse) return new Response(null, { status: url === refusing.endpoint ? 403 : 400 });
    for (const title of titles) took.push([target, title]);
    return new Response(null, { status: target === "ntfy" ? 200 : target === "discord" ? 204 : 201 });
  };
  const round = (i) => against(respond, () => runner.cycle(Date.now() + i * 3600_000), (url, init) => ({ url: String(url), body: init?.body }));
  for (let i = 0; i < 4; i++) {
    if (i === 2) fs.appendFileSync(path.join(ntfyDir, "config.json"), "\n"); // an edit replaces the watcher mid-retry
    if (i === 3) failing = false;
    await round(i);
  }
  const alerts = took.filter(([, title]) => title !== "Check failed");
  const count = (target, name) => alerts.filter(([t, title]) => t === target && title.includes(name)).length;
  for (const target of ["ntfy", good.endpoint, "discord", other.endpoint]) {
    assert.deepEqual([count(target, "One"), count(target, "Two")], [1, 1], `${target.startsWith("https://") ? "a device" : target} took each alert once`);
  }
  assert.deepEqual([count(refusing.endpoint, "One"), count(refusing.endpoint, "Two")], [0, 0]);
  assert.ok(took.some(([target, title]) => target === "ntfy" && title === "Check failed"), "Check failed went out between the retries");
  assert.ok(JSON.parse(fs.readFileSync(path.join(ntfyDir, "user.json"), "utf8")).devices.find((d) => d.id === "refusing").failing, "the refusing device is marked, beside the working one");
});
