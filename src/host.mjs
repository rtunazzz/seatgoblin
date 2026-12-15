#!/usr/bin/env -S bun --no-env-file
// Hosted mode: one process serves each invited friend a private page for their
// own alert-only watch list, and watches every list together. docs/hosting.md
// owns what friends can and cannot do.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { cliArgs } from "./cli.mjs";
import { HOST } from "./commands.mjs";
import { clockWindow } from "./embeds.mjs";
import { createLogger } from "./log.mjs";
import { buildTargets, COLORS, createNotifier, embed } from "./notify.mjs";
import { PROVIDERS, detectProvider } from "./providers.mjs";
import { loopbackHost } from "./html.mjs";
import { MAX_PARTY, WEEKDAYS } from "./targets.mjs";
import { validClock, validTimezone } from "./time.mjs";
import { createHostRunner } from "./host-runner.mjs";
import { renderContinue, renderDeadInvite, renderGone, renderPage, renderSwitch } from "./host-page.mjs";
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

const secure = url.protocol === "https:";
// The __Host- prefix pins an https cookie to this host and path, so no sibling subdomain can set it.
const COOKIE = secure ? "__Host-seatgoblin" : "seatgoblin";
// A friend's test alerts, by user id: one per TEST_COOLDOWN_MS keeps a stuck
// button from flooding their channel or getting this server rate-limited.
const TEST_COOLDOWN_MS = 15_000;
const lastTest = new Map();
const TIMEZONES = Intl.supportedValuesOf("timeZone");
const SITES = LINK_PROVIDERS.map((name) => PROVIDERS[name].label);
// Sites with no time zone of their own; their restaurants may name one.
const ZONED_SITES = LINK_PROVIDERS.filter((name) => !PROVIDERS[name].timezone).map((name) => PROVIDERS[name].label);

const NOTICES = {
  ntfy: ["Your alerts now go to your phone through ntfy.", "alerts"],
  discord: ["Your alerts now go to that Discord channel.", "alerts"],
  test: ["Test alert sent. It should arrive in a few seconds.", "alerts"],
  restaurant: ["Added. You'll get an alert when a table opens up.", "restaurants"],
  offer: ["Added. You'll get an alert when an offer shows up nearby.", "offers"],
  removed: ["Removed.", null],
};

const PLAIN = {
  booking: "This page only sends alerts; it can't book anything.",
  shape: "That couldn't be saved. Reload the page and try again.",
  site: "This page can't watch that site.",
  restaurants: `You can watch at most ${MAX_RESTAURANTS} restaurants. Remove one first.`,
  areas: `You can watch at most ${MAX_AREAS} areas. Remove one first.`,
  radius: `Distance can be at most ${MAX_RADIUS_KM} km.`,
  days: `A restaurant can be watched at most ${MAX_DAYS_AHEAD} days ahead.`,
  checks: "That's more than one list can check every few minutes. Try fewer days ahead, or remove a restaurant first.",
};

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
      "Content-Security-Policy": `default-src 'none'; ${sources}base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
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

const notFound = () => respond(404, "Not found\n", { type: "text/plain; charset=utf-8" });
const forbidden = () => respond(403, "Forbidden\n", { type: "text/plain; charset=utf-8" });
const done = (key) => respond(303, "", { headers: { Location: `/?done=${key}${NOTICES[key][1] ? `#${NOTICES[key][1]}` : ""}` } });
const cookie = (token) => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000${secure ? "; Secure" : ""}`;

/** For a browser whose sign-in no longer works: the link was replaced or revoked. */
function gone() {
  const nonce = randomBytes(16).toString("base64");
  return respond(404, renderGone(nonce), { nonce });
}

/** The Host header names this server: the public host, or loopback for a local proxy. */
const knownHost = (header) => header?.toLowerCase() === url.host || loopbackHost(header);

function sessionToken(request) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === COOKIE) return value.join("=");
  }
  return null;
}

/** What the page shows of where alerts go: the friend's own topic in full, a webhook masked. */
function alertsView(user) {
  const spec = targetSpec(user, ntfy);
  if (spec?.discord) return { kind: "discord", masked: `…${spec.discord.slice(-4)}` };
  if (!spec?.ntfy) return { kind: null };
  const topicUrl = new URL(spec.ntfy);
  return {
    kind: "ntfy",
    topic: topicUrl.pathname.split("/").at(-1),
    server: topicUrl.host === "ntfy.sh" ? null : topicUrl.host,
    web: spec.ntfy,
    app: `ntfy://${topicUrl.host}${topicUrl.pathname}${topicUrl.protocol === "http:" ? "?secure=false" : ""}`,
  };
}

