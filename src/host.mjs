#!/usr/bin/env -S bun --no-env-file
// Hosted mode: one process serves each invited friend a private page for their
// own alert-only watch list, and watches every list together. docs/hosting.md
// owns what friends can and cannot do.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { cliArgs } from "./cli.mjs";
import { HOST } from "./commands.mjs";
import { createLogger } from "./log.mjs";
import { buildTargets, COLORS, createNotifier, embed } from "./notify.mjs";
import { PROVIDERS, detectProvider } from "./providers.mjs";
import { loopbackHost } from "./html.mjs";
import { lookOf } from "./host-guide.mjs";
import { MAX_PARTY, WEEKDAYS } from "./targets.mjs";
import { validClock, validTimezone } from "./time.mjs";
import { createHostRunner, pushSpec } from "./host-runner.mjs";
import { loadPushKeys, subscription } from "./webpush.mjs";
import { LookupRefusal, MIN_QUERY, MIN_RADIUS_KM, approximate, createPlaceLookup, validCoordinates } from "./host-places.mjs";
import {
  AHEAD, ASSETS, PHOTOS, PRICES, SERVICE_WORKER, TILES, RADII, TIMES, manifest, renderAlerts, renderAppStart, renderChoose, renderContinue, renderDeadInvite,
  renderDeadIcon, renderFood, renderGone, renderMissingWatch, renderPlaces, renderSignedOut, renderSwitch, renderTable, renderTableLink, renderTabs, summary,
} from "./host-page.mjs";
import {
  HostedRefusal, LINK_PROVIDERS, MAX_AREAS, MAX_DAYS_AHEAD, MAX_DEVICES, MAX_RADIUS_KM, MAX_RESTAURANTS, addDevice, confirmDevice, confirmTarget, confirmedTarget,
  csrfFor, discordWebhook, dismissLost, dropDevice, findUser, inviteUser, markFailing, newNtfyTopic, ntfyBase, readUsers, readWatchList, renewDevice, revokeUser,
  sameSecret, saveWatchList, targetSpec, testedTarget, updateDevice, updateUser, usersDir, usesPage, validateHosted, watchKey,
} from "./host-store.mjs";

const USAGE = `
usage: ${HOST} <command> --dir <data> [options]

Serves each invited friend a private page where they manage their own
alert-only watch list, and watches every list in one process. Nothing hosted
books, signs in or holds a card.

  serve   --dir <data> --url <public URL> [--port 8788] [--bind 127.0.0.1]
          [--ntfy https://ntfy.sh]
  invite  --dir <data> --name <label> --url <public URL>
          print a friend's invite link (once); a known name gets a new link
          and alert channel, and its old ones stop working
  list    --dir <data>   the friends, where their alerts go, what they watch
  revoke  --dir <data> --name <label>   delete a friend and their watch list

  --dir <dir>     the data directory: users/<id>/ per friend, and host.log
  --url <url>     the address friends open, as your proxy serves it
  --port <n>      port to listen on, 0-65535 (0 chooses a free one)
  --bind <addr>   address to listen on (default loopback; put TLS in front)
  --ntfy <url>    the ntfy server friends' alert channels are created on
  -h, --help      show this help`;

const COMMANDS = ["serve", "invite", "list", "revoke"];
const [command, ...rest] = process.argv.slice(2);
if (["-h", "--help", "help"].includes(command)) {
  console.log(USAGE.trim());
  process.exit(0);
}
process.argv = [process.argv[0], process.argv[1], ...rest];
const args = cliArgs({
  dir: { type: "string" },
  url: { type: "string" },
  name: { type: "string" },
  port: { type: "string", default: "8788" },
  bind: { type: "string", default: "127.0.0.1" },
  ntfy: { type: "string", default: "https://ntfy.sh" },
}, USAGE);

function exit(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

if (!COMMANDS.includes(command)) exit(`unknown command "${command ?? ""}" (${COMMANDS.join(", ")})\nRun with --help for usage.`);
if (!args.dir) exit("--dir is required");
const data = path.resolve(args.dir);

/** The public address: http(s), an origin only, since the page's routes start at /. */
function publicUrl(value) {
  const url = URL.canParse(value ?? "") ? new URL(value) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    exit("--url must be the http(s) address friends open, with no path, e.g. https://alerts.example.com");
  }
  return url;
}

if (command === "invite") {
  const url = publicUrl(args.url);
  if (!args.name) exit("--name is required");
  let invited;
  try {
    invited = inviteUser(data, args.name);
  } catch (err) {
    exit(err.message);
  }
  if (invited.replaced) {
    console.error(`The previous link for ${args.name} no longer works.${invited.channelChanged ? " Their notifications were reset too: they need to set them up again from their page." : ""}`);
  }
  console.log(`${url.origin}/i/${invited.token}`);
  process.exit(0);
}

if (command === "revoke") {
  if (!args.name) exit("--name is required");
  if (!revokeUser(data, args.name)) exit(`no friend named "${args.name}"`);
  console.log(`Revoked ${args.name}: their link no longer works and their watch list is deleted.`);
  process.exit(0);
}

if (command === "list") {
  for (const { id, dir, user, error } of readUsers(data)) {
    if (error) {
      console.log(`${id}\tunreadable user.json (${error})`);
      continue;
    }
    let shops = [];
    try {
      shops = readWatchList(dir).shops ?? [];
    } catch {
      shops = null;
    }
    const areas = shops?.filter((shop) => shop.provider === "nesnezeno").length;
    const devices = user.devices?.length;
    const alerts = usesPage(user) ? (devices ? `page (${devices} device${devices === 1 ? "" : "s"})` : "page, no device on") : user.discord ? "discord" : user.ntfy ? "ntfy" : "not set up";
    const unconfirmed = (devices || (!usesPage(user) && (user.discord || user.ntfy))) && !confirmedTarget(user) ? " (test not confirmed)" : "";
    const watching = shops ? `${shops.length - areas} restaurants, ${areas} areas` : "unreadable config.json";
    console.log(`${user.name}\talerts: ${alerts}${unconfirmed}\t${watching}\tinvited ${user.created}`);
  }
  process.exit(0);
}

// serve
const url = publicUrl(args.url);
const port = Number(args.port);
if (!/^(?:0|[1-9]\d*)$/.test(args.port) || port > 65535) exit("--port must be an integer from 0 to 65535");
let ntfy;
try {
  ntfy = ntfyBase(args.ntfy);
} catch (err) {
  exit(err.message);
}
fs.mkdirSync(usersDir(data), { recursive: true, mode: 0o700 });
const logFile = path.join(data, "host.log");
fs.closeSync(fs.openSync(logFile, "a", 0o600));
fs.chmodSync(logFile, 0o600);
const log = createLogger(logFile, { always: ["serve", "stop", "check", "check-failed"] });
// Page notifications sign with this server's own key, and name this server's address as who sends them.
let pushKeys;
try {
  pushKeys = loadPushKeys(data);
} catch (err) {
  exit(err.message);
}
const push = { keys: pushKeys, subject: url.origin };
const runner = createHostRunner({ data, ntfy, push, log });

