// The hosted runner in process: several users' watchers polled together, every
// request answered by a swapped fetch.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOST_EVERY_SECONDS, createHostRunner, heldList, hostInterval, owedList, routedNotifier } from "../src/host-runner.mjs";
import { inviteUser, loadHosted, places, readUsers, ready, revokeUser, saveUser } from "../src/host-store.mjs";
import { loadPushKeys } from "../src/webpush.mjs";
import { browserSubscription, decrypt } from "./helpers/push.mjs";
import { PROVIDERS } from "../src/providers.mjs";
import { addDays, epochAt, localParts, parseClock } from "../src/time.mjs";
import { weekdayOf } from "../src/targets.mjs";
import { against, json } from "./helpers/http.mjs";
import { writeState } from "./helpers/state.mjs";

const NTFY = "https://ntfy.example";
const ORIGIN = "https://alerts.example";
const date = localParts(Date.now() + 86_400_000, "Asia/Tokyo").date;
const at = (time) => epochAt(date, time, "Asia/Tokyo") / 1000;
const slots = (...times) => ({
  [date]: Object.fromEntries(times.map(([time, meal]) => [at(time), { available: true, seconds: parseClock(time), meal }])),
});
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
  const log = Object.fromEntries(
    ["debug", "info", "warn", "error"].map((level) => [
      level,
      (event, fields) => {
        if (event === REACHED_CHECKOUT) {
          reached.push(fields);
          throw new Error("a hosted watcher reached a checkout");
        }
        events.push({ level, event, ...fields });
      },
    ]),
  );
  const runner = createHostRunner({ data, ntfy: NTFY, origin: ORIGIN, log });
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

const fakeShop = (target = {}, shop = "fake-shop") => ({
  shop,
  name: "Fake Shop",
  partySize: 2,
  targets: [JSON.parse(JSON.stringify({ date, ...target }))],
});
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
  const { calls } = await against(
    (request) => respond(request.url, request),
    () => runner.cycle(),
    (url, init) => ({ url: String(url), body: init?.body, redirect: init?.redirect, headers: init?.headers }),
  );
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
  const twoDays = () =>
    json({
      data: {
        slots: Object.fromEntries(
          [date, after].map((day) => [
            day,
            { [epochAt(day, "19:00", "Asia/Tokyo") / 1000]: { available: true, seconds: parseClock("19:00"), meal: "dinner" } },
          ]),
        ),
      },
    });

  const first = await cycle(runner, answering(twoDays));
  const asked = first.timetables.map(({ url }) => new URL(url).searchParams.get("reservation[start_date]"));
  assert.equal(asked.length, 3, "tomorrow is asked once for both");
  assert.deepEqual(new Set(asked).size, 3);
  assert.deepEqual(
    first.ntfy.map((post) => post.topic),
    ["seatgoblin-everydayaaaaaaaaaaaaaaaa"],
  );
  assert.match(first.ntfy[0].title, /2 tables/, "a table on each day");
  assert.equal(first.discord.length, 1, "only the day this user watches");
  assert.match(first.discord[0].embeds[0].title, /19:00/);
  // A hosted post never follows a redirect off the host it was addressed to.
  assert.deepEqual([...new Set(first.posts.map((post) => post.redirect))], ["error"]);

  const second = await cycle(runner, answering(twoDays));
  assert.equal(second.ntfy.length + second.discord.length, 0, "each remembers what it alerted");
});

test("one user's failing place or failing check leaves the others alone, and one failed check tells no one", async (t) => {
  const { data, events, runner } = setup(t);
  user(data, "mute", { ntfy: ntfyTopic("mute") }, [fakeShop()]);
  const broken = user(data, "broken", { discord: "https://discord.com/api/webhooks/9/broken" }, [fakeShop()]);
  user(data, "fine", { discord: DISCORD }, [fakeShop()]);
  // A state broken under a running watcher fails its check's save.
  await cycle(
    runner,
    answering(() => json({ data: { slots: {} } })),
  );
  fs.writeFileSync(path.join(broken, "state.json"), "{broken");

  const { posts } = await cycle(runner, (url) => (url.startsWith(NTFY) ? new Response(null, { status: 404 }) : answering(timetable)(url)));
  const to = (url) => posts.filter((post) => post.url.startsWith(url)).map((post) => JSON.parse(post.body).embeds[0].title);
  assert.equal(to(DISCORD).length, 1);
  assert.match(to(DISCORD)[0], /2 tables/, "the fine user's tables go out");
  assert.deepEqual(to("https://discord.com/api/webhooks/9/broken"), [], "one failed check is no news to its friend");
  const failed = events
    .filter((event) => event.event === "check-failed")
    .map((event) => readUsers(data).find((u) => u.id === event.user).user.name);
  assert.deepEqual(failed, ["broken"], "a place that refuses an alert fails no check");
  assert.ok(readUsers(data).find((u) => u.user.name === "mute").user.ntfy.failing, "the refusing topic is marked, so its row says so");
  assert.ok(
    events.some((event) => event.event === "check-failed" && String(event.error).includes("state.json")),
    "the log keeps the whole error",
  );
});

test("a failing user backs off on their own, an edit keeps the backoff, and the others are polled every cycle", async (t) => {
  const { data, runner } = setup(t);
  const broken = user(data, "broken", { discord: "https://discord.com/api/webhooks/9/broken" }, [fakeShop({}, "broken-shop")]);
  user(data, "fine", { discord: DISCORD }, [fakeShop()]);
  // Their restaurant's site fails every request, which fails their check.
  const respond = (url) => (url.includes("/broken-shop/") ? new Response(null, { status: 500 }) : answering(timetable)(url));
  const failing = await cycle(runner, respond);
  assert.deepEqual([...shopsAsked(failing)].sort(), ["broken-shop", "fake-shop"]);

  const next = await cycle(runner, respond);
  assert.deepEqual([...shopsAsked(next)], ["fake-shop"], "the failed user waits out their backoff");
  fs.writeFileSync(path.join(broken, "config.json"), JSON.stringify({ shops: [fakeShop({ after: "10:00" }, "broken-shop")] }));
  assert.deepEqual([...shopsAsked(await cycle(runner, respond))], ["fake-shop"], "an edit does not cut the backoff short");
});

test("a friend hears of a watch that fails three checks in a row once, in plain words, and once it works again, across a restart", async (t) => {
  const { data, events, runner } = setup(t);
  const dir = user(data, "linked", { discord: DISCORD }, [{ ...fakeShop({}, "gone-shop"), name: "Gone Grill" }, fakeShop()]);
  const start = Date.now();
  const hour = (h) => new Date(start + h * 3600_000).toISOString();
  let gone = true;
  const respond = (url) => (gone && url.includes("/gone-shop/") ? new Response(null, { status: 404 }) : answering(timetable)(url));
  // What isn't a table alert ("Name — when").
  const notices = (result) => sent(result).filter((embed) => !embed.title.includes(" — "));

  assert.deepEqual(notices(await roundAt(runner, hour(0), respond)), [], "one failed check is no news");
  const early = runner.sight(path.basename(dir), { ...fakeShop({}, "gone-shop"), name: "Gone Grill" });
  assert.deepEqual([early.failed, early.missing], [true, false], "nor does Tables say the page is missing yet");
  assert.deepEqual(notices(await roundAt(runner, hour(1), respond)), []);
  const told = notices(await roundAt(runner, hour(2), respond));
  assert.deepEqual(
    told.map((embed) => [embed.title, embed.url]),
    [["Gone Grill: page not found", `${ORIGIN}/tables`]],
    "the third says the page is missing and names the watch",
  );
  assert.match(told[0].description, /Check its link on Tables/);
  assert.doesNotMatch(told[0].description, /HTTP|404|Error/, "no error text");
  const gonePage = runner.sight(path.basename(dir), { ...fakeShop({}, "gone-shop"), name: "Gone Grill" });
  assert.deepEqual([gonePage.failed, gonePage.missing], [true, true], "Tables can say the page is missing");
  assert.deepEqual(notices(await roundAt(runner, hour(3), respond)), [], "told once per streak");
  assert.deepEqual(
    events.filter((event) => event.level === "error"),
    [],
    "the watcher's own post (Shop checks failing) goes nowhere, quietly",
  );
  assert.ok(fs.existsSync(path.join(dir, "failing.json")));

  // A restart neither tells again nor forgets to tell it works again.
  const restarted = {
    ...createHostRunner({ data, ntfy: NTFY, origin: ORIGIN, log: { debug() {}, info() {}, warn() {}, error() {} } }),
    reached: [],
  };
  for (const h of [4, 5, 6]) assert.deepEqual(notices(await roundAt(restarted, hour(h), respond)), []);
  gone = false;
  assert.deepEqual(
    notices(await roundAt(restarted, hour(7), respond)).map((embed) => embed.title),
    ["Gone Grill works again"],
  );
  assert.deepEqual(notices(await roundAt(restarted, hour(8), respond)), []);
  assert.equal(fs.existsSync(path.join(dir, "failing.json")), false);
});

const notices = (result) => sent(result).filter((embed) => !embed.title.includes(" — "));
const hourOf = (start) => (h) => new Date(start + h * 3600_000).toISOString();
const failingAt = (shop) => (url) => (url.includes(`/${shop}/`) ? new Response(null, { status: 500 }) : answering(timetable)(url));

test("a watch stopped after its friend was told it fails is forgotten, so one added again is told afresh", async (t) => {
  const { data, runner } = setup(t);
  const gone = { ...fakeShop({}, "gone-shop"), name: "Gone Grill" };
  const dir = user(data, "stopper", { discord: DISCORD }, [gone, fakeShop()]);
  const hour = hourOf(Date.now());
  for (const h of [0, 1, 2]) await roundAt(runner, hour(h), failingAt("gone-shop"));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "failing.json"), "utf8")), [`tablecheck:gone-shop`]);
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [fakeShop()] }));
  await roundAt(runner, hour(3), failingAt("gone-shop"));
  assert.equal(fs.existsSync(path.join(dir, "failing.json")), false);
});

test("a watch with nothing to ask beside a failing one is neither failed nor told of", async (t) => {
  const { data, runner } = setup(t);
  const past = localParts(Date.now() - 5 * 86_400_000, "Asia/Tokyo").date;
  const dir = user(data, "p", { discord: DISCORD }, [
    { ...fakeShop({ date: past }, "past-shop"), name: "Past Place" },
    { ...fakeShop({}, "gone-shop"), name: "Gone Grill" },
  ]);
  const hour = hourOf(Date.now());
  const told = [];
  for (const h of [0, 1, 2, 3]) told.push(...notices(await roundAt(runner, hour(h), failingAt("gone-shop"))).map((embed) => embed.title));
  assert.deepEqual(told, ["Can't check Gone Grill"]);
  assert.deepEqual(runner.sight(path.basename(dir), { ...fakeShop({ date: past }, "past-shop"), name: "Past Place" }), {
    idle: true,
    old: false,
  });
});

test("a watch that fails while every place is off is told of once one is on", async (t) => {
  const { data, runner } = setup(t);
  const dir = user(data, "off", { discord: { url: DISCORD, on: false, confirmed: true } }, [
    { ...fakeShop({}, "gone-shop"), name: "Gone Grill" },
    fakeShop(),
  ]);
  const hour = hourOf(Date.now());
  for (const h of [0, 1, 2, 3]) await roundAt(runner, hour(h), failingAt("gone-shop"));
  assert.equal(fs.existsSync(path.join(dir, "failing.json")), false, "told no one");
  const stored = readUsers(data).find((one) => one.user.name === "off");
  saveUser(dir, { ...stored.user, discord: { url: DISCORD, on: true, confirmed: true } });
  const told = [];
  for (const h of [4, 5]) told.push(...notices(await roundAt(runner, hour(h), failingAt("gone-shop"))).map((embed) => embed.title));
  assert.deepEqual(told, ["Can't check Gone Grill"]);
});

test("a round that fails after the sites answered fails no watch", async (t) => {
  const { data, runner } = setup(t);
  const dir = user(data, "full", { discord: DISCORD }, [{ ...fakeShop(), name: "Fine Place" }]);
  const hour = hourOf(Date.now());
  await roundAt(runner, hour(0), answering(timetable));
  // The state can't be written, as on a full disk.
  fs.rmSync(path.join(dir, "state.json"));
  fs.mkdirSync(path.join(dir, "state.json", "x"), { recursive: true });
  let slot = 0;
  const fresh = () => json({ data: { slots: slots([`1${slot++}:30`, "lunch"]) } });
  const told = [];
  for (const h of [1, 2, 3, 4]) told.push(...notices(await roundAt(runner, hour(h), answering(fresh))).map((embed) => embed.title));
  assert.deepEqual(told, []);
  assert.equal(runner.sight(path.basename(dir), { ...fakeShop(), name: "Fine Place" }).failed, undefined);
  assert.equal(
    runner.lastCheck(path.basename(dir), fs.readFileSync(path.join(dir, "config.json"), "utf8")).failed,
    true,
    "the check itself still failed",
  );
});

