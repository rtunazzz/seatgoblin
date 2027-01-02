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
import { addDays, isCalendarDate, localParts, validClock, validTimezone } from "./time.mjs";
import { LABEL_MAX, and, pauseFor, pauseText, pausedAt, windowText } from "./host-when.mjs";
import { createHostRunner, friendOf, pushSpec } from "./host-runner.mjs";
import { loadPushKeys, subscription } from "./webpush.mjs";
import { LookupRefusal, MIN_QUERY, MIN_RADIUS_KM, approximate, createPlaceLookup, validCoordinates } from "./host-places.mjs";
import {
  AHEAD,
  ASSETS,
  DEFAULT_ZONE,
  MAX_DATES,
  PHOTOS,
  PRICES,
  SERVICE_WORKER,
  TILES,
  RADII,
  TIMES,
  manifest,
  renderAlerts,
  renderAppStart,
  renderChoose,
  renderContinue,
  renderDeadInvite,
  renderDeadIcon,
  renderFailed,
  renderFood,
  renderBrokenList,
  renderGone,
  renderNotFound,
  renderHidden,
  renderMissingWatch,
  renderPlaces,
  renderSignedOut,
  renderSwitch,
  renderTable,
  renderTableLink,
  renderTabs,
  inSentence,
  summary,
} from "./host-page.mjs";
import {
  HostedRefusal,
  LINK_PROVIDERS,
  MAX_AREAS,
  MAX_DAYS_AHEAD,
  MAX_DEVICES,
  MAX_RADIUS_KM,
  MAX_RESTAURANTS,
  addDevice,
  confirmPlace,
  confirmed as confirmedUser,
  MAX_HIDDEN,
  csrfFor,
  discordWebhook,
  dismissLost,
  dropDevice,
  findUser,
  hideShop,
  inviteUser,
  markFailing,
  newNtfyTopic,
  ntfyBase,
  pauseAll,
  places,
  readUsers,
  readWatchList,
  ready,
  removePlace,
  renewDevice,
  revokeUser,
  routeOf,
  sameSecret,
  saveWatchList,
  showShop,
  switchPlace,
  testedTarget,
  updateUser,
  usersDir,
  validateHosted,
  watchKey,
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
const args = cliArgs(
  {
    dir: { type: "string" },
    url: { type: "string" },
    name: { type: "string" },
    port: { type: "string", default: "8788" },
    bind: { type: "string", default: "127.0.0.1" },
    ntfy: { type: "string", default: "https://ntfy.sh" },
  },
  USAGE,
);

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
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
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
    console.error(
      `The previous link for ${args.name} no longer works.${invited.channelChanged ? " Every place their alerts went was reset too (ntfy, page notifications, Discord): nothing reaches them until they set alerts up again from their page." : ""}`,
    );
  }
  console.log(`${url.origin}/i/${invited.token}`);
  process.exit(0);
}

