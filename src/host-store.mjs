// Hosted mode's data directory: one directory per invited friend under
// `users/`, each an ordinary config directory (config.json, state.json,
// claims/) plus user.json, which holds the friend's label, the SHA-256 of
// their invite token and where their alerts go. Hosted watch lists are
// alert-only: they never carry `booking`, and their shops reach the providers
// without a config directory, so no session is ever read.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./auth.mjs";
import { validateConfig } from "./config.mjs";
import { loopbackHost } from "./html.mjs";
import { watchedTargets } from "./jobs.mjs";
import { PROVIDERS, detectProvider } from "./providers.mjs";
import { addDays, localParts } from "./time.mjs";

export const MAX_RESTAURANTS = 10;
export const MAX_AREAS = 3;
export const MAX_RADIUS_KM = 25;
// A restaurant is watched at most this many days ahead, and one friend's whole
// list makes at most MAX_CHECKS checks per cycle, counted like a shop's budget
// (targets.mjs): one per date and party size, one per food-offer area.
export const MAX_DAYS_AHEAD = 60;
export const MAX_CHECKS = 400;

/** The providers whose page link alone names a restaurant: what a friend may paste. */
export const LINK_PROVIDERS = Object.keys(PROVIDERS).filter((name) => PROVIDERS[name].features.link && !PROVIDERS[name].dateless);

// The keys the hosted page writes; anything else in a hosted config refuses it.
const TOP_KEYS = ["shops"];
const SHOP_KEYS = ["provider", "shop", "name", "partySize", "targets", "timezone", "radius", "filter"];
const FILTER_KEYS = ["maxPrice"];

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LABEL = /^[\p{L}\p{N} ._-]{1,40}$/u;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export const usersDir = (data) => path.join(data, "users");
const userFile = (dir) => path.join(dir, "user.json");
const hashToken = (token) => createHash("sha256").update(token).digest("hex");

/** One version of a watch: a hash of everything its entry holds, so any change makes another. */
export const watchKey = (shop) => createHash("sha256").update(JSON.stringify(shop)).digest("base64url").slice(0, 16);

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
  return names.filter((entry) => entry.isDirectory()).map(({ name: id }) => {
    const dir = path.join(usersDir(data), id);
    let user;
    try {
      user = JSON.parse(fs.readFileSync(userFile(dir), "utf8"));
    } catch (err) {
      return { id, dir, error: err.code ?? "not valid JSON" };
    }
    return user && typeof user === "object" && !Array.isArray(user) ? { id, dir, user } : { id, dir, error: "not an object" };
  });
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
    user = JSON.parse(fs.readFileSync(userFile(dir), "utf8"));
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
 * link stops working. Their ntfy topic is replaced too: whoever had the old
 * link may know it. The token is returned once and only its hash is kept.
 */