const places = createPlaceLookup({ log });

const secure = url.protocol === "https:";
// Browsers allow page notifications only on a secure address: https, or this machine.
const pushable = secure || loopbackHost(url.host);
// The __Host- prefix pins an https cookie to this host and path, so no sibling subdomain can set it.
const COOKIE = secure ? "__Host-seatgoblin" : "seatgoblin";
// A friend's test alerts, by user id: one per TEST_COOLDOWN_MS keeps a stuck
// button from flooding their channel or getting this server rate-limited.
const TEST_COOLDOWN_MS = 15_000;
const lastTest = new Map();
const TIMEZONES = Intl.supportedValuesOf("timeZone");
const SITES = LINK_PROVIDERS.map((name) => PROVIDERS[name].label);

const NOTICES = {
  ntfy: "Your topic is ready.",
  discord: "Webhook saved.",
  test: "Test sent.",
  "device-removed": "Removed.",
  "moved-ntfy": "Done. Your alerts come here now, not to the ntfy app.",
  "moved-discord": "Done. Your alerts come here now, not to Discord.",
  // Once this version has been checked, when it was is on the page already.
  added: (watch) => (watch.sight ? "Saved." : `Saved. The first check is ${firstCheck()}. ${watch.kind === "food"
    ? "What's on sale nearby will show here, and you'll get an alert for each offer that goes on sale from then on."
    : "Free tables will show here, and you'll get an alert for each one it finds."}`),
  saved: (watch) => (watch.sight ? "Changes saved." : `Changes saved. The next check is ${firstCheck()}.`),
  removed: "Stopped watching.",
};

const PLAIN = {
  booking: "This page only sends alerts; it can't book anything.",
  shape: "That couldn't be saved. Reload the page and try again.",
  site: "This page can't watch that site.",
  restaurants: `You can watch at most ${MAX_RESTAURANTS} restaurants. Stop one first.`,
  areas: `You can watch at most ${MAX_AREAS} areas. Stop one first.`,
  radius: `Distance can be at most ${MAX_RADIUS_KM} km.`,
  days: `A restaurant can be watched at most ${MAX_DAYS_AHEAD} days ahead.`,
  checks: "That's more than one list can check every few minutes. Try fewer days ahead, or stop watching a restaurant first.",
};

const LOOKUP = {
  short: `Type at least ${MIN_QUERY} letters of an address or area.`,
  long: "That's too long for an address. Try fewer words.",
  invalid: "Those aren't coordinates.",
  limited: "Too many address searches just now. Wait a minute, or enter coordinates instead.",
  down: "Address search isn't working right now. Enter coordinates instead, or try again later.",
};
const LOOKUP_STATUS = { short: 400, long: 400, invalid: 400, limited: 429, down: 503 };

/** A refusal in plain words: a hosted rule by its code, a config rule by its own message. */
function plainError(err) {
  if (err instanceof HostedRefusal) return PLAIN[err.code];
  const message = err.message.replace(/^config: (?:shops\[\d+\][.:]?\s*)?/, "");
  return `That couldn't be saved: ${message}.`;
}

/**
 * A response; a screen with a `map` may show OpenStreetMap's tiles, one with
 * `photos` Nesnězeno's offer photos, and only those come from another site;
 * one with `icons` names this host's app icon.
 */
function respond(status, body, { nonce, map, photos, icons, type = "text/html; charset=utf-8", referrer = "same-origin", headers = {} } = {}) {
  const sources = `${nonce ? `style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; ` : ""}${map ? `img-src ${TILES}; ` : photos ? `img-src ${PHOTOS}; ` : icons ? "img-src 'self'; " : ""}`;
  return new Response(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; ${sources}connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
      // Not no-referrer on the page: under it a browser sends every form post
      // with Origin "null", and the Origin check below needs the real one.
      // same-origin still sends nothing to another site.
      "Referrer-Policy": referrer,
      "X-Content-Type-Options": "nosniff",
      "Content-Type": type,
      ...headers,
    },
  });
}

/** A rendered screen, with a fresh nonce for its style and script; `map` or `photos` when it shows them. */
function screen(status, render, model = {}, { map = false, photos = false } = {}) {
  const nonce = randomBytes(16).toString("base64");
  return respond(status, render({ ...model, nonce }), { nonce, map, photos });
}

const json = (status, body) => respond(status, JSON.stringify(body), { type: "application/json; charset=utf-8" });
const notFound = () => respond(404, "Not found\n", { type: "text/plain; charset=utf-8" });
const forbidden = () => respond(403, "Forbidden\n", { type: "text/plain; charset=utf-8" });
const done = (where, key) => respond(303, "", { headers: { Location: `${where}${where.includes("?") ? "&" : "?"}done=${key}` } });
const cookie = (token) => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000${secure ? "; Secure" : ""}`;

/** For a browser whose sign-in no longer works: the link was replaced or revoked. */
const gone = () => screen(404, ({ nonce }) => renderGone(nonce));
const missing = () => screen(404, ({ nonce }) => renderMissingWatch(nonce));

/** The Host header names this server: the public host, or loopback for a local proxy. */
const knownHost = (header) => header?.toLowerCase() === url.host || loopbackHost(header);

function sessionToken(request) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === COOKIE) return value.join("=");
  }
  return null;
}

/**
 * What the pages show of where alerts go: the friend's devices by name (even
 * while alerts still go to the way they had, until a test arrives on one),
 * their own topic in full, a webhook masked; `lost` the confirmed devices that
 * stopped taking notifications, until they come back or the friend dismisses them.
 */
function alertsView(user) {
  const spec = targetSpec(user, ntfy);
  const own = user.ntfy && targetSpec({ ntfy: user.ntfy }, ntfy);
  const topicUrl = own && new URL(own.ntfy);
  const devices = Array.isArray(user.devices) ? user.devices.filter((device) => subscription(device)) : [];
  return {
    kind: spec ? Object.keys(spec)[0] : null,
    confirmed: confirmedTarget(user, ntfy),
    page: usesPage(user),
    devices: devices.map(({ id, label, kind, confirmed, failing }) => ({ id, label, kind, confirmed: Boolean(confirmed), failing: Boolean(failing) })),
    lost: (Array.isArray(user.lost) ? user.lost : []).filter((entry) => entry.confirmed && !entry.dismissed).map(({ id, label }) => ({ id, label })),
    masked: spec?.discord && `…${spec.discord.slice(-4)}`,
    ntfy: own && {
      topic: topicUrl.pathname.split("/").at(-1),
      // What a friend types in ntfy as another server: none for ntfy.sh, its default.
      server: topicUrl.host === "ntfy.sh" ? null : topicUrl.origin,
      app: `ntfy://${topicUrl.host}${topicUrl.pathname}${topicUrl.protocol === "http:" ? "?secure=false" : ""}`,
    },
  };
}

/** Whether the friend confirmed a test reached where their alerts go now. */
const confirmed = (user) => confirmedTarget(user, ntfy);

