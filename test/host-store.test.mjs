// Hosted mode's data directory and the rules a hosted watch list must keep.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_AREAS,
  MAX_CHECKS,
  MAX_DAYS_AHEAD,
  MAX_DEVICES,
  MAX_HIDDEN,
  MAX_RADIUS_KM,
  MAX_RESTAURANTS,
  addDevice,
  confirmPlace,
  confirmed,
  csrfFor,
  dismissLost,
  dropDevice,
  findUser,
  hideShop,
  inviteUser,
  places,
  pauseAll,
  readUsers,
  readWatchList,
  ready,
  removePlace,
  renewDevice,
  routeOf,
  saveUser,
  saveWatchList,
  showShop,
  switchPlace,
  testedTarget,
  updateUser,
  validateHosted,
  watchKey,
} from "../src/host-store.mjs";
import { addDays, localParts } from "../src/time.mjs";
import { subscription } from "../src/webpush.mjs";
import { browserSubscription } from "./helpers/push.mjs";

const restaurant = (shop, target = { days: 7 }, extra = {}) => ({
  shop: `https://www.tablecheck.com/en/shops/${shop}/reserve`,
  partySize: 2,
  targets: [target],
  ...extra,
});
const area = (lat, radius = 3) => ({ provider: "nesnezeno", shop: `${lat},14.4`, radius, targets: [] });
const many = (count, make) => Array.from({ length: count }, (_, i) => make(i));
const refusal = (raw) => {
  try {
    validateHosted(raw, "/nowhere");
  } catch (err) {
    return err.code ?? err.message;
  }
  return null;
};

test("every hosted limit refuses the watch list that breaks it, by its own code", () => {
  const today = localParts(Date.now(), "Asia/Tokyo").date;
  assert.equal(refusal({ shops: many(MAX_RESTAURANTS, (i) => restaurant(`r${i}`)) }), null);
  assert.equal(refusal({ shops: many(MAX_RESTAURANTS + 1, (i) => restaurant(`r${i}`)) }), "restaurants");
  assert.equal(refusal({ shops: many(MAX_AREAS, (i) => area(50 + i / 10)) }), null);
  assert.equal(refusal({ shops: many(MAX_AREAS + 1, (i) => area(50 + i / 10)) }), "areas");
  assert.equal(refusal({ shops: [area(50, MAX_RADIUS_KM)] }), null);
  assert.equal(refusal({ shops: [area(50, MAX_RADIUS_KM + 0.5)] }), "radius");
  assert.equal(refusal({ shops: [restaurant("a", { days: MAX_DAYS_AHEAD })] }), null);
  assert.equal(refusal({ shops: [restaurant("a", { days: MAX_DAYS_AHEAD + 1 })] }), "days");
  assert.equal(refusal({ shops: [restaurant("a", { date: addDays(today, MAX_DAYS_AHEAD + 5) })] }), "days");
  // Dates × party sizes over the whole list, one per area.
  const dates = Math.floor(MAX_CHECKS / 8);
  assert.equal(refusal({ shops: many(8, (i) => restaurant(`r${i}`, { days: dates })) }), null);
  assert.equal(refusal({ shops: [...many(8, (i) => restaurant(`r${i}`, { days: dates })), area(50)] }), "checks");
  assert.equal(
    refusal({ shops: [restaurant("a", { days: 60 }, { partySize: [2, 4, 6] }), ...many(4, (i) => restaurant(`r${i}`, { days: 60 }))] }),
    "checks",
  );
});

