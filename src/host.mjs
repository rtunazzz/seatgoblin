#!/usr/bin/env -S bun --no-env-file
// Hosted mode: one process serves each invited friend a private page for their
// own alert-only watch list, and watches every list together. docs/hosting.md
// owns what friends can and cannot do.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { cliArgs } from "./cli.mjs";
import { HOST } from "./commands.mjs";
import { createLogger } from "./log.mjs";
import { buildTargets, COLORS, createNotifier, embed } from "./notify.mjs";
import { PROVIDERS, detectProvider } from "./providers.mjs";
import { loopbackHost } from "./html.mjs";
import { MAX_PARTY, WEEKDAYS } from "./targets.mjs";
import { validClock, validTimezone } from "./time.mjs";
import { createHostRunner } from "./host-runner.mjs";
import { LookupRefusal, MIN_QUERY, createPlaceLookup, validCoordinates } from "./host-places.mjs";
import {
  AHEAD, FONT, PRICES, RADII, TIMES, renderAlerts, renderChoose, renderContinue, renderDeadInvite, renderFood, renderGone,
  renderHome, renderMissingWatch, renderPlaces, renderSwitch, renderTable, renderTableLink, summary,
} from "./host-page.mjs";
import {
  HostedRefusal, LINK_PROVIDERS, MAX_AREAS, MAX_DAYS_AHEAD, MAX_RADIUS_KM, MAX_RESTAURANTS, csrfFor, discordWebhook, findUser,
  inviteUser, newNtfyTopic, ntfyBase, readUsers, readWatchList, revokeUser, sameSecret, saveWatchList, targetSpec, updateUser,
  usersDir, validateHosted,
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
    console.error(`The previous link for ${args.name} no longer works.${invited.channelChanged ? " Their alert channel changed too: they need to subscribe again from their page." : ""}`);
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
    const alerts = user.discord ? "discord" : user.ntfy ? "ntfy" : "not set up";
    const watching = shops ? `${shops.length - areas} restaurants, ${areas} areas` : "unreadable config.json";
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
const runner = createHostRunner({ data, ntfy, log });

const places = createPlaceLookup({ log });

const secure = url.protocol === "https:";
// The __Host- prefix pins an https cookie to this host and path, so no sibling subdomain can set it.
const COOKIE = secure ? "__Host-seatgoblin" : "seatgoblin";
// A friend's test alerts, by user id: one per TEST_COOLDOWN_MS keeps a stuck
// button from flooding their channel or getting this server rate-limited.
const TEST_COOLDOWN_MS = 15_000;
const lastTest = new Map();
const TIMEZONES = Intl.supportedValuesOf("timeZone");
const SITES = LINK_PROVIDERS.map((name) => PROVIDERS[name].label);

const NOTICES = {
  ntfy: "Your alerts now go to your phone through ntfy.",
  discord: "Your alerts now go to that Discord channel.",
  test: "Test alert sent. It should arrive in a few seconds.",
  added: "Saved. You'll get an alert as soon as there's a match.",
  first: "Saved. Now choose where your alerts go, so they reach you.",
  saved: "Changes saved.",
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
  limited: "Too many address searches just now. Wait a minute, or enter coordinates instead.",
  down: "Address search isn't working right now. Enter coordinates instead, or try again later.",
};
const LOOKUP_STATUS = { short: 400, long: 400, limited: 429, down: 503 };

/** A refusal in plain words: a hosted rule by its code, a config rule by its own message. */
function plainError(err) {
  if (err instanceof HostedRefusal) return PLAIN[err.code];
  const message = err.message.replace(/^config: (?:shops\[\d+\][.:]?\s*)?/, "");
  return `That couldn't be saved: ${message}.`;
}

function respond(status, body, { nonce, type = "text/html; charset=utf-8", referrer = "same-origin", headers = {} } = {}) {
  const sources = nonce ? `style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; ` : "";
  return new Response(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; ${sources}font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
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

/** A rendered screen, with a fresh nonce for its style and script. */
function screen(status, render, model = {}) {
  const nonce = randomBytes(16).toString("base64");
  return respond(status, render({ ...model, nonce }), { nonce });
}

const json = (status, body) => respond(status, JSON.stringify(body), { type: "application/json; charset=utf-8" });
const notFound = () => respond(404, "Not found\n", { type: "text/plain; charset=utf-8" });
const forbidden = () => respond(403, "Forbidden\n", { type: "text/plain; charset=utf-8" });
const done = (where, key) => respond(303, "", { headers: { Location: `${where}?done=${key}` } });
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

/** What the pages show of where alerts go: the friend's own topic in full, a webhook masked. */
function alertsView(user) {
  const spec = targetSpec(user, ntfy);
  const own = user.ntfy && targetSpec({ ntfy: user.ntfy }, ntfy);
  const topicUrl = own && new URL(own.ntfy);
  return {
    kind: spec ? Object.keys(spec)[0] : null,
    masked: spec?.discord && `…${spec.discord.slice(-4)}`,
    ntfy: own && {
      topic: topicUrl.pathname.split("/").at(-1),
      server: topicUrl.host === "ntfy.sh" ? null : topicUrl.host,
      web: own.ntfy,
      app: `ntfy://${topicUrl.host}${topicUrl.pathname}${topicUrl.protocol === "http:" ? "?secure=false" : ""}`,
    },
  };
}

const isFood = (shop) => Boolean(PROVIDERS[shop.provider ?? detectProvider(String(shop.shop))]?.dateless);
// An entry's id is its index and a hash of all it holds, so one changed or
// stopped meanwhile, in another tab too, matches nothing.
const idOf = (shop, i) => `${i}.${createHash("sha256").update(JSON.stringify(shop)).digest("base64url").slice(0, 16)}`;
const indexOf = (raw, id) => raw.shops.findIndex((shop, i) => idOf(shop, i) === id);

function watchesView(raw) {
  return raw.shops.map((shop, i) => {
    const kind = isFood(shop) ? "food" : "table";
    return { id: idOf(shop, i), kind, name: shop.name || shop.shop, text: summary(kind, fieldsOf(shop)) };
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
  constructor(message, field) {
    super(message);
    this.field = field;
  }
}
const check = (ok, message, field) => {
  if (!ok) throw new Invalid(message, field);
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
  check(provider, `That link isn't from a booking site this page knows. It works with ${SITES.join(", ")}.`, "url");
  const api = PROVIDERS[provider];
  check(!api.dateless, "That's a food-offer link. Add discounted food nearby instead.", "url");
  check(LINK_PROVIDERS.includes(provider), `This page can't watch ${api.label} links. It works with ${SITES.join(", ")}.`, "url");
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
  check(!after || !before || after < before, "The earliest time must be before the latest time.", "after");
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
  check(decimal(radius) > 0 && decimal(radius) <= MAX_RADIUS_KM, `Distance must be more than 0 and at most ${MAX_RADIUS_KM} km.`, customField("radius"));
  check(!price || wholeNumber(price, 1, 100_000), "The highest price must be a whole number of crowns.", customField("price"));
  if (!latText && !lonText) {
    check(place, "Type an address or area, or use your location.", "place");
    return { search: place };
  }
  check(picked || !place, "You typed an address and coordinates. Clear the address to use the coordinates, or clear the coordinates to look the address up.", "place");
  const [lat, lon] = [decimal(latText), decimal(lonText)];
  check(validCoordinates(lat, lon), "Latitude and longitude must be numbers, like 50.0755 and 14.4378.", "lat");
  let name = `Near ${lat}, ${lon}`;
  if (picked) {
    if (place !== picked) {
      check(place, "Type an address or area, or use your location.", "place");
      return { search: place };
    }
    const [atLat, atLon] = pickedAt.split(",").map(decimal);
    // Coordinates typed over a picked place are the friend's own spot, not that place.
    if (atLat === lat && atLon === lon) name = place;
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
function formScreen(status, entry, token, { kind, id, fields, error, link }) {
  const model = { csrf: csrfFor(token), id, fields, error };
  if (kind === "food") return screen(status, renderFood, model);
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
    found = await places(entry.id, query);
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
    if (stored.refused) return formScreen(400, entry, token, { kind, id, fields, error: stored.refused, link });
  } else if (kind === "table") {
    try {
      link = restaurantLink(field(fields, "url"));
    } catch (err) {
      if (!(err instanceof Invalid)) throw err;
      return screen(400, renderTableLink, { url: field(fields, "url"), error: err, sites: SITES });
    }
  }
  try {
    const built = kind === "table" ? restaurantFrom(fields, link) : offerFrom(fields);
    if (built.search) return placesScreen(entry, token, { fields, id, query: built.search });
    const shop = old ? merged(old, built) : built;
    // Compared as the config names shops, so two links to one restaurant are one.
    const same = PROVIDERS[shop.provider].parseShop(shop).shop;
    const others = raw.shops.filter((_, i) => i !== index);
    const watched = others.length ? validateHosted({ ...raw, shops: others }, entry.dir).shops : [];
    check(!watched.some((other) => other.provider === shop.provider && other.shop === same), kind === "food" ? "You're already watching that spot." : "You're already watching that restaurant.");
    saveWatchList(entry.dir, { ...raw, shops: old ? raw.shops.with(index, shop) : [...raw.shops, shop] });
  } catch (err) {
    const error = err instanceof Invalid ? { message: err.message, field: err.field } : { message: plainError(err) };
    return formScreen(400, entry, token, { kind, id, fields, error, link });
  }
  log.info("watch-list-saved", { user: entry.id, change: old ? `${kind}-edited` : `${kind}-added` });
  if (old) return done("/", "saved");
  return targetSpec(entry.user, ntfy) ? done("/", "added") : done("/alerts", "first");
}

function alertsScreen(status, entry, token, { via, notice, error } = {}) {
  const alerts = alertsView(entry.user);
  return screen(status, renderAlerts, {
    csrf: csrfFor(token),
    alerts,
    via: ["phone", "discord"].includes(via) ? via : alerts.kind === "discord" ? "discord" : "phone",
    notice,
    error,
  });
}

const notice = (request) => {
  const key = new URL(request.url).searchParams.get("done") ?? "";
  return Object.hasOwn(NOTICES, key) ? NOTICES[key] : null;
};

const ROUTES = {
  "GET /": (entry, token, request) => {
    const raw = readWatchList(entry.dir);
    return screen(200, renderHome, {
      name: entry.user.name,
      watches: watchesView(raw),
      counts: counts(raw),
      alerts: alertsView(entry.user),
      status: checkStatus(entry),
      notice: notice(request),
    });
  },
  "GET /add": (entry) => screen(200, renderChoose, { counts: counts(readWatchList(entry.dir)) }),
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
  "GET /add/food": (entry, token) => formScreen(200, entry, token, { kind: "food", fields: new URLSearchParams({ radius: "3", price: "any" }) }),
  "GET /edit": (entry, token, request) => {
    const raw = readWatchList(entry.dir);
    const id = new URL(request.url).searchParams.get("id") ?? "";
    const index = indexOf(raw, id);
    if (index === -1) return missing();
    const shop = raw.shops[index];
    if (isFood(shop)) return formScreen(200, entry, token, { kind: "food", id, fields: fieldsOf(shop) });
    const { link, refused } = storedLink(shop);
    return formScreen(200, entry, token, { kind: "table", id, fields: fieldsOf(shop), link, error: refused });
  },
  "GET /alerts": (entry, token, request) => alertsScreen(200, entry, token, { via: new URL(request.url).searchParams.get("via"), notice: notice(request) }),
  // The address box's suggestions: same origin and signed in, so no other site spends the lookup's allowance.
  "GET /places": async (entry, token, request) => {
    try {
      return json(200, { places: await places(entry.id, new URL(request.url).searchParams.get("q")) });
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
    raw.shops.splice(index, 1);
    saveWatchList(entry.dir, raw);
    log.info("watch-list-saved", { user: entry.id, change: "removed" });
    return done("/", "removed");
  },
  // A friend's own topic, made once: switching back from Discord keeps the one their phone follows.
  "POST /alerts/ntfy": (entry, token) => {
    const saved = updateUser(entry.dir, token, ({ discord, ...user }) => ({
      ...user,
      ntfy: user.ntfy && targetSpec({ ntfy: user.ntfy }, ntfy) ? user.ntfy : newNtfyTopic(ntfy),
    }));
    if (!saved) return gone();
    log.info("alerts-saved", { user: entry.id, alerts: "ntfy" });
    return done("/alerts", "ntfy");
  },
  "POST /alerts/discord": (entry, token, request, form) => {
    let webhook;
    try {
      webhook = discordWebhook(form.get("webhook") ?? "");
    } catch (err) {
      return alertsScreen(400, entry, token, { via: "discord", error: { message: err.message } });
    }
    if (!updateUser(entry.dir, token, (user) => ({ ...user, discord: webhook }))) return gone();
    log.info("alerts-saved", { user: entry.id, alerts: "discord" });
    return done("/alerts", "discord");
  },
  // One quick attempt: the friend is waiting on the answer.
  "POST /alerts/test": async (entry, token) => {
    const spec = targetSpec(entry.user, ntfy);
    const error = (message) => alertsScreen(400, entry, token, { error: { message } });
    if (!spec) return error("Your alerts have nowhere to go yet.");
    if (Date.now() - (lastTest.get(entry.id) ?? 0) < TEST_COOLDOWN_MS) return error("Give it a few seconds before sending another test alert.");
    lastTest.set(entry.id, Date.now());
    try {
      await createNotifier(buildTargets(spec, undefined, { attempts: 1, timeoutMs: 5000, redirect: "error" })).send([embed({
        title: "Test alert from SeatGoblin",
        description: "It works. Alerts for your restaurants and food offers will arrive here.",
        color: COLORS.slot,
      })]);
    } catch (err) {
      // A target's error names it and a status, never its URL.
      log.warn("test-alert-failed", { user: entry.id, error: err.message });
      return error(spec.discord
        ? "The test alert didn't go through. Check that the Discord webhook still exists, or switch where your alerts go."
        : "The test alert didn't go through. Try again in a minute.");
    }
    log.info("test-alert", { user: entry.id });
    return done("/alerts", "test");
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
  if (!entry) return current && !signedIn ? gone() : notFound();
  const nonce = randomBytes(16).toString("base64");
  // Opened from another site, the link arrives without the SameSite=Strict
  // cookie, so whoever is signed in here cannot be seen: it sets nothing and
  // opens itself again from this origin, cookie included. A browser that still
  // calls that cross-site gets a link to press, never another refresh. Without
  // Sec-Fetch-Site (an older browser, an in-app view, curl) the link signs in
  // as before, rather than lock those friends out.
  if (["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site"))) {
    const again = new URL(request.url).searchParams.has("continue");
    return respond(200, renderContinue(nonce, `/i/${token}?continue`, !again), { nonce, referrer: "no-referrer" });
  }
  if (signedIn && signedIn.id !== entry.id) {
    // strict-origin: the posted switch keeps a real Origin, and no Referer carries this path.
    return respond(200, renderSwitch({ nonce, csrf: csrfFor(current), current: signedIn.user.name, next: entry.user.name, invite: token }), { nonce, referrer: "strict-origin" });
  }
  return respond(200, renderContinue(nonce, "/"), { nonce, referrer: "no-referrer", headers: { "Set-Cookie": cookie(token) } });
}

async function handle(request) {
  if (!knownHost(request.headers.get("host"))) return respond(400, "Unknown host\n", { type: "text/plain; charset=utf-8" });
  const { pathname } = new URL(request.url);
  if (request.method === "GET" && pathname.startsWith("/i/")) return invite(request, pathname.slice(3));
  // The font is the same for everyone, and its path changes with it.
  if (request.method === "GET" && pathname === FONT.path) {
    return new Response(FONT.bytes, { headers: { "Content-Type": "font/woff2", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" } });
  }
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
  if (!entry) return token ? gone() : notFound();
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