const PHONES = ["iphone", "android", "other"];
/** The device a friend picked by hand, from a link or carried in a form, kept through the setup. */
const askedPhone = (params) => (PHONES.includes(params?.get("phone")) ? params.get("phone") : null);
/** The alerts screen's address, with the device picked by hand. */
const alertsPath = (via, params) => `/alerts?via=${via}${askedPhone(params) ? `&phone=${askedPhone(params)}` : ""}`;

// The browsers inside other apps (Facebook, Messenger, Instagram, LINE, WeChat, Snapchat, TikTok, LinkedIn, Google, an Android web view).
const IN_APP = /FBAN|FBAV|FB_IAB|Instagram|Messenger|\bLine\/|MicroMessenger|Snapchat|TikTok|musical_ly|LinkedInApp|\bGSA\/|; wv\)/;

// iPadOS names itself a Mac; the page's script sets the seatgoblin-ipad cookie on one, whose touch screen gives it away.
const ipad = (request) => /Macintosh/.test(request.headers.get("user-agent") ?? "") && /(?:^|;\s*)seatgoblin-ipad=1(?:;|$)/.test(request.headers.get("cookie") ?? "");

/**
 * Which device's steps the alerts screen shows: the one asked for, else what
 * the User-Agent says, which is read here and never logged. `detected` is
 * the device this is; `guessed` lets the page's script mark an iPad that
 * names itself a Mac, with a cookie, and show this screen again.
 */
function phoneOf(request, form) {
  const params = new URL(request.url).searchParams;
  const agent = request.headers.get("user-agent") ?? "";
  const detected = ipad(request) || /iPhone|iPod|iPad/.test(agent) ? "iphone" : /Android/.test(agent) ? "android" : "other";
  const inApp = IN_APP.test(agent);
  const asked = askedPhone(form) ?? askedPhone(params);
  const look = lookOf(agent, ipad(request));
  if (asked) return { phone: asked, asked: true, guessed: false, detected, inApp, look };
  return { phone: detected, asked: false, guessed: detected === "other", detected, inApp, look };
}

/** A device as its friend's list names it, from the User-Agent (never kept or logged) and the page's iPad cookie. */
function deviceOf(request) {
  const agent = request.headers.get("user-agent") ?? "";
  if (/iPhone|iPod/.test(agent)) return { kind: "iphone", label: "iPhone" };
  if (/iPad/.test(agent) || ipad(request)) return { kind: "iphone", label: "iPad" };
  if (/Android/.test(agent)) return { kind: "android", label: "Android phone" };
  const browser = /Edg\//.test(agent) ? "Edge" : /OPR\//.test(agent) ? "Opera" : /Firefox\//.test(agent) ? "Firefox" : /Chrome\//.test(agent) ? "Chrome" : /Safari\//.test(agent) ? "Safari" : "Browser";
  const system = /Macintosh|Mac OS X/.test(agent) ? "Mac" : /Windows/.test(agent) ? "Windows" : /CrOS/.test(agent) ? "Chromebook" : /Linux/.test(agent) ? "Linux" : "computer";
  return { kind: "other", label: `${browser} on ${system}` };
}

const isFood = (shop) => Boolean(PROVIDERS[shop.provider ?? detectProvider(String(shop.shop))]?.dateless);
// An entry's id is its index and a hash of all it holds, so one changed or
// stopped meanwhile, in another tab too, matches nothing.
const idOf = (shop, i) => `${i}.${watchKey(shop)}`;
const indexOf = (raw, id) => raw.shops.findIndex((shop, i) => idOf(shop, i) === id);

/** The friend's watches as the pages show them, each with what the runner last saw of that exact version. */
function watchesView(entry, raw) {
  return raw.shops.map((shop, i) => {
    const kind = isFood(shop) ? "food" : "table";
    const site = PROVIDERS[shop.provider ?? detectProvider(String(shop.shop))]?.label ?? "The site";
    return { id: idOf(shop, i), kind, name: shop.name || shop.shop, text: summary(kind, fieldsOf(shop)), site, sight: runner.sight(entry.id, shop) };
  });
}

const counts = (raw) => {
  const areas = raw.shops.filter(isFood).length;
  return { areas, restaurants: raw.shops.length - areas };
};

/** What the runner did with this friend's list as it is on disk now. */
function checkStatus(entry) {
  let text = null;
  try {
    text = fs.readFileSync(path.join(entry.dir, "config.json"), "utf8");
  } catch {}
  return { ...runner.lastCheck(entry.id, text), now: Date.now() };
}

// One choice's stored value as its pills set it: a preset, or "custom" with the value.
function preset(fields, name, value, presets) {
  if (presets.includes(value)) return fields.set(name, value);
  fields.set(name, "custom");
  fields.set(`${name}-custom`, value);
}

/** The form fields that show a stored entry. */
function fieldsOf(shop) {
  const fields = new URLSearchParams();
  if (isFood(shop)) {
    const [lat, lon] = shop.shop.split(",");
    // The place's words are its name: unchanged, they keep its coordinates.
    for (const [name, value] of [["place", shop.name ?? ""], ["picked", shop.name ?? ""], ["lat", lat], ["lon", lon], ["picked-at", shop.shop]]) fields.set(name, value);
    preset(fields, "radius", String(shop.radius), RADII.map(String));
    if (shop.filter?.maxPrice) preset(fields, "price", String(shop.filter.maxPrice), PRICES.map(String));
    else fields.set("price", "any");
    return fields;
  }
  const target = shop.targets?.[0] ?? {};
  fields.set("name", shop.name ?? "");
  fields.set("party", String(shop.partySize));
  for (const day of target.weekdays ?? []) fields.append("weekdays", day);
  const time = Object.keys(TIMES).find((key) => TIMES[key][0] === (target.after ?? "") && TIMES[key][1] === (target.before ?? ""));
  fields.set("time", time ?? "custom");
  fields.set("after", target.after ?? "");
  fields.set("before", target.before ?? "");
  preset(fields, "ahead", String(target.days ?? ""), AHEAD.map(String));
  if (shop.timezone) fields.set("timezone", shop.timezone);
  return fields;
}

// Form values are checked here in plain words before the config rules see them.
// `field` is the input the friend lands on to fix it.
class Invalid extends Error {
  constructor(message, field, sites) {
    super(message);
    this.field = field;
    this.sites = sites;
  }
}
const check = (ok, message, field, sites) => {
  if (!ok) throw new Invalid(message, field, sites);
};
const wholeNumber = (value, min, max) => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;
// A decimal comma, as Czech keyboards type it, is a decimal point.
const decimal = (value) => (/^-?\d+(?:[.,]\d+)?$/.test(value) ? Number(value.replace(",", ".")) : NaN);
const titleCase = (slug) => slug.split(/[-_]+/).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
// One line of display text: no control characters, as a place's words arrive from a form.
const oneLine = (value) => String(value ?? "").replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim();
const field = (fields, name) => (fields.get(name) ?? "").trim();
const choice = (fields, name) => (fields.get(name) === "custom" ? field(fields, `${name}-custom`) : field(fields, name));