test("a hosted watch list carries only what the page writes: no booking, no other keys, no other sites", () => {
  assert.equal(refusal({ shops: [restaurant("a")], booking: { enabled: false } }), "booking");
  assert.equal(refusal({ shops: [restaurant("a", undefined, { booking: { enabled: true } })] }), "booking");
  assert.equal(refusal({ shops: [restaurant("a")], poll: { seconds: 15 } }), "shape");
  assert.equal(refusal({ shops: [restaurant("a", undefined, { course: "d04" })] }), "shape");
  assert.equal(refusal({ shops: [restaurant("a", undefined, { dir: "/elsewhere" })] }), "shape");
  assert.equal(refusal({ shops: [{ ...area(50), filter: { maxPrice: 100, meal: "dinner" } }] }), "shape");
  assert.equal(refusal({ shops: [{ shop: "https://www.hotpepper.jp/strJ001266228/", targets: [{ days: 3 }] }] }), "site");
  assert.equal(refusal({ shops: [{ provider: "guestplan", shop: "50315", targets: [{ days: 3 }] }] }), "site");
});

test("a watch may name its own places, and only places; where it alerts is no part of its version", () => {
  assert.equal(refusal({ shops: [{ ...restaurant("a"), alerts: ["discord", "0123456789abcdef"] }] }), null);
  for (const alerts of [[], ["slack"], "discord", ["ntfy", "ntfy"], ["https://discord.com/api/webhooks/1/x"]]) {
    assert.equal(refusal({ shops: [{ ...restaurant("a"), alerts }] }), "shape", JSON.stringify(alerts));
  }
  assert.equal(watchKey({ ...restaurant("a"), alerts: ["discord"] }), watchKey(restaurant("a")));
});

test("an area may have a name and alert times, any watch a pause; none of them is part of its version", () => {
  const window = { weekdays: ["mon", "tue", "wed", "thu", "fri"], after: "09:00", before: "17:00" };
  assert.equal(
    refusal({
      shops: [
        { ...area(50), label: "Work", window, paused: true },
        { ...restaurant("a"), paused: "2026-12-22T05:00:00.000Z" },
      ],
    }),
    null,
  );
  for (const extra of [
    { label: "" },
    { label: "x".repeat(41) },
    { label: "Two\nlines" },
    { window: { ...window, after: "17:00", before: "09:00" } },
    { window: { after: "09:00" } },
    { paused: "soon" },
    { paused: false },
  ]) {
    assert.equal(refusal({ shops: [{ ...area(50), ...extra }] }), "shape", JSON.stringify(extra));
  }
  assert.equal(refusal({ shops: [{ ...restaurant("a"), label: "Work" }] }), "shape", "a restaurant keeps its own name");
  assert.equal(refusal({ shops: [{ ...restaurant("a"), window }] }), "shape");
  assert.equal(watchKey({ ...area(50), label: "Work", window, paused: true }), watchKey(area(50)));
});