test("restaurants that hang on a site keep none of its others from being asked and alerting, whoever's they are and in any order", async (t) => {
  const days = [1, 2, 3, 4].map((d) => ({ date: localParts(Date.now() + d * 86_400_000, "Asia/Tokyo").date }));
  const respond = (url) => {
    if (url.includes("/available/timetable") && !url.includes("/fine-c/"))
      throw new DOMException("The operation timed out.", "TimeoutError");
    return answering(timetable)(url);
  };
  const place = (shop) => ({ shop, name: shop, partySize: 2, targets: days });
  const asked = (result, shop) => result.timetables.filter(({ url }) => url.includes(`/${shop}/`)).length;

  // Three friends: both hanging ones are told, and the third is alerted.
  const { data, runner } = setup(t);
  for (const [n, shop] of [
    ["1", "hang-a"],
    ["2", "hang-b"],
    ["3", "fine-c"],
  ])
    user(data, `friend${n}`, { discord: `https://discord.com/api/webhooks/${n}/token` }, [place(shop)]);
  const hour = hourOf(Date.now());
  const told = [];
  for (const h of [0, 1, 2, 3]) {
    const result = await roundAt(runner, hour(h), respond);
    assert.equal(asked(result, "fine-c"), 4);
    assert.ok(asked(result, "hang-a") && asked(result, "hang-b"));
    told.push(...result.discord.map((post) => post.embeds[0].title));
  }
  assert.ok(
    told.some((title) => title.startsWith("fine-c — ")),
    "the healthy one alerts",
  );
  assert.deepEqual(told.filter((title) => title.startsWith("Can't")).sort(), ["Can't check hang-a", "Can't check hang-b"]);

  // One friend's three, in every order.
  for (const order of [
    ["hang-a", "hang-b", "fine-c"],
    ["hang-a", "fine-c", "hang-b"],
    ["hang-b", "hang-a", "fine-c"],
    ["hang-b", "fine-c", "hang-a"],
    ["fine-c", "hang-a", "hang-b"],
    ["fine-c", "hang-b", "hang-a"],
  ]) {
    const { data, runner } = setup(t);
    const dir = user(data, "one", { discord: DISCORD }, order.map(place));
    const result = await cycle(runner, respond);
    assert.equal(asked(result, "fine-c"), 4, order.join());
    assert.ok(
      sent(result).some((embed) => embed.title.startsWith("fine-c — ")),
      order.join(),
    );
    assert.equal(runner.lastCheck(path.basename(dir), fs.readFileSync(path.join(dir, "config.json"), "utf8")).failed, false, order.join());
  }
});

test("a watch that fails while it waits is told of only once it may alert, and a check that answers is no news", async (t) => {
  const { data, runner } = setup(t);
  const shop = { ...fakeShop(), name: "Night Owl" };
  const dir = user(data, "sleeper", { discord: DISCORD }, [{ ...shop, paused: true }]);
  const start = Date.now();
  const hour = (h) => new Date(start + h * 3600_000).toISOString();
  let down = true;
  const respond = (url) => (down && url.includes("/available/timetable") ? new Response(null, { status: 500 }) : answering(timetable)(url));
  for (const h of [0, 1, 2, 3, 4])
    assert.deepEqual(sent(await roundAt(runner, hour(h), respond)), [], "nothing while the only watch is paused");
  // It opens still failing: told at its next check.
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [shop] }));
  const told = sent(await roundAt(runner, hour(5), respond));
  assert.deepEqual(
    told.map((embed) => embed.title),
    ["Can't check Night Owl"],
  );
  assert.match(told[0].description, /may come without an alert/);
  // Paused again and answered meanwhile: it works again is told once it opens.
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [{ ...shop, paused: true }] }));
  down = false;
  assert.deepEqual(sent(await roundAt(runner, hour(6), respond)), []);
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [shop] }));
  assert.deepEqual(
    sent(await roundAt(runner, hour(7), respond))
      .map((embed) => embed.title)
      .filter((title) => !title.startsWith("Night Owl —")),
    ["Night Owl works again"],
  );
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
  const respond = (url) => (url.includes("/broken-shop/") ? new Response(null, { status: 500 }) : answering(timetable)(url));

  const before = Date.now();
  await cycle(runner, respond);
  const first = last(fine);
  assert.deepEqual([first.stale, first.failed], [false, false]);
  assert.ok(first.check.at >= before);
  assert.deepEqual([first.check.text, first.check.partial], [text(fine), false], "the check names the list it checked");
  assert.deepEqual(last(broken), { check: null, stale: false, failed: true, idle: false }, "a failed check is not a check");
  assert.deepEqual(
    last(unset),
    { check: null, stale: false, failed: false, idle: false },
    "a user with nowhere to send alerts is not checked",
  );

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
  const failedMixed = user(data, "failed-mixed", { discord: DISCORD }, [
    fakeShop({}, "failed-mixed-shop"),
    { ...area, shop: "49.1951,16.6068" },
  ]);
  for (const dir of [failedDeferred, failedMixed]) fs.writeFileSync(path.join(dir, "state.json"), "{broken");
  const limited = (url) =>
    url.includes("/available/timetable")
      ? new Response(null, { status: 429, headers: { "Retry-After": "600" } })
      : answering(timetable)(url);
  await cycle(runner, limited);
  for (const dir of [failedDeferred, failedMixed]) fs.rmSync(path.join(dir, "state.json"));
  // TableCheck now sits out its Retry-After for everyone.
  const deferred = user(data, "deferred", { discord: DISCORD }, [fakeShop({}, "deferred-shop")]);
  const mixed = user(data, "mixed", { discord: DISCORD }, [fakeShop({}, "mixed-shop"), area]);
  const freshFailing = user(data, "fresh-failing", { discord: DISCORD }, [
    fakeShop({}, "fresh-failing-shop"),
    { ...area, shop: "49.1951,16.6068" },
  ]);
  const last = (dir) => runner.lastCheck(path.basename(dir), fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  assert.equal(last(failedDeferred).failed, true);
  // Nesnězeno fails for the list whose other request is deferred, and answers the other.
  const offers = (url) => {
    if (!url.includes("/products/discover")) return answering(timetable)(url);
    return url.includes("49.19") ? new Response(null, { status: 500 }) : json({ meta: { page: 1, total_found: 0 }, data: [] });
  };
  const result = await cycle(runner, offers);
  assert.equal(result.timetables.length, 0, "TableCheck is not asked inside its Retry-After");
  assert.ok(
    result.calls.some(({ url }) => url.includes("/products/discover")),
    "Nesnězeno is",
  );
  assert.deepEqual(
    last(deferred),
    { check: null, stale: false, failed: false, idle: false },
    "nothing answered is no check, and no list without dates",
  );
  assert.equal(last(mixed).check.partial, true, "a list with an unanswered request is checked in part");
  assert.deepEqual(
    last(failedDeferred),
    { check: null, stale: false, failed: true, idle: false },
    "a wholly deferred round leaves the failure",
  );
  assert.deepEqual(last(failedMixed), { check: null, stale: false, failed: true, idle: false }, "so does one whose only answer failed");
  assert.deepEqual(
    last(freshFailing),
    { check: null, stale: false, failed: true, idle: false },
    "a round whose only answer failed is a failure",
  );
});