/** A pasted restaurant link: the site it is from and the restaurant it names, or a plain refusal. */
function restaurantLink(value) {
  check(value, "Paste a link to the restaurant's page.", "url");
  check(URL.canParse(value) && new URL(value).protocol === "https:", "Paste the whole link from the address bar, starting with https://.", "url");
  const provider = detectProvider(value);
  check(provider, "That link isn't from a booking site this page knows.", "url", true);
  const api = PROVIDERS[provider];
  check(!api.dateless, "That's a food-offer link. Add discounted food nearby instead.", "url");
  check(LINK_PROVIDERS.includes(provider), `This page can't watch ${api.label} links.`, "url", true);
  let shop;
  try {
    shop = api.parseShop({ shop: value }).shop;
  } catch {
    check(false, `That doesn't look like a ${api.label} restaurant page. Open the restaurant on ${api.label} and copy the link from the address bar.`, "url");
  }
  // A numeric id says nothing in an alert; a slug reads as the restaurant's name.
  return { provider, api, url: value, named: /^\d+$/.test(shop) ? "" : titleCase(shop) };
}

/**
 * A stored restaurant's link as `restaurantLink` reads it; one it now refuses
 * still shows, with a refusal, so the friend can stop watching it.
 */
function storedLink(shop) {
  try {
    return { link: restaurantLink(String(shop.shop)) };
  } catch (err) {
    if (!(err instanceof Invalid)) throw err;
    const label = PROVIDERS[shop.provider ?? detectProvider(String(shop.shop))]?.label ?? "its site";
    return { link: { url: String(shop.shop), api: { label, timezone: true } }, refused: { message: "This page can't watch this link any more. You can stop watching it." } };
  }
}

function restaurantFrom(fields, link) {
  const name = field(fields, "name");
  const party = field(fields, "party");
  const ahead = choice(fields, "ahead");
  const aheadField = fields.get("ahead") === "custom" ? "ahead-custom" : undefined;
  const time = fields.get("time");
  check(time === "custom" || Object.hasOwn(TIMES, time ?? ""), "Pick a time.");
  const [after, before] = time === "custom" ? [field(fields, "after"), field(fields, "before")] : TIMES[time];
  const timezone = field(fields, "timezone");
  check(name || link.named, "Give this restaurant a name, so your alerts say which one it is.", "name");
  check(name.length <= 80, "The name can be at most 80 characters.", "name");
  check(wholeNumber(party, 1, MAX_PARTY), `People must be a whole number from 1 to ${MAX_PARTY}.`, "party");
  check(wholeNumber(ahead, 1, MAX_DAYS_AHEAD), `Days ahead must be a whole number from 1 to ${MAX_DAYS_AHEAD}.`, aheadField);
  for (const key of ["after", "before"]) check(!(key === "after" ? after : before) || validClock(key === "after" ? after : before), "Times must look like 18:30.", key);
  check(!after || !before || after < before, "End time must be after start time.", "before");
  check(!timezone || validTimezone(timezone), "Pick a time zone from the list.", "timezone");
  const weekdays = fields.getAll("weekdays").filter((day) => WEEKDAYS.includes(day));
  const target = { days: Number(ahead) };
  if (weekdays.length && weekdays.length < WEEKDAYS.length) target.weekdays = WEEKDAYS.filter((day) => weekdays.includes(day));
  if (after) target.after = after;
  if (before) target.before = before;
  return {
    provider: link.provider,
    shop: link.url,
    name: name || link.named,
    partySize: Number(party),
    targets: [target],
    // A platform with its own zone keeps it.
    ...(timezone && !link.api.timezone && { timezone }),
  };
}

/**
 * A food area from its form, or `{ search }` when its words still need a
 * place. Coordinates count only with the words they were picked for: words
 * changed after picking are looked up again, never saved with the old spot.
 * The spot is `approximate`.
 */
function offerFrom(fields) {
  let place = oneLine(fields.get("place"));
  let picked = oneLine(fields.get("picked"));
  let pickedAt = field(fields, "picked-at");
  let [latText, lonText] = [field(fields, "lat"), field(fields, "lon")];
  const pick = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(.+)$/s.exec(fields.get("pick") ?? "");
  if (pick) {
    [latText, lonText] = [pick[1], pick[2]];
    place = picked = oneLine(pick[3]);
    pickedAt = `${latText},${lonText}`;
  }
  const radius = choice(fields, "radius");
  const price = fields.get("price") === "any" ? "" : choice(fields, "price");
  const customField = (name) => (fields.get(name) === "custom" ? `${name}-custom` : undefined);
  // Rounding moves a spot up to about 0.8 km: an area of at least 1 km still holds where the friend is.
  check(decimal(radius) >= MIN_RADIUS_KM && decimal(radius) <= MAX_RADIUS_KM, `Distance must be from ${MIN_RADIUS_KM} to ${MAX_RADIUS_KM} km.`, customField("radius"));
  check(!price || wholeNumber(price, 1, 100_000), "The highest price must be a whole number of crowns.", customField("price"));
  if (!latText && !lonText) {
    check(place, "Type an address or area, or use your location.", "place");
    return { search: place };
  }
  check(picked || !place, "You typed an address and coordinates. Clear the address to use the coordinates, or clear the coordinates to look the address up.", "place");
  const [exactLat, exactLon] = [decimal(latText), decimal(lonText)];
  check(validCoordinates(exactLat, exactLon), "Latitude and longitude must be numbers, like 50.08 and 14.44.", "lat");
  const [lat, lon] = [approximate(exactLat), approximate(exactLon)];
  let name = `Near ${lat}, ${lon}`;
  if (picked) {
    if (place !== picked) {
      check(place, "Type an address or area, or use your location.", "place");
      return { search: place };
    }
    const [atLat, atLon] = pickedAt.split(",").map(decimal);
    // Coordinates typed over a picked place are the friend's own spot, not
    // that place; an area named after its exact spot before is named anew.
    if (atLat === exactLat && atLon === exactLon && place !== `Near ${exactLat}, ${exactLon}`) name = place;
  }
  check(name.length <= 80, "That place's name is too long. Pick another, or enter coordinates.", "place");
  return {
    provider: "nesnezeno",
    shop: `${lat},${lon}`,
    name,
    radius: decimal(radius),
    targets: [],
    ...(price && { filter: { maxPrice: Number(price) } }),
  };
}

/** An edited entry: what the form shows replaced, everything else it holds kept. */
function merged(old, built) {
  const next = { ...old, ...built };
  if (built.provider === "nesnezeno") {
    if (!built.filter) delete next.filter;
    return next;
  }
  const [first = {}, ...rest] = old.targets ?? [];
  const { days, weekdays, after, before, ...kept } = first;
  next.targets = [{ ...kept, ...built.targets[0] }, ...rest];
  // The form shows the time zone only where the site has none; there, none chosen is none.
  if (!built.timezone && !PROVIDERS[built.provider].timezone) delete next.timezone;
  return next;
}

/** The screen of a form, as first shown or with a refusal. */
function formScreen(status, entry, token, { kind, id, fields, error, link, name }) {
  const model = { csrf: csrfFor(token), id, fields, error, name, confirmed: confirmed(entry.user) };
  if (kind === "food") return screen(status, renderFood, model, { map: true });
  return screen(status, renderTable, {
    ...model,
    site: link.api.label,
    link: link.url,
    timezones: link.api.timezone ? null : TIMEZONES,
  });
}