/** The entries of a watch list as the page lists them; an id is its index and shop, so a stale one removes nothing. */
function entries(raw) {
  const restaurants = [];
  const offers = [];
  raw.shops.forEach((shop, i) => {
    const id = `${i}|${shop.shop}`;
    if (shop.provider === "nesnezeno") {
      const price = shop.filter?.maxPrice ? ` · up to ${shop.filter.maxPrice} Kč` : "";
      offers.push({ id, name: shop.name, summary: `Within ${shop.radius} km of ${shop.shop.replace(",", ", ")}${price}` });
      return;
    }
    const target = shop.targets?.[0] ?? {};
    const site = PROVIDERS[detectProvider(shop.shop)]?.label ?? "";
    const days = target.weekdays ? target.weekdays.map((day) => day[0].toUpperCase() + day.slice(1)).join(", ") : "any day";
    restaurants.push({ id, name: shop.name, summary: `${site} · ${shop.partySize} ${shop.partySize === 1 ? "person" : "people"} · next ${target.days} days · ${days} · ${clockWindow(target) ?? "any time"}` });
  });
  return { restaurants, offers };
}

function page(entry, token, { status = 200, notice, error, values = {} } = {}) {
  const nonce = randomBytes(16).toString("base64");
  return respond(status, renderPage({
    name: entry.user.name,
    csrf: csrfFor(token),
    nonce,
    alerts: alertsView(entry.user),
    ...entries(readWatchList(entry.dir)),
    notice,
    error,
    values,
    timezones: TIMEZONES,
    sites: SITES,
    zonedSites: ZONED_SITES,
  }), { nonce });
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
// A refusal with no field of its own lands on the form's first.
const FIRST_FIELD = { restaurant: "url", offer: "latitude" };
const wholeNumber = (value, min, max) => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;

function restaurantEntry(form) {
  const values = {
    url: form.get("url")?.trim() ?? "",
    name: form.get("name")?.trim() ?? "",
    party: form.get("party")?.trim() ?? "",
    days: form.get("days")?.trim() ?? "",
    weekdays: form.getAll("weekdays").filter((day) => WEEKDAYS.includes(day)),
    after: form.get("after")?.trim() ?? "",
    before: form.get("before")?.trim() ?? "",
    timezone: form.get("timezone")?.trim() ?? "",
  };
  const build = () => {
    check(values.url, "Paste a link to the restaurant's page.");
    check(URL.canParse(values.url) && new URL(values.url).protocol === "https:", "Paste the whole link from the address bar, starting with https://.");
    const provider = detectProvider(values.url);
    check(provider, `That link isn't from a booking site this page knows. It works with ${SITES.join(", ")}.`);
    const api = PROVIDERS[provider];
    check(!api.dateless, "That's a food-offer link. Add an area under Food offers near you instead.");
    check(LINK_PROVIDERS.includes(provider), `This page can't watch ${api.label} links. It works with ${SITES.join(", ")}.`);
    let shop;
    try {
      shop = api.parseShop({ shop: values.url }).shop;
    } catch {
      check(false, `That doesn't look like a ${api.label} restaurant page. Open the restaurant on ${api.label} and copy the link from the address bar.`);
    }
    // A numeric id says nothing in an alert; a slug reads as the restaurant's name.
    check(values.name || !/^\d+$/.test(shop), "Give this restaurant a name, so your alerts say which one it is.", "name");
    check(wholeNumber(values.party, 1, MAX_PARTY), `People must be a whole number from 1 to ${MAX_PARTY}.`, "party");
    check(wholeNumber(values.days, 1, MAX_DAYS_AHEAD), `Days ahead must be a whole number from 1 to ${MAX_DAYS_AHEAD}.`, "days");
    for (const key of ["after", "before"]) check(!values[key] || validClock(values[key]), "Times must look like 18:30.", key);
    check(!values.after || !values.before || values.after < values.before, "The earliest time must be before the latest time.", "after");
    check(!values.timezone || validTimezone(values.timezone), "Pick a time zone from the list.", "timezone");
    check(values.name.length <= 80, "The name can be at most 80 characters.", "name");
    const target = { days: Number(values.days) };
    if (values.weekdays.length && values.weekdays.length < WEEKDAYS.length) target.weekdays = values.weekdays;
    if (values.after) target.after = values.after;
    if (values.before) target.before = values.before;
    return {
      provider,
      shop: values.url,
      name: values.name || shop.split(/[-_]+/).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" "),
      partySize: Number(values.party),
      targets: [target],
      // A platform with its own zone keeps it.
      ...(values.timezone && !api.timezone && { timezone: values.timezone }),
    };
  };
  return { values, build, duplicate: "You're already watching that restaurant." };
}

