// Hosted mode's data directory: one directory per invited friend under
// `users/`, each an ordinary config directory (config.json, state.json,
// claims/) plus user.json, which holds the friend's label, the SHA-256 of
// their invite token and the places their alerts can go: their own browsers'
// page notifications (`devices`), an ntfy topic (`ntfy`) and a Discord webhook
// (`discord`). Each place is `on` when it is one of the usual places every
// watch alerts, and `confirmed` once a test arrived there; a watch may name
// its own places instead (its `alerts`). user.json also keeps the shops the
// friend hid (`hidden`) and a pause of everything (`paused`); a watch keeps
// its own pause, and a food area its name (`label`) and alert times
// (`window`), as host-when.mjs reads them. Hosted watch lists are alert-only:
// they never carry `booking`, and their shops reach the providers without a
// config directory, so no session is ever read.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./auth.mjs";
import { validateConfig } from "./config.mjs";
import { loopbackHost } from "./html.mjs";
import { watchedTargets } from "./jobs.mjs";
import { PROVIDERS, detectProvider } from "./providers.mjs";
import { addDays, localParts } from "./time.mjs";
import { subscription } from "./webpush.mjs";
import { LABEL_MAX, validPause, validWindow } from "./host-when.mjs";

export const MAX_RESTAURANTS = 10;
export const MAX_AREAS = 3;
export const MAX_RADIUS_KM = 25;
// A restaurant is watched at most this many days ahead, and one friend's whole
// list makes at most MAX_CHECKS checks per cycle, counted like a shop's budget
// (targets.mjs): one per date and party size, one per food-offer area.
export const MAX_DAYS_AHEAD = 60;
export const MAX_CHECKS = 400;
// The most browsers one friend gets page notifications on.
export const MAX_DEVICES = 5;

/** The providers whose page link alone names a restaurant: what a friend may paste. */
export const LINK_PROVIDERS = Object.keys(PROVIDERS).filter((name) => PROVIDERS[name].features.link && !PROVIDERS[name].dateless);

// The keys the hosted page writes; anything else in a hosted config refuses it.
const TOP_KEYS = ["shops"];
const SHOP_KEYS = [
  "provider",
  "shop",
  "name",
  "partySize",
  "targets",
  "timezone",
  "radius",
  "filter",
  "alerts",
  "label",
  "window",
  "paused",
];
const FILTER_KEYS = ["maxPrice"];

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LABEL = /^[\p{L}\p{N} ._-]{1,40}$/u;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export const usersDir = (data) => path.join(data, "users");
const userFile = (dir) => path.join(dir, "user.json");
const hashToken = (token) => createHash("sha256").update(token).digest("hex");

/**
 * One version of a watch: a hash of everything it watches, so any change
 * makes another but where and when it alerts, its pause and an area's name.
 */
export const watchKey = (shop) =>
  createHash("sha256")
    .update(JSON.stringify({ ...shop, alerts: undefined, label: undefined, window: undefined, paused: undefined }))
    .digest("base64url")
    .slice(0, 16);

/** A token's anti-forgery value: only its holder can compute it. */
export const csrfFor = (token) => createHash("sha256").update(`csrf\0${token}`).digest("base64url");