// The form fields a places screen carries along to its next post; the place itself is what it asks.
const CARRIED = ["radius", "radius-custom", "price", "price-custom"];

async function placesScreen(entry, token, { fields, id, query }) {
  let found = null;
  let refusal = null;
  try {
    found = await places.search(entry.id, query);
  } catch (err) {
    if (!(err instanceof LookupRefusal)) throw err;
    if (err.code === "short") return formScreen(400, entry, token, { kind: "food", id, fields, error: { message: LOOKUP.short, field: "place" } });
    refusal = LOOKUP[err.code];
  }
  return screen(200, renderPlaces, {
    csrf: csrfFor(token),
    id,
    action: id === undefined ? "/offers/add" : "/edit",
    query,
    places: found,
    refusal,
    carried: CARRIED.filter((name) => fields.has(name)).map((name) => [name, fields.get(name)]),
  });
}

/**
 * Save `fields` as a new entry, or over entry `index` of `raw`: the same
 * checks, hosted limits and duplicate refusal either way. A refusal shows the
 * form again with the friend's values and the reason.
 */
async function save(entry, token, fields, { kind, raw, index }) {
  const old = index === undefined ? null : raw.shops[index];
  const id = old ? idOf(old, index) : undefined;
  let link;
  if (kind === "table" && old) {
    const stored = storedLink(old);
    link = stored.link;
    if (stored.refused) return formScreen(400, entry, token, { kind, id, fields, error: stored.refused, link, name: old.name });
  } else if (kind === "table") {
    try {
      link = restaurantLink(field(fields, "url"));
    } catch (err) {
      if (!(err instanceof Invalid)) throw err;
      return screen(400, renderTableLink, { url: field(fields, "url"), error: err, sites: SITES });
    }
  }
  // Until a test is confirmed, every save leads on to finishing the setup; after it, to the tab the watch is on.
  const saved = (shop, at, key) => (confirmed(entry.user) ? done(`/${tabOf(kind)}?watch=${encodeURIComponent(idOf(shop, at))}`, key) : done("/alerts", "first"));
  let shop;
  try {
    const built = kind === "table" ? restaurantFrom(fields, link) : offerFrom(fields);
    if (built.search) return placesScreen(entry, token, { fields, id, query: built.search });
    shop = old ? merged(old, built) : built;
    // The same form sent twice, as a page without its script can: the first one saved it.
    const again = old ? -1 : raw.shops.findIndex((other) => watchKey(other) === watchKey(shop));
    if (again !== -1) return saved(shop, again, "added");
    // Compared as the config names shops, so two links to one restaurant are
    // one, and as rounded spots, so an area saved before matches a new one near it.
    const spot = (name) => (kind === "food" ? name.split(",").map(Number).map(approximate).join(",") : name);
    const same = spot(PROVIDERS[shop.provider].parseShop(shop).shop);
    const others = raw.shops.filter((_, i) => i !== index);
    const watched = (others.length ? validateHosted({ ...raw, shops: others }, entry.dir).shops : []).filter((other) => other.provider === shop.provider);
    if (kind === "food" && old && spot(old.shop) === same) {
      // An area edited where it was is never refused for a neighbour it
      // already had: should that one hold the rounded spot, it keeps its own.
      if (watched.some((other) => other.shop === same)) shop.shop = old.shop;
    } else {
      check(!watched.some((other) => spot(other.shop) === same), kind === "food" ? "You're already watching that spot." : "You're already watching that restaurant.");
    }
    saveWatchList(entry.dir, { ...raw, shops: old ? raw.shops.with(index, shop) : [...raw.shops, shop] });
  } catch (err) {
    const error = err instanceof Invalid ? { message: err.message, field: err.field } : { message: plainError(err) };
    return formScreen(400, entry, token, { kind, id, fields, error, link, name: old?.name });
  }
  log.info("watch-list-saved", { user: entry.id, change: old ? `${kind}-edited` : `${kind}-added` });
  return saved(shop, old ? index : raw.shops.length, old ? "saved" : "added");
}

// The ways alerts can go, as the alerts screen names them.
const WAYS = ["page", "ntfy", "discord"];

/**
 * The alerts screen: the way asked for, else the friend's own, else page
 * notifications where this server can offer them. `device` is the id of the
 * device a test or its trouble is about.
 */
function alertsScreen(status, entry, token, { request, form, via, notice, error, first, tested, trouble, device, where } = {}) {
  const alerts = alertsView(entry.user);
  const own = alerts.page || alerts.devices.length ? "page" : alerts.kind ?? (pushable ? "page" : "ntfy");
  return screen(status, renderAlerts, {
    csrf: csrfFor(token),
    alerts,
    counts: counts(readWatchList(entry.dir)),
    via: WAYS.includes(via) && (via !== "page" || pushable) ? via : own,
    ...phoneOf(request, form),
    pushable,
    publicKey: pushKeys.publicKey,
    // The friend's own sign-in link, on to this screen: for their other device, as a code or to copy.
    link: `${url.origin}/i/${token}?to=alerts`,
    where: ["here", "phone", "another"].includes(where) ? where : null,
    device: alerts.devices.find((d) => d.id === device) ?? null,
    notice,
    error,
    first,
    tested,
    trouble,
  });
}

/**
 * One quick test to a friend's device; a device its push service no longer
 * knows leaves the list, and the error thrown says so with `gone`. One that
 * refuses otherwise is marked failing until a message goes through.
 */
async function testDevice(entry, device) {
  let removed = false;
  const callbacks = {
    ttl: 5 * 60,
    gone: (d) => {
      removed = Boolean(dropDevice(entry.dir, (other) => other.id === d.id && other.endpoint === d.endpoint, "gone"));
      if (removed) log.info("push-device-gone", { user: entry.id, device: d.id });
    },
    failed: (d) => markFailing(entry.dir, d.endpoint, true),
    delivered: (d) => markFailing(entry.dir, d.endpoint, false),
  };
  try {
    await createNotifier(buildTargets(pushSpec({ push: [device] }, push, callbacks), undefined, { attempts: 1, timeoutMs: 5000, redirect: "error" })).send([TEST]);
  } catch (err) {
    throw Object.assign(err, { gone: removed });
  }
}

const TEST = embed({ title: "SeatGoblin test", description: "It works. Your table and food alerts will arrive here.", color: COLORS.slot });

// A 410 tells the page's script to drop the browser's address and make a fresh one; this is said only when that failed too.
const DEAD = "Notifications on this device stopped working and couldn't be started again. Try again later, or use another way below.";

/** A browser's subscription from a form, or null. */
const subscriptionFrom = (form) => subscription({ endpoint: form.get("endpoint"), p256dh: form.get("p256dh"), auth: form.get("auth") });

/** Another friend's record of a browser is dropped: its notifications belong to whoever turned them on last. */
function claimBrowser(entry, sub) {
  for (const other of readUsers(data)) {
    if (other.id === entry.id || other.error) continue;
    const dropped = other.user.devices?.some((device) => device.endpoint === sub.endpoint) && dropDevice(other.dir, (device) => device.endpoint === sub.endpoint, "moved");
    if (dropped) log.info("push-device-moved", { user: other.id });
  }
}