test("each watch's page sees what its last answer matched, by the alerts' own rules, for that exact version only", async (t) => {
  const { data, runner } = setup(t);
  const tomorrow = localParts(Date.now() + 86_400_000, "Europe/Prague").date;
  const offer = (id, { stock = 3, price = 4900, ...rest } = {}) => ({
    __typename: "Product",
    id,
    slug: `offer-${id}`,
    name: `Bag <${id}>`,
    currency: "CZK",
    pickup_date: tomorrow,
    pickup_intervals: "10:00 - 12:00",
    stock_quantity: stock,
    price_formatted: String(price),
    regular_price_formatted: "15000",
    vendor: { name: "Pekárna" },
    ...rest,
  });
  const products = [offer("cheap"), offer("sold-out", { stock: 0 }), offer("dear", { price: 20000 })];
  const area = { provider: "nesnezeno", shop: "50.08,14.44", name: "Karlín", radius: 3, targets: [], filter: { maxPrice: 150 } };
  const table = fakeShop();
  const seer = user(data, "seer", { discord: DISCORD }, [table, area]);
  const late = user(data, "late", { ntfy: ntfyTopic("late") }, [fakeShop({ after: "18:00" })]);
  const id = (dir) => path.basename(dir);
  let timetables = timetable;
  const respond = (url) =>
    url.includes("/products/discover")
      ? json({ meta: { page: 1, total_found: products.length }, data: products })
      : answering(timetables)(url);
  assert.equal(runner.sight(id(seer), table), null, "nothing is seen before a round");

  const first = await cycle(runner, respond);
  const seen = runner.sight(id(seer), table);
  assert.deepEqual(
    seen.items.map((item) => [item.kind, item.date, item.time, item.party]),
    [
      ["slot", date, "11:00", 2],
      ["slot", date, "19:00", 2],
    ],
  );
  assert.deepEqual([seen.total, seen.partial, seen.failed, seen.old], [2, false, undefined, false]);
  assert.match(seen.items[0].url, /^https:\/\//);
  assert.deepEqual(
    runner.sight(id(late), fakeShop({ after: "18:00" })).items.map((item) => item.time),
    ["19:00"],
    "each list by its own window",
  );
  // The area's first answer is a silent baseline: no alert, and still seen, minus what is sold out or over the cap.
  const food = runner.sight(id(seer), area);
  assert.deepEqual(
    food.items.map(({ name, price, originalPrice, stock, pickupWindow }) => [name, price, originalPrice, stock, pickupWindow]),
    [["Bag <cheap>", 49, 150, 3, "10:00 - 12:00"]],
  );
  assert.equal(food.items[0].url, "https://shop.nesnezeno.eco/product/offer-cheap");
  assert.ok(
    first.discord.every((post) => !/Bag/.test(JSON.stringify(post))),
    "the baseline alerts nothing",
  );
  assert.equal(runner.sight(id(late), area), null, "never another list's watch");

  // An edit is another version: until it is checked, nothing is shown for it; the unchanged watch keeps its sight.
  const edited = fakeShop({ after: "18:00" });
  fs.writeFileSync(path.join(seer, "config.json"), JSON.stringify({ shops: [edited, area] }));
  await cycle(runner, (url) => (url.includes("/available/timetable") ? new Response(null, { status: 500 }) : respond(url)));
  assert.equal(runner.sight(id(seer), table), null, "the old version's sight is gone");
  assert.deepEqual(
    runner.sight(id(seer), edited),
    { failed: true, missing: false, idle: false, old: false },
    "a failed first answer is no answer",
  );
  assert.equal(runner.sight(id(seer), area).failed, undefined, "the other watch answered");

  await cycle(runner, respond);
  const answered = runner.sight(id(seer), edited);
  assert.deepEqual(
    answered.items.map((item) => item.time),
    ["19:00"],
  );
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
  const product = {
    __typename: "Product",
    id: "bag",
    slug: "bag",
    name: "Bag",
    currency: "CZK",
    pickup_date: tomorrow,
    pickup_intervals: "10:00 - 12:00",
    stock_quantity: 3,
    price_formatted: "4900",
    regular_price_formatted: "15000",
    vendor: { name: "Pekárna" },
    thumbnail: "https://ecommerce-assets.service.munch.eco/preview/bag.jpg",
  };
  const area = { provider: "nesnezeno", shop: "50.08,14.44", name: "Karlín", radius: 3, targets: [] };
  const table = fakeShop();
  const dir = user(data, "seer", { discord: DISCORD }, [table, area]);
  let times = [["11:00", "lunch"]];
  let down = false;
  const respond = (url) =>
    url.includes("/products/discover")
      ? json({ meta: { page: 1, total_found: 1 }, data: [product] })
      : answering(() => (down ? new Response(null, { status: 500 }) : json({ data: { slots: slots(...times) } })))(url);
  const opened = () => Object.fromEntries(runner.sight(path.basename(dir), table).items.map((item) => [item.time, item.opened]));

  await cycle(runner, respond);
  assert.deepEqual(opened(), { "11:00": null }, "the first answer can't tell when anything opened");
  assert.equal(runner.sight(path.basename(dir), area).items[0].image, product.thumbnail);
  times = [
    ["11:00", "lunch"],
    ["19:00", "dinner"],
  ];
  await cycle(runner, respond);
  const at = runner.sight(path.basename(dir), table).at;
  assert.deepEqual(opened(), { "11:00": null, "19:00": at }, "new since a complete answer: opened at this round");
  await cycle(runner, respond);
  assert.deepEqual(opened(), { "11:00": null, "19:00": at }, "a match still there keeps its time");
  down = true;
  await cycle(runner, respond);
  down = false;
  times = [
    ["11:00", "lunch"],
    ["19:00", "dinner"],
    ["21:00", "dinner"],
  ];
  await cycle(runner, respond);
  assert.deepEqual(opened(), { "11:00": null, "19:00": at, "21:00": null }, "after a failed round, when it opened is not known");
  // A round long after the one before (a backoff, a Retry-After) can't date what appeared meanwhile.
  await cycle(runner, respond);
  times = [
    ["11:00", "lunch"],
    ["19:00", "dinner"],
    ["21:00", "dinner"],
    ["22:00", "dinner"],
  ];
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
  const respond = answering(() =>
    json({
      data: {
        slots: Object.fromEntries(
          [0, 1, 2, 3, 4].map((n) => [
            day(n),
            Object.fromEntries(
              (open[n] ?? []).map((time) => [
                epochAt(day(n), time, "Asia/Tokyo") / 1000,
                { available: true, seconds: parseClock(time), meal: "dinner" },
              ]),
            ),
          ]),
        ),
      },
    }),
  );
  const round = async (shift) => {
    const { calls } = await against(
      (request) => respond(request.url),
      () => runner.cycle(now + shift * 86_400_000),
      (url) => ({ url: String(url) }),
    );
    return calls;
  };
  const opened = () =>
    Object.fromEntries(runner.sight(path.basename(dir), shop).items.map((item) => [`${item.date} ${item.time}`, item.opened]));
  await round(0);
  open = { 2: ["19:00"] };
  await round(0);
  const at = runner.sight(path.basename(dir), shop).at;
  assert.deepEqual(opened(), { [`${day(2)} 19:00`]: at }, "new on a date asked before: opened");
  // A day later the window ends a day later too, on a date never asked before.
  open = { 2: ["19:00", "20:00"], 3: ["18:00"] };
  await round(1);
  assert.deepEqual(opened(), {
    [`${day(2)} 19:00`]: at,
    [`${day(2)} 20:00`]: runner.sight(path.basename(dir), shop).at,
    [`${day(3)} 18:00`]: null,
  });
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
    return json({
      data: {
        slots: {
          [asked]: Object.fromEntries(
            (open[n] ?? []).map((time) => [
              epochAt(asked, time, "Asia/Tokyo") / 1000,
              { available: true, seconds: parseClock(time), meal: "dinner" },
            ]),
          ),
        },
      },
    });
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
  const dir = user(data, "idle", { discord: DISCORD }, [
    { shop: "idle-shop", name: "Idle", partySize: 2, targets: [{ days: 1, weekdays: [other] }] },
  ]);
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
  const dirConfig = user(data, "dir-config", { discord: DISCORD });
  fs.mkdirSync(path.join(dirConfig, "config.json"));
  const stale = user(data, "stale", { discord: "https://discord.com/api/webhooks/5/stale" }, [fakeShop({}, "stale-shop")]);
  fs.writeFileSync(path.join(stale, "state.json"), "{broken");
  user(data, "fine", { discord: DISCORD }, [fakeShop()]);
  fs.writeFileSync(path.join(nulled, "user.json"), "null");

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
  assert.deepEqual(
    events.filter((event) => event.event === "notify-skipped"),
    [],
  );
});

test("a revoked user is dropped, and one revoked mid-cycle hears nothing", async (t) => {
  const { data, events, runner } = setup(t);
  user(data, "leaving", { discord: "https://discord.com/api/webhooks/8/leaving" }, [fakeShop({}, "leaving-shop")]);
  user(data, "fine", { discord: DISCORD }, [fakeShop()]);
  await cycle(
    runner,
    answering(() => json({ data: { slots: {} } })),
  );

  // Revoked while their shop is being read: their save fails, and no "Check failed" goes out.
  const mid = await cycle(
    runner,
    answering((url) => {
      if (url.includes("leaving-shop")) revokeUser(data, "leaving");
      return timetable();
    }),
  );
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
  const moved = await cycle(
    runner,
    answering(() => json({ data: { slots: slots(["21:00", "dinner"]) } })),
  );
  assert.equal(moved.discord.length, 0);
  assert.equal(moved.ntfy.length, 1);
});

test("a re-invite drops every place, and switching a place alone replaces the watcher", async (t) => {
  const { data, runner } = setup(t);
  const on = (url) => ({ url, on: true, confirmed: true });
  const dir = user(data, "rotating", { ntfy: on(ntfyTopic("first")), discord: { url: DISCORD, on: false, confirmed: true } }, [
    fakeShop({ before: "12:00" }),
  ]);
  assert.deepEqual(
    (await cycle(runner)).ntfy.map((post) => post.topic),
    ["seatgoblin-firstaaaaaaaaaaaaaaaaaaa"],
  );
  // Discord on, ntfy off: nothing else changed, and the next alert goes to Discord alone.
  const stored = readUsers(data)[0].user;
  saveUser(dir, { ...stored, ntfy: { ...stored.ntfy, on: false }, discord: { ...stored.discord, on: true } });
  const next = await cycle(
    runner,
    answering(() => json({ data: { slots: slots(["11:30", "lunch"]) } })),
  );
  assert.deepEqual([next.ntfy.length, next.discord.length], [0, 1]);
  // Whoever had the old link may know the topic, or have pasted the webhook.
  inviteUser(data, "rotating");
  const { ntfy, discord } = readUsers(data)[0].user;
  assert.deepEqual([ntfy, discord], [undefined, undefined]);
});

const on = (url) => ({ url, on: true, confirmed: true });
const off = (url) => ({ url, on: false, confirmed: true });
// A watch list of two restaurants; the second sends its alerts to `alerts` alone.
const twoShops = (alerts) => [
  { ...fakeShop({}, "shop-one"), name: "One" },
  { ...fakeShop({}, "shop-two"), name: "Two", ...(alerts && { alerts }) },
];
const titles = (posts) => posts.map((post) => post.title ?? post.embeds?.[0]?.title);

test("each watch alerts the usual places, or the places it chose; one whose chosen places are all gone alerts the usual ones", async (t) => {
  const { data, runner } = setup(t);
  const dir = user(data, "chooser", { ntfy: on(ntfyTopic("chooser")), discord: off(DISCORD) }, twoShops(["discord"]));
  const first = await cycle(runner);
  assert.deepEqual(
    titles(first.ntfy).map((title) => title.split(" — ")[0]),
    ["One"],
    "the usual place has the watch without a choice",
  );
  assert.deepEqual(
    titles(first.discord).map((title) => title.split(" — ")[0]),
    ["Two"],
    "Discord, though off for every watch, has the one that chose it",
  );
  // Discord removed: the watch that chose only it goes back to the usual places.
  const stored = readUsers(data)[0].user;
  const { discord, ...rest } = stored;
  saveUser(dir, rest);
  const after = await cycle(
    runner,
    answering(() => json({ data: { slots: slots(["11:30", "lunch"]) } })),
  );
  assert.deepEqual(
    [
      titles(after.ntfy)
        .map((title) => title.split(" — ")[0])
        .sort(),
      after.discord.length,
    ],
    [["One", "Two"], 0],
  );
});

test("with every place switched off the list is still checked and nothing is sent or kept for later; a place never set up checks nothing", async (t) => {
  const { data, runner, events } = setup(t);
  const dir = user(data, "quiet", { ntfy: off(ntfyTopic("quiet")) }, [fakeShop()]);
  const unset = user(data, "unset", { ntfy: { url: ntfyTopic("unset"), on: false, confirmed: false } }, [fakeShop({}, "unset-shop")]);
  const first = await cycle(runner);
  assert.deepEqual([...shopsAsked(first)], ["fake-shop"], "checked, so the page stays current; the friend who set nothing up is not");
  assert.deepEqual(first.posts, [], "nothing is sent");
  assert.ok(runner.sight(path.basename(dir), fakeShop()).items.length, "the page shows what it found");
  assert.equal(runner.lastCheck(path.basename(unset), fs.readFileSync(path.join(unset, "config.json"), "utf8")).check, null);
  // Switched on again: what was found while off is not sent late.
  saveUser(dir, { ...readUsers(data).find((entry) => entry.dir === dir).user, ntfy: on(ntfyTopic("quiet")) });
  assert.deepEqual((await cycle(runner)).posts, []);
  assert.ok(!events.some((event) => event.event === "notify-skipped"));
});

test("a friend's file from before places keeps working: the one way they had is on, confirmed as it was, and their devices too", async (t) => {
  const { data, runner } = setup(t);
  const legacy = user(data, "legacy", { discord: DISCORD, ntfy: ntfyTopic("legacy"), confirmed: "x" }, [fakeShop()]);
  const { user: converted } = readUsers(data).find((entry) => entry.dir === legacy);
  assert.deepEqual(
    [converted.discord, converted.ntfy],
    [
      { url: DISCORD, on: true, confirmed: false },
      { url: ntfyTopic("legacy"), on: false, confirmed: false },
    ],
    "Discord was the way; the topic was kept for switching back",
  );
  const first = await cycle(runner);
  assert.deepEqual([first.discord.length, first.ntfy.length], [1, 0]);
  // The first change writes the file whole, in the new form.
  saveUser(legacy, readUsers(data).find((entry) => entry.dir === legacy).user);
  const written = JSON.parse(fs.readFileSync(path.join(legacy, "user.json"), "utf8"));
  assert.deepEqual([typeof written.ntfy, written.confirmed, written.page], ["object", undefined, undefined]);
});

test("a failing place delays, drops and repeats nothing on the others, across retries and a restart", async (t) => {
  const { data } = setup(t);
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const fresh = () => ({ ...createHostRunner({ data, ntfy: NTFY, log: quiet }), reached: [] });
  // One goes to ntfy, Two to Discord, which is down.
  const dir = user(data, "split", { ntfy: on(ntfyTopic("split")), discord: off(DISCORD) }, twoShops(["discord"]));
  let down = true;
  const took = [];
  const respond = ({ url, body }) => {
    if (url.includes("/available/timetable")) return timetable();
    if (url.startsWith(NTFY)) {
      took.push(["ntfy", JSON.parse(body).title]);
      return new Response(null, { status: 200 });
    }
    if (url.startsWith("https://discord.com/")) {
      if (down) return new Response(null, { status: 400 });
      took.push(["discord", JSON.parse(body).embeds[0].title]);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  };
  const round = (runner, i) =>
    against(
      respond,
      () => runner.cycle(Date.now() + i * 3600_000),
      (url, init) => ({ url: String(url), body: init?.body }),
    );
  let runner = fresh();
  await round(runner, 0);
  assert.deepEqual(
    took.map(([to, title]) => [to, title.split(" — ")[0]]),
    [["ntfy", "One"]],
    "One went out at once",
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "owed.json"), "utf8")).length, 1, "Two is kept on disk, owed to Discord");
  await round(runner, 1);
  // A restart: a new runner, which reads what is owed.
  runner = fresh();
  down = false;
  await round(runner, 2);
  await round(runner, 3);
  assert.deepEqual(
    took.map(([to, title]) => [to, title.split(" — ")[0]]),
    [
      ["ntfy", "One"],
      ["discord", "Two"],
    ],
    "each alert went once, to its own place, and a refused one is no failed check",
  );
  assert.equal(fs.existsSync(path.join(dir, "owed.json")), false, "nothing is owed once Two went out");
});