test("a friend hides shops by id up to a cap, shows them again, and pauses everything until a time, until resumed, or not", (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "sg-host-store-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const { token } = inviteUser(data, "Alice");
  const { dir } = findUser(data, token);
  assert.deepEqual(hideShop(dir, token, "8572", " Pekárna\u0000 Dobrá ").hidden, [{ id: "8572", name: "Pekárna Dobrá" }]);
  assert.equal(hideShop(dir, token, "8572", "Again").hidden.length, 1, "once");
  assert.throws(() => hideShop(dir, token, "../x", "Bad"), { code: "shape" });
  for (let i = 1; i < MAX_HIDDEN; i++) hideShop(dir, token, `v${i}`, `Shop ${i}`);
  assert.throws(() => hideShop(dir, token, "one-more", "More"), { code: "hidden" });
  assert.equal(showShop(dir, token, "8572").hidden.length, MAX_HIDDEN - 1);
  for (let i = 1; i < MAX_HIDDEN; i++) showShop(dir, token, `v${i}`);
  assert.equal("hidden" in JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8")), false, "an empty list is no list");
  assert.equal(pauseAll(dir, token, true).paused, true);
  assert.equal(pauseAll(dir, token, "2026-12-22T05:00:00.000Z").paused, "2026-12-22T05:00:00.000Z");
  assert.equal("paused" in pauseAll(dir, token, null), false);
  assert.equal(pauseAll(dir, "wrong", true), null);
});

test("a user is changed only by the token that signs in as them now; a replaced one changes nothing", (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "sg-host-store-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const { token: old } = inviteUser(data, "Alice");
  const { dir } = findUser(data, old);
  const first = { url: "https://ntfy.sh/seatgoblin-first", on: true, confirmed: true };
  assert.deepEqual(updateUser(dir, old, (user) => ({ ...user, ntfy: first })).ntfy, first);

  const { token, replaced } = inviteUser(data, "Alice");
  assert.equal(replaced, true);
  assert.equal(findUser(data, old), null);
  assert.equal(
    updateUser(dir, old, (user) => ({ ...user, discord: "x" })),
    null,
  );
  const stored = JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8"));
  // Whoever had the old link may know the topic; no half-made one is left to finish instead of what the friend turns on next.
  assert.deepEqual([stored.discord, stored.ntfy], [undefined, undefined]);
  assert.equal(findUser(data, token).id, path.basename(dir));
  assert.notEqual(csrfFor(token), csrfFor(old));
});

test("a user.json that is not an object is unreadable, and no place is made of one off the allowlist", (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "sg-host-store-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const { token } = inviteUser(data, "Alice");
  const { dir } = findUser(data, token);
  for (const text of ["null", "[]", "3"]) {
    fs.writeFileSync(path.join(dir, "user.json"), text);
    assert.deepEqual(
      readUsers(data).map((entry) => entry.error),
      ["not an object"],
    );
    assert.equal(findUser(data, token), null);
  }
  const base = "https://ntfy.sh";
  const way = (url) => ({ url, on: true, confirmed: true });
  assert.deepEqual(
    places({ ntfy: way(`${base}/seatgoblin-abc`) }, base).map((place) => place.spec),
    [{ ntfy: `${base}/seatgoblin-abc` }],
  );
  for (const user of [
    { ntfy: way("https://ntfy.sh.evil.example/seatgoblin-abc") },
    { ntfy: way("https://ntfy.sh/a/b") },
    { ntfy: way("http://ntfy.sh/seatgoblin-abc") },
    { discord: way("https://discord.com/api/v10/channels/1/messages") },
    { discord: way("https://discordapp.com.evil.example/api/webhooks/1/x") },
  ])
    assert.deepEqual(places(user, base), [], JSON.stringify(user));
  assert.equal(
    confirmed({ ntfy: way("https://ntfy.sh.evil.example/seatgoblin-abc") }, base),
    false,
    "a place off the allowlist is never confirmed",
  );
});

test("a test arrived turns a place on, only for what it went to; switching on needs a test that arrived; removing a place sends its watches back to the usual places", (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "sg-host-places-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const base = "https://ntfy.sh";
  const topic = `${base}/seatgoblin-${"a".repeat(24)}`;
  const webhook = "https://discord.com/api/webhooks/1/secret";
  const { token } = inviteUser(data, "Eva");
  const { dir } = findUser(data, token);
  updateUser(dir, token, (user) => ({ ...user, ntfy: { url: topic, on: false, confirmed: false } }));
  const tested = testedTarget(findUser(data, token).user, "ntfy");
  assert.ok(!tested.includes("seatgoblin-"), "a test names its target by a hash, not the topic");
  assert.equal(switchPlace(dir, token, "ntfy", true).changed, false, "not without a test that arrived");
  // A webhook pasted since: a test of the topic confirms nothing else.
  updateUser(dir, token, (user) => ({ ...user, discord: { url: webhook, on: false, confirmed: false } }));
  assert.equal(confirmPlace(dir, token, "discord", tested).counted, false);
  assert.equal(
    confirmPlace(dir, token, "ntfy", testedTarget({ ntfy: { url: `${base}/seatgoblin-${"b".repeat(24)}` } }, "ntfy")).counted,
    false,
    "nor does a test of another topic",
  );
  assert.equal(confirmPlace(dir, token, "ntfy", tested).counted, true);
  assert.equal(confirmPlace(dir, token, "discord", testedTarget(findUser(data, token).user, "discord")).counted, true);
  let user = findUser(data, token).user;
  assert.deepEqual(
    places(user, base).map(({ id, on, confirmed }) => [id, on, confirmed]),
    [
      ["ntfy", true, true],
      ["discord", true, true],
    ],
    "confirming one never turns another off",
  );
  assert.equal(confirmed(user, base), true);
  // Off and on again with no new test.
  switchPlace(dir, token, "ntfy", false);
  assert.deepEqual(routeOf(undefined, places(findUser(data, token).user, base)), ["discord"]);
  assert.equal(switchPlace(dir, token, "ntfy", true).changed, true);
  // Everything off: alerts are off, a watch's own choice too.
  switchPlace(dir, token, "ntfy", false);
  switchPlace(dir, token, "discord", false);
  user = findUser(data, token).user;
  assert.deepEqual(routeOf(undefined, places(user, base)), []);
  assert.deepEqual(routeOf(["discord"], places(user, base)), []);
  switchPlace(dir, token, "ntfy", true);
  assert.deepEqual(
    routeOf(["discord"], places(findUser(data, token).user, base)),
    ["discord"],
    "a watch may choose a place that is off for the others",
  );
  switchPlace(dir, token, "ntfy", false);
  assert.deepEqual(
    places(user, base)
      .filter(ready)
      .map((place) => place.id),
    ["ntfy", "discord"],
    "both stay set up",
  );

  // Removing Discord takes it out of every watch; one left with nothing goes back to the usual places.
  switchPlace(dir, token, "ntfy", true);
  saveWatchList(dir, {
    shops: [{ ...restaurant("a"), alerts: ["discord"] }, { ...restaurant("b"), alerts: ["ntfy", "discord"] }, restaurant("c")],
  });
  assert.deepEqual(removePlace(dir, token, "discord"), { removed: "Discord", watches: 1 });
  assert.deepEqual(
    readWatchList(dir).shops.map((shop) => shop.alerts),
    [undefined, ["ntfy"], undefined],
  );
  assert.equal(findUser(data, token).user.discord, undefined);
  assert.equal(removePlace(dir, token, "discord"), null, "nothing to remove");

  // A list stored under rules it no longer passes still loses the place, with the place: nothing is left half done.
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ shops: [{ ...restaurant("a"), alerts: ["ntfy"], booking: { enabled: true } }] }),
  );
  assert.deepEqual(removePlace(dir, token, "ntfy"), { removed: "ntfy", watches: 1 });
  assert.deepEqual([findUser(data, token).user.ntfy, readWatchList(dir).shops[0].alerts], [undefined, undefined]);
});