/** When a watch saved now is first checked, in words: the round under way, if any, has already read the lists. */
function firstCheck() {
  if (!runner.nextRound) return "within a few minutes";
  const minutes = Math.ceil((runner.nextRound - Date.now()) / 60_000);
  return minutes <= 1 ? "within a minute" : `in about ${minutes} minutes`;
}

const notice = (request, watches = []) => {
  const params = new URL(request.url).searchParams;
  const key = params.get("done") ?? "";
  if (!Object.hasOwn(NOTICES, key)) return null;
  if (typeof NOTICES[key] !== "function") return NOTICES[key];
  // The watch the change was to, named in the address.
  const watch = watches.find((w) => w.id === params.get("watch"));
  return watch ? NOTICES[key](watch) : null;
};

/** The tab a kind of watch is on. */
const tabOf = (kind) => (kind === "food" ? "food" : "tables");

/** Food and Tables: `tab` shown, or the one a friend watching only one kind lands on. */
function tabsScreen(entry, token, request, tab) {
  const raw = readWatchList(entry.dir);
  const watches = watchesView(entry, raw);
  const params = new URL(request.url).searchParams;
  return screen(200, renderTabs, {
    tab: tab ?? (watches.some((w) => w.kind === "food") || !watches.length ? "food" : "tables"),
    watches,
    area: params.get("area"),
    counts: counts(raw),
    alerts: alertsView(entry.user),
    csrf: csrfFor(token),
    publicKey: pushKeys.publicKey,
    status: checkStatus(entry),
    now: Date.now(),
    every: runner.interval,
    notice: notice(request, watches),
  }, { photos: true });
}