if (command === "revoke") {
  if (!args.name) exit("--name is required");
  let revoked;
  try {
    revoked = revokeUser(data, args.name);
  } catch (err) {
    exit(err.message);
  }
  if (!revoked) exit(`no friend named "${args.name}"`);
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
    // Each place by its kind, never its address: on, off (a test arrived, switched off), or not confirmed yet.
    const all = [
      ...(user.devices ?? []).map((device) => ["page", device]),
      ...["ntfy", "discord"].filter((kind) => user[kind]).map((kind) => [kind, user[kind]]),
    ];
    const alerts = all.length
      ? all.map(([kind, place]) => `${kind} ${place.on ? "on" : place.confirmed ? "off" : "not confirmed"}`).join(", ")
      : "not set up";
    const own = shops?.filter((shop) => shop.alerts).length;
    const watching = shops
      ? `${shops.length - areas} restaurants, ${areas} areas${own ? ` (${own} with their own places)` : ""}`
      : "unreadable config.json";
    console.log(`${user.name}\talerts: ${alerts}\t${watching}\tinvited ${user.created}`);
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
const runner = createHostRunner({ data, ntfy, push, origin: url.origin, log });

const lookup = createPlaceLookup({ log });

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
  // Once this version has been checked, when it was is on the page already.
  added: (watch) =>
    watch.sight
      ? "Saved."
      : `Saved. The first check is ${firstCheck()}. ${
          watch.kind === "food"
            ? "What's on sale nearby will show here, and you'll get an alert for each offer that goes on sale from then on."
            : "Free tables will show here, and you'll get an alert for each one it finds."
        }`,
  saved: (watch) => (watch.sight ? "Changes saved." : `Changes saved. The next check is ${firstCheck()}.`),
  removed: "Stopped watching.",
  paused: "Alerts paused.",
  resumed: "Alerts are back on.",
  hidden: "Hidden. Its offers won't show here or send alerts.",
  shown: "Shown again.",
  full: `You can hide at most ${MAX_HIDDEN} shops. Show one again first.`,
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
 * A response; a screen may show this host's app icon, one with a `map`
 * OpenStreetMap's tiles and one with `photos` Nesnězeno's offer photos, and
 * only those come from another site.
 */
function respond(status, body, { nonce, map, photos, type = "text/html; charset=utf-8", referrer = "same-origin", headers = {} } = {}) {
  const sources = `${nonce ? `style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src 'self'${map ? ` ${TILES}` : photos ? ` ${PHOTOS}` : ""}; ` : ""}`;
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
/** Whether a browser asked for something to show, as a link or a form does, rather than a file or the page's script's JSON. */
const wantsPage = (request) => (request.headers.get("accept") ?? "").includes("text/html");
const notFound = (request) =>
  wantsPage(request)
    ? screen(404, ({ nonce }) => renderNotFound(nonce))
    : respond(404, "Not found\n", { type: "text/plain; charset=utf-8" });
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

// This browser's device of the friend's, as the page's script names it in a
// cookie, and whether it was asked once about alerts here ("yes" or "no").
const cookieOf = (request, name) =>
  (request.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim().split("="))
    .find(([key]) => key === name)?.[1] ?? null;
const THIS = { iPhone: "This iPhone", iPad: "This iPad", "Android phone": "This phone" };

/**
 * What the pages show of where alerts go: each place by name, this browser's
 * device first as "This iPhone" and the like, whether it is on, set up (a
 * test arrived) or failing; the usual places' names; the friend's own topic in
 * full and a webhook masked; `lost` the confirmed devices that stopped taking
 * notifications, until they come back or the friend dismisses them.
 */
function alertsView(user, request) {
  const mine = cookieOf(request, "seatgoblin-this");
  const self = deviceOf(request);
  const name = THIS[self.label] ?? "This computer";
  const found = places(user, ntfy);
  // One phone can be there twice (its icon added again): each that isn't this browser says whether it was added
  // "earlier" or "later" than this one; with this one elsewhere, only the newest of the name is the later one.
  const base = (label) => label.replace(/ \d+$/, "");
  const order = (place) => {
    const twins = found.filter((other) => other !== place && other.added && base(other.label) === base(place.label));
    if (place.id === mine || !place.added || !twins.length) return null;
    const mark =
      twins.find((other) => other.id === mine)?.added ??
      twins
        .map((other) => other.added)
        .sort()
        .at(-1);
    return place.added < mark ? "earlier" : "later";
  };
  const all = found
    .map((place) => ({
      id: place.id,
      kind: place.kind,
      name: place.id === mine ? name : place.label,
      on: place.on,
      confirmed: place.confirmed,
      failing: place.failing,
      ready: ready(place),
      here: place.id === mine,
      added: order(place),
    }))
    .sort((a, b) => b.here - a.here);
  const topic = all.some((place) => place.kind === "ntfy") && new URL(user.ntfy.url);
  const here = all.find((place) => place.here);
  const lost = (Array.isArray(user.lost) ? user.lost : [])
    .filter((entry) => entry.confirmed && !entry.dismissed)
    .map(({ id, label }) => ({ id, label }));
  return {
    places: all,
    usual: all.filter((place) => place.on).map((place) => place.name),
    confirmed: all.some((place) => place.confirmed),
    watching: all.some((place) => place.ready),
    // Every usual place refuses what is sent to it: nothing gets through.
    failing: all.some((place) => place.on) && all.every((place) => !place.on || place.failing),
    devices: (user.devices ?? []).map((device) => device.id),
    // `twin`: an iPhone's or iPad's Safari beside its Home Screen app that is on, which gets its notifications in its place.
    here: {
      id: here?.id ?? null,
      ready: Boolean(here?.ready),
      name,
      kind: self.kind,
      asked: cookieOf(request, "seatgoblin-asked"),
      twin: self.kind === "iphone" && all.some((place) => place.on && place.name === self.label),
    },
    lost,
    // Whether a device that stopped may be this browser, by its name: "iPhone", or "iPhone 2" for a second one.
    lostHere: lost.some(
      ({ label }) => label === self.label || (label.startsWith(`${self.label} `) && /^\d+$/.test(label.slice(self.label.length + 1))),
    ),
    masked: user.discord && `…${user.discord.url.slice(-4)}`,
    ntfy: topic && {
      topic: topic.pathname.split("/").at(-1),
      // What a friend types in ntfy as another server: none for ntfy.sh, its default.
      server: topic.host === "ntfy.sh" ? null : topic.origin,
      app: `ntfy://${topic.host}${topic.pathname}${topic.protocol === "http:" ? "?secure=false" : ""}`,
    },
  };
}

/** Whether the friend finished setting up: a test arrived on a place. */
const confirmed = (user) => confirmedUser(user, ntfy);

const PHONES = ["iphone", "android", "other"];
/** The device a friend picked by hand, from a link or carried in a form, kept through the setup. */
const askedPhone = (params) => (PHONES.includes(params?.get("phone")) ? params.get("phone") : null);
/** The page-notification steps' address, with the device picked by hand. */
const guidePath = (params) => `/alerts?via=page${askedPhone(params) ? `&phone=${askedPhone(params)}` : ""}`;
/** A place's own screen, with the device picked by hand. */
const placePath = (id, params) => `/alerts?place=${encodeURIComponent(id)}${askedPhone(params) ? `&phone=${askedPhone(params)}` : ""}`;
/** Whether the page's script asked for JSON rather than a screen. */
const wantsJson = (request) => (request.headers.get("accept") ?? "").includes("application/json");

// The browsers inside other apps (Facebook, Messenger, Instagram, LINE, WeChat, Snapchat, TikTok, LinkedIn, Google, an Android web view).
const IN_APP = /FBAN|FBAV|FB_IAB|Instagram|Messenger|\bLine\/|MicroMessenger|Snapchat|TikTok|musical_ly|LinkedInApp|\bGSA\/|; wv\)/;

// iPadOS names itself a Mac; the page's script sets the seatgoblin-ipad cookie on one, whose touch screen gives it away.
const ipad = (request) =>
  /Macintosh/.test(request.headers.get("user-agent") ?? "") &&
  /(?:^|;\s*)seatgoblin-ipad=1(?:;|$)/.test(request.headers.get("cookie") ?? "");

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
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /OPR\//.test(agent)
      ? "Opera"
      : /Firefox\//.test(agent)
        ? "Firefox"
        : /Chrome\//.test(agent)
          ? "Chrome"
          : /Safari\//.test(agent)
            ? "Safari"
            : "Browser";
  const system = /Macintosh|Mac OS X/.test(agent)
    ? "Mac"
    : /Windows/.test(agent)
      ? "Windows"
      : /CrOS/.test(agent)
        ? "Chromebook"
        : /Linux/.test(agent)
          ? "Linux"
          : "computer";
  return { kind: "other", label: `${browser} on ${system}` };
}

// Where the day ends last: no date still open anywhere is refused before the zone is known.
const LAST_ZONE = "Etc/GMT+12";

const providerOf = (shop) => shop.provider ?? detectProvider(String(shop.shop));
const isFood = (shop) => Boolean(PROVIDERS[providerOf(shop)]?.dateless);
/** The time zone a watch's days and pauses are in, as the config gives it. */
const zoneOf = (shop) => shop.timezone || PROVIDERS[providerOf(shop)]?.timezone || DEFAULT_ZONE;
/** The time zone a pause of everything is in: the friend's first area's, else their first watch's, with none the default. */
const friendZone = (raw) => {
  const shop = raw.shops.find(isFood) ?? raw.shops[0];
  return shop ? zoneOf(shop) : DEFAULT_ZONE;
};
// An entry's id is its index and a hash of all it holds, so one changed or
// stopped meanwhile, in another tab too, matches nothing.
const idOf = (shop, i) => `${i}.${watchKey(shop)}`;
const indexOf = (raw, id) => raw.shops.findIndex((shop, i) => idOf(shop, i) === id);

/** The places a watch chose that are set up, by name: where its alerts go instead of the usual places, or null. */
const ownPlaces = (shop, alerts) => {
  const names = alerts.places.filter((place) => place.ready && shop.alerts?.includes(place.id)).map((place) => place.name);
  return names.length ? names : null;
};

/** A sight without the offers of shops the friend hid, counted as if never found. */
function unhidden(sight, hidden) {
  if (!sight || !hidden.size) return sight;
  const items = sight.items.filter((item) => !hidden.has(item.vendorId));
  return { ...sight, items, total: sight.total - (sight.items.length - items.length) };
}

/** Whether every date a restaurant names is before its own today: nothing is left to check. */
const datesPassed = (shop, now) => {
  const today = localParts(now, zoneOf(shop)).date;
  return (shop.targets ?? []).every((target) => !target.days && (target.to ?? target.date) < today);
};

/**
 * The friend's watches as the pages show them, each with what the runner last
 * saw of that exact version, its own places, its name (an area's own, with
 * the place it is at), its alert times and its pause.
 */
