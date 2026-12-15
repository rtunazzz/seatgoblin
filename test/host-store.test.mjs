// Hosted mode's data directory and the rules a hosted watch list must keep.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_AREAS, MAX_CHECKS, MAX_DAYS_AHEAD, MAX_RADIUS_KM, MAX_RESTAURANTS, csrfFor, findUser, inviteUser, readUsers, targetSpec,
  updateUser, validateHosted,
} from "../src/host-store.mjs";
import { addDays, localParts } from "../src/time.mjs";

const restaurant = (shop, target = { days: 7 }, extra = {}) => ({ shop: `https://www.tablecheck.com/en/shops/${shop}/reserve`, partySize: 2, targets: [target], ...extra });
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
  assert.equal(refusal({ shops: [restaurant("a", { days: 60 }, { partySize: [2, 4, 6] }), ...many(4, (i) => restaurant(`r${i}`, { days: 60 }))] }), "checks");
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

test("a user is changed only by the token that signs in as them now; a replaced one changes nothing", (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "sg-host-store-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const { token: old } = inviteUser(data, "Alice");
  const { dir } = findUser(data, old);
  assert.equal(updateUser(dir, old, (user) => ({ ...user, ntfy: "https://ntfy.sh/seatgoblin-first" })).ntfy, "https://ntfy.sh/seatgoblin-first");

  const { token, replaced } = inviteUser(data, "Alice");
  assert.equal(replaced, true);
  assert.equal(findUser(data, old), null);
  assert.equal(updateUser(dir, old, (user) => ({ ...user, discord: "x" })), null);
  const stored = JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8"));
  assert.equal(stored.discord, undefined);
  // The new link's channel is new too: whoever had the old link may know the old one.
  assert.match(stored.ntfy, /^https:\/\/ntfy\.sh\/seatgoblin-[a-z2-7]{24}$/);
  assert.equal(findUser(data, token).id, path.basename(dir));
  assert.notEqual(csrfFor(token), csrfFor(old));
});

test("a user.json that is not an object is unreadable, and no target is built from one off the allowlist", (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "sg-host-store-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const { token } = inviteUser(data, "Alice");
  const { dir } = findUser(data, token);
  for (const text of ["null", "[]", "3"]) {
    fs.writeFileSync(path.join(dir, "user.json"), text);
    assert.deepEqual(readUsers(data).map((entry) => entry.error), ["not an object"]);
    assert.equal(findUser(data, token), null);
  }
  const base = "https://ntfy.sh";
  assert.deepEqual(targetSpec({ ntfy: `${base}/seatgoblin-abc` }, base), { ntfy: `${base}/seatgoblin-abc` });
  for (const user of [
    { ntfy: "https://ntfy.sh.evil.example/seatgoblin-abc" },
    { ntfy: "https://ntfy.sh/a/b" },
    { ntfy: "http://ntfy.sh/seatgoblin-abc" },
    { discord: "https://discord.com/api/v10/channels/1/messages" },
    { discord: "https://discordapp.com.evil.example/api/webhooks/1/x" },
  ]) assert.equal(targetSpec(user, base), null, JSON.stringify(user));
});