test("a friend revoked mid-delivery, or whose directory can't be written, holds back no one: the round finishes and no address is logged", async (t) => {
  const { data, events, runner } = setup(t);
  const unhandled = [];
  const listen = (err) => unhandled.push(err);
  process.on("unhandledRejection", listen);
  t.after(() => process.off("unhandledRejection", listen));
  const leavingHook = "https://discord.com/api/webhooks/8/leaving";
  const stuck = user(data, "stuck", { ntfy: on(ntfyTopic("stuck")) }, [fakeShop({}, "stuck-shop")]);
  const leaving = user(data, "leaving", { ntfy: on(ntfyTopic("leaving")), discord: on(leavingHook) }, [fakeShop({}, "leaving-shop")]);
  user(data, "fine", { discord: on(DISCORD) }, [fakeShop()]);
  let result;
  try {
    const topic = (request, name) =>
      request.url.startsWith(NTFY) && JSON.parse(request.body).topic === new URL(ntfyTopic(name)).pathname.slice(1);
    result = await cycle(runner, (url, request) => {
      // The refusal marks the topic failing, which can't be written.
      if (topic(request, "stuck")) {
        fs.chmodSync(stuck, 0o500);
        return new Response(null, { status: 400 });
      }
      // Taken by one place while revoked, so what the other is owed can't be written.
      if (topic(request, "leaving")) {
        revokeUser(data, "leaving");
        return new Response(null, { status: 200 });
      }
      if (url.startsWith(leavingHook)) return new Response(null, { status: 400 });
      return answering(timetable)(url);
    });
  } finally {
    fs.chmodSync(stuck, 0o700);
  }
  assert.equal(result.calls.filter((call) => call.url.startsWith(DISCORD)).length, 1, "the other friend is alerted");
  assert.deepEqual(unhandled, []);
  const id = (dir) => path.basename(dir);
  assert.ok(
    events.some((event) => event.event === "user-not-saved" && event.user === id(stuck)),
    "the topic not marked is logged",
  );
  assert.ok(
    events.some((event) => event.event === "owed-not-saved" && event.user === id(leaving)),
    "what is owed not saved is logged",
  );
  const logged = JSON.stringify(events);
  for (const address of [ntfyTopic("stuck"), ntfyTopic("leaving"), leavingHook, DISCORD])
    assert.ok(!logged.includes(new URL(address).pathname), "no address is logged");
  await cycle(runner);
  assert.deepEqual(unhandled, []);
});

const PHONE = "0123456789abcdef";

test("an alert owed to a watch's only chosen device, which is then gone, goes to the usual places", async (t) => {
  const { data } = setup(t);
  const keys = loadPushKeys(data);
  const runner = {
    ...createHostRunner({
      data,
      ntfy: NTFY,
      push: { keys, subject: "https://alerts.example" },
      log: { debug() {}, info() {}, warn() {}, error() {} },
    }),
    reached: [],
  };
  const sub = browserSubscription("https://web.push.apple.com/phone");
  const dir = user(
    data,
    "phoned",
    {
      ntfy: on(ntfyTopic("phoned")),
      devices: [
        {
          id: PHONE,
          label: "iPhone",
          kind: "iphone",
          endpoint: sub.endpoint,
          p256dh: sub.p256dh,
          auth: sub.auth,
          key: keys.id,
          on: false,
          confirmed: true,
        },
      ],
    },
    twoShops([PHONE]),
  );
  const respond = (url) => (url === sub.endpoint ? new Response(null, { status: 410 }) : answering(timetable)(url));
  const first = await cycle(runner, respond);
  assert.deepEqual(
    titles(first.ntfy).map((title) => title.split(" — ")[0]),
    ["One"],
  );
  assert.equal(
    first.calls.filter((call) => call.url === sub.endpoint).length,
    1,
    "Two went to the phone, which its service no longer knows",
  );
  const second = await cycle(runner, respond);
  assert.deepEqual(
    titles(second.ntfy).map((title) => title.split(" — ")[0]),
    ["Two"],
    "the watch is back on the usual places, and so is its alert",
  );
  assert.equal(fs.existsSync(path.join(dir, "owed.json")), false);
});

test("what is owed goes again at the start of every round, also for a friend backed off while their sites fail", async (t) => {
  const { data, runner } = setup(t);
  user(data, "backed", { ntfy: on(ntfyTopic("backed")), discord: off(DISCORD) }, twoShops(["discord"]));
  let down = true;
  let site = true;
  const respond = (url) => {
    if (url.includes("/available/timetable")) return site ? timetable() : new Response(null, { status: 500 });
    if (url.startsWith("https://discord.com/")) return new Response(null, { status: down ? 400 : 204 });
    return answering(timetable)(url);
  };
  await cycle(runner, respond);
  site = false;
  await cycle(runner, respond);
  down = false;
  const next = await cycle(runner, respond);
  assert.deepEqual([...shopsAsked(next)], [], "backed off");
  assert.deepEqual(
    titles(next.discord).map((title) => title.split(" — ")[0]),
    ["Two"],
  );
});

// The notifier alone, over fake targets: each takes an embed once `answer(title)` resolves, and refuses the post when it throws.
const fakeTarget = (name, took, answer = () => {}) => ({
  name,
  async send(embeds, { accepted }) {
    for (const [j, embed] of embeds.entries()) {
      await answer(embed.title);
      took.push([name, embed.title]);
      accepted(j);
    }
  },
});
const gate = () => {
  let open;
  return Object.assign(new Promise((resolve) => (open = resolve)), { open: () => open() });
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (promise, message) => Promise.race([promise, sleep(2000).then(() => assert.fail(message))]);
const owedDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sg-owed-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const routes = (table) => (shop) => new Set(shop === undefined ? Object.values(table).flat() : (table[shop] ?? []));

test("an alert is owed to each of its places on disk before the first post, and to each no more once it took it; a send waits for no slow place", async (t) => {
  const dir = owedDir(t);
  const file = path.join(dir, "owed.json");
  const took = [];
  const slow = gate();
  const before = [];
  const notifier = routedNotifier(
    [fakeTarget("fast", took, () => before.push(fs.existsSync(file))), fakeTarget("slow", took, () => slow)],
    routes({ one: ["fast", "slow"] }),
    owedList(dir),
  );
  await within(notifier.send([{ title: "One" }], { shops: ["one"] }), "the send waited for the slow place");
  assert.deepEqual(before, [true], "on disk before the first post");
  assert.deepEqual(
    JSON.parse(fs.readFileSync(file, "utf8")).map((entry) => [entry.embed.title, entry.shop, entry.to]),
    [["One", "one", ["slow"]]],
  );
  assert.deepEqual(
    owedList(dir).list.map((entry) => entry.to),
    [["slow"]],
    "a restart now still owes it to the slow place",
  );
  slow.open();
  await sleep(20);
  assert.deepEqual(took, [
    ["fast", "One"],
    ["slow", "One"],
  ]);
  assert.equal(fs.existsSync(file), false, "nothing is owed once both took it");
});

test("what is owed goes only to the places its own watch alerts now: an alert past its use, or of a watch that stopped, is dropped, and one no place took whose places left goes to the watch's places now", async (t) => {
  const dir = owedDir(t);
  const now = Math.floor(Date.now() / 1000);
  const entry = (title, shop, to, more) => ({ embed: { title }, button: null, expires: null, until: now + 3600, shop, to, ...more });
  const owed = owedList(dir);
  owed.list = [
    entry("Expired", "kept", ["a"], { until: now - 1 }),
    entry("Moved", "moved", ["gone"]),
    entry("Kept", "kept", ["a", "b"], { taken: true }),
    entry("Left", "kept", ["b"], { taken: true }),
    entry("Stopped", "stopped", ["b"]),
  ];
  const took = [];
  // Another watch still alerts b.
  const notifier = routedNotifier(
    [fakeTarget("a", took), fakeTarget("b", took)],
    routes({ kept: ["a"], moved: ["a"], other: ["b"] }),
    owed,
  );
  await within(notifier.retry(), "the retry hung");
  assert.deepEqual(took, [
    ["a", "Moved"],
    ["a", "Kept"],
  ]);
  assert.deepEqual(owed.list, []);
  assert.equal(fs.existsSync(path.join(dir, "owed.json")), false);
});

test("at most the newest 50 alerts are owed", async (t) => {
  const dir = owedDir(t);
  const titles = Array.from({ length: 60 }, (_, i) => `Alert ${i}`);
  const notifier = routedNotifier(
    [
      fakeTarget("down", [], () => {
        throw new Error("down");
      }),
    ],
    routes({ one: ["down"] }),
    owedList(dir),
  );
  await notifier.send(
    titles.map((title) => ({ title })),
    { shops: titles.map(() => "one") },
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, "owed.json"), "utf8")).map((entry) => entry.embed.title),
    titles.slice(10),
  );
});

test("an alert on its way to a place is not posted there again, by a retry of the same notifier or of one rebuilt meanwhile", async (t) => {
  const dir = owedDir(t);
  const owed = owedList(dir);
  owed.list = [
    { embed: { title: "Owed" }, button: null, expires: null, until: Math.floor(Date.now() / 1000) + 3600, shop: "one", to: ["a"] },
  ];
  const took = [];
  const slow = gate();
  const first = routedNotifier([fakeTarget("a", took, () => slow)], routes({ one: ["a"] }), owed);
  const sending = first.send([{ title: "New" }], { shops: ["one"] });
  const retried = first.retry();
  // An edit rebuilt the watcher, over the same owed list.
  const rebuilt = routedNotifier([fakeTarget("a", took, () => slow)], routes({ one: ["a"] }), owed);
  const again = rebuilt.retry();
  slow.open();
  await within(Promise.all([sending, retried, again]), "a post hung");
  assert.deepEqual(took, [["a", "New"]], "a place with a post on its way is retried next round");
  await within(rebuilt.retry(), "the retry hung");
  assert.deepEqual(took, [
    ["a", "New"],
    ["a", "Owed"],
  ]);
  assert.equal(fs.existsSync(path.join(dir, "owed.json")), false);
});

test("a write that fails is logged, and every send and retry still finishes", async (t) => {
  const events = [];
  const log = { warn: (event) => events.push(event), error: (event) => events.push(event) };
  const owed = {
    list: [],
    busy: new Map(),
    save: () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    },
  };
  const took = [];
  const down = fakeTarget("down", took, () => {
    throw new Error("down");
  });
  const notifier = routedNotifier([fakeTarget("up", took), down], routes({ one: ["up", "down"] }), owed, {
    log,
    result: () => {
      throw new Error("EACCES");
    },
  });
  await within(notifier.send([{ title: "One" }], { shops: ["one"] }), "the send hung");
  await within(notifier.retry(), "the retry hung");
  assert.deepEqual(took, [["up", "One"]]);
  assert.ok(events.includes("owed-not-saved") && events.includes("place-not-marked"));
});

test("an alert on disk is safe: a place that never answers holds up no round, and after a restart each alert goes once", async (t) => {
  const { data } = setup(t);
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const fresh = () => ({ ...createHostRunner({ data, ntfy: NTFY, log: quiet }), reached: [] });
  user(data, "only", { ntfy: on(ntfyTopic("only")) }, twoShops());
  const took = [];
  const ntfy = (hang) => (url, request) => {
    if (!url.startsWith(NTFY)) return answering(timetable)(url);
    const title = JSON.parse(request.body).title.split(" — ")[0];
    if (hang && title === "Two") return new Promise(() => {});
    took.push(title);
    return new Response(null, { status: 200 });
  };
  await within(cycle(fresh(), ntfy(true)), "the round waited for a place that never answers");
  // A restart while Two is still on its way.
  await cycle(fresh(), ntfy(false));
  assert.deepEqual(took.sort(), ["One", "Two"]);
});

test("a runner keeps what is owed, and what is on its way, through an edit during a slow retry", async (t) => {
  const { data, runner } = setup(t);
  const dir = user(data, "edited", { ntfy: on(ntfyTopic("edited")), discord: on(DISCORD) }, [fakeShop()]);
  let down = true;
  const slow = gate();
  const posted = [];
  const respond = (url, request) => {
    if (!url.startsWith("https://discord.com/")) return answering(timetable)(url);
    if (down) return new Response(null, { status: 400 });
    posted.push(...JSON.parse(request.body).embeds.map((embed) => embed.title));
    return slow.then(() => new Response(null, { status: 204 }));
  };
  await cycle(runner, respond);
  down = false;
  // The retry is on its way when an edit replaces the watcher, whose round retries too.
  await cycle(runner, respond);
  fs.appendFileSync(path.join(dir, "config.json"), "\n");
  await cycle(runner, respond);
  slow.open();
  await sleep(20);
  assert.equal(posted.length, 1, `posted once: ${posted}`);
  assert.equal(fs.existsSync(path.join(dir, "owed.json")), false);
});