function watchesView(entry, raw, alerts) {
  const now = Date.now();
  const hidden = friendOf(entry.user).hidden;
  return raw.shops.map((shop, i) => {
    const kind = isFood(shop) ? "food" : "table";
    const site = PROVIDERS[providerOf(shop)]?.label ?? "The site";
    const sight = runner.sight(entry.id, shop);
    return {
      id: idOf(shop, i),
      kind,
      name: shop.label || shop.name || shop.shop,
      place: shop.label ? shop.name : null,
      text: summary(kind, fieldsOf(shop)),
      site,
      sight: kind === "food" ? unhidden(sight, hidden) : sight,
      to: ownPlaces(shop, alerts),
      when: shop.window ? `Alerts ${windowText(shop.window)}` : null,
      paused: pausedAt(shop.paused, now) ? pauseText(shop.paused, now, zoneOf(shop)) : null,
      past: kind === "table" && datesPassed(shop, now),
    };
  });
}

/** Until when everything the friend watches is paused, in words, or null. */
const pausedAll = (user, raw) => (pausedAt(user.paused, Date.now()) ? pauseText(user.paused, Date.now(), friendZone(raw)) : null);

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

/**
 * The form fields that show a stored entry; with `alerts`, where its alerts
 * go: a watch whose chosen places are all gone opens on the usual places,
 * where its alerts go now.
 */
function fieldsOf(shop, alerts) {
  const own = shop.alerts?.filter((id) => alerts?.places.some((place) => place.ready && place.id === id)) ?? [];
  const fields = new URLSearchParams({ alerts: own.length ? "chosen" : "usual" });
  for (const id of own) fields.append("alerts-to", id);
  if (isFood(shop)) {
    const [lat, lon] = shop.shop.split(",");
    // The place's words are its name: unchanged, they keep its coordinates.
    for (const [name, value] of [
      ["place", shop.name ?? ""],
      ["picked", shop.name ?? ""],
      ["lat", lat],
      ["lon", lon],
      ["picked-at", shop.shop],
    ])
      fields.set(name, value);
    preset(fields, "radius", String(shop.radius), RADII.map(String));
    if (shop.filter?.maxPrice) preset(fields, "price", String(shop.filter.maxPrice), PRICES.map(String));
    else fields.set("price", "any");
    if (shop.label) fields.set("label", shop.label);
    windowFields(fields, shop.window);
    return fields;
  }
  const targets = shop.targets ?? [];
  const target = targets[0] ?? {};
  fields.set("name", shop.name ?? "");
  fields.set("party", String(shop.partySize));
  for (const day of target.weekdays ?? []) fields.append("weekdays", day);
  const time = Object.keys(TIMES).find((key) => TIMES[key][0] === (target.after ?? "") && TIMES[key][1] === (target.before ?? ""));
  fields.set("time", time ?? "custom");
  fields.set("after", target.after ?? "");
  fields.set("before", target.before ?? "");
  fields.set("span", target.from ? "range" : "list");
  if (target.days) preset(fields, "ahead", String(target.days), AHEAD.map(String));
  else fields.set("ahead", "dates");
  if (target.from)
    [
      ["from-date", target.from],
      ["to-date", target.to],
    ].forEach(([name, value]) => fields.set(name, value));
  for (const { date } of targets) if (date) fields.append("dates", date);
  if (shop.timezone) fields.set("timezone", shop.timezone);
  return fields;
}