function offerEntry(form) {
  const values = {
    latitude: form.get("latitude")?.trim() ?? "",
    longitude: form.get("longitude")?.trim() ?? "",
    radius: form.get("radius")?.trim() ?? "",
    price: form.get("price")?.trim() ?? "",
    name: form.get("name")?.trim() ?? "",
  };
  const build = () => {
    // A decimal comma, as Czech keyboards type it, is a decimal point.
    const number = (value) => (/^-?\d+(?:[.,]\d+)?$/.test(value) ? Number(value.replace(",", ".")) : NaN);
    const [lat, lon, radius] = [number(values.latitude), number(values.longitude), number(values.radius)];
    check(Math.abs(lat) <= 90 && Math.abs(lon) <= 180, "Latitude and longitude must be numbers, like 50.0755 and 14.4378.");
    check(radius > 0 && radius <= MAX_RADIUS_KM, `Distance must be more than 0 and at most ${MAX_RADIUS_KM} km.`, "radius");
    check(!values.price || wholeNumber(values.price, 1, 100_000), "Max price must be a whole number of crowns, or left empty.", "price");
    check(values.name.length <= 80, "The name can be at most 80 characters.", "area-name");
    return {
      provider: "nesnezeno",
      shop: `${lat},${lon}`,
      name: values.name || `Near ${lat}, ${lon}`,
      radius,
      targets: [],
      ...(values.price && { filter: { maxPrice: Number(values.price) } }),
    };
  };
  return { values, build, duplicate: "You're already watching that spot." };
}

/** Add an entry from `form`; a refusal re-renders the page with the friend's values and the reason. */
function add(entry, token, form, kind) {
  const { values, build, duplicate } = (kind === "restaurant" ? restaurantEntry : offerEntry)(form);
  try {
    const shop = build();
    const raw = readWatchList(entry.dir);
    // Compared as the config names shops, so two links to one restaurant are one.
    const same = PROVIDERS[shop.provider].parseShop(shop).shop;
    const watched = raw.shops.length ? validateHosted(raw, entry.dir).shops : [];
    check(!watched.some((other) => other.provider === shop.provider && other.shop === same), duplicate);
    saveWatchList(entry.dir, { ...raw, shops: [...raw.shops, shop] });
  } catch (err) {
    const message = err instanceof Invalid ? err.message : plainError(err);
    return page(entry, token, { status: 400, error: { form: kind, message, field: err.field ?? FIRST_FIELD[kind] }, values: { [kind]: values } });
  }
  log.info("watch-list-saved", { user: entry.id, change: `${kind}-added` });
  return done(kind);
}

const ROUTES = {
  "GET /": (entry, token, request) => {
    const key = new URL(request.url).searchParams.get("done");
    return page(entry, token, { notice: Object.hasOwn(NOTICES, key ?? "") ? NOTICES[key][0] : null });
  },
  // A friend's own topic, made once: switching back from Discord keeps the one their phone follows.
  "POST /alerts/ntfy": (entry, token) => {
    const saved = updateUser(entry.dir, token, ({ discord, ...user }) => ({
      ...user,
      ntfy: user.ntfy && targetSpec({ ntfy: user.ntfy }, ntfy) ? user.ntfy : newNtfyTopic(ntfy),
    }));
    if (!saved) return gone();
    log.info("alerts-saved", { user: entry.id, alerts: "ntfy" });
    return done("ntfy");
  },
  "POST /alerts/discord": (entry, token, request, form) => {
    let webhook;
    try {
      webhook = discordWebhook(form.get("webhook") ?? "");
    } catch (err) {
      return page(entry, token, { status: 400, error: { form: "alerts", message: err.message, field: "webhook" } });
    }
    if (!updateUser(entry.dir, token, (user) => ({ ...user, discord: webhook }))) return gone();
    log.info("alerts-saved", { user: entry.id, alerts: "discord" });
    return done("discord");
  },
  // One quick attempt: the friend is waiting on the answer.
  "POST /alerts/test": async (entry, token) => {
    const spec = targetSpec(entry.user, ntfy);
    const error = (message) => page(entry, token, { status: 400, error: { form: "alerts", message } });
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
    return done("test");
  },
  "POST /restaurants/add": (entry, token, request, form) => add(entry, token, form, "restaurant"),
  "POST /offers/add": (entry, token, request, form) => add(entry, token, form, "offer"),
  "POST /remove": (entry, token, request, form) => {
    const raw = readWatchList(entry.dir);
    const index = raw.shops.findIndex((shop, i) => `${i}|${shop.shop}` === form.get("id"));
    if (index !== -1) {
      raw.shops.splice(index, 1);
      saveWatchList(entry.dir, raw);
      log.info("watch-list-saved", { user: entry.id, change: "removed" });
    }
    return done("removed");
  },
  // Signing in as another friend's link only ever happens from this server's own button.
  "POST /switch": (entry, token, request, form) => {
    const next = form.get("invite") ?? "";
    if (!findUser(data, next)) {
      const nonce = randomBytes(16).toString("base64");
      return respond(404, renderDeadInvite(nonce, entry.user.name), { nonce });
    }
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