test("a friend revoked during a slow retry is sent nothing more", async (t) => {
  const { data, runner } = setup(t);
  user(data, "leaving", { discord: on(DISCORD) }, twoShops());
  let down = true;
  const slow = gate();
  const posted = [];
  const respond = (url, request) => {
    if (!url.startsWith("https://discord.com/")) return answering(timetable)(url);
    if (down) return new Response(null, { status: 400 });
    posted.push(...JSON.parse(request.body).embeds.map((embed) => embed.title));
    return slow.then(() => new Response(null, { status: 204 }));
  };
  await cycle(runner, respond);
  down = false;
  await cycle(runner, respond);
  assert.equal(posted.length, 1, "the first of two is on its way");
  revokeUser(data, "leaving");
  await cycle(runner, respond);
  // The gate opens with the fetch still stubbed, as in a running host.
  const real = globalThis.fetch;
  globalThis.fetch = async (url, request) => respond(String(url), request);
  try {
    slow.open();
    await sleep(20);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(posted.length, 1);
});

test("one alert a place refuses holds back none behind it on a retry", async (t) => {
  const dir = owedDir(t);
  const owed = owedList(dir);
  const entry = (title) => ({
    embed: { title },
    button: null,
    expires: null,
    until: Math.floor(Date.now() / 1000) + 3600,
    shop: "one",
    to: ["a"],
  });
  owed.list = [entry("Refused"), entry("Fine")];
  const took = [];
  const notifier = routedNotifier(
    [
      fakeTarget("a", took, (title) => {
        if (title === "Refused") throw Object.assign(new Error("refused"), { status: 400 });
      }),
    ],
    routes({ one: ["a"] }),
    owed,
  );
  await within(notifier.retry(), "the retry hung");
  assert.deepEqual(took, [["a", "Fine"]]);
  assert.deepEqual(
    owed.list.map((one) => one.embed.title),
    ["Refused"],
  );
});

test("a place that is down, slow or refusing every post gets one attempt a round, however much is owed and however rounds overlap", async (t) => {
  for (const status of [undefined, 401, 404, 429, 503]) {
    const owed = owedList(owedDir(t));
    const now = Math.floor(Date.now() / 1000);
    owed.list = Array.from({ length: 5 }, (_, i) => ({
      embed: { title: `Owed ${i}` },
      button: null,
      expires: null,
      until: now + 3600,
      shop: "one",
      to: ["a"],
    }));
    let attempts = 0;
    let slow = gate();
    const notifier = routedNotifier(
      [
        fakeTarget("a", [], async () => {
          attempts++;
          await slow;
          throw Object.assign(new Error("down"), { status });
        }),
      ],
      routes({ one: ["a"] }),
      owed,
    );
    // A round's attempt still on its way when the next round starts.
    const first = notifier.retry();
    await within(notifier.retry(), "the second round waited");
    assert.equal(attempts, 1, `one attempt while the first is on its way (${status})`);
    slow.open();
    await within(first, "the retry hung");
    assert.equal(attempts, 1, `nothing more that round (${status})`);
    await within(notifier.retry(), "the retry hung");
    assert.equal(attempts, 2, `one attempt the next round (${status})`);
    assert.equal(owed.list.length, 5, "all still owed");
  }
});

test("an alert dropped from what is owed while a retry runs, as past its use, is not posted", async (t) => {
  const owed = owedList(owedDir(t));
  const now = Math.floor(Date.now() / 1000);
  const entry = (title) => ({ embed: { title }, button: null, expires: null, until: now + 3600, shop: "one", to: ["a"] });
  owed.list = [entry("Slow"), entry("Expiring")];
  const took = [];
  const slow = gate();
  const notifier = routedNotifier([fakeTarget("a", took, (title) => title === "Slow" && slow)], routes({ one: ["a"] }), owed);
  const first = notifier.retry();
  owed.list[1].until = now - 1;
  // The next round drops it, while the first is still posting.
  await within(notifier.retry(), "the second round waited");
  assert.deepEqual(
    owed.list.map((one) => one.embed.title),
    ["Slow"],
  );
  slow.open();
  await within(first, "the retry hung");
  assert.deepEqual(took, [["a", "Slow"]]);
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
  fs.writeFileSync(
    path.join(plain, "config.json"),
    JSON.stringify({ shops: [{ shop: "https://tabelog.com/en/tokyo/A1301/A130101/13000001/", targets: [{ date }] }] }),
  );
  assert.deepEqual(
    loadHosted(path.join(plain, "config.json")).shops.map((shop) => "dir" in shop),
    [false],
  );
});

test("page notifications go to each of a friend's devices: a dead one leaves the list, a failing one holds back no other, and none hears an alert twice", async (t) => {
  const { data, events } = setup(t);
  const keys = loadPushKeys(data);
  const log = Object.fromEntries(
    ["debug", "info", "warn", "error"].map((level) => [level, (event, fields) => events.push({ level, event, ...fields })]),
  );
  const runner = { ...createHostRunner({ data, ntfy: NTFY, push: { keys, subject: "https://alerts.example" }, log }), reached: [] };
  const [good, dead, failing] = [
    "https://fcm.googleapis.com/fcm/send/good",
    "https://web.push.apple.com/dead",
    "https://updates.push.services.mozilla.com/wpush/v2/failing",
  ].map(browserSubscription);
  const device = (sub, id) => ({
    id,
    label: id,
    kind: "other",
    endpoint: sub.endpoint,
    p256dh: sub.p256dh,
    auth: sub.auth,
    key: keys.id,
    confirmed: true,
  });
  // Their ntfy topic stays stored, unused: a test arrived on a device, so the page took their alerts over.
  const dir = user(
    data,
    "paged",
    { ntfy: ntfyTopic("paged"), page: true, devices: [device(good, "good"), device(dead, "dead"), device(failing, "failing")] },
    [fakeShop()],
  );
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
  assert.deepEqual(
    stored.devices.map((d) => d.id),
    ["good", "failing"],
    "the dead device left the list",
  );
  assert.deepEqual(
    stored.devices.map((d) => Boolean(d.failing)),
    [false, true],
    "the refusing one is marked, so its row says so",
  );
  assert.deepEqual(
    stored.lost,
    [{ id: "dead", label: "dead", kind: "other", confirmed: true }],
    "the page can say which stopped, and it can come back",
  );
  assert.equal(stored.dead.length, 1, "its address is never taken again");
  assert.ok(Number.isFinite(message.found), "when it was found, which the device shows in its own time");
  const ttl = Number(to(first, good)[0].headers.TTL);
  assert.ok(
    ttl > 0 && ttl <= 12 * 3600 && ttl <= at("19:00") - Date.now() / 1000 + 1,
    `at most 12 hours, and never past the table: ${ttl}`,
  );
  assert.ok(events.some((event) => event.event === "push-device-gone" && event.device === "dead"));
  for (const sub of [good, dead, failing]) assert.ok(!JSON.stringify(events).includes(sub.endpoint), "no endpoint is logged");

  const second = await cycle(runner, push);
  assert.equal(to(second, good).length, 0, "nothing is sent twice");
  assert.equal(to(second, failing).length, 1, "what the refusing device never took is tried again");

  // The last device gone: nothing is polled, and the page can say which one stopped.
  saveUser(dir, { ...JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8")), devices: [device(dead, "phone")] });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [fakeShop({ after: "20:00" })] }));
  writeState(dir, {});
  await cycle(runner, (url) => (url.includes("/available/timetable") ? json({ data: { slots: slots(["21:00", "dinner"]) } }) : push(url)));
  const after = JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8"));
  assert.deepEqual([after.devices, after.lost.map((entry) => entry.label)], [[], ["dead", "phone"]]);
  assert.deepEqual(
    places(readUsers(data).find((entry) => entry.dir === dir).user, NTFY).filter(ready),
    [],
    "not the ntfy topic either: notifications are off, and the page says so",
  );
  assert.deepEqual([...shopsAsked(await cycle(runner, push))], [], "not polled");
});

test("a device saved under another key pair is dropped at once, as nothing can reach it", async (t) => {
  const { data, events } = setup(t);
  const keys = loadPushKeys(data);
  const runner = {
    ...createHostRunner({
      data,
      ntfy: NTFY,
      push: { keys, subject: "https://alerts.example" },
      log: { debug() {}, info() {}, error() {}, warn: (event, fields) => events.push({ event, ...fields }) },
    }),
    reached: [],
  };
  const sub = browserSubscription();
  const dir = user(
    data,
    "rekeyed",
    { devices: [{ id: "old", label: "iPhone", endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: "another-key" }] },
    [fakeShop()],
  );
  const result = await cycle(runner);
  assert.equal(result.calls.filter((call) => call.url === sub.endpoint).length, 0);
  assert.deepEqual([...shopsAsked(result)], []);
  const after = JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8"));
  assert.deepEqual(
    [after.devices, after.lost],
    [[], [{ id: "old", label: "iPhone", confirmed: false }]],
    "kept without its address, so it can renew itself",
  );
  assert.deepEqual(
    events.map((event) => event.event),
    ["push-devices-dropped"],
  );
});

test("a friend whose directory can't be written loses only their own round when a stale device is dropped", async (t) => {
  const { data, events } = setup(t);
  const keys = loadPushKeys(data);
  const log = Object.fromEntries(
    ["debug", "info", "warn", "error"].map((level) => [level, (event, fields) => events.push({ level, event, ...fields })]),
  );
  const runner = { ...createHostRunner({ data, ntfy: NTFY, push: { keys, subject: "https://alerts.example" }, log }), reached: [] };
  const sub = browserSubscription();
  const stuck = user(
    data,
    "stuck",
    { devices: [{ id: "old", label: "iPhone", endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: "another-key" }] },
    [fakeShop()],
  );
  user(data, "fine", { ntfy: ntfyTopic("fine") }, [fakeShop({}, "other-shop")]);
  fs.chmodSync(stuck, 0o500);
  let result;
  try {
    result = await cycle(runner);
  } finally {
    fs.chmodSync(stuck, 0o700);
  }
  assert.equal(result.ntfy.length, 1, "the other friend is still alerted");
  assert.ok(
    events.some((event) => event.event === "user-refused"),
    "the stuck one is reported",
  );
});

test("an address renewed while the old one was being sent to stays, and a device whose service refuses is marked until one goes through", async (t) => {
  const { data } = setup(t);
  const keys = loadPushKeys(data);
  const fresh_ = () => ({
    ...createHostRunner({
      data,
      ntfy: NTFY,
      push: { keys, subject: "https://alerts.example" },
      log: { debug() {}, info() {}, warn() {}, error() {} },
    }),
    reached: [],
  });
  let runner = fresh_();
  const [old, fresh] = ["https://web.push.apple.com/old", "https://web.push.apple.com/new"].map(browserSubscription);
  const device = (sub) => ({
    id: "phone",
    label: "iPhone",
    kind: "iphone",
    endpoint: sub.endpoint,
    p256dh: sub.p256dh,
    auth: sub.auth,
    key: keys.id,
    confirmed: true,
  });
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
  assert.deepEqual(
    [after.devices.map((d) => d.endpoint), after.lost],
    [[fresh.endpoint], undefined],
    "only the address that failed is dropped",
  );

  // A service refusing (403) marks the device; the next alert that goes through clears it.
  // (A new runner each time: the failed round above backs this friend off.)
  runner = fresh_();
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [fakeShop({ after: "20:00" })] }));
  await cycle(runner, (url) =>
    url === fresh.endpoint
      ? new Response(null, { status: 403 })
      : url.includes("/available/timetable")
        ? json({ data: { slots: slots(["21:00", "dinner"]) } })
        : answering(timetable)(url),
  );
  assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).devices[0].failing, "marked failing");
  writeState(dir, {});
  runner = fresh_();
  await cycle(runner, (url) =>
    url === fresh.endpoint
      ? new Response(null, { status: 201 })
      : url.includes("/available/timetable")
        ? json({ data: { slots: slots(["21:00", "dinner"]) } })
        : answering(timetable)(url),
  );
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).devices[0].failing, undefined, "cleared once one went through");
});

test("a friend trying the page keeps their ntfy topic, tested or not, beside the device until a test arrives on one", async (t) => {
  const { data } = setup(t);
  const keys = loadPushKeys(data);
  const runner = {
    ...createHostRunner({
      data,
      ntfy: NTFY,
      push: { keys, subject: "https://alerts.example" },
      log: { debug() {}, info() {}, warn() {}, error() {} },
    }),
    reached: [],
  };
  const sub = browserSubscription();
  const device = { id: "new", label: "iPhone", kind: "iphone", endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: keys.id };
  user(data, "trying", { ntfy: ntfyTopic("trying"), devices: [device] }, [fakeShop()]);
  const result = await cycle(runner, (url) => (url === sub.endpoint ? new Response(null, { status: 201 }) : answering(timetable)(url)));
  assert.equal(result.ntfy.length, 1, "the ntfy app still gets the alert");
  assert.equal(result.calls.filter((call) => call.url === sub.endpoint).length, 1, "and so does the device");
});