const ROUTES = {
  "GET /": (entry, token, request) => tabsScreen(entry, token, request),
  "GET /food": (entry, token, request) => tabsScreen(entry, token, request, "food"),
  "GET /tables": (entry, token, request) => tabsScreen(entry, token, request, "tables"),
  // A watch's own screen was folded into the tabs: an old link lands there.
  "GET /watch": () => respond(303, "", { headers: { Location: "/" } }),
  "GET /add": (entry, token, request) => {
    const from = new URL(request.url).searchParams.get("from");
    return screen(200, renderChoose, { counts: counts(readWatchList(entry.dir)), from: ["tables", "alerts"].includes(from) ? from : "food" });
  },
  // The link first; once it names a restaurant, its details.
  "GET /add/table": (entry, token, request) => {
    const params = new URL(request.url).searchParams;
    if (!params.has("url")) return screen(200, renderTableLink, { url: params.get("change") ?? "", sites: SITES });
    let link;
    try {
      link = restaurantLink(params.get("url").trim());
    } catch (err) {
      if (!(err instanceof Invalid)) throw err;
      return screen(400, renderTableLink, { url: params.get("url"), error: err, sites: SITES });
    }
    const fields = new URLSearchParams({ url: link.url, name: link.named, party: "2", time: "any", ahead: "30" });
    return formScreen(200, entry, token, { kind: "table", fields, link });
  },
  "GET /add/food": (entry, token) => formScreen(200, entry, token, { kind: "food", fields: new URLSearchParams({ radius: "5", price: "any" }) }),
  "GET /edit": (entry, token, request) => {
    const raw = readWatchList(entry.dir);
    const id = new URL(request.url).searchParams.get("id") ?? "";
    const index = indexOf(raw, id);
    if (index === -1) return missing();
    const shop = raw.shops[index];
    if (isFood(shop)) return formScreen(200, entry, token, { kind: "food", id, fields: fieldsOf(shop), name: shop.name });
    const { link, refused } = storedLink(shop);
    return formScreen(200, entry, token, { kind: "table", id, fields: fieldsOf(shop), link, error: refused, name: shop.name });
  },
  "GET /alerts": (entry, token, request) => {
    const params = new URL(request.url).searchParams;
    const device = params.get("device");
    return alertsScreen(200, entry, token, {
      request,
      via: params.get("via"),
      notice: notice(request),
      error: params.get("done") === "unsent" ? { message: "Notifications are on, but the test didn't go through. Send another in a minute." } : null,
      first: params.get("done") === "first",
      // The target the test went to: only that one can be confirmed from here.
      tested: params.get("done") === "test" && (device ?? params.get("sent") ?? ""),
      trouble: params.has("trouble"),
      device,
      where: params.get("where"),
    });
  },
  // On to the iPhone's Home Screen steps, at the friend's own sign-in link: the address the icon will open.
  "GET /alerts/app": (entry, token) => respond(303, "", { referrer: "no-referrer", headers: { Location: `/i/${token}?app` } }),
  // This browser's notifications, turned on: saved, a test sent to it at once, and where the page goes next.
  "POST /alerts/device": async (entry, token, request, form) => {
    const sub = subscriptionFrom(form);
    if (!pushable || !sub) return json(400, { error: "This browser's notifications can't be used here. Try another browser, or another way below." });
    let added;
    try {
      added = addDevice(entry.dir, token, sub, deviceOf(request), pushKeys.id, form.get("device"));
    } catch (err) {
      if (!(err instanceof HostedRefusal)) throw err;
      if (err.code === "dead") return json(410, { error: DEAD });
      return json(409, { error: `You can get notifications on at most ${MAX_DEVICES} devices. Remove one first.` });
    }
    if (!added) return json(404, { error: "This browser's sign-in no longer works. Open your invite link again." });
    // Only once it is this friend's: a full list takes no browser from anyone.
    claimBrowser(entry, sub);
    log.info("push-device-added", { user: entry.id, device: added.device.id });
    const next = `${alertsPath("page", form)}&device=${added.device.id}`;
    lastTest.set(entry.id, Date.now());
    try {
      await testDevice(entry, added.device);
    } catch (err) {
      log.warn("test-alert-failed", { user: entry.id, error: err.message });
      // Refused outright, it has already left the list, and the browser makes a fresh address.
      if (err.gone) return json(410, { error: DEAD });
      return json(200, { device: added.device.id, next: `${next}&done=unsent` });
    }
    return json(200, { device: added.device.id, next: `${next}&done=test` });
  },
  // A device's subscription that changed since, from its page: only a device
  // of this friend's, and one the server dropped (gone, or under a lost key) comes back.
  "POST /alerts/device/renew": (entry, token, request, form) => {
    const sub = subscriptionFrom(form);
    if (!pushable || !sub) return json(400, { error: "invalid" });
    let renewed;
    try {
      renewed = renewDevice(entry.dir, token, form.get("device") ?? "", sub, pushKeys.id);
    } catch (err) {
      if (!(err instanceof HostedRefusal)) throw err;
      return json(err.code === "dead" ? 410 : 409, { error: err.code === "dead" ? DEAD : "full" });
    }
    if (!renewed) return json(404, { error: "unknown" });
    claimBrowser(entry, sub);
    log.info("push-device-renewed", { user: entry.id, device: renewed.device.id });
    return json(200, { device: renewed.device.id });
  },
  "POST /alerts/device/test": async (entry, token, request, form) => {
    const id = form.get("device") ?? "";
    const device = entry.user.devices?.find((d) => d.id === id && subscription(d));
    const error = (message) => alertsScreen(400, { ...entry, user: findUser(data, token)?.user ?? entry.user }, token, { request, form, via: "page", error: { message } });
    if (!device) return error("That device isn't on your list any more.");
    if (Date.now() - (lastTest.get(entry.id) ?? 0) < TEST_COOLDOWN_MS) return error("Wait a few seconds before sending another test.");
    lastTest.set(entry.id, Date.now());
    try {
      await testDevice(entry, device);
    } catch (err) {
      log.warn("test-alert-failed", { user: entry.id, error: err.message });
      // A device whose test once arrived: the page's own "stopped" notice says it.
      if (err.gone && (device.confirmed || device.confirmedBefore)) return respond(303, "", { headers: { Location: alertsPath("page", form) } });
      return error(err.gone
        ? `${device.label} doesn't accept notifications any more, so it was removed. Turn them on again there.`
        : "The test didn't go through. Try again in a minute.");
    }
    log.info("test-alert", { user: entry.id });
    return done(`${alertsPath("page", form)}&device=${device.id}`, "test");
  },
  // The friend saw the test arrive on that device: setup is finished, and alerts move here from where they went.
  "POST /alerts/device/confirm": (entry, token, request, form) => {
    const confirmed = confirmDevice(entry.dir, token, form.get("device") ?? "");
    if (!confirmed) return alertsScreen(404, entry, token, { request, form, via: "page", error: { message: "That device isn't on your list any more." } });
    log.info("alerts-confirmed", { user: entry.id, device: confirmed.device.id, ...(confirmed.moved && { from: confirmed.moved }) });
    if (confirmed.moved) return done(alertsPath("page", form), `moved-${confirmed.moved}`);
    return respond(303, "", { headers: { Location: alertsPath("page", form) } });
  },
  // A device the server dropped, no longer reported on the page.
  "POST /alerts/lost/dismiss": (entry, token, request, form) => {
    if (!dismissLost(entry.dir, token)) return gone();
    const back = form.get("back");
    return respond(303, "", { headers: { Location: back === "alerts" ? alertsPath("page", form) : back === "tables" ? "/tables" : "/food" } });
  },
  "POST /alerts/device/remove": (entry, token, request, form) => {
    const removed = updateDevice(entry.dir, token, form.get("device") ?? "", () => null);
    if (removed) log.info("push-device-removed", { user: entry.id, device: removed.device.id });
    return done(alertsPath("page", form), "device-removed");
  },
  // The address box's suggestions: same origin and signed in, so no other site spends the lookup's allowance.
  "GET /places": async (entry, token, request) => {
    try {
      return json(200, { places: await places.search(entry.id, new URL(request.url).searchParams.get("q")) });
    } catch (err) {
      if (!(err instanceof LookupRefusal)) throw err;
      return json(LOOKUP_STATUS[err.code], { error: LOOKUP[err.code] });
    }
  },
  // The name of the area around the browser's location, which the page's script has already rounded.
  "GET /places/reverse": async (entry, token, request) => {
    const params = new URL(request.url).searchParams;
    try {
      return json(200, { place: await places.reverse(entry.id, decimal(params.get("lat") ?? ""), decimal(params.get("lon") ?? "")) });
    } catch (err) {
      if (!(err instanceof LookupRefusal)) throw err;
      return json(LOOKUP_STATUS[err.code], { error: LOOKUP[err.code] });
    }
  },
  "POST /restaurants/add": (entry, token, request, form) => save(entry, token, form, { kind: "table", raw: readWatchList(entry.dir) }),
  "POST /offers/add": (entry, token, request, form) => save(entry, token, form, { kind: "food", raw: readWatchList(entry.dir) }),
  "POST /edit": (entry, token, request, form) => {
    const raw = readWatchList(entry.dir);
    const index = indexOf(raw, form.get("id"));
    if (index === -1) return missing();
    return save(entry, token, form, { kind: isFood(raw.shops[index]) ? "food" : "table", raw, index });
  },
  "POST /remove": (entry, token, request, form) => {
    const raw = readWatchList(entry.dir);
    const index = indexOf(raw, form.get("id"));
    if (index === -1) return missing();
    const [shop] = raw.shops.splice(index, 1);
    saveWatchList(entry.dir, raw);
    log.info("watch-list-saved", { user: entry.id, change: "removed" });
    return done(`/${tabOf(isFood(shop) ? "food" : "table")}`, "removed");
  },
  // A friend's own topic, made once: switching back from Discord or the page keeps the one their phone follows.
  "POST /alerts/ntfy": (entry, token, request, form) => {
    const saved = updateUser(entry.dir, token, ({ discord, devices, lost, page, ...user }) => ({
      ...user,
      ntfy: user.ntfy && targetSpec({ ntfy: user.ntfy }, ntfy) ? user.ntfy : newNtfyTopic(ntfy),
    }));
    if (!saved) return gone();
    log.info("alerts-saved", { user: entry.id, alerts: "ntfy" });
    return done(alertsPath("ntfy", form), "ntfy");
  },
  "POST /alerts/discord": (entry, token, request, form) => {
    let webhook;
    try {
      webhook = discordWebhook(form.get("webhook") ?? "");
    } catch (err) {
      return alertsScreen(400, entry, token, { request, form, via: "discord", error: { message: err.message, field: "webhook" } });
    }
    if (!updateUser(entry.dir, token, ({ devices, lost, page, ...user }) => ({ ...user, discord: webhook }))) return gone();
    log.info("alerts-saved", { user: entry.id, alerts: "discord" });
    return done("/alerts?via=discord", "discord");
  },
  // One quick attempt: the friend is waiting on the answer.
  "POST /alerts/test": async (entry, token, request, form) => {
    // The topic or webhook alone: a device is tested from its own row.
    const { push: devices, ...spec } = targetSpec(entry.user, ntfy) ?? {};
    const error = (message) => alertsScreen(400, entry, token, { request, form, error: { message } });
    if (!spec.ntfy && !spec.discord) return error(devices ? "Send a test from your list of devices." : "Set up where notifications go first.");
    if (Date.now() - (lastTest.get(entry.id) ?? 0) < TEST_COOLDOWN_MS) return error("Wait a few seconds before sending another test.");
    lastTest.set(entry.id, Date.now());
    try {
      await createNotifier(buildTargets(spec, undefined, { attempts: 1, timeoutMs: 5000, redirect: "error" })).send([embed({
        title: "SeatGoblin test",
        description: "It works. Your table and food alerts will arrive here.",
        color: COLORS.slot,
      })]);
    } catch (err) {
      // A target's error names it and a status, never its URL.
      log.warn("test-alert-failed", { user: entry.id, error: err.message });
      return error(spec.discord
        ? "The test didn't go through. Check that the Discord webhook still exists, or use another way."
        : "The test didn't go through. Try again in a minute.");
    }
    log.info("test-alert", { user: entry.id });
    return done(`${alertsPath(spec.discord ? "discord" : "ntfy", form)}&sent=${testedTarget(entry.user)}`, "test");
  },
  // The friend saw the test arrive: setup is finished for the target it went
  // to, and only while alerts still go there.
  "POST /alerts/confirm": (entry, token, request, form) => {
    const sent = form.get("sent") ?? "";
    const saved = updateUser(entry.dir, token, (user) => confirmTarget(user, ntfy, sent));
    if (!saved) return gone();
    if (!confirmedTarget(saved, ntfy) || testedTarget(saved) !== sent) {
      return alertsScreen(409, { ...entry, user: saved }, token, { request, form, error: { message: "Where notifications go changed since that test. Send a new one." } });
    }
    log.info("alerts-confirmed", { user: entry.id });
    return respond(303, "", { headers: { Location: alertsPath(saved.discord ? "discord" : "ntfy", form) } });
  },
  // Signing in as another friend's link only ever happens from this server's own button.
  "POST /switch": (entry, token, request, form) => {
    const next = form.get("invite") ?? "";
    if (!findUser(data, next)) return screen(404, ({ nonce }) => renderDeadInvite(nonce, entry.user.name));
    return respond(303, "", { headers: { Location: "/", "Set-Cookie": cookie(next) } });
  },
};