test("a friend's file from before places converts at load: their way on and confirmed as it was, a way kept for switching back off, every device on", (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "sg-host-legacy-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const base = "https://ntfy.sh";
  const topic = `${base}/seatgoblin-${"c".repeat(24)}`;
  const webhook = "https://discord.com/api/webhooks/1/secret";
  const { token } = inviteUser(data, "Old");
  const { dir, user } = findUser(data, token);
  const hashOf = (spec) => {
    // The old confirmation: the hash a test's target had, as `testedTarget` computes it.
    const kind = Object.keys(spec)[0];
    return testedTarget({ [kind]: { url: spec[kind] } }, kind);
  };
  const device = (id, extra = {}) => ({ id, label: "iPhone", kind: "iphone", ...subscription(browserSubscription()), key: "k", ...extra });
  const converted = (legacy) => {
    saveUser(dir, { ...user, ...legacy });
    return findUser(data, token).user;
  };
  // Discord was the way, confirmed; the topic was kept for switching back.
  let now = converted({ ntfy: topic, discord: webhook, confirmed: hashOf({ discord: webhook }) });
  assert.deepEqual(
    [now.discord, now.ntfy, now.confirmed],
    [{ url: webhook, on: true, confirmed: true }, { url: topic, on: false, confirmed: false }, undefined],
  );
  // A confirmation of another target is none.
  now = converted({ ntfy: topic, confirmed: hashOf({ discord: webhook }) });
  assert.deepEqual(now.ntfy, { url: topic, on: true, confirmed: false });
  // Page notifications took over: the devices are on, as they were, and the topic is off.
  now = converted({ ntfy: topic, page: true, devices: [device("0000000000000001", { confirmed: true }), device("0000000000000002")] });
  assert.deepEqual(
    [now.ntfy.on, now.page, now.devices.map((d) => [d.on, Boolean(d.confirmed)])],
    [
      false,
      undefined,
      [
        [true, true],
        [true, false],
      ],
    ],
  );
  // Trying a device beside a topic: both kept getting alerts, and both still do.
  now = converted({ ntfy: topic, confirmed: hashOf({ ntfy: topic }), devices: [device("0000000000000003")] });
  assert.deepEqual(routeOf(undefined, places(now, base)), ["0000000000000003", "ntfy"]);
  assert.equal(confirmed(now, base), true);
  // A file already converted stays as it is.
  saveUser(dir, now);
  assert.deepEqual(findUser(data, token).user, now);
});