test("what each place refused is posted to it again round after round, repeating nothing any place took, across a rebuilt watcher", async (t) => {
  const { data } = setup(t);
  const keys = loadPushKeys(data);
  const runner = {
    ...createHostRunner({
      data,
      ntfy: NTFY,
      push: { keys, subject: "https://alerts.example" },
      log: { debug() {}, info() {}, warn() {}, error() {} },
    }),
    reached: [],
  };
  const [good, refusing, other] = [
    "https://fcm.googleapis.com/fcm/send/good",
    "https://web.push.apple.com/refusing",
    "https://fcm.googleapis.com/fcm/send/other",
  ].map(browserSubscription);
  const device = (sub, id) => ({ id, label: id, kind: "other", endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, key: keys.id });
  const shops = [
    { ...fakeShop({}, "shop-one"), name: "One" },
    { ...fakeShop({}, "shop-two"), name: "Two" },
  ];
  // Files from before places: every device is on, beside ntfy or Discord.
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
    const refuse =
      url === refusing.endpoint || (failing && !lifecycle && (target === "discord" || titles.some((title) => /Two/.test(title))));
    if (refuse) return new Response(null, { status: url === refusing.endpoint ? 403 : 400 });
    for (const title of titles) took.push([target, title]);
    return new Response(null, { status: target === "ntfy" ? 200 : target === "discord" ? 204 : 201 });
  };
  const round = (i) =>
    against(
      respond,
      () => runner.cycle(Date.now() + i * 3600_000),
      (url, init) => ({ url: String(url), body: init?.body }),
    );
  for (let i = 0; i < 4; i++) {
    if (i === 2) fs.appendFileSync(path.join(ntfyDir, "config.json"), "\n"); // an edit replaces the watcher mid-retry
    if (i === 3) failing = false;
    await round(i);
  }
  const alerts = took.filter(([, title]) => title !== "Check failed");
  const count = (target, name) => alerts.filter(([t, title]) => t === target && title.includes(name)).length;
  for (const target of ["ntfy", good.endpoint, "discord", other.endpoint]) {
    assert.deepEqual(
      [count(target, "One"), count(target, "Two")],
      [1, 1],
      `${target.startsWith("https://") ? "a device" : target} took each alert once`,
    );
  }
  assert.deepEqual([count(refusing.endpoint, "One"), count(refusing.endpoint, "Two")], [0, 0]);
  assert.ok(!took.some(([, title]) => title === "Check failed"), "a refused alert is no failed check");
  assert.ok(
    JSON.parse(fs.readFileSync(path.join(ntfyDir, "user.json"), "utf8")).devices.find((d) => d.id === "refusing").failing,
    "the refusing device is marked, beside the working one",
  );
});

// Monday 21 December 2026 in Prague (UTC+1), and an area there whose alerts come on weekdays from 9:00 to 17:00.
const MONDAY = "2026-12-21";
const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri"];
const workArea = (more) => ({
  provider: "nesnezeno",
  shop: "50.08,14.44",
  name: "Karlín",
  label: "Work",
  radius: 3,
  targets: [],
  window: { weekdays: WEEKDAYS, after: "09:00", before: "17:00" },
  ...more,
});
const bag = (id, vendor, pickup, day = MONDAY) => ({
  __typename: "Product",
  id,
  slug: id,
  name: `Bag ${id}`,
  currency: "CZK",
  pickup_date: day,
  pickup_intervals: pickup,
  stock_quantity: 2,
  price_formatted: "4900",
  regular_price_formatted: "15000",
  vendor: { id: vendor, name: `Shop ${vendor}` },
});
const listing = (products) => (url) =>
  url.includes("/products/discover")
    ? json({ meta: { page: 1, total_found: products().length }, data: products() })
    : answering(timetable)(url);

/** One cycle of `runner` at `iso`. */
async function roundAt(runner, iso, respond) {
  const real = Date.now;
  const t = Date.parse(iso);
  Date.now = () => t;
  try {
    return await cycle(runner, respond);
  } finally {
    Date.now = real;
  }
}
const sent = (result) => result.discord.flatMap((post) => post.embeds);

test("an area's alert times hold what is found outside them, and what still fits comes as one summary when they start, across a restart", async (t) => {
  const { data, runner } = setup(t);
  const dir = user(data, "worker", { discord: DISCORD }, [workArea()]);
  let products = [];
  const respond = listing(() => products);

  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [
    bag("p1", "v1", "10:00 - 12:00"),
    bag("p2", "v2", "16:00 - 18:00"),
    bag("p3", "v3", "18:00 - 20:00"),
    bag("p5", "v5", "12:00 - 13:00"),
  ];
  const early = await roundAt(runner, "2026-12-21T06:02:00Z", respond);
  assert.deepEqual(sent(early), [], "7:02 in Prague: before the alert times");
  assert.deepEqual(
    Object.values(JSON.parse(fs.readFileSync(path.join(dir, "held.json"), "utf8"))).map((ids) => ids.length),
    [3],
    "the area holds the three that fit",
  );
  assert.equal(runner.sight(path.basename(dir), workArea()).items.length, 4, "the page shows everything");

  // A restart: a new runner over the same files.
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const again = { ...createHostRunner({ data, ntfy: NTFY, origin: "https://host.example", log: quiet }), reached: [] };
  await roundAt(again, "2026-12-21T07:30:00Z", respond);
  products = products.filter((product) => product.id !== "p5");
  const opened = await roundAt(again, "2026-12-21T08:00:00Z", respond);
  assert.deepEqual(
    sent(opened).map((embed) => embed.title),
    ["2 offers near Work"],
    "one summary of what is still there and fits: p3's pickup is after 17:00",
  );
  assert.match(sent(opened)[0].description, /Shop v1[\s\S]*Shop v2/);
  assert.equal(sent(opened)[0].url, "https://host.example/food");
  assert.deepEqual(
    Object.values(JSON.parse(fs.readFileSync(path.join(dir, "held.json"), "utf8"))).map((ids) => ids.length),
    [1],
    "p5, missed once, is held a minute more",
  );

  products = [...products, bag("p4", "v4", "13:00 - 14:00")];
  const later = await roundAt(again, "2026-12-21T08:02:00Z", respond);
  assert.equal(fs.existsSync(path.join(dir, "held.json")), false, "missed again a minute later: nothing is held any more");
  assert.equal(sent(later).length, 1, "a new offer in the alert times comes on its own");
  assert.match(sent(later)[0].footer.text, /^Work · /, "under the area's name");
  const after = await roundAt(again, "2026-12-21T08:04:00Z", respond);
  assert.deepEqual(sent(after), [], "nothing repeats, also the offer that didn't fit");
});

test("a hidden shop's offers are neither alerted nor posted again from what a place refused", async (t) => {
  const { data, runner } = setup(t);
  const area = workArea({ window: undefined });
  user(data, "picky", { discord: DISCORD, hidden: [{ id: "v2", name: "Shop v2" }] }, [area]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00"), bag("p2", "v2", "10:00 - 12:00")];
  const found = await roundAt(runner, "2026-12-21T06:02:00Z", respond);
  assert.equal(sent(found).length, 1);
  assert.ok(JSON.stringify(sent(found)).includes("Shop v1") && !JSON.stringify(sent(found)).includes("Shop v2"));

  // What a place refused of a shop hidden since is dropped, not posted again.
  const owed = owedList(owedDir(t));
  const took = [];
  let hidden = new Set();
  const notifier = routedNotifier(
    [
      fakeTarget("down", took, () => {
        throw new Error("down");
      }),
    ],
    routes({ area: ["down"] }),
    owed,
    {
      watches: new Map([["area", { name: "Area", food: true, timezone: "Europe/Prague" }]]),
      friend: () => ({ hidden, paused: undefined }),
      holding: heldList(owedDir(t)),
    },
  );
  await notifier.send([{ title: "Bag" }], {
    shops: ["area"],
    items: [[{ kind: "offer", vendorId: "v9", pickupDate: MONDAY, pickupWindow: "10:00 - 12:00" }]],
  });
  assert.equal(owed.list.length, 1);
  hidden = new Set(["v9"]);
  await notifier.retry();
  assert.deepEqual(owed.list, []);
});

test("a paused watch alerts nothing, and on resuming what is still there comes as one summary; pausing everything also silences a failed check", async (t) => {
  const { data, runner } = setup(t);
  const area = workArea({ window: undefined, paused: "2026-12-21T09:00:00.000Z" });
  const dir = user(data, "rester", { discord: DISCORD }, [area]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00"), bag("p2", "v2", "10:00 - 12:00")];
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T06:02:00Z", respond)), []);
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T08:58:00Z", respond)), [], "still paused");
  const back = await roundAt(runner, "2026-12-21T09:00:00Z", respond);
  assert.deepEqual(
    sent(back).map((embed) => embed.title),
    ["2 offers near Work"],
  );
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T09:02:00Z", respond)), []);

  // Everything paused until resumed: a check that fails is not posted either.
  const { user: stored } = readUsers(data).find((entry) => entry.dir === dir);
  saveUser(dir, { ...stored, paused: true });
  fs.writeFileSync(path.join(dir, "state.json"), "{broken");
  const failed = await roundAt(runner, "2026-12-21T09:04:00Z", (url) =>
    url.includes("/products/discover") ? new Response(null, { status: 500 }) : respond(url),
  );
  assert.deepEqual(sent(failed), []);
});

test("what was held and is gone by two complete answers a minute apart is held no more: later offers come on their own", async (t) => {
  const { data, runner } = setup(t);
  const dir = user(data, "late", { discord: DISCORD }, [workArea()]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  const [p1, p2] = [bag("p1", "v1", "10:00 - 12:00"), bag("p2", "v2", "10:00 - 12:00")];
  products = [p1, p2];
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T06:02:00Z", respond)), []);
  // Missing from one answer only, as a listing may flicker: still held.
  products = [p2];
  await roundAt(runner, "2026-12-21T06:04:00Z", respond);
  products = [p1, p2];
  await roundAt(runner, "2026-12-21T06:06:00Z", respond);
  products = [];
  await roundAt(runner, "2026-12-21T07:56:00Z", respond);
  assert.equal(fs.existsSync(path.join(dir, "held.json")), true, "missed once");
  await roundAt(runner, "2026-12-21T07:58:00Z", respond);
  assert.equal(fs.existsSync(path.join(dir, "held.json")), false, "sold out before the alert times: nothing is held");
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T08:00:00Z", respond)), []);
  products = [bag("p2", "v2", "13:00 - 14:00"), bag("p3", "v3", "13:00 - 14:00")];
  const noon = await roundAt(runner, "2026-12-21T11:00:00Z", respond);
  assert.deepEqual(
    sent(noon).map((embed) => embed.footer.text.split(" · ")[0]),
    ["Work", "Work"],
    "two alerts of their own, no summary",
  );
});

test("a paused restaurant's tables are held, not lost: on resuming they come as one summary, and what a partial answer missed comes after it", async (t) => {
  const { data, runner, events } = setup(t);
  const day = (n) => localParts(Date.now() + n * 86_400_000, "Asia/Tokyo").date;
  const shops = [
    { shop: "split", name: "Split", partySize: 2, targets: [1, 2, 3].map((n) => ({ date: day(n) })) },
    { shop: "other", name: "Other", partySize: 2, targets: [1, 3].map((n) => ({ date: day(n) })) },
  ];
  const dir = user(
    data,
    "rester",
    { discord: DISCORD },
    shops.map((shop) => ({ ...shop, paused: true })),
  );
  let down = null;
  const respond = answering((url) => {
    const asked = new URL(url).searchParams.get("reservation[start_date]");
    if (asked === down) return new Response(null, { status: 500 });
    return json({
      data: {
        slots: {
          [asked]: { [epochAt(asked, "19:00", "Asia/Tokyo") / 1000]: { available: true, seconds: parseClock("19:00"), meal: "dinner" } },
        },
      },
    });
  });
  assert.deepEqual((await cycle(runner, respond)).discord, []);
  assert.deepEqual((await cycle(runner, respond)).discord, [], "still paused");
  assert.deepEqual(
    events.filter((event) => event.event === "alert-held").map((event) => event.matches),
    [3, 2],
    "logged when held, not each round",
  );
  assert.deepEqual(
    Object.values(JSON.parse(fs.readFileSync(path.join(dir, "held.json"), "utf8"))).map((ids) => ids.length),
    [3, 2],
  );

  // Resumed while the third date doesn't answer, for two rounds minutes apart: those stay held.
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops }));
  down = day(3);
  const minutes = (n) => new Date(Date.now() + n * 60_000).toISOString();
  const back = await roundAt(runner, minutes(1), respond);
  assert.deepEqual(
    sent(back).map((embed) => embed.title),
    ["3 tables at 2 restaurants"],
  );
  assert.match(sent(back)[0].description, /\*\*Split\*\* [^\n]+19:00\n\*\*Split\*\* [^\n]+19:00\n\*\*Other\*\* /);
  assert.deepEqual(sent(await roundAt(runner, minutes(3), respond)), []);
  down = null;
  const rest = await roundAt(runner, minutes(5), respond);
  assert.deepEqual(
    sent(rest).map((embed) => embed.title),
    ["2 tables at 2 restaurants"],
    "what the partial answers missed comes as one alert once they answer",
  );
  assert.deepEqual(sent(await cycle(runner, respond)), [], "nothing repeats");
  assert.equal(fs.existsSync(path.join(dir, "held.json")), false);
});