/** Whether two strings are equal, in time that does not depend on where they differ. */
export function sameSecret(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Every user directory and its user.json; one that cannot be read carries `error`. */
export function readUsers(data) {
  let names;
  try {
    names = fs.readdirSync(usersDir(data), { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return names
    .filter((entry) => entry.isDirectory())
    .map(({ name: id }) => {
      const dir = path.join(usersDir(data), id);
      try {
        return { id, dir, user: readUser(dir) };
      } catch (err) {
        return { id, dir, error: err.code ?? err.message };
      }
    });
}

/** A user.json, as it is stored now; a file that is not a JSON object throws. */
function readUser(dir) {
  let user;
  try {
    user = JSON.parse(fs.readFileSync(userFile(dir), "utf8"));
  } catch (err) {
    throw err.code ? err : new Error("not valid JSON");
  }
  if (!user || typeof user !== "object" || Array.isArray(user)) throw new Error("not an object");
  return current(user);
}

export function saveUser(dir, user) {
  writeFileAtomic(userFile(dir), JSON.stringify(user, null, 2) + "\n");
}

const holds = (user, token) => sameSecret(String(user?.tokenHash ?? ""), hashToken(token));

/**
 * Change the user `token` signs in as, read afresh: a link rotated since the
 * request began matches nothing, so a stale record is never written back.
 * Returns the saved user, or null.
 */
export function updateUser(dir, token, change) {
  let user;
  try {
    user = readUser(dir);
  } catch {
    return null;
  }
  if (!holds(user, token)) return null;
  const next = change(user);
  saveUser(dir, next);
  return next;
}

/** The user an invite token belongs to, or null. Every user's hash is compared. */
export function findUser(data, token) {
  if (!TOKEN.test(token ?? "")) return null;
  let found = null;
  for (const entry of readUsers(data)) if (!entry.error && holds(entry.user, token)) found = entry;
  return found;
}

/**
 * Invite `name`: a new user, or a fresh token for an existing one, whose old
 * link stops working. Whoever had the old link may know their ntfy topic, or
 * have added a device or a Discord webhook of their own, so every place goes:
 * they set alerts up as a new friend does. The token is returned once and only
 * its hash is kept.
 */
export function inviteUser(data, name) {
  if (!LABEL.test(name)) throw new Error("--name must be 1-40 letters, digits, spaces, dots, dashes or underscores");
  const token = randomBytes(32).toString("base64url");
  const existing = named(data, name);
  if (existing) {
    const { ntfy, devices, lost, discord, ...user } = existing.user;
    saveUser(existing.dir, {
      ...user,
      tokenHash: hashToken(token),
      ...(devices && { devices: [] }),
    });
    return { token, replaced: true, channelChanged: Boolean(ntfy || devices?.length || discord) };
  }
  const dir = path.join(usersDir(data), randomBytes(8).toString("hex"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  saveUser(dir, { name, tokenHash: hashToken(token), created: new Date().toISOString() });
  return { token, replaced: false };
}

/**
 * The user named `name`, or null when there is none. A user.json that can't
 * be read may be theirs, so with one, none found throws, naming its directory.
 */
function named(data, name) {
  const users = readUsers(data);
  const entry = users.find((e) => e.user?.name === name);
  const broken = users.filter((e) => e.error);
  if (entry || !broken.length) return entry ?? null;
  throw new Error(
    `no friend named "${name}" can be read, and ${broken.map((e) => `${userFile(e.dir)} (${e.error})`).join(", ")} can't be: it may be theirs. Fix it, or delete its directory to remove that friend.`,
  );
}

/** Remove `name` and everything it watches; false when there is no such user. */
export function revokeUser(data, name) {
  const entry = named(data, name);
  if (!entry) return false;
  fs.rmSync(entry.dir, { recursive: true, force: true });
  return true;
}

/** The ntfy server base: https, or http on loopback only (a local test server). */
export function ntfyBase(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  const ok =
    url &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.protocol === "https:" || (url.protocol === "http:" && loopbackHost(url.host)));
  if (!ok) throw new Error("--ntfy must be an https URL (http only on loopback)");
  return url.href.replace(/\/+$/, "");
}

/** A new topic on `base`: unguessable, as the topic is all an ntfy subscriber needs. */
export function newNtfyTopic(base) {
  const bytes = randomBytes(15);
  let bits = 0;
  let value = 0;
  let topic = "seatgoblin-";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) topic += BASE32[(value >>> (bits -= 5)) & 31];
  }
  return `${base}/${topic}`;
}

const WEBHOOK_PATH = /^\/api\/webhooks\/\d{1,25}\/[A-Za-z0-9_-]{1,100}$/;

/** A pasted Discord webhook, or a plain-words error. This is the only URL a friend may give. */
export function discordWebhook(value) {
  const url = URL.canParse(String(value).trim()) ? new URL(String(value).trim()) : null;
  if (
    !url ||
    url.protocol !== "https:" ||
    !["discord.com", "discordapp.com"].includes(url.hostname) ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !WEBHOOK_PATH.test(url.pathname)
  ) {
    throw new Error(
      "That isn't a Discord webhook link. In Discord, open the channel's settings, then Integrations, Webhooks, and Copy Webhook URL.",
    );
  }
  return url.href;
}

// A stored ntfy URL is honoured only on the configured server.
function allowedNtfy(value, base) {
  const url = URL.canParse(value) ? new URL(value) : null;
  return Boolean(url) && url.href.startsWith(`${base}/`) && /^[A-Za-z0-9_-]{1,64}$/.test(url.href.slice(base.length + 1));
}

// A target as a test names it: a hash, so a form carries no webhook or topic.
const targetId = (spec) =>
  createHash("sha256")
    .update(`target\0${JSON.stringify(spec)}`)
    .digest("base64url");

/** A place's id as a watch names it: "ntfy", "discord" or a device's id. */
const PLACE_ID = /^(?:ntfy|discord|[0-9a-f]{16})$/;

/**
 * `user` as it is stored now. A file from before places held one way (ntfy
 * or discord a bare URL, the hash of its confirmed test in `confirmed`, and
 * `page` once a device took over): that way is on, confirmed as it was, a
 * way kept only for switching back is off, and every device is on, as each
 * got every alert. It is converted whole on every read and written whole.
 */
function current(user) {
  const { page, confirmed, ntfy, discord, devices, ...rest } = user;
  const old =
    typeof ntfy === "string" ||
    typeof discord === "string" ||
    page !== undefined ||
    typeof confirmed === "string" ||
    (Array.isArray(devices) && devices.some((device) => typeof device.on !== "boolean"));
  if (!old) return user;
  const stored = discord ? { discord } : ntfy ? { ntfy } : null;
  const paged = Array.isArray(devices) && (page === true || devices.some((device) => device.confirmed) || !stored);
  const way = (kind, url) => {
    const active = !paged && Object.hasOwn(stored, kind);
    return { url, on: active, confirmed: active && confirmed === targetId(stored) };
  };
  return {
    ...rest,
    ...(ntfy && { ntfy: way("ntfy", ntfy) }),
    ...(discord && { discord: way("discord", discord) }),
    ...(Array.isArray(devices) && { devices: devices.map((device) => ({ ...device, on: true })) }),
  };
}

/**
 * Every place `user`'s alerts can go that is on the allowlist, devices first:
 * `{ id, kind, label, on, confirmed, failing, spec }`, where `spec` is a
 * target spec (a device's `{ push: [{ id, endpoint, p256dh, auth }] }`, whose
 * post the host builds). A place is `ready` (`on`, or confirmed and so free to
 * switch on) or still being set up. Anything off the allowlist (the push
 * services, the ntfy server `base`, Discord webhooks) is no place at all.
 */
export function places(user, base) {
  const devices = (Array.isArray(user.devices) ? user.devices : []).flatMap((device) => {
    const sub = subscription(device);
    return sub
      ? [
          {
            id: device.id,
            kind: device.kind ?? "other",
            label: device.label,
            added: device.added,
            on: device.on,
            confirmed: Boolean(device.confirmed),
            failing: Boolean(device.failing),
            spec: { push: [{ id: device.id, ...sub }] },
          },
        ]
      : [];
  });
  const way = (kind, label, spec) => ({
    id: kind,
    kind,
    label,
    on: user[kind].on,
    confirmed: user[kind].confirmed,
    failing: Boolean(user[kind].failing),
    spec,
  });
  let discord = null;
  try {
    if (user.discord) discord = way("discord", "Discord", { discord: discordWebhook(user.discord.url) });
  } catch {}
  const ntfy = user.ntfy && allowedNtfy(user.ntfy.url, base) ? way("ntfy", "ntfy", { ntfy: user.ntfy.url }) : null;
  return [...devices, ...(ntfy ? [ntfy] : []), ...(discord ? [discord] : [])];
}

/** Whether alerts may go to `place`: it is on, or a test arrived there. */
export const ready = (place) => place.on || place.confirmed;

/**
 * Where a watch's alerts go, as place ids: its own `chosen` places that are
 * ready, else the usual ones (every place that is on). With every place
 * switched off alerts are off, for every watch.
 */
export function routeOf(chosen, all) {
  if (!all.some((place) => place.on)) return [];
  const own = (chosen ?? []).filter((id) => all.some((place) => place.id === id && ready(place)));
  return own.length ? own : all.filter((place) => place.on).map((place) => place.id);
}

/**
 * Whether `user` finished setting up: a test arrived on a place. With the
 * ntfy `base`, only a place on the allowlist counts; without it, what is
 * stored is read.
 */
export function confirmed(user, base) {
  if (base !== undefined) return places(user, base).some((place) => place.confirmed);
  return [user.ntfy, user.discord, ...(user.devices ?? [])].some((place) => place?.confirmed === true);
}

/** Which target a test of place `id` went to, so a confirmation counts only for that one; null for no such place. */
export function testedTarget(user, id) {
  if (id === "ntfy" || id === "discord") return user[id] ? targetId({ [id]: user[id].url }) : null;
  return user.devices?.some((device) => device.id === id) ? id : null;
}

/**
 * A test of place `id` arrived: it is confirmed and on, if `tested` is still
 * what it holds (a test answered after the place changed confirms nothing).
 * Returns the saved user and whether it counted; null when the token no
 * longer signs in.
 */
export function confirmPlace(dir, token, id, tested) {
  let counted = false;
  const user = updateUser(dir, token, (user) => {
    if (!tested || testedTarget(user, id) !== tested) return user;
    counted = true;
    if (id === "ntfy" || id === "discord") return { ...user, [id]: { ...user[id], on: true, confirmed: true } };
    return { ...user, devices: user.devices.map((device) => (device.id === id ? { ...device, on: true, confirmed: true } : device)) };
  });
  return user && { user, counted };
}

/**
 * Switch place `id` on or off for every watch that has no places of its own.
 * Only a place a test arrived on can be switched on. Returns the saved user and
 * whether it changed; null when the token no longer signs in.
 */
export function switchPlace(dir, token, id, on) {
  let changed = false;
  const user = updateUser(dir, token, (user) => {
    const flip = (place) => {
      if (!place || place.on === on || (on && !place.confirmed)) return place;
      changed = true;
      return { ...place, on };
    };
    if (id === "ntfy" || id === "discord") return user[id] ? { ...user, [id]: flip(user[id]) } : user;
    return { ...user, devices: (user.devices ?? []).map((device) => (device.id === id ? flip(device) : device)) };
  });
  return user && { user, changed };
}

/**
 * Remove place `id` (a device, the ntfy topic or the Discord webhook) and
 * take it out of every watch's own places: a watch left with none goes back
 * to the usual ones. Returns `{ removed, watches }`, the removed place's
 * label and how many watches went back, or null when there was no such place.
 */
export function removePlace(dir, token, id) {
  // The list is read before anything changes, and written without the hosted
  // rules: taking a place out breaks none of them, and a list saved under
  // older ones must not stop a removal halfway.
  const raw = readWatchList(dir);
  let watches = 0;
  const shops = raw.shops.map(({ alerts, ...shop }) => {
    const left = alerts?.filter((place) => place !== id);
    if (alerts?.length && !left.length) watches++;
    return left?.length ? { ...shop, alerts: left } : shop;
  });
  let removed = null;
  const user = updateUser(dir, token, (user) => {
    if (id === "ntfy" || id === "discord") {
      if (!user[id]) return user;
      removed = id === "ntfy" ? "ntfy" : "Discord";
      const { [id]: gone, ...rest } = user;
      return rest;
    }
    const device = user.devices?.find((d) => d.id === id);
    if (!device) return user;
    removed = device.label;
    return { ...user, devices: user.devices.filter((d) => d !== device) };
  });
  if (!user || !removed) return null;
  if (shops.some((shop, i) => JSON.stringify(shop) !== JSON.stringify(raw.shops[i])))
    writeFileAtomic(path.join(dir, "config.json"), JSON.stringify({ ...raw, shops }, null, 2) + "\n");
  return { removed, watches };
}

// The devices the server dropped, kept without their addresses so the page can
// say which stopped and the device itself can come back: at most this many.
const MAX_LOST = MAX_DEVICES;
// `confirmed` there is whether a test ever arrived on it, also before it was dropped and came back.
const lostEntry = ({ id, label, kind, confirmed, confirmedBefore }) => ({
  id,
  label,
  kind,
  confirmed: Boolean(confirmed || confirmedBefore),
});
// A dropped device that comes back, to be tested again.
const restored = (back, sub, key) => ({
  id: back.id,
  label: back.label,
  kind: back.kind,
  on: false,
  ...(back.confirmed && { confirmedBefore: true }),
  ...sub,
  key,
  added: new Date().toISOString(),
});

// The addresses a push service said are gone, as hashes: a browser that still
// holds one must make a fresh one, as alerts sent there are lost. The newest this many.
const MAX_DEAD = 20;
const addressId = (endpoint) => createHash("sha256").update(`address\0${endpoint}`).digest("base64url").slice(0, 22);
const refuseDead = (user, sub) =>
  user.dead?.includes(addressId(sub.endpoint)) && refuse("dead", "that address no longer takes notifications");

/**
 * Save a browser's subscription `sub` for the friend `token` signs in as, as
 * a device of `kind` named `label`, made under VAPID key `key`. The same
 * browser saved before is updated in place, keeping its name, whether its
 * test arrived and whether it is on; a new one is off until its test arrives,
 * and device `was`, which the server had dropped, comes back under its own
 * name, to be tested again. Returns `{ user, device }`, or null when
 * the token no longer signs in. A full list throws a HostedRefusal("devices"),
 * an address a push service said is gone a HostedRefusal("dead").
 */
export function addDevice(dir, token, sub, { label, kind }, key, was) {
  let device;
  const user = updateUser(dir, token, ({ lost = [], ...user }) => {
    refuseDead(user, sub);
    const devices = user.devices ?? [];
    const same = devices.find((d) => d.endpoint === sub.endpoint);
    if (!same && devices.length >= MAX_DEVICES) refuse("devices", `at most ${MAX_DEVICES} devices`);
    const back = !same && lost.find((entry) => entry.id === was);
    const left = lost.filter((entry) => entry !== back);
    const taken = new Set(devices.filter((d) => d !== same).map((d) => d.label));
    let name = label;
    for (let n = 2; taken.has(name); n++) name = `${label} ${n}`;
    const { failing, ...kept } = same ?? {};
    device = same
      ? { ...kept, ...sub, key }
      : back
        ? restored(back, sub, key)
        : { id: randomBytes(8).toString("hex"), label: name, kind, on: false, ...sub, key, added: new Date().toISOString() };
    return {
      ...user,
      devices: same ? devices.map((d) => (d === same ? device : d)) : [...devices, device],
      ...(left.length && { lost: left }),
    };
  });
  return user && { user, device };
}

/**
 * A device's subscription that changed, from its own page: device `id` takes
 * `sub` under key `key`, keeping whether its test arrived, as the browser
 * moved its own address. One the server had dropped comes back with its name,
 * to be tested again: its new address has not shown it works. Null when the
 * friend has no such device; a full list throws a HostedRefusal("devices"),
 * an address a push service said is gone a HostedRefusal("dead").
 */
export function renewDevice(dir, token, id, sub, key) {
  let device = null;
  const user = updateUser(dir, token, ({ lost = [], ...user }) => {
    const devices = user.devices ?? [];
    const on = devices.find((d) => d.id === id);
    const back = !on && lost.find((entry) => entry.id === id);
    if (!on && !back) return { ...user, ...(lost.length && { lost }) };
    refuseDead(user, sub);
    const left = lost.filter((entry) => entry !== back);
    const others = devices.filter((d) => d !== on && d.endpoint !== sub.endpoint);
    if (back && others.length >= MAX_DEVICES) refuse("devices", `at most ${MAX_DEVICES} devices`);
    device = on ? { ...on, ...sub, key } : restored(back, sub, key);
    delete device.failing;
    return { ...user, devices: [...others, device], ...(left.length && { lost: left }) };
  });
  return user && device ? { user, device } : null;
}

/** Stop reporting the dropped devices on the friend's pages; each can still renew itself. */
export function dismissLost(dir, token) {
  return updateUser(dir, token, (user) =>
    user.lost ? { ...user, lost: user.lost.map((entry) => ({ ...entry, dismissed: true })) } : user,
  );
}

/**
 * Drop the devices `match` picks from the friend in `dir`, as the server does
 * on its own: no token, as no request asked. `why` is "gone" when a push
 * service said so, "key" when it was saved under another key pair, or "moved"
 * when another friend turned this browser on. Unless moved, each is kept in
 * `lost`, so the page says it stopped and the device can come back; a gone
 * one's address is never taken again. Returns the dropped devices, or null.
 */
export function dropDevice(dir, match, why) {
  let user;
  try {
    user = readUser(dir);
  } catch {
    return null;
  }
  const devices = user.devices ?? [];
  const dropped = devices.filter(match);
  if (!dropped.length) return null;
  const ids = new Set(dropped.map((device) => device.id));
  const lost =
    why === "moved" ? user.lost : [...(user.lost ?? []).filter((entry) => !ids.has(entry.id)), ...dropped.map(lostEntry)].slice(-MAX_LOST);
  const dead = why === "gone" ? [...(user.dead ?? []), ...dropped.map((device) => addressId(device.endpoint))].slice(-MAX_DEAD) : user.dead;
  saveUser(dir, {
    ...user,
    devices: devices.filter((device) => !match(device)),
    ...(lost?.length && { lost }),
    ...(dead?.length && { dead }),
  });
  return dropped;
}

/**
 * Mark the friend's place in `dir` (their "ntfy" topic, "discord" webhook,
 * or the device at that endpoint) as refusing alerts since now, or clear the
 * mark (`failing` false); written only when it changes.
 */
export function markFailing(dir, which, failing) {
  let user;
  try {
    user = readUser(dir);
  } catch {
    return;
  }
  const way = which === "ntfy" || which === "discord";
  const place = way ? user[which] : user.devices?.find((d) => d.endpoint === which);
  if (!place || Boolean(place.failing) === failing) return;
  const { failing: was, ...rest } = place;
  const next = failing ? { ...rest, failing: new Date().toISOString() } : rest;
  saveUser(dir, way ? { ...user, [which]: next } : { ...user, devices: user.devices.map((d) => (d === place ? next : d)) });
}

/** Whether `label` is a watch's name as a friend may give it: one line of display text. */
export const validLabel = (label) =>
  typeof label === "string" && label.length > 0 && label.length <= LABEL_MAX && label === label.trim() && !/\p{C}|\s{2}/u.test(label);

// The most shops one friend hides.
export const MAX_HIDDEN = 100;
const VENDOR = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Hide shop `id` (a provider's own shop id, named `name`) from the friend's
 * Food and alerts; a full list throws a HostedRefusal("hidden"). Returns the
 * saved user, or null when the token no longer signs in.
 */
export function hideShop(dir, token, id, name) {
  if (!VENDOR.test(id)) refuse("shape", "a shop is named by its id");
  const shown =
    String(name ?? "")
      .replace(/[\p{C}\s]+/gu, " ")
      .trim()
      .slice(0, 120) || id;
  return updateUser(dir, token, (user) => {
    const hidden = Array.isArray(user.hidden) ? user.hidden : [];
    if (hidden.some((shop) => shop.id === id)) return user;
    if (hidden.length >= MAX_HIDDEN) refuse("hidden", `at most ${MAX_HIDDEN} hidden shops`);
    return { ...user, hidden: [...hidden, { id, name: shown }] };
  });
}

/** Show shop `id` again; the saved user, or null when the token no longer signs in. */
export function showShop(dir, token, id) {
  return updateUser(dir, token, ({ hidden = [], ...user }) => {
    const left = hidden.filter((shop) => shop.id !== id);
    return left.length ? { ...user, hidden: left } : user;
  });
}

/** Pause everything the friend watches until `paused` (true until resumed), or resume (null). */
export function pauseAll(dir, token, paused) {
  return updateUser(dir, token, ({ paused: was, ...user }) => (paused === null ? user : { ...user, paused }));
}

/** A hosted limit or rule a watch list breaks; `code` names which, for the page's plain words. */
export class HostedRefusal extends Error {
  constructor(code, message) {
    super(`hosted: ${message}`);
    this.code = code;
  }
}

function refuse(code, message) {
  throw new HostedRefusal(code, message);
}

/** Validate a hosted watch list: only what the page writes, then the config rules, then the hosted limits. */
export function validateHosted(raw, dir, now = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("shape", "the watch list must be an object");
  const shops = Array.isArray(raw.shops) ? raw.shops : [];
  // Booking is refused by name before anything else: a hosted watch list never books.
  if ("booking" in raw || shops.some((shop) => shop && typeof shop === "object" && "booking" in shop))
    refuse("booking", "booking is not available in hosted mode");
  for (const key of Object.keys(raw)) if (!TOP_KEYS.includes(key)) refuse("shape", `unknown key "${key}"`);
  for (const shop of shops) {
    if (!shop || typeof shop !== "object" || Array.isArray(shop)) refuse("shape", "each entry must be an object");
    for (const key of Object.keys(shop)) if (!SHOP_KEYS.includes(key)) refuse("shape", `unknown key "${key}"`);
    const api = PROVIDERS[shop.provider ?? detectProvider(String(shop.shop))];
    if (api && !api.dateless && !api.features.link) refuse("site", `${api.label} is not available in hosted mode`);
    if (
      shop.alerts !== undefined &&
      (!Array.isArray(shop.alerts) ||
        !shop.alerts.length ||
        shop.alerts.length > MAX_DEVICES + 2 ||
        shop.alerts.some((id) => !PLACE_ID.test(id)) ||
        new Set(shop.alerts).size < shop.alerts.length)
    )
      refuse("shape", "alerts must name places");
    if (shop.filter !== undefined) {
      if (!shop.filter || typeof shop.filter !== "object") refuse("shape", "filter must be an object");
      for (const key of Object.keys(shop.filter)) if (!FILTER_KEYS.includes(key)) refuse("shape", `unknown filter "${key}"`);
    }
    // A name and alert times are an area's; a pause is any watch's.
    if ((shop.label !== undefined || shop.window !== undefined) && !api?.dateless)
      refuse("shape", "only a food area has a name and alert times");
    if (shop.label !== undefined && !validLabel(shop.label)) refuse("shape", "a name is one line of at most 40 characters");
    if (shop.window !== undefined && !validWindow(shop.window)) refuse("shape", "alert times must be days and a start before an end");
    if (shop.paused !== undefined && !validPause(shop.paused)) refuse("shape", "a pause is true or when it ends");
  }
  const cfg = validateConfig(raw, dir);
  const areas = cfg.shops.filter((shop) => PROVIDERS[shop.provider].dateless);
  if (cfg.shops.length - areas.length > MAX_RESTAURANTS) refuse("restaurants", `at most ${MAX_RESTAURANTS} restaurants`);
  if (areas.length > MAX_AREAS) refuse("areas", `at most ${MAX_AREAS} food-offer areas`);
  if (areas.some((area) => area.radius > MAX_RADIUS_KM)) refuse("radius", `a food-offer radius is at most ${MAX_RADIUS_KM} km`);
  let checks = 0;
  for (const shop of cfg.shops) {
    if (PROVIDERS[shop.provider].dateless) {
      checks += 1;
      continue;
    }
    const dates = watchedTargets(shop, now);
    const last = addDays(localParts(now, shop.timezone).date, MAX_DAYS_AHEAD - 1);
    if (dates.at(-1)?.date > last) refuse("days", `a restaurant is watched at most ${MAX_DAYS_AHEAD} days ahead`);
    checks += dates.length * shop.partySizes.length;
  }
  if (checks > MAX_CHECKS) refuse("checks", `the watch list makes ${checks} checks per cycle; at most ${MAX_CHECKS}`);
  return cfg;
}

/**
 * A user's hosted config (`text`, else the file's) as the runner watches it:
 * validated again, and its shops without the config directory, so a Tabelog
 * read is anonymous.
 */
export function loadHosted(file, text = fs.readFileSync(file, "utf8")) {
  const cfg = validateHosted(JSON.parse(text), path.dirname(file));
  return { ...cfg, shops: cfg.shops.map(({ dir, ...shop }) => shop) };
}

/** A user's raw watch list; none yet is an empty one. */
export function readWatchList(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return { shops: [] };
    throw err;
  }
}

/** Save a user's watch list once it validates; an empty one removes the file. */
export function saveWatchList(dir, raw) {
  const file = path.join(dir, "config.json");
  if (!raw.shops.length) return fs.rmSync(file, { force: true });
  validateHosted(raw, dir);
  writeFileAtomic(file, JSON.stringify(raw, null, 2) + "\n");
}