/**
 * The invite link signs the browser in and moves on to the page; it stays the
 * friend's way back in. A meta refresh, not a redirect: a SameSite=Strict
 * cookie is not sent on a redirect that began on another site. A browser
 * already signed in as someone else is asked first, so a link opened unawares
 * cannot swap whose page it shows, except in a browser that sends no
 * Sec-Fetch-Site (below), where one from another site still signs in.
 */
function invite(request, token) {
  const entry = findUser(data, token);
  const current = sessionToken(request);
  const signedIn = current && findUser(data, current);
  const params = new URL(request.url).searchParams;
  // A Home Screen icon of a link that was replaced or revoked: it can never work again.
  if (!entry && params.has("app")) return screen(404, ({ nonce }) => renderDeadIcon(nonce));
  if (!entry) return current && !signedIn ? gone() : notFound();
  const nonce = randomBytes(16).toString("base64");
  // `app`: the iPhone's Home Screen steps, and what its icon opens; `to=alerts`: on to the notifications screen.
  const app = params.has("app");
  const next = params.get("to") === "alerts" ? "/alerts?via=page" : "/";
  const query = app ? "app" : next === "/" ? "" : "to=alerts";
  // Opened from another site, the link arrives without the SameSite=Strict
  // cookie, so whoever is signed in here cannot be seen: it sets nothing and
  // opens itself again from this origin, cookie included. A browser that still
  // calls that cross-site gets a link to press, never another refresh. Without
  // Sec-Fetch-Site (an older browser, an in-app view, curl) the link signs in
  // as before, rather than lock those friends out.
  if (["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site"))) {
    const again = params.has("continue");
    return respond(200, renderContinue(nonce, `/i/${token}?${query ? `${query}&` : ""}continue`, !again), { nonce, referrer: "no-referrer" });
  }
  if (signedIn && signedIn.id !== entry.id) {
    // strict-origin: the posted switch keeps a real Origin, and no Referer carries this path.
    return respond(200, renderSwitch({ nonce, csrf: csrfFor(current), current: signedIn.user.name, next: entry.user.name, invite: token }), { nonce, referrer: "strict-origin" });
  }
  if (app && pushable) {
    return respond(200, renderAppStart({ nonce, manifest: `/i/${token}/manifest.webmanifest`, look: lookOf(request.headers.get("user-agent") ?? "", ipad(request)) }), { nonce, icons: true, referrer: "no-referrer", headers: { "Set-Cookie": cookie(token) } });
  }
  return respond(200, renderContinue(nonce, next), { nonce, referrer: "no-referrer", headers: { "Set-Cookie": cookie(token) } });
}

/** The Home Screen app's manifest: it starts at the friend's own sign-in link, so it is theirs alone. */
function appManifest(token) {
  if (!pushable || !findUser(data, token)) return notFound();
  return respond(200, manifest(`/i/${token}?app`), { type: "application/manifest+json; charset=utf-8", referrer: "no-referrer" });
}

async function handle(request) {
  if (!knownHost(request.headers.get("host"))) return respond(400, "Unknown host\n", { type: "text/plain; charset=utf-8" });
  const { pathname } = new URL(request.url);
  if (request.method === "GET" && pathname.startsWith("/i/")) {
    const [token, file, ...more] = pathname.slice(3).split("/");
    if (file === undefined) return invite(request, token);
    return file === "manifest.webmanifest" && !more.length ? appManifest(token) : notFound();
  }
  // The service worker is the same for everyone, and is asked for afresh so a
  // new one takes over; it may load the notification's icon and badge.
  if (request.method === "GET" && pathname === "/sw.js" && pushable) {
    return new Response(SERVICE_WORKER, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache", "Content-Security-Policy": "default-src 'none'; img-src 'self'", "X-Content-Type-Options": "nosniff" } });
  }
  // The map's script and style are the same for everyone, and each path changes with its file.
  const asset = request.method === "GET" && ASSETS.find((file) => file.path === pathname);
  if (asset) return new Response(asset.bytes, { headers: { "Content-Type": asset.type, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" } });
  const route = ROUTES[`${request.method} ${pathname}`];
  if (!route) return notFound();
  let form = null;
  if (request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return forbidden();
    if (!(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) return forbidden();
    form = new URLSearchParams(await request.text());
  }
  // The user is whoever the cookie's token names, looked up once the body is
  // in, so a link replaced meanwhile is not honoured. No id comes from the request.
  const token = sessionToken(request);
  const entry = token && findUser(data, token);
  // A page opened with no sign-in at all, as from an icon added to the Home Screen from it: what to do instead.
  if (!entry) return token ? gone() : request.method === "GET" ? screen(404, ({ nonce }) => renderSignedOut(nonce)) : notFound();
  if (form && !sameSecret(form.get("csrf") ?? "", csrfFor(token))) return forbidden();
  return route(entry, token, request, form);
}

const server = Bun.serve({
  hostname: args.bind,
  port,
  maxRequestBodySize: 16 * 1024,
  fetch: handle,
  // The page's own error never reaches the friend: it may name a file.
  error(err) {
    log.error("request-failed", { error: String(err) });
    return respond(500, "Something went wrong\n", { type: "text/plain; charset=utf-8" });
  },
});

console.log(`http://${server.hostname.includes(":") ? `[${server.hostname}]` : server.hostname}:${server.port}/`);
log.info("serve", { bind: args.bind, port: server.port, url: url.origin, ntfy: new URL(ntfy).host });
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    log.info("stop", { signal });
    server.stop(true);
    process.exit(0);
  });
}
// The loop only ends by failing; the process must not stay up serving pages nobody's alerts follow.
runner.run().then(
  () => log.error("runner-stopped", {}),
  (err) => log.error("runner-stopped", { error: String(err) }),
).finally(() => process.exit(1));