test("a stopped watch's holds go with it: a watch added again later alerts as any new one", async (t) => {
  const { data, runner } = setup(t);
  const dir = user(data, "stopper", { discord: DISCORD }, [
    workArea(),
    workArea({ shop: "50.10,14.50", label: "Home", window: undefined }),
  ]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00"), bag("p2", "v2", "10:00 - 12:00")];
  await roundAt(runner, "2026-12-21T06:02:00Z", respond);
  const home = workArea({ shop: "50.10,14.50", label: "Home", window: undefined });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [home] }));
  await roundAt(runner, "2026-12-21T06:04:00Z", respond);
  assert.equal(fs.existsSync(path.join(dir, "held.json")), false, "the stopped area holds nothing");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [home, workArea({ window: undefined })] }));
  const again = await roundAt(runner, "2026-12-21T06:06:00Z", respond);
  assert.deepEqual(
    sent(again).map((embed) => embed.title),
    [],
    "added again: what is on sale is its first, silent look",
  );
});

for (const [what, before, after] of [
  ["alert times", workArea(), (radius) => workArea({ radius })],
  [
    "a pause",
    workArea({ window: undefined, paused: "2026-12-21T08:00:00.000Z" }),
    (radius) => workArea({ window: undefined, paused: "2026-12-21T08:00:00.000Z", radius }),
  ],
]) {
  test(`what an area held through ${what} is held still after its distance changes, across a restart: what is still in range comes in the summary`, async (t) => {
    const { data, runner } = setup(t);
    const dir = user(data, "mover", { discord: DISCORD }, [before]);
    let products = [];
    const respond = listing(() => products);
    await roundAt(runner, "2026-12-21T06:00:00Z", respond);
    const near = [bag("p1", "v1", "10:00 - 12:00"), bag("p2", "v2", "10:00 - 12:00")];
    products = near;
    assert.deepEqual(sent(await roundAt(runner, "2026-12-21T06:02:00Z", respond)), []);
    // Bigger: the same two and one never held, which the new size's first look takes silently.
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [after(5)] }));
    products = [...near, bag("p3", "v3", "10:00 - 12:00")];
    assert.deepEqual(sent(await roundAt(runner, "2026-12-21T06:04:00Z", respond)), []);
    const restarted = {
      ...createHostRunner({ data, ntfy: NTFY, origin: "https://host.example", log: { debug() {}, info() {}, warn() {}, error() {} } }),
      reached: [],
    };
    const opened = await roundAt(restarted, "2026-12-21T08:00:00Z", respond);
    assert.deepEqual(
      sent(opened).map((embed) => embed.title),
      ["2 offers near Work"],
    );
    assert.doesNotMatch(sent(opened)[0].description, /Shop v3/);
    assert.deepEqual(sent(await roundAt(restarted, "2026-12-21T08:02:00Z", respond)), []);
  });

  test(`an area made smaller through ${what} drops what it held that is now out of range`, async (t) => {
    const { data, runner } = setup(t);
    const dir = user(data, "shrinker", { discord: DISCORD }, [before]);
    let products = [];
    const respond = listing(() => products);
    await roundAt(runner, "2026-12-21T06:00:00Z", respond);
    products = [bag("p1", "v1", "10:00 - 12:00"), bag("p2", "v2", "10:00 - 12:00")];
    await roundAt(runner, "2026-12-21T06:02:00Z", respond);
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [after(1)] }));
    // The site answers the smaller area without p2.
    products = [products[0]];
    await roundAt(runner, "2026-12-21T06:04:00Z", respond);
    await roundAt(runner, "2026-12-21T06:06:00Z", respond);
    const opened = await roundAt(runner, "2026-12-21T08:00:00Z", respond);
    assert.equal(sent(opened).length, 1, "only p1, as it is now the only one held");
    assert.match(JSON.stringify(sent(opened)), /Shop v1/);
    assert.doesNotMatch(JSON.stringify(sent(opened)), /Shop v2/);
  });
}

test("stopping the only watch forgets what it held and was owed: added again, it alerts as any new one", async (t) => {
  const { data, runner } = setup(t);
  const area = workArea();
  const dir = user(data, "quitter", { discord: DISCORD }, [area]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00")];
  await roundAt(runner, "2026-12-21T06:02:00Z", respond);
  assert.ok(fs.existsSync(path.join(dir, "held.json")));
  fs.rmSync(path.join(dir, "config.json"));
  await roundAt(runner, "2026-12-21T06:04:00Z", respond);
  assert.equal(fs.existsSync(path.join(dir, "held.json")), false, "the stopped area holds nothing");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [area] }));
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T06:06:00Z", respond)), [], "its first look is silent");
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T08:00:00Z", respond)), [], "and nothing comes when its alert times start");

  // What Discord refused of it is owed no more once it stops.
  products = [...products, bag("p2", "v2", "10:00 - 12:00")];
  const down = (url) => (url.startsWith("https://discord.com/") ? new Response(null, { status: 503 }) : respond(url));
  await roundAt(runner, "2026-12-21T08:02:00Z", down);
  assert.ok(fs.existsSync(path.join(dir, "owed.json")));
  fs.rmSync(path.join(dir, "config.json"));
  await roundAt(runner, "2026-12-21T08:04:00Z", respond);
  assert.equal(fs.existsSync(path.join(dir, "owed.json")), false, "the stopped area is owed nothing");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [area] }));
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T08:06:00Z", respond)), [], "added again, nothing old comes");
});

const homeArea = (more) => workArea({ shop: "50.081,14.441", label: "Home", window: undefined, ...more });

test("two areas that find the same offer alert it once to each place, naming both, and both have it as seen", async (t) => {
  const { data, runner } = setup(t);
  user(data, "overlap", { discord: DISCORD }, [homeArea(), workArea({ window: undefined })]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00")];
  const found = sent(await roundAt(runner, "2026-12-21T06:02:00Z", respond));
  assert.equal(found.length, 1, "one alert for the one offer");
  assert.match(found[0].footer.text, /^Home and Work · /);
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T06:04:00Z", respond)), [], "both have it as seen");
});

test("two areas holding the same offers bring them in one summary naming both; one area held while the other sends has it as sent", async (t) => {
  const { data, runner } = setup(t);
  const paused = "2026-12-21T08:00:00.000Z";
  const dir = user(data, "overlap", { discord: DISCORD }, [homeArea({ paused }), workArea({ window: undefined, paused })]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00"), bag("p2", "v2", "10:00 - 12:00")];
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T06:02:00Z", respond)), []);
  const back = sent(await roundAt(runner, "2026-12-21T08:00:00Z", respond));
  assert.deepEqual(
    back.map((embed) => embed.title),
    ["2 offers in 2 areas"],
  );
  assert.match(back[0].description, /^Home and Work: \*\*Shop v1\*\*.*\nHome and Work: \*\*Shop v2\*\*/);
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T08:02:00Z", respond)), []);

  // Work paused again: Home alone sends p3, and Work, resuming, has it as sent.
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ shops: [homeArea(), workArea({ window: undefined, paused: "2026-12-21T09:00:00.000Z" })] }),
  );
  products = [...products, bag("p3", "v3", "10:00 - 12:00")];
  const one = sent(await roundAt(runner, "2026-12-21T08:04:00Z", respond));
  assert.equal(one.length, 1);
  assert.match(one[0].footer.text, /^Home · /);
  assert.equal(fs.existsSync(path.join(dir, "held.json")), false, "Work holds nothing Home sent everywhere it alerts");
  assert.deepEqual(sent(await roundAt(runner, "2026-12-21T09:00:00Z", respond)), [], "nothing comes again when Work resumes");
});

test("two areas with different places send the offer they share once to each place, naming the areas that alert there", async (t) => {
  const { data, runner } = setup(t);
  user(data, "split", { ntfy: on(ntfyTopic("split")), discord: on(DISCORD) }, [
    homeArea(),
    workArea({ window: undefined, alerts: ["discord"] }),
  ]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00")];
  const found = await roundAt(runner, "2026-12-21T06:02:00Z", respond);
  assert.equal(found.ntfy.length, 1, "ntfy has it once, from Home");
  assert.match(JSON.stringify(found.ntfy[0]), /Home · /);
  assert.doesNotMatch(JSON.stringify(found.ntfy[0]), /Home and Work/, "naming only the area that alerts there");
  assert.equal(sent(found).length, 1, "Discord has it once");
  assert.match(sent(found)[0].footer.text, /^Home and Work · /);
});

test("an area holding an offer another sent to some of its places releases it only to the rest, across a restart", async (t) => {
  const { data, runner } = setup(t);
  const dir = user(data, "split", { ntfy: on(ntfyTopic("split")), discord: on(DISCORD) }, [
    homeArea({ alerts: ["discord"] }),
    workArea({ window: undefined, paused: "2026-12-21T08:00:00.000Z" }),
  ]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00")];
  const found = await roundAt(runner, "2026-12-21T06:02:00Z", respond);
  assert.equal(sent(found).length, 1, "Home sends it to Discord");
  assert.match(sent(found)[0].footer.text, /^Home · /);
  assert.equal(found.ntfy.length, 0, "Work holds it");
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, "given.json"), "utf8")),
    { "|2026-12-21|p1|10:00 - 12:00": ["discord"] },
    "Discord took it while Work holds it",
  );

  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const again = { ...createHostRunner({ data, ntfy: NTFY, origin: "https://host.example", log: quiet }), reached: [] };
  const back = await roundAt(again, "2026-12-21T08:00:00Z", respond);
  assert.deepEqual(sent(back), [], "Discord had it from Home");
  assert.equal(back.ntfy.length, 1, "ntfy gets it from Work");
  assert.equal(
    fs.existsSync(path.join(dir, "held.json")) || fs.existsSync(path.join(dir, "given.json")),
    false,
    "nothing held, nothing kept of where it went",
  );
});

test("an offer owed to a place for one area, while another holds it, reaches that place once, whatever happens to the first area", async (t) => {
  const paused = "2026-12-21T08:00:00.000Z";
  let took = 0;
  const discordDown = (respond) => (url) => (url.startsWith("https://discord.com/") ? new Response(null, { status: 400 }) : respond(url));
  const up = (respond) => (url) => (url.startsWith("https://discord.com/") && ++took ? new Response(null, { status: 204 }) : respond(url));
  const cases = [
    // Stopped or moved before Work's release, or after it while what Work left out is still owed; with a restart in between.
    { change: "stopped", before: true },
    { change: "moved to ntfy", before: true },
    { change: "stopped" },
    { change: "moved to ntfy" },
    { change: "stopped", restart: true },
    { change: "moved to ntfy", restart: true },
    // Work alerting only Discord sends nothing at its release: the alert owed for Home is its own too.
    { change: "stopped", restart: true, work: ["discord"] },
  ];
  for (const { change, before, restart, work } of cases) {
    const name = JSON.stringify({ change, before, restart, work });
    took = 0;
    const { data } = setup(t);
    const fresh = () => ({
      ...createHostRunner({ data, ntfy: NTFY, origin: ORIGIN, log: { debug() {}, info() {}, warn() {}, error() {} } }),
      reached: [],
    });
    let runner = fresh();
    const workArea2 = () => workArea({ window: undefined, paused, ...(work && { alerts: work }) });
    const dir = user(data, "split", { ntfy: on(ntfyTopic("split")), discord: on(DISCORD) }, [
      homeArea({ alerts: ["discord"] }),
      workArea2(),
    ]);
    let products = [];
    const respond = listing(() => products);
    await roundAt(runner, "2026-12-21T06:00:00Z", respond);
    products = [bag("p1", "v1", "10:00 - 12:00")];
    let ntfy = 0;
    const add = (result) => (ntfy += result.ntfy.length);
    const edit = () => {
      if (change === "stopped") fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [workArea2()] }));
      else fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [homeArea({ alerts: ["ntfy"] }), workArea2()] }));
    };
    add(await roundAt(runner, "2026-12-21T06:02:00Z", discordDown(respond)));
    assert.equal(fs.existsSync(path.join(dir, "given.json")), false, `${name}: Discord didn't take it`);
    if (before) edit();
    add(await roundAt(runner, "2026-12-21T08:00:00Z", discordDown(respond)));
    if (restart) runner = fresh();
    if (!before) edit();
    for (const at of ["2026-12-21T08:02:00Z", "2026-12-21T08:04:00Z"]) add(await roundAt(runner, at, up(respond)));
    assert.deepEqual({ discord: took, ntfy }, { discord: 1, ntfy: work ? 0 : 1 }, name);
  }
});