export function inviteUser(data, name) {
  if (!LABEL.test(name)) throw new Error("--name must be 1-40 letters, digits, spaces, dots, dashes or underscores");
  const token = randomBytes(32).toString("base64url");
  const existing = readUsers(data).find((entry) => entry.user?.name === name);
  if (existing) {
    const { ntfy } = existing.user;
    saveUser(existing.dir, {
      ...existing.user,
      tokenHash: hashToken(token),
      ...(ntfy && { ntfy: newNtfyTopic(ntfy.slice(0, ntfy.lastIndexOf("/"))) }),
    });
    return { token, replaced: true, channelChanged: Boolean(ntfy) };
  }
  const dir = path.join(usersDir(data), randomBytes(8).toString("hex"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  saveUser(dir, { name, tokenHash: hashToken(token), created: new Date().toISOString() });
  return { token, replaced: false };
}

/** Remove `name` and everything it watches; false when there is no such user. */
export function revokeUser(data, name) {
  const entry = readUsers(data).find((e) => e.user?.name === name);
  if (!entry) return false;
  fs.rmSync(entry.dir, { recursive: true, force: true });
  return true;
}

/** The ntfy server base: https, or http on loopback only (a local test server). */
export function ntfyBase(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  const ok = url && !url.username && !url.password && !url.search && !url.hash &&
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
  if (!url || url.protocol !== "https:" || !["discord.com", "discordapp.com"].includes(url.hostname) || url.port ||
    url.username || url.password || url.search || url.hash || !WEBHOOK_PATH.test(url.pathname)) {
    throw new Error("That isn't a Discord webhook link. In Discord, open the channel's settings, then Integrations, Webhooks, and Copy Webhook URL.");
  }
  return url.href;
}

// A stored ntfy URL is honoured only on the configured server.
function allowedNtfy(value, base) {
  const url = URL.canParse(value) ? new URL(value) : null;
  return Boolean(url) && url.href.startsWith(`${base}/`) && /^[A-Za-z0-9_-]{1,64}$/.test(url.href.slice(base.length + 1));
}

/**
 * Where a user's alerts go, as `buildTargets` takes it: their Discord webhook
 * when they set one, else their ntfy topic. Anything off the allowlist (the
 * ntfy server `base`, Discord webhooks) is no target at all.
 */
export function targetSpec(user, base) {
  if (user.discord) {
    try {
      return { discord: discordWebhook(user.discord) };
    } catch {
      return null;
    }
  }
  return user.ntfy && allowedNtfy(user.ntfy, base) ? { ntfy: user.ntfy } : null;
}

// A target as a confirmation names it: a hash, so user.json holds no second copy of a webhook or topic.
const targetId = (spec) => createHash("sha256").update(`target\0${JSON.stringify(spec)}`).digest("base64url");

const storedTarget = (user) => (user.discord ? { discord: user.discord } : user.ntfy ? { ntfy: user.ntfy } : null);

/**
 * Whether `user` confirmed that a test reached where their alerts go now; a
 * new topic or webhook is unconfirmed. With the ntfy `base`, a target off the
 * allowlist is never confirmed; without it, only what is stored is read.
 */
export function confirmedTarget(user, base) {
  const stored = storedTarget(user);
  return Boolean(stored) && (base === undefined || targetSpec(user, base) !== null) && user.confirmed === targetId(stored);
}

/** Which target a test went to, so a confirmation counts only for that one; null without one. */
export const testedTarget = (user) => {
  const stored = storedTarget(user);
  return stored && targetId(stored);
};

/**
 * `user` with target `tested` confirmed, if it is still where their alerts go
 * and on the allowlist; unchanged otherwise.
 */
export function confirmTarget(user, base, tested) {
  return targetSpec(user, base) && tested && testedTarget(user) === tested ? { ...user, confirmed: tested } : user;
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
  if ("booking" in raw || shops.some((shop) => shop && typeof shop === "object" && "booking" in shop)) refuse("booking", "booking is not available in hosted mode");
  for (const key of Object.keys(raw)) if (!TOP_KEYS.includes(key)) refuse("shape", `unknown key "${key}"`);
  for (const shop of shops) {
    if (!shop || typeof shop !== "object" || Array.isArray(shop)) refuse("shape", "each entry must be an object");
    for (const key of Object.keys(shop)) if (!SHOP_KEYS.includes(key)) refuse("shape", `unknown key "${key}"`);
    const api = PROVIDERS[shop.provider ?? detectProvider(String(shop.shop))];
    if (api && !api.dateless && !api.features.link) refuse("site", `${api.label} is not available in hosted mode`);
    if (shop.filter !== undefined) {
      if (!shop.filter || typeof shop.filter !== "object") refuse("shape", "filter must be an object");
      for (const key of Object.keys(shop.filter)) if (!FILTER_KEYS.includes(key)) refuse("shape", `unknown filter "${key}"`);
    }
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
 * A user's hosted config as the runner watches it: validated again, and its
 * shops without the config directory, so a Tabelog read is anonymous.
 */
export function loadHosted(file) {
  const cfg = validateHosted(JSON.parse(fs.readFileSync(file, "utf8")), path.dirname(file));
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