test("a friend's devices: one record per browser, a capped list, a new one off until its test arrives, and a re-invite turns them off", (t) => {
  const data = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-devices-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const { token } = inviteUser(data, "Alice");
  const { dir } = findUser(data, token);
  updateUser(dir, token, (user) => ({
    ...user,
    ntfy: { url: "https://ntfy.sh/seatgoblin-aaaaaaaaaaaaaaaaaaaaaaaa", on: true, confirmed: true },
  }));
  const NTFY = "https://ntfy.sh";
  const phone = subscription(browserSubscription());
  const first = addDevice(dir, token, phone, { label: "iPhone", kind: "iphone" }, "k1");
  assert.deepEqual(
    places(first.user, NTFY).map(({ id, on }) => [id, on]),
    [
      [first.device.id, false],
      ["ntfy", true],
    ],
    "a new device is off until its test arrives",
  );
  assert.deepEqual(places(first.user, NTFY)[0].spec.push, [{ id: first.device.id, ...phone }], "only what a post needs");
  confirmPlace(dir, token, first.device.id, first.device.id);
  // The same browser again (its keys renewed) is the same device, still confirmed and on.
  const renewed = subscription(browserSubscription(phone.endpoint));
  const again = addDevice(dir, token, renewed, { label: "iPhone", kind: "iphone" }, "k1");
  assert.equal(again.device.id, first.device.id);
  assert.equal(again.user.devices.length, 1);
  assert.equal(again.user.devices[0].p256dh, renewed.p256dh);
  assert.deepEqual([again.device.on, again.device.confirmed], [true, true]);
  // Another iPhone gets a name of its own; the list stops at its cap.
  assert.equal(
    addDevice(dir, token, subscription(browserSubscription()), { label: "iPhone", kind: "iphone" }, "k1").device.label,
    "iPhone 2",
  );
  for (let i = 2; i < MAX_DEVICES; i++)
    addDevice(dir, token, subscription(browserSubscription()), { label: "Chrome on Mac", kind: "other" }, "k1");
  assert.throws(
    () => addDevice(dir, token, subscription(browserSubscription()), { label: "x", kind: "other" }, "k1"),
    (err) => err.code === "devices",
  );
  assert.equal(
    addDevice(dir, "x".repeat(43), subscription(browserSubscription()), { label: "x" }, "k1"),
    null,
    "a token that no longer signs in",
  );
  // Devices a push service gave up on are kept in `lost`, without their addresses, newest last.
  const { user } = findUser(data, token);
  dropDevice(dir, (device) => device.id !== first.device.id, "gone");
  assert.equal(findUser(data, token).user.lost.length, MAX_DEVICES - 1);
  assert.ok(
    findUser(data, token).user.dead.every((hash) => !hash.includes("fcm")),
    "dead addresses only as hashes",
  );
  assert.ok(findUser(data, token).user.lost.every((entry) => !("endpoint" in entry) && !("p256dh" in entry)));
  dropDevice(dir, () => true, "gone");
  assert.deepEqual(
    [findUser(data, token).user.devices, findUser(data, token).user.lost.at(-1)],
    [[], { id: first.device.id, label: "iPhone", kind: "iphone", confirmed: true }],
  );
  assert.deepEqual(routeOf(undefined, places(findUser(data, token).user, NTFY)), ["ntfy"], "the topic was on all along");
  assert.equal(user.devices.length, MAX_DEVICES);
  // An address a push service said is gone is never taken again, renewed or turned on.
  assert.throws(
    () => renewDevice(dir, token, first.device.id, renewed, "k2"),
    (err) => err.code === "dead",
  );
  assert.throws(
    () => addDevice(dir, token, renewed, { label: "iPhone", kind: "iphone" }, "k2", first.device.id),
    (err) => err.code === "dead",
  );
  // The dropped device renews itself from its own page with a fresh address: back with its name, off, to be tested again.
  const back = renewDevice(dir, token, first.device.id, subscription(browserSubscription()), "k2");
  assert.deepEqual(
    [back.device.id, back.device.label, Boolean(back.device.confirmed), back.device.on, back.device.key],
    [first.device.id, "iPhone", false, false, "k2"],
  );
  assert.ok(!findUser(data, token).user.lost.some((entry) => entry.id === first.device.id), "no longer reported");
  assert.equal(renewDevice(dir, token, "nobody", subscription(browserSubscription()), "k2"), null, "an unknown device is not made up");
  // Dropped again before its test, it is still one whose test once arrived: the page says it stopped.
  dropDevice(dir, (device) => device.id === first.device.id, "gone");
  assert.equal(findUser(data, token).user.lost.find((entry) => entry.id === first.device.id).confirmed, true);
  // Turned on again rather than renewed, a dropped device comes back by its id, not by its name.
  const lostIds = findUser(data, token).user.lost.map((entry) => entry.id);
  const other = addDevice(dir, token, subscription(browserSubscription()), { label: "iPhone", kind: "iphone" }, "k2");
  assert.notEqual(other.device.id, lostIds[0]);
  assert.deepEqual(
    findUser(data, token).user.lost.map((entry) => entry.id),
    lostIds,
    "another iPhone clears no notice",
  );
  const turned = addDevice(dir, token, subscription(browserSubscription()), { label: "Chrome on Mac", kind: "other" }, "k2", lostIds[0]);
  assert.equal(turned.device.id, lostIds[0]);
  assert.ok(!findUser(data, token).user.lost.some((entry) => entry.id === lostIds[0]));
  // A browser another friend turned on just leaves: nothing stopped.
  dropDevice(dir, (device) => device.id === other.device.id, "moved");
  assert.ok(!findUser(data, token).user.lost.some((entry) => entry.id === other.device.id));
  // Dismissing keeps the entries (they can still come back) but stops reporting them.
  dismissLost(dir, token);
  assert.ok(findUser(data, token).user.lost.every((entry) => entry.dismissed));
  // Whoever had an old link may have turned on a device of their own.
  addDevice(dir, token, subscription(browserSubscription()), { label: "iPhone", kind: "iphone" }, "k1");
  const reinvited = inviteUser(data, "Alice");
  assert.equal(reinvited.channelChanged, true);
  const after = findUser(data, reinvited.token).user;
  assert.deepEqual([after.devices, after.lost], [[], undefined]);
  // Or a Discord webhook: it goes too, and the operator hears that alerts were reset.
  saveUser(dir, { ...after, devices: undefined, discord: { url: "https://discord.com/api/webhooks/1/theirs", on: true, confirmed: true } });
  const third = inviteUser(data, "Alice");
  assert.equal(third.channelChanged, true);
  assert.equal(findUser(data, third.token).user.discord, undefined, "no alert reaches whoever added the webhook");
});