/** An area's alert times as its form shows them; any time opens on weekdays from 9:00 to 17:00, should the friend choose. */
function windowFields(fields, window) {
  fields.set("when", window ? "custom" : "any");
  for (const day of window ? (window.weekdays ?? WEEKDAYS) : WEEKDAYS.slice(0, 5)) fields.append("alert-days", day);
  fields.set("alert-after", window?.after ?? "09:00");
  fields.set("alert-before", window?.before ?? "17:00");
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
const titleCase = (slug) =>
  slug
    .split(/[-_]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
// One line of display text: no control characters, as a place's words arrive from a form.
const oneLine = (value) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/\p{C}/gu, "")
    .trim();
const field = (fields, name) => (fields.get(name) ?? "").trim();
const choice = (fields, name) => (fields.get(name) === "custom" ? field(fields, `${name}-custom`) : field(fields, name));

/** A pasted restaurant link: the site it is from and the restaurant it names, or a plain refusal. */
function restaurantLink(value) {
  check(value, "Paste a link to the restaurant's page.", "url");
  check(
    URL.canParse(value) && new URL(value).protocol === "https:",
    "Paste the whole link from the address bar, starting with https://.",
    "url",
  );
  const provider = detectProvider(value);
  check(provider, "That link isn't from a booking site this page knows.", "url", true);
  const api = PROVIDERS[provider];
  check(!api.dateless, "That's a food-offer link. Add discounted food nearby instead.", "url");
  check(LINK_PROVIDERS.includes(provider), `This page can't watch ${api.label} links.`, "url", true);
  let shop;
  try {
    shop = api.parseShop({ shop: value }).shop;
  } catch {
    check(
      false,
      `That doesn't look like a ${api.label} restaurant page. Open the restaurant on ${api.label} and copy the link from the address bar.`,
      "url",
    );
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
    return {
      link: { url: String(shop.shop), api: { label, timezone: true } },
      refused: { message: "This page can't watch this link any more. You can stop watching it." },
    };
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
  const dated = fields.get("ahead") === "dates";
  check(dated || wholeNumber(ahead, 1, MAX_DAYS_AHEAD), `Days ahead must be a whole number from 1 to ${MAX_DAYS_AHEAD}.`, aheadField);
  for (const key of ["after", "before"])
    check(!(key === "after" ? after : before) || validClock(key === "after" ? after : before), "Times must look like 18:30.", key);
  check(!after || !before || after < before, "End time must be after start time.", "before");
  check(!timezone || validTimezone(timezone), "Pick a time zone from the list.", "timezone");
  check(
    timezone || link.api.timezone || link.api.usualCountry,
    "Pick the restaurant's time zone: the city or region it is in.",
    "timezone",
  );
  const weekdays = fields.getAll("weekdays").filter((day) => WEEKDAYS.includes(day));
  const days = weekdays.length && weekdays.length < WEEKDAYS.length ? { weekdays: WEEKDAYS.filter((day) => weekdays.includes(day)) } : {};
  const times = { ...(after && { after }), ...(before && { before }) };
  let targets = [{ days: Number(ahead), ...days, ...times }];
  if (dated) {
    // Today by the restaurant's clock, as the watcher counts its dates.
    const today = localParts(Date.now(), typeof link.api.timezone === "string" ? link.api.timezone : timezone || DEFAULT_ZONE).date;
    if (fields.get("span") === "range") {
      const [from, to] = [field(fields, "from-date"), field(fields, "to-date")];
      check(isCalendarDate(from), "Pick the first date.", "from-date");
      check(isCalendarDate(to), "Pick the last date.", "to-date");
      check(to >= from, "The last date can't be before the first.", "to-date");
      check(to >= today, "Pick dates from today on.", "to-date");
      // A range that began is kept from today, so an edit of one under way saves.
      targets = [{ from: from < today ? today : from, to, ...days, ...times }];
    } else {
      // A list of dates is those days, whatever the weekdays say.
      const dates = [
        ...new Set(
          fields
            .getAll("dates")
            .map((date) => date.trim())
            .filter(Boolean),
        ),
      ].sort();
      check(dates.length, "Pick a date.", "dates");
      check(dates.length <= MAX_DATES && dates.every(isCalendarDate), "Pick dates from the calendar.", "dates");
      // A date that passed is dropped, so an edit of a list under way saves.
      check(dates.at(-1) >= today, "Pick dates from today on.", "dates");
      targets = dates.filter((date) => date >= today).map((date) => ({ date, ...times }));
    }
  }
  return {
    provider: link.provider,
    shop: link.url,
    name: name || link.named,
    partySize: Number(party),
    targets,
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
  check(
    decimal(radius) >= MIN_RADIUS_KM && decimal(radius) <= MAX_RADIUS_KM,
    `Distance must be from ${MIN_RADIUS_KM} to ${MAX_RADIUS_KM} km.`,
    customField("radius"),
  );
  check(!price || wholeNumber(price, 1, 100_000), "The highest price must be a whole number of crowns.", customField("price"));
  areaOwn(fields);
  if (!latText && !lonText) {
    check(place, "Type an address or area, or use your location.", "place");
    return { search: place };
  }
  check(
    picked || !place,
    "You typed an address and coordinates. Clear the address to use the coordinates, or clear the coordinates to look the address up.",
    "place",
  );
  const [exactLat, exactLon] = [decimal(latText), decimal(lonText)];
  check(Number.isFinite(exactLat) && Number.isFinite(exactLon), "Latitude and longitude must be numbers, like 50.08 and 14.44.", "lat");
  check(validCoordinates(exactLat, exactLon), "Latitude goes from -90 to 90 and longitude from -180 to 180, like 50.08 and 14.44.", "lat");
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
    ...areaOwn(fields),
  };
}

/** An area's own name and alert times from its form, checked before the place is looked up. */
function areaOwn(fields) {
  const label = oneLine(fields.get("label"));
  check(label.length <= LABEL_MAX, `A name can be at most ${LABEL_MAX} characters.`, "label");
  if (fields.get("when") !== "custom") return { ...(label && { label }) };
  const days = WEEKDAYS.filter((day) => fields.getAll("alert-days").includes(day));
  const [after, before] = [field(fields, "alert-after"), field(fields, "alert-before")];
  check(days.length, "Pick the days alerts may come.", "alert-days");
  check(validClock(after) && validClock(before), "Pick a start and an end time.", "alert-after");
  check(after < before, "Alerts can't run past midnight: pick an end time after the start.", "alert-before");
  return { ...(label && { label }), window: { ...(days.length < WEEKDAYS.length && { weekdays: days }), after, before } };
}

/**
 * Where a watch's alerts go, from its form: its own places (those set up of
 * the ones ticked), null for the usual places, undefined when the form didn't
 * offer the choice.
 */
function placesFrom(fields, alerts) {
  if (!fields.has("alerts")) return undefined;
  if (fields.get("alerts") !== "chosen") return null;
  const ids = fields.getAll("alerts-to").filter((id) => alerts.places.some((place) => place.ready && place.id === id));
  check(ids.length, "Tick where this watch's alerts go, or send them to the usual places.", "alerts");
  return ids;
}

/** An edited entry: what the form shows replaced, everything else it holds kept. */
function merged(old, built) {
  const next = { ...old, ...built };
  if (built.provider === "nesnezeno") {
    for (const key of ["filter", "label", "window"]) if (!built[key]) delete next[key];
    return next;
  }
  const [first = {}, ...rest] = old.targets ?? [];
  const { days, weekdays, after, before, ...kept } = first;
  // Certain dates, before or now, are what the form shows: all of them.
  next.targets = days && built.targets[0].days ? [{ ...kept, ...built.targets[0] }, ...rest] : built.targets;
  // The form shows the time zone only where the site has none; there, none chosen is none.
  if (!built.timezone && !PROVIDERS[built.provider].timezone) delete next.timezone;
  return next;
}

/** The screen of a form, as first shown or with a refusal. */
function formScreen(status, entry, token, { kind, id, fields, error, link, name }) {
  const raw = id === undefined ? null : readWatchList(entry.dir);
  const shop = raw?.shops[indexOf(raw, id)];
  // A watch's pause is its Edit screen's.
  const paused = pausedAt(shop?.paused, Date.now()) ? pauseText(shop.paused, Date.now(), zoneOf(shop)) : null;
  const model = {
    csrf: csrfFor(token),
    id,
    fields,
    error,
    name,
    confirmed: confirmed(entry.user),
    alerts: alertsView(entry.user, entry.request),
    paused,
  };
  if (kind === "food") return screen(status, renderFood, { ...model, hidden: friendOf(entry.user).hidden.size }, { map: true });
  const chosen = fields.get("timezone");
  const zone =
    typeof link.api.timezone === "string"
      ? link.api.timezone
      : chosen && validTimezone(chosen)
        ? chosen
        : link.api.usualCountry
          ? DEFAULT_ZONE
          : LAST_ZONE;
  return screen(status, renderTable, {
    ...model,
    site: link.api.label,
    link: link.url,
    timezones: link.api.timezone ? null : TIMEZONES,
    usualCountry: link.api.usualCountry ?? null,
    // A watch saved before its zone was asked for runs on the default until it is picked.
    zoneInUse: shop && !link.api.timezone && !shop.timezone ? DEFAULT_ZONE : null,
    today: localParts(Date.now(), zone).date,
  });
}

// The form fields a places screen carries along to its next post; the place itself is what it asks.
const CARRIED = [
  "radius",
  "radius-custom",
  "price",
  "price-custom",
  "alerts",
  "alerts-to",
  "label",
  "when",
  "alert-days",
  "alert-after",
  "alert-before",
];

async function placesScreen(entry, token, { fields, id, query }) {
  let found = null;
  let refusal = null;
  try {
    found = await lookup.search(entry.id, query);
  } catch (err) {
    if (!(err instanceof LookupRefusal)) throw err;
    if (err.code === "short")
      return formScreen(400, entry, token, { kind: "food", id, fields, error: { message: LOOKUP.short, field: "place" } });
    refusal = LOOKUP[err.code];
  }
  return screen(200, renderPlaces, {
    csrf: csrfFor(token),
    id,
    action: id === undefined ? "/offers/add" : "/edit",
    query,
    places: found,
    refusal,
    carried: CARRIED.flatMap((name) => fields.getAll(name).map((value) => [name, value])),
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
  const saved = (shop, at, key) =>
    confirmed(entry.user) ? done(`/${tabOf(kind)}?watch=${encodeURIComponent(idOf(shop, at))}`, key) : done("/alerts", "first");
  let shop;
  try {
    const built = kind === "table" ? restaurantFrom(fields, link) : offerFrom(fields);
    if (built.search) return placesScreen(entry, token, { fields, id, query: built.search });
    shop = old ? merged(old, built) : built;
    const own = placesFrom(fields, alertsView(entry.user, entry.request));
    if (own) shop.alerts = own;
    else if (own === null) delete shop.alerts;
    // The same form sent twice, as a page without its script can: the first
    // one saved it, and where its alerts go, an area's name and its alert
    // times are as the last one said.
    const again = old ? -1 : raw.shops.findIndex((other) => watchKey(other) === watchKey(shop));
    if (again !== -1) {
      const next = { ...raw.shops[again] };
      for (const key of ["label", "window", ...(own === undefined ? [] : ["alerts"])]) {
        if (shop[key]) next[key] = shop[key];
        else delete next[key];
      }
      if (JSON.stringify(next) !== JSON.stringify(raw.shops[again]))
        saveWatchList(entry.dir, { ...raw, shops: raw.shops.with(again, next) });
      return saved(next, again, "added");
    }
    // Compared as the config names shops, so two links to one restaurant are
    // one, and as rounded spots, so an area saved before matches a new one near it.
    const spot = (name) => (kind === "food" ? name.split(",").map(Number).map(approximate).join(",") : name);
    const same = spot(PROVIDERS[shop.provider].parseShop(shop).shop);
    const others = raw.shops.filter((_, i) => i !== index);
    const watched = (others.length ? validateHosted({ ...raw, shops: others }, entry.dir).shops : []).filter(
      (other) => other.provider === shop.provider,
    );
    if (kind === "food" && old && spot(old.shop) === same) {
      // An area edited where it was is never refused for a neighbour it
      // already had: should that one hold the rounded spot, it keeps its own.
      if (watched.some((other) => other.shop === same)) shop.shop = old.shop;
    } else {
      check(
        !watched.some((other) => spot(other.shop) === same),
        kind === "food" ? "You're already watching that spot." : "You're already watching that restaurant.",
      );
    }
    saveWatchList(entry.dir, { ...raw, shops: old ? raw.shops.with(index, shop) : [...raw.shops, shop] });
  } catch (err) {
    const error = err instanceof Invalid ? { message: err.message, field: err.field } : { message: plainError(err) };
    return formScreen(400, entry, token, { kind, id, fields, error, link, name: old?.label || old?.name });
  }
  log.info("watch-list-saved", { user: entry.id, change: old ? `${kind}-edited` : `${kind}-added` });
  return saved(shop, old ? index : raw.shops.length, old ? "saved" : "added");
}

/**
 * The alerts screen: every place with its switch; or one place's own screen
 * (`place`: its test, setup and removal); or the steps that turn on this
 * browser's notifications or another device's (`via` "page").
 */
function alertsScreen(status, entry, token, { request, form, place, via, notice, error, tested, trouble, where, failed = [] } = {}) {
  const view = alertsView(entry.user, request);
  // The places a test just didn't reach are marked as failing ones are.
  const alerts = { ...view, places: view.places.map((one) => (failed.includes(one.name) ? { ...one, failing: true } : one)) };
  const known = place === "ntfy" || place === "discord" || alerts.places.some((one) => one.id === place);
  const raw = readWatchList(entry.dir);
  return screen(status, renderAlerts, {
    csrf: csrfFor(token),
    alerts,
    counts: counts(raw),
    paused: pausedAll(entry.user, raw),
    watching: raw.shops.length > 0,
    place: known ? place : null,
    via: via === "page" && pushable && !known ? "page" : null,
    ...phoneOf(request, form),
    pushable,
    publicKey: pushKeys.publicKey,
    // The friend's own sign-in link, on to the steps: for their other device, as a code or to copy.
    link: `${url.origin}/i/${token}?to=alerts`,
    where: ["here", "phone", "another"].includes(where) ? where : null,
    notice,
    error,
    // What the test the question is about went to: only that one can be confirmed from here.
    tested: known && tested && tested === testedTarget(entry.user, place) ? tested : null,
    trouble,
  });
}

/**
 * One quick test to each of `list`, a friend's places, at once: `{ place, ok,
 * gone }` for each. A device its push service no longer knows leaves the
 * list (`gone`); a place that refuses otherwise is marked failing until a
 * message goes through.
 */
function testPlaces(entry, list) {
  return Promise.all(
    list.map(async (place) => {
      let gone = false;
      const callbacks = {
        ttl: 5 * 60,
        gone: (d) => {
          gone = Boolean(dropDevice(entry.dir, (other) => other.id === d.id && other.endpoint === d.endpoint, "gone"));
          if (gone) log.info("push-device-gone", { user: entry.id, device: d.id });
        },
        failed: (d) => markFailing(entry.dir, d.endpoint, true),
        delivered: (d) => markFailing(entry.dir, d.endpoint, false),
      };
      const way = !place.spec.push && place.kind;
      try {
        await createNotifier(
          buildTargets(pushSpec(place.spec, push, callbacks), undefined, { attempts: 1, timeoutMs: 5000, redirect: "error" }),
        ).send([TEST]);
      } catch (err) {
        // A target's error names it and a status, never its URL.
        log.warn("test-alert-failed", { user: entry.id, error: err.message });
        if (way) markFailing(entry.dir, way, true);
        return { place, ok: false, gone };
      }
      if (way) markFailing(entry.dir, way, false);
      return { place, ok: true, gone: false };
    }),
  );
}

const TEST = embed({ title: "SeatGoblin test", description: "It works. Your table and food alerts will arrive here.", color: COLORS.slot });

// A 410 tells the page's script to drop the browser's address and make a fresh one; this is said only when that failed too.
const DEAD = "Notifications on this device stopped working and couldn't be started again. Try again later, or use another place in Alerts.";

/**
 * A device is set up and on once its push service took a test: its owner has
 * just allowed notifications there, so nothing is left for them to confirm. An
 * ntfy topic takes a test whether or not anyone listens, so there they say so.
 */
function turnedOn(entry, token, id) {
  if (confirmPlace(entry.dir, token, id, id)?.counted) log.info("alerts-confirmed", { user: entry.id, place: "device" });
}

/** A browser's subscription from a form, or null. */
const subscriptionFrom = (form) => subscription({ endpoint: form.get("endpoint"), p256dh: form.get("p256dh"), auth: form.get("auth") });

/** Another friend's record of a browser is dropped: its notifications belong to whoever turned them on last. */
function claimBrowser(entry, sub) {
  for (const other of readUsers(data)) {
    if (other.id === entry.id || other.error) continue;
    const dropped =
      other.user.devices?.some((device) => device.endpoint === sub.endpoint) &&
      dropDevice(other.dir, (device) => device.endpoint === sub.endpoint, "moved");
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
  const alerts = alertsView(entry.user, request);
  const watches = watchesView(entry, raw, alerts);
  const params = new URL(request.url).searchParams;
  return screen(
    200,
    renderTabs,
    {
      tab: tab ?? (watches.some((w) => w.kind === "food") || !watches.length ? "food" : "tables"),
      watches,
      area: params.get("area"),
      counts: counts(raw),
      alerts,
      // Asked once on a browser that is none of the friend's devices, while
      // alerts go elsewhere: never inside another app's browser, nor where a
      // device that is on has this one's name (an iPhone's Safari, beside its Home Screen icon),
      // nor while everything is paused or failing or a device stopped, whose own card leads.
      ask:
        pushable &&
        alerts.usual.length > 0 &&
        !alerts.failing &&
        !alerts.lost.length &&
        !pausedAll(entry.user, raw) &&
        !alerts.here.id &&
        !alerts.here.asked &&
        !alerts.usual.includes(deviceOf(request).label) &&
        !IN_APP.test(request.headers.get("user-agent") ?? ""),
      csrf: csrfFor(token),
      pushable,
      publicKey: pushKeys.publicKey,
      status: checkStatus(entry),
      now: Date.now(),
      every: runner.interval,
      notice: notice(request, watches),
      paused: pausedAll(entry.user, raw),
      hidden: friendOf(entry.user).hidden.size,
      // A shop just hidden, to undo.
      undo: params.get("done") === "hidden" ? ((entry.user.hidden ?? []).find((shop) => shop.id === params.get("shop")) ?? null) : null,
    },
    { photos: true },
  );
}

const ROUTES = {
  "GET /": (entry, token, request) => tabsScreen(entry, token, request),
  "GET /food": (entry, token, request) => tabsScreen(entry, token, request, "food"),
  "GET /tables": (entry, token, request) => tabsScreen(entry, token, request, "tables"),
  "GET /add": (entry, token, request) => {
    const from = new URL(request.url).searchParams.get("from");
    return screen(200, renderChoose, {
      counts: counts(readWatchList(entry.dir)),
      from: ["tables", "alerts"].includes(from) ? from : "food",
    });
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
    const fields = new URLSearchParams({ url: link.url, name: link.named, party: "2", time: "any", ahead: "30", span: "list" });
    return formScreen(200, entry, token, { kind: "table", fields, link });
  },
  "GET /add/food": (entry, token) => {
    const fields = new URLSearchParams({ radius: "5", price: "any" });
    windowFields(fields, undefined);
    return formScreen(200, entry, token, { kind: "food", fields });
  },
  "GET /edit": (entry, token, request) => {
    const raw = readWatchList(entry.dir);
    const id = new URL(request.url).searchParams.get("id") ?? "";
    const index = indexOf(raw, id);
    if (index === -1) return missing();
    const shop = raw.shops[index];
    const fields = fieldsOf(shop, alertsView(entry.user, request));
    if (isFood(shop)) return formScreen(200, entry, token, { kind: "food", id, fields, name: shop.label || shop.name });
    const { link, refused } = storedLink(shop);
    return formScreen(200, entry, token, { kind: "table", id, fields, link, error: refused, name: shop.name });
  },
  "GET /alerts": (entry, token, request) => {
    const params = new URL(request.url).searchParams;
    const done = params.get("done");
    const name = (id) => alertsView(entry.user, request).places.find((place) => place.id === id)?.name;
    const watches = Number(params.get("watches")) || 0;
    // Only the list's own screen marks the places a test missed, and a name both reached and missed counts as missed.
    const failed = done === "sent" && !params.has("place") && !params.has("via") ? params.getAll("failed") : [];
    const ok = params.getAll("ok").filter((one) => !failed.includes(one));
    const notices = {
      on: name(params.get("on")) && `${name(params.get("on"))} is on.`,
      removed: `Removed.${watches ? ` ${watches === 1 ? "A watch that sent its alerts only there now uses" : `${watches} watches that sent their alerts only there now use`} the usual places.` : ""}`,
      sent: ok.length ? `Test sent to ${and(ok.map(inSentence))}. Check that it arrived.` : null,
    };
    const missed = failed.length
      ? `It didn't reach ${and(failed.map(inSentence))}. Open ${failed.length === 1 ? "it" : "each"} below to check.`
      : null;
    return alertsScreen(200, entry, token, {
      request,
      place: params.get("place"),
      via: params.get("via"),
      // A test that reached some places and not others: one notice says both.
      notice: notices[done] && missed ? { text: notices[done], warn: missed } : (notices[done] ?? notice(request)),
      error:
        done === "unsent"
          ? { message: "Notifications are on, but the test didn't go through. Send another in a minute." }
          : missed && !notices[done]
            ? {
                message: `The test didn't reach ${and(failed.map(inSentence))}. Open ${failed.length === 1 ? "it" : "each"} below to check.`,
              }
            : null,
      failed,
      tested: done === "test" && (params.get("sent") ?? ""),
      trouble: params.has("trouble"),
      where: params.get("where"),
    });
  },
  // On to the iPhone's Home Screen steps, at the friend's own sign-in link: the address the icon will open.
  "GET /alerts/app": (entry, token) => respond(303, "", { referrer: "no-referrer", headers: { Location: `/i/${token}?app` } }),
  // This browser's notifications, turned on: saved, off until a test arrives, a test sent to it at once, and where the page goes next.
  "POST /alerts/device": async (entry, token, request, form) => {
    const sub = subscriptionFrom(form);
    if (!pushable || !sub)
      return json(400, { error: "This browser's notifications can't be used here. Try another browser, or another place in Alerts." });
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
    const next = `${placePath(added.device.id)}&sent=${added.device.id}`;
    lastTest.set(entry.id, Date.now());
    const [tested] = await testPlaces(
      { ...entry, user: added.user },
      places(added.user, ntfy).filter((place) => place.id === added.device.id),
    );
    // Refused outright, it has already left the list, and the browser makes a fresh address.
    if (tested?.gone) return json(410, { error: DEAD });
    if (tested?.ok) turnedOn(entry, token, added.device.id);
    return json(200, { device: added.device.id, next: `${next}&done=${tested?.ok ? "test" : "unsent"}` });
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
  // A device the server dropped, no longer reported on the page.
  "POST /alerts/lost/dismiss": (entry, token, request, form) => {
    if (!dismissLost(entry.dir, token)) return gone();
    const back = form.get("back");
    return respond(303, "", { headers: { Location: back === "alerts" ? "/alerts" : back === "tables" ? "/tables" : "/food" } });
  },
  // The address box's suggestions: same origin and signed in, so no other site spends the lookup's allowance.
  "GET /places": async (entry, token, request) => {
    try {
      return json(200, { places: await lookup.search(entry.id, new URL(request.url).searchParams.get("q")) });
    } catch (err) {
      if (!(err instanceof LookupRefusal)) throw err;
      return json(LOOKUP_STATUS[err.code], { error: LOOKUP[err.code] });
    }
  },
  // The name of the area around the browser's location, which the page's script has already rounded.
  "GET /places/reverse": async (entry, token, request) => {
    const params = new URL(request.url).searchParams;
    try {
      return json(200, { place: await lookup.reverse(entry.id, decimal(params.get("lat") ?? ""), decimal(params.get("lon") ?? "")) });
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
  // A pause of one watch (`id`) or of everything: until tomorrow, for a week, until resumed; "none" resumes.
  "POST /pause": (entry, token, request, form) => {
    const raw = readWatchList(entry.dir);
    const id = form.get("id");
    const index = id === null ? null : indexOf(raw, id);
    if (index === -1) return missing();
    const choice = form.get("for") ?? "";
    const until = choice === "none" ? null : pauseFor(choice, Date.now(), index === null ? friendZone(raw) : zoneOf(raw.shops[index]));
    if (until === null && choice !== "none") return respond(400, "Bad request\n", { type: "text/plain; charset=utf-8" });
    const key = until === null ? "resumed" : "paused";
    log.info("alerts-paused", { user: entry.id, watch: index !== null, paused: until !== null });
    if (index !== null) {
      const { paused, ...shop } = raw.shops[index];
      saveWatchList(entry.dir, { ...raw, shops: raw.shops.with(index, until === null ? shop : { ...shop, paused: until }) });
      return done(`/${tabOf(isFood(shop) ? "food" : "table")}?watch=${encodeURIComponent(id)}`, key);
    }
    if (!pauseAll(entry.dir, token, until)) return gone();
    const back = form.get("back");
    return done(back === "food" || back === "tables" ? `/${back}` : "/alerts", key);
  },
  // Hidden shops: those of an area (`area`) to hide, and every one hidden, to show again.
  "GET /hidden": (entry, token, request) => {
    const params = new URL(request.url).searchParams;
    const raw = readWatchList(entry.dir);
    const index = indexOf(raw, params.get("area") ?? "");
    const shop = index === -1 || !isFood(raw.shops[index]) ? null : raw.shops[index];
    const hidden = Array.isArray(entry.user.hidden) ? entry.user.hidden : [];
    const ids = friendOf(entry.user).hidden;
    // An area's shops with offers now, once each, by the id they are hidden by.
    const shops = new Map(
      (shop ? (runner.sight(entry.id, shop)?.items ?? []) : [])
        .filter((item) => item.vendorId && !ids.has(item.vendorId))
        .map((item) => [item.vendorId, item.vendor]),
    );
    return screen(200, renderHidden, {
      csrf: csrfFor(token),
      hidden,
      area: shop && {
        id: idOf(shop, index),
        name: shop.label || shop.name,
        shops: [...shops].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      },
      notice: notice(request),
    });
  },
  "POST /hide": (entry, token, request, form) => {
    const id = form.get("vendor") ?? "";
    const area = form.get("area");
    let saved;
    try {
      saved = hideShop(entry.dir, token, id, form.get("name"));
    } catch (err) {
      if (!(err instanceof HostedRefusal)) throw err;
      if (err.code !== "hidden") return respond(400, "Bad request\n", { type: "text/plain; charset=utf-8" });
      return done(area ? `/hidden?area=${encodeURIComponent(area)}` : "/food", "full");
    }
    if (!saved) return gone();
    log.info("shop-hidden", { user: entry.id });
    return done(area ? `/hidden?area=${encodeURIComponent(area)}` : `/food?shop=${encodeURIComponent(id)}`, "hidden");
  },
  "POST /unhide": (entry, token, request, form) => {
    if (!showShop(entry.dir, token, form.get("vendor") ?? "")) return gone();
    log.info("shop-shown", { user: entry.id });
    const back = form.get("back");
    return done(back === null ? "/food" : `/hidden${back ? `?area=${encodeURIComponent(back)}` : ""}`, "shown");
  },
  // A place on or off for every watch without places of its own. One no test arrived on yet is set up first, on its own screen.
  "POST /alerts/switch": (entry, token, request, form) => {
    const id = form.get("place") ?? "";
    const on = form.get("on") === "1";
    const switched = switchPlace(entry.dir, token, id, on);
    if (!switched) return gone();
    const place = places(switched.user, ntfy).find((one) => one.id === id);
    const next = on && place && !place.confirmed ? placePath(id) : "/alerts";
    if (switched.changed) log.info("alerts-switched", { user: entry.id, place: place?.kind, on });
    if (wantsJson(request))
      return json(200, {
        on: Boolean(place?.on),
        next: next === "/alerts" ? null : next,
        off: !places(switched.user, ntfy).some((one) => one.on),
      });
    return respond(303, "", { headers: { Location: next } });
  },
  // A place gone for good, and from every watch that chose it.
  "POST /alerts/remove": (entry, token, request, form) => {
    const removed = removePlace(entry.dir, token, form.get("place") ?? "");
    if (removed) log.info("alerts-removed", { user: entry.id, watches: removed.watches });
    return respond(303, "", { headers: { Location: `/alerts?done=removed${removed?.watches ? `&watches=${removed.watches}` : ""}` } });
  },
  // A friend's own topic, made once and kept while they have it, off until a test arrives on it.
  "POST /alerts/ntfy": (entry, token, request, form) => {
    const saved = updateUser(entry.dir, token, (user) =>
      user.ntfy && places({ ntfy: user.ntfy }, ntfy).length
        ? user
        : { ...user, ntfy: { url: newNtfyTopic(ntfy), on: false, confirmed: false } },
    );
    if (!saved) return gone();
    log.info("alerts-saved", { user: entry.id, alerts: "ntfy" });
    return done(placePath("ntfy", form), "ntfy");
  },
  // A new webhook is a new place: off until a test arrives on it.
  "POST /alerts/discord": (entry, token, request, form) => {
    let webhook;
    try {
      webhook = discordWebhook(form.get("webhook") ?? "");
    } catch (err) {
      return alertsScreen(400, entry, token, { request, form, place: "discord", error: { message: err.message, field: "webhook" } });
    }
    const saved = updateUser(entry.dir, token, (user) =>
      user.discord?.url === webhook ? user : { ...user, discord: { url: webhook, on: false, confirmed: false } },
    );
    if (!saved) return gone();
    log.info("alerts-saved", { user: entry.id, alerts: "discord" });
    return done(placePath("discord"), "discord");
  },
  // One quick attempt per place: the friend is waiting on the answer. One place, from its own screen, then asks whether it arrived; else every place that is on.
  "POST /alerts/test": async (entry, token, request, form) => {
    const id = form.get("place");
    const alerts = alertsView(entry.user, request);
    const all = places(entry.user, ntfy);
    const list = id ? all.filter((place) => place.id === id) : all.filter((place) => place.on);
    const error = (message) =>
      alertsScreen(400, { ...entry, user: findUser(data, token)?.user ?? entry.user }, token, {
        request,
        form,
        place: id,
        error: { message },
      });
    if (!list.length) return error(id ? "That isn't on your list any more." : "Switch a place on first.");
    if (Date.now() - (lastTest.get(entry.id) ?? 0) < TEST_COOLDOWN_MS) return error("Wait a few seconds before sending another test.");
    lastTest.set(entry.id, Date.now());
    const results = await testPlaces(entry, list);
    const name = (place) => alerts.places.find((one) => one.id === place.id)?.name ?? place.label;
    if (results.some((result) => result.ok)) log.info("test-alert", { user: entry.id });
    if (!id) {
      const query = results.map(({ place, ok }) => `&${ok ? "ok" : "failed"}=${encodeURIComponent(name(place))}`).join("");
      return respond(303, "", { headers: { Location: `/alerts?done=sent${query}` } });
    }
    const [{ place, ok, gone: dropped }] = results;
    if (ok && place.spec.push && !place.confirmed) turnedOn(entry, token, id);
    if (ok) return done(`${placePath(id, form)}&sent=${encodeURIComponent(testedTarget(entry.user, id))}`, "test");
    // A device whose test once arrived: the page's own "stopped" notice says it.
    const device = entry.user.devices?.find((one) => one.id === id);
    if (dropped && (device?.confirmed || device?.confirmedBefore)) return respond(303, "", { headers: { Location: "/alerts" } });
    return error(
      dropped
        ? `${place.label} doesn't accept notifications any more, so it was removed. Turn them on again there.`
        : place.kind === "discord"
          ? "The test didn't go through. Check that the Discord webhook still exists."
          : "The test didn't go through. Try again in a minute.",
    );
  },
  // The friend saw the test arrive: the place it went to is set up and on, if it is still what the test went to.
  "POST /alerts/confirm": (entry, token, request, form) => {
    const id = form.get("place") ?? "";
    const result = confirmPlace(entry.dir, token, id, form.get("sent") ?? "");
    if (!result) return gone();
    if (!result.counted) {
      return alertsScreen(409, { ...entry, user: result.user }, token, {
        request,
        form,
        place: id,
        error: { message: "This changed since that test. Send a new one." },
      });
    }
    log.info("alerts-confirmed", { user: entry.id, place: places(result.user, ntfy).find((one) => one.id === id)?.kind });
    return respond(303, "", { headers: { Location: `/alerts?done=on&on=${encodeURIComponent(id)}` } });
  },
  // Asked once on a browser that isn't one of the friend's devices: either answer is kept for this browser.
  "POST /alerts/ask": (entry, token, request, form) => {
    const yes = form.get("answer") === "yes";
    const back = form.get("back") === "tables" ? "/tables" : "/food";
    const cookie = `seatgoblin-asked=${yes ? "yes" : "no"}; Path=/; SameSite=Strict; Max-Age=34560000${secure ? "; Secure" : ""}`;
    return respond(303, "", { headers: { Location: yes ? "/alerts?via=page&where=here" : back, "Set-Cookie": cookie } });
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
  if (!entry) return current && !signedIn ? gone() : notFound(request);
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
    return respond(200, renderContinue(nonce, `/i/${token}?${query ? `${query}&` : ""}continue`, !again), {
      nonce,
      referrer: "no-referrer",
    });
  }
  if (signedIn && signedIn.id !== entry.id) {
    // strict-origin: the posted switch keeps a real Origin, and no Referer carries this path.
    return respond(
      200,
      renderSwitch({ nonce, csrf: csrfFor(current), current: signedIn.user.name, next: entry.user.name, invite: token }),
      { nonce, referrer: "strict-origin" },
    );
  }
  if (app && pushable) {
    return respond(
      200,
      renderAppStart({
        nonce,
        manifest: `/i/${token}/manifest.webmanifest`,
        look: lookOf(request.headers.get("user-agent") ?? "", ipad(request)),
      }),
      { nonce, referrer: "no-referrer", headers: { "Set-Cookie": cookie(token) } },
    );
  }
  return respond(200, renderContinue(nonce, next), { nonce, referrer: "no-referrer", headers: { "Set-Cookie": cookie(token) } });
}

/** The Home Screen app's manifest: it starts at the friend's own sign-in link, so it is theirs alone. */
function appManifest(request, token) {
  if (!pushable || !token || !findUser(data, token)) return notFound(request);
  return respond(200, manifest(`/i/${token}?app`), { type: "application/manifest+json; charset=utf-8", referrer: "no-referrer" });
}

/** Whoever the cookie's token names; no id comes from the request. */
function visitor(request) {
  const token = sessionToken(request);
  return { token, entry: token && findUser(data, token) };
}

/** The answer to a request that is no friend's. */
function signedOut(request) {
  if (sessionToken(request)) return gone();
  // A page opened with no sign-in at all, as from an icon added to the Home Screen from it: what to do instead.
  // A form posted from a page whose sign-in is gone says so, as that page would now.
  return request.method === "GET" || wantsPage(request)
    ? screen(request.method === "GET" ? 404 : 403, ({ nonce }) => renderSignedOut(nonce))
    : notFound(request);
}

async function handle(request) {
  if (!knownHost(request.headers.get("host"))) return respond(400, "Unknown host\n", { type: "text/plain; charset=utf-8" });
  const { pathname } = new URL(request.url);
  if (request.method === "GET" && pathname.startsWith("/i/")) {
    const [token, file, ...more] = pathname.slice(3).split("/");
    if (file === undefined) return invite(request, token);
    return file === "manifest.webmanifest" && !more.length ? appManifest(request, token) : notFound(request);
  }
  // The service worker is the same for everyone, and is asked for afresh so a
  // new one takes over; it may load the notification's icon and badge.
  if (request.method === "GET" && pathname === "/sw.js" && pushable) {
    return new Response(SERVICE_WORKER, {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
        "Content-Security-Policy": "default-src 'none'; img-src 'self'",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  if (request.method === "GET" && pathname === "/manifest.webmanifest") return appManifest(request, sessionToken(request));
  // The map's script and style are the same for everyone, and each path changes with its file.
  const asset = request.method === "GET" && ASSETS.find((file) => file.path === pathname);
  if (asset)
    return new Response(asset.bytes, {
      headers: { "Content-Type": asset.type, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
    });
  const route = ROUTES[`${request.method} ${pathname}`];
  if (!route) return notFound(request);
  let form = null;
  if (request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return forbidden();
    if (!(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) return forbidden();
    // Nobody signed in: their body is never read, so a stranger can't fail one into the log.
    if (!visitor(request).entry) return signedOut(request);
    try {
      form = new URLSearchParams(await request.text());
    } catch {
      // Too large, or dropped on the way.
      return respond(413, "Too large\n", { type: "text/plain; charset=utf-8" });
    }
  }
  // Looked up once the body is in, so a link replaced meanwhile is not honoured.
  const { token, entry } = visitor(request);
  if (!entry) return signedOut(request);
  if (form && !sameSecret(form.get("csrf") ?? "", csrfFor(token))) return forbidden();
  // A list that can't be read is the host's to fix; the runner logs why.
  if (!listReadable(entry.dir)) return screen(500, ({ nonce }) => renderBrokenList(nonce));
  // The request rides along for what names this browser's own device.
  return route({ ...entry, request }, token, request, form);
}

/** Whether a friend's watch list can be shown: none can. One the runner refuses still is, so its watches can be stopped. */
function listReadable(dir) {
  try {
    const { shops } = readWatchList(dir);
    return Array.isArray(shops) && shops.every((shop) => shop && typeof shop === "object" && !Array.isArray(shop));
  } catch {
    return false;
  }
}

// Built once before serving, so answering a failure has nothing left to fail on.
const FAILED_NONCE = randomBytes(16).toString("base64");
const FAILED_PAGE = renderFailed(FAILED_NONCE);
const failed = (request) =>
  wantsPage(request)
    ? respond(500, FAILED_PAGE, { nonce: FAILED_NONCE })
    : respond(500, "Something went wrong\n", { type: "text/plain; charset=utf-8" });

const server = Bun.serve({
  hostname: args.bind,
  port,
  maxRequestBodySize: 16 * 1024,
  // Never Bun's own error page, which shows source.
  development: false,
  // The error itself never reaches the friend: it may name a file.
  fetch: (request) =>
    handle(request).catch((err) => {
      log.error("request-failed", { error: String(err) });
      return failed(request);
    }),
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
runner
  .run()
  .then(
    () => log.error("runner-stopped", {}),
    (err) => log.error("runner-stopped", { error: String(err) }),
  )
  .finally(() => process.exit(1));