test("an offer owed for an area since stopped waits with the paused area that shares it", async (t) => {
  const { data, runner } = setup(t);
  const work = workArea({ window: undefined, paused: "2026-12-21T08:00:00.000Z", alerts: ["discord"] });
  const dir = user(data, "split", { discord: on(DISCORD) }, [homeArea({ alerts: ["discord"] }), work]);
  let products = [];
  let down = true;
  let took = 0;
  const respond = (url) => {
    if (!url.startsWith("https://discord.com/")) return listing(() => products)(url);
    if (!down) took++;
    return new Response(null, { status: down ? 400 : 204 });
  };
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00")];
  await roundAt(runner, "2026-12-21T06:02:00Z", respond);
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops: [work] }));
  down = false;
  await roundAt(runner, "2026-12-21T06:04:00Z", respond);
  assert.equal(took, 0, "Work, the only watch left, is paused");
  await roundAt(runner, "2026-12-21T08:02:00Z", respond);
  await roundAt(runner, "2026-12-21T08:04:00Z", respond);
  assert.equal(took, 1);
});

test("three areas holding one offer until different times, with restarts between, send it once to each place", async (t) => {
  const { data } = setup(t);
  const fresh = () => ({
    ...createHostRunner({ data, ntfy: NTFY, origin: ORIGIN, log: { debug() {}, info() {}, warn() {}, error() {} } }),
    reached: [],
  });
  const gym = workArea({ shop: "50.079,14.439", label: "Gym", window: undefined, alerts: ["ntfy"], paused: "2026-12-21T09:00:00.000Z" });
  user(data, "three", { ntfy: on(ntfyTopic("three")), discord: on(DISCORD) }, [
    homeArea({ alerts: ["discord"] }),
    workArea({ window: undefined, paused: "2026-12-21T08:00:00.000Z" }),
    gym,
  ]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(fresh(), "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00")];
  const counts = { discord: 0, ntfy: 0 };
  for (const at of ["2026-12-21T06:02:00Z", "2026-12-21T08:00:00Z", "2026-12-21T09:00:00Z", "2026-12-21T09:02:00Z"]) {
    const result = await roundAt(fresh(), at, respond);
    counts.discord += sent(result).length;
    counts.ntfy += result.ntfy.length;
  }
  assert.deepEqual(counts, { discord: 1, ntfy: 1 });
});

test("two areas holding an offer until different times send it once to each place", async (t) => {
  const { data, runner } = setup(t);
  user(data, "split", { ntfy: on(ntfyTopic("split")), discord: on(DISCORD) }, [
    homeArea({ alerts: ["discord"], paused: "2026-12-21T08:00:00.000Z" }),
    workArea({ window: undefined, paused: "2026-12-21T09:00:00.000Z" }),
  ]);
  let products = [];
  const respond = listing(() => products);
  await roundAt(runner, "2026-12-21T06:00:00Z", respond);
  products = [bag("p1", "v1", "10:00 - 12:00")];
  const found = await roundAt(runner, "2026-12-21T06:02:00Z", respond);
  assert.deepEqual([sent(found).length, found.ntfy.length], [0, 0], "both hold it");
  const home = await roundAt(runner, "2026-12-21T08:00:00Z", respond);
  assert.deepEqual([sent(home).length, home.ntfy.length], [1, 0], "Home sends it to Discord");
  const work = await roundAt(runner, "2026-12-21T09:00:00Z", respond);
  assert.deepEqual([sent(work).length, work.ntfy.length], [0, 1], "Work only to ntfy");
});

test("a new hold is on disk as soon as it is held, before the round's state", async (t) => {
  const dir = owedDir(t);
  const notifier = routedNotifier([fakeTarget("place", [])], routes({ area: ["place"] }), owedList(dir), {
    watches: new Map([["area", { name: "Area", food: true, timezone: "Europe/Prague", paused: true }]]),
    holding: heldList(dir),
  });
  const sent = await notifier.send([{ title: "Bag" }], {
    shops: ["area"],
    items: [[{ kind: "offer", stateKey: "n/3km|p1", pickupDate: "2099-01-01", pickupWindow: "10:00 - 12:00" }]],
  });
  assert.deepEqual([...sent.held], [0]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "held.json"), "utf8")), { area: ["n/3km|p1"] });
});

test("an alert two watches share stays owed while either alerts its place, and goes while either may alert", async (t) => {
  const dir = owedDir(t);
  const owed = owedList(dir);
  const took = [];
  let down = true;
  const table = { home: ["place"], work: ["place"] };
  const home = { name: "Home", food: true, timezone: "Europe/Prague" };
  const notifier = routedNotifier(
    [
      fakeTarget("place", took, () => {
        if (down) throw new Error("down");
      }),
    ],
    routes(table),
    owed,
    {
      watches: new Map([
        ["home", home],
        ["work", { name: "Work", food: true, timezone: "Europe/Prague" }],
      ]),
      holding: heldList(dir),
    },
  );
  const bagOf = (prefix) => [
    { kind: "offer", stateKey: `${prefix}|2099-01-01|p1|10:00 - 12:00`, pickupDate: "2099-01-01", pickupWindow: "10:00 - 12:00" },
  ];
  await notifier.send([{ title: "Bag" }, { title: "Bag" }], { shops: ["home", "work"], items: [bagOf("n/1km"), bagOf("n/2km")] });
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, "owed.json"), "utf8")).map((entry) => entry.shops),
    [["home", "work"]],
    "one alert, owed for both",
  );
  table.home = [];
  await notifier.retry();
  assert.equal(owed.list.length, 1, "Work still alerts the place");
  home.paused = true;
  down = false;
  await notifier.retry();
  assert.deepEqual(took, [["place", "Bag"]], "Work may alert, though Home waits");
});

test("a watch that finds an offer still owed to one of its places leaves that place out and stands behind what is owed, on disk at once", async (t) => {
  const dir = owedDir(t);
  const offer = (prefix) => [
    { kind: "offer", stateKey: `${prefix}|2099-01-01|p1|10:00 - 12:00`, pickupDate: "2099-01-01", pickupWindow: "10:00 - 12:00" },
  ];
  fs.writeFileSync(
    path.join(dir, "owed.json"),
    JSON.stringify([
      {
        embed: { title: "Bag" },
        shop: "home",
        to: ["place"],
        until: 4_000_000_000,
        taken: false,
        offers: ["|2099-01-01|p1|10:00 - 12:00"],
      },
    ]),
  );
  const took = [];
  const zone = { food: true, timezone: "Europe/Prague" };
  const watches = new Map([
    ["home", { name: "Home", ...zone }],
    ["work", { name: "Work", ...zone }],
    [
      "late",
      { name: "Late", ...zone, window: { weekdays: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], after: "18:00", before: "20:00" } },
    ],
    ["far", { name: "Far", ...zone }],
  ]);
  const notifier = routedNotifier(
    [fakeTarget("place", took), fakeTarget("other", took)],
    routes({ home: ["place"], work: ["place"], late: ["place"], far: ["other"] }),
    owedList(dir),
    { watches, holding: heldList(dir) },
  );
  const shopsOwed = () => JSON.parse(fs.readFileSync(path.join(dir, "owed.json"), "utf8")).map((entry) => entry.shops);
  await notifier.send([{ title: "Bag" }, { title: "Bag" }], { shops: ["work", "late"], items: [offer("n/2km"), offer("n/3km")] });
  assert.deepEqual(took, [], "the place it is owed to gets it no second time");
  assert.deepEqual(shopsOwed(), [["home", "work"]], "Work stands behind it; an area whose alert times drop it doesn't");
  await notifier.send([{ title: "Bag" }], { shops: ["far"], items: [offer("n/4km")] });
  assert.deepEqual(took, [["other", "Bag"]]);
  assert.deepEqual(shopsOwed(), [["home", "work"]], "nor one that alerts elsewhere");
});

test("held matches are kept per watch on disk; a watch stopped, or a match a complete answer lacks, is held no more", (t) => {
  const dir = owedDir(t);
  const file = path.join(dir, "held.json");
  const held = heldList(dir);
  assert.equal(held.hold("a", ["1", "2"]), 2);
  assert.equal(held.hold("a", ["2", "3"]), 1, "only what wasn't held yet counts");
  held.hold("b", ["9"]);
  held.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: ["1", "2", "3"], b: ["9"] });
  const again = heldList(dir);
  assert.ok(again.has("a", ["x", "3"]) && !again.has("b", ["1"]), "read back after a restart, by watch");
  again.keep(new Set(["a"]));
  again.found("a", new Set(["1", "3"]), 0);
  again.found("a", new Set(["1", "2", "3"]), 30_000);
  again.found("a", new Set(["1", "3"]), 40_000);
  again.found("a", new Set(["1", "3"]), 90_000);
  assert.ok(again.has("a", ["2"]), "back in between: its absence counts afresh");
  again.found("a", new Set(["1", "3"]), 100_000);
  assert.ok(!again.has("a", ["2"]), "missed twice, a minute apart");
  again.drop("a", ["1"]);
  again.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: ["3"] });
  again.drop("a", ["3"]);
  again.save();
  assert.equal(fs.existsSync(file), false, "nothing held, no file");
  const area = heldList(dir);
  area.hold("n", ["nesnezeno:1,2/3km|2026-12-21|p1|10:00 - 12:00"]);
  area.rebase("n", "nesnezeno:1,2/5km");
  assert.ok(area.has("n", ["nesnezeno:1,2/5km|2026-12-21|p1|10:00 - 12:00"]), "an area of a new size holds the same offers");
  fs.writeFileSync(file, '["a"]');
  assert.equal(heldList(dir).has("a", ["a"]), false, "an unreadable file holds nothing");
});

test("the places that took a held offer are kept on disk at once, and let go with the last hold of it", (t) => {
  const dir = owedDir(t);
  const file = path.join(dir, "given.json");
  const held = heldList(dir);
  held.give("|p1", "discord");
  assert.equal(fs.existsSync(file), false, "an offer no watch holds needs no record");
  held.hold("work", ["n/3km|p1"]);
  held.hold("gym", ["n/1km|p1"]);
  held.save();
  held.give("|p1", "discord");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { "|p1": ["discord"] }, "written as it is taken");
  const again = heldList(dir);
  assert.deepEqual([...again.given("|p1")], ["discord"], "read back after a restart");
  again.drop("work", ["n/3km|p1"]);
  again.save();
  assert.ok(fs.existsSync(file), "Gym still holds it");
  again.drop("gym", ["n/1km|p1"]);
  again.save();
  assert.equal(fs.existsSync(file), false);
});

test("what a place is owed of a waiting watch stays owed until the watch may alert again", async (t) => {
  const owed = owedList(owedDir(t));
  const took = [];
  let down = true;
  const watch = { name: "Area", food: true, timezone: "Europe/Prague", paused: true };
  const notifier = routedNotifier(
    [
      fakeTarget("place", took, () => {
        if (down) throw new Error("down");
      }),
    ],
    routes({ area: ["place"] }),
    owed,
    {
      watches: new Map([["area", watch]]),
      holding: heldList(owedDir(t)),
    },
  );
  delete watch.paused;
  await notifier.send([{ title: "Bag" }], {
    shops: ["area"],
    items: [[{ kind: "offer", vendorId: "v1", pickupDate: "2099-01-01", pickupWindow: "10:00 - 12:00" }]],
  });
  assert.equal(owed.list.length, 1, "refused");
  down = false;
  watch.paused = true;
  await notifier.retry();
  assert.deepEqual(took, [], "not while paused");
  assert.equal(owed.list.length, 1);
  delete watch.paused;
  await notifier.retry();
  assert.deepEqual(took, [["place", "Bag"]]);
});

test("a restaurant whose certain dates have all passed asks nothing and fails nothing", async (t) => {
  const { data, runner } = setup(t);
  const yesterday = addDays(localParts(Date.now(), "Asia/Tokyo").date, -1);
  const dir = user(data, "late", { discord: DISCORD }, [{ shop: "late-shop", name: "Late", partySize: 2, targets: [{ date: yesterday }] }]);
  const result = await cycle(runner);
  assert.equal(result.timetables.length, 0);
  assert.deepEqual(result.posts, []);
  const last = runner.lastCheck(path.basename(dir), fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  assert.deepEqual([last.failed, last.idle], [false, true]);
});
