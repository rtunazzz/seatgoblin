// The real `seatgoblin-cli host` in a child process. Its preload keeps every
// fetch on a loopback hub, which stands in for ntfy, Discord and the providers.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { preloadFile } from "./helpers/preload.mjs";
import { guardSuite, OFFLINE, readChild, serveHub } from "./helpers/offline.mjs";
import { stripTags } from "../src/html.mjs";
import { renderHome, renderPlaces } from "../src/host-page.mjs";
import { readUsers, validateHosted } from "../src/host-store.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRELOAD = preloadFile(OFFLINE);
const PUBLIC = "http://alerts.test";
const WEBHOOK = "https://discord.com/api/webhooks/123456/webhook-secret-token";

// How the command is started: from the checkout, on a clean env plus `env`.
// With no arguments, `script` runs in place of the command.
function start(args, env = {}, script = path.join(root, "tools/cli.mjs")) {
  return spawn(process.execPath, ["--no-env-file", "--import", PRELOAD, script, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}
const cli = (args) => readChild(start(["host", ...args]));

// Before the server starts: the preload holds in it, or no test here runs.
await guardSuite([["the host server's --import", (file, env) => readChild(start([], env, file)), { cwd: root }]]);

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-host-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const feature = (lon, lat, properties) => ({ type: "Feature", geometry: { type: "Point", coordinates: [lon, lat] }, properties: { countrycode: "CZ", ...properties } });
// Photon's answer to any words: two places in Prague, one with a name that is markup.
const PHOTON = JSON.stringify({
  type: "FeatureCollection",
  features: [
    feature(14.459067, 50.0961696, { name: "Karlín", district: "Praha 8", city: "Praha" }),
    feature(14.45, 50.09, { name: "<img src=x onerror=alert(1)>", city: "Praha" }),
    feature(13.4, 52.5, { name: "Karlin", city: "Berlin", countrycode: "DE" }),
  ],
});
// Alerts are accepted, Photon answers, and no provider is known.
const accept = (req, res) => {
  if (req.url.startsWith("/api/")) return res.writeHead(200, { "Content-Type": "application/json" }).end(PHOTON);
  res.writeHead(req.method === "POST" ? 200 : 404).end("{}");
};

/**
 * A running server over `data`, with a hub that answers by `answer`. It is
 * ready once it prints its address: no timer is waited on, as another suite
 * may have frozen them.
 */
async function serve(t, data, { url = PUBLIC, answer = accept } = {}) {
  const hub = await serveHub(answer);
  t.after(() => hub.close());
  const child = start(["host", "serve", "--dir", data, "--url", url, "--port", "0"], { FAKE_ORIGIN: hub.origin });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const port = await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const match = stdout.match(/^http:\/\/127\.0\.0\.1:(\d+)\/$/m);
      if (match) resolve(Number(match[1]));
    });
    child.on("exit", (code) => reject(new Error(`the server exited (${code}) before printing its address: ${stdout}${stderr}`)));
  });
  return { port, hub, child, output: () => stdout + stderr };
}

/** One request to the server, as a browser on PUBLIC sends it unless `headers` says otherwise. */
function request(server, route, { method = "GET", cookie, form, headers = {}, hold } = {}) {
  const body = form ? new URLSearchParams(form).toString() : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: server.port,
      path: route,
      method,
      headers: {
        Host: server.host ?? "alerts.test",
        ...(method === "POST" && { Origin: PUBLIC }),
        ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { "Content-Type": "application/x-www-form-urlencoded" }),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks), body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (hold) {
      req.setHeader("Content-Length", Buffer.byteLength(body));
      req.flushHeaders();
      hold.then(() => req.end(body));
    } else {
      req.end(body);
    }
  });
}

/** Invite `name` and open their link: their session cookie, CSRF value and token; with `alerts`, their own ntfy topic too. */
async function friend(server, data, name, { alerts = true } = {}) {
  const invited = await cli(["invite", "--dir", data, "--name", name, "--url", PUBLIC]);
  assert.equal(invited.code, 0, invited.stderr);
  const link = invited.stdout.trim();
  assert.match(link, /^http:\/\/alerts\.test\/i\/[A-Za-z0-9_-]{43}$/);
  const token = link.split("/i/")[1];
  const welcome = await request(server, `/i/${token}`);
  assert.equal(welcome.status, 200);
  assert.match(welcome.body, /http-equiv="refresh" content="0;url=\/"/);
  assert.equal(welcome.headers["referrer-policy"], "no-referrer", "the invite link's path never leaves in a Referer");
  const cookie = welcome.headers["set-cookie"][0];
  assert.match(cookie, /^seatgoblin=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/, "no Secure on an http address");
  const session = cookie.split(";")[0];
  const page = await request(server, "/", { cookie: session });
  assert.equal(page.status, 200);
  assert.match(page.body, /What do you want to watch\?/, "a first visit starts at the two choices");
  assert.doesNotMatch(page.body, /<form/, "and changes nothing");
  const csrf = (await request(server, "/add/food", { cookie: session })).body.match(/name="csrf" value="([^"]+)"/)[1];
  const dir = readUsers(data).find((entry) => entry.user.name === name).dir;
  const who = { token, cookie: session, csrf, dir, page: (route = "/") => request(server, route, { cookie: session }) };
  if (alerts) {
    const ntfy = await post(server, who, "/alerts/ntfy");
    assert.deepEqual([ntfy.status, ntfy.headers.location], [303, "/alerts?done=ntfy"]);
  }
  return who;
}

function post(server, who, route, fields = {}) {
  const form = new URLSearchParams(Object.entries(fields).flatMap(([name, value]) => [value].flat().map((one) => [name, String(one)])));
  form.set("csrf", who.csrf);
  return request(server, route, { method: "POST", cookie: who.cookie, form });
}
const restaurant = { url: "https://www.tablecheck.com/en/shops/sushi-ya/reserve", name: "Sushi <Ya>", party: "2", ahead: "14", weekdays: "fri", time: "custom", after: "18:00", before: "21:00" };
// A place as the address box picks it: its words and the coordinates they were picked for.
const picked = (label, lat, lon) => ({ place: label, picked: label, "picked-at": `${lat},${lon}`, lat: String(lat), lon: String(lon) });
const area = { ...picked("Karlín, Praha 8", 50.09617, 14.45907), radius: "3", price: "custom", "price-custom": "120" };
const errorOf = (body) => body.match(/<p class="error" role="alert">([^<]*)</)?.[1];
const focused = (body) => [...body.matchAll(/<(?:input|select) [^>]*id="([\w-]+)"[^>]* autofocus>/g)].map((m) => m[1]);
const watchIds = async (who) => [...(await who.page()).body.matchAll(/href="\/edit\?id=([^"]+)"/g)].map((m) => decodeURIComponent(m[1]));
const configOf = (who) => JSON.parse(fs.readFileSync(path.join(who.dir, "config.json"), "utf8"));
const unescape = (text) => text.replace(/&(lt|gt|quot|#39|amp);/g, (_, name) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", amp: "&" })[name]);
/** What a page's first form posts as a browser fills it: every named input, checked choices and the selected option. */
function formOf(body) {
  const html = body.match(/<form method="post"[\s\S]*?<\/form>/)[0];
  const fields = {};
  const add = (name, value) => (fields[name] = name in fields ? [fields[name], value].flat() : value);
  for (const [tag] of html.matchAll(/<input [^>]*>/g)) {
    const attr = (name) => tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1];
    if (!attr("name") || (["radio", "checkbox"].includes(attr("type")) && !/ checked\b/.test(tag))) continue;
    add(attr("name"), unescape(attr("value") ?? ""));
  }
  for (const [, name, options] of html.matchAll(/<select [^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) add(name, unescape(options.match(/<option selected>([^<]*)</)?.[1] ?? ""));
  return fields;
}

test("a friend's first restaurant, their alerts, an area by search, an edit and a stop: the files on disk are valid hosted configs", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice", { alerts: false });

  const home = await alice.page();
  assert.equal(home.headers["cache-control"], "no-store");
  assert.equal(home.headers["x-content-type-options"], "nosniff");
  assert.equal(home.headers["referrer-policy"], "same-origin");
  const csp = home.headers["content-security-policy"];
  assert.match(csp, /^default-src 'none'; style-src 'nonce-[^']+'; script-src 'nonce-[^']+'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'$/);
  assert.match(home.body, /Hi Alice/);
  assert.match(home.body, /<meta name="theme-color" content="#10231a" media="\(prefers-color-scheme: light\)"><meta name="theme-color" content="#17301f" media="\(prefers-color-scheme: dark\)">/);
  assert.match(home.body, /<a class="choice table" href="\/add\/table">/);
  assert.match(home.body, /<a class="choice food" href="\/add\/food">/);
  assert.equal(fs.statSync(path.join(data, "host.log")).mode & 0o777, 0o600);

  // The restaurant: its link first, then its details, named by the link.
  const linkScreen = await alice.page("/add/table");
  assert.match(linkScreen.body, /<form method="get" action="\/add\/table">/);
  assert.match(linkScreen.body, /TableCheck, Tabelog, Pocket Concierge, Resy, Dish Cult, RestaurantWeek, Zenchef\./);
  const details = await alice.page(`/add/table?url=${encodeURIComponent(restaurant.url)}`);
  assert.equal(details.status, 200);
  const nonce = details.headers["content-security-policy"].match(/'nonce-([^']+)'/)[1];
  assert.equal([...details.body.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag).join(), `<script nonce="${nonce}">`, "one script, nonce'd");
  assert.match(details.body, /id="name" [^>]*value="Sushi Ya"/);
  assert.match(details.body, /id="party" [^>]*max="20"/, "the form limits are the server's own");
  // A custom box hidden by its pills has no browser limits: a leftover value can never block a save.
  assert.match(details.body, /<input class="input" id="ahead-custom" name="ahead-custom" inputmode="numeric" value="">/);
  assert.match(details.body, /<select id="timezone"/, "TableCheck has no time zone of its own");
  assert.match(details.body, /You&#39;ll get an alert when Sushi Ya has a table for 2, any day, any time, in the next 30 days\./);
  const zoned = await alice.page(`/add/table?url=${encodeURIComponent("https://bookings.zenchef.com/results?rid=366142")}`);
  assert.match(zoned.body, /id="name" [^>]*value=""/, "a number names nothing");
  assert.doesNotMatch(zoned.body, /id="timezone"/, "Zenchef knows its own zone");

  // The first save, with nowhere to send alerts, goes on to setting them up.
  let res = await post(server, alice, "/restaurants/add", restaurant);
  assert.deepEqual([res.status, res.headers.location], [303, "/alerts?done=first"]);
  const first = await alice.page("/");
  assert.match(first.body, /Hi Alice/);
  assert.match(first.body, /I&#39;m not checking yet: your alerts have nowhere to go\./);
  assert.match(first.body, /<a class="dark" href="\/alerts">Set up alerts<\/a>/);
  res = await post(server, alice, "/alerts/ntfy");
  const alerts = await alice.page(res.headers.location);
  assert.match(alerts.body, /Your alerts now go to your phone through ntfy\./);
  const topic = alerts.body.match(/<code id="topic">(seatgoblin-[a-z2-7]{24})<\/code>/)[1];
  assert.match(alerts.body, new RegExp(`href="ntfy://ntfy\\.sh/${topic}"`));
  assert.match(alerts.body, new RegExp(`href="https://ntfy\\.sh/${topic}"`));
  assert.match(alerts.body, /<svg class="qr"/);
  assert.match((await alice.page("/")).body, /I&#39;m on it, Alice<\/h1><p>Not checked yet\. The first check is on its way\./);

  // The area, picked from the suggestions; a second save goes home.
  res = await post(server, alice, "/offers/add", area);
  assert.deepEqual([res.status, res.headers.location], [303, "/?done=added"]);
  const listed = (await alice.page("/?done=added")).body;
  assert.match(listed, /Saved\. You&#39;ll get an alert as soon as there&#39;s a match\./);
  assert.match(listed, /<strong>Sushi &lt;Ya&gt;<\/strong><span>Table for 2, Fri, 18:00 to 21:00, in the next 14 days<\/span>/);
  assert.match(listed, /<strong>Karlín, Praha 8<\/strong><span>Food within 3 km, up to 120 Kč<\/span>/);
  assert.match(listed, /Alerts go to your phone/);

  const raw = configOf(alice);
  assert.deepEqual(Object.keys(raw), ["shops"]);
  const cfg = validateHosted(raw, alice.dir);
  assert.deepEqual(cfg.shops.map((shop) => [shop.provider, shop.shop, shop.name, shop.booking.enabled]), [["tablecheck", "sushi-ya", "Sushi <Ya>", false], ["nesnezeno", "50.09617,14.45907", "Karlín, Praha 8", false]]);
  assert.deepEqual(raw.shops[0].targets, [{ days: 14, weekdays: ["fri"], after: "18:00", before: "21:00" }]);
  assert.deepEqual(raw.shops[1].filter, { maxPrice: 120 });
  const user = path.join(alice.dir, "user.json");
  assert.equal(fs.statSync(user).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(user, "utf8"), new RegExp(alice.token), "only the token's hash is kept");

  // Each watch opens its own edit screen, filled in.
  const [tableId, foodId] = await watchIds(alice);
  const editTable = await alice.page(`/edit?id=${encodeURIComponent(tableId)}`);
  assert.match(editTable.body, /<input type="checkbox" name="weekdays" value="fri" checked>/);
  assert.match(editTable.body, /<input type="radio" name="time" value="custom" checked>/);
  assert.match(editTable.body, /id="after" [^>]*value="18:00"/);
  // The browser never blocks a save or a stop, even on a hidden field: the server says what's wrong.
  assert.match(editTable.body, /<form method="post" action="\/edit" data-kind="table" novalidate>/);
  assert.match(editTable.body, /formaction="\/remove">Stop watching</);
  const editFood = await alice.page(`/edit?id=${encodeURIComponent(foodId)}`);
  assert.match(editFood.body, /id="place" [^>]*value="Karlín, Praha 8"/);
  assert.match(editFood.body, /<input type="radio" name="price" value="custom" checked>/);
  assert.match(editFood.body, /<input class="input" id="price-custom" name="price-custom" inputmode="numeric" value="120">/);
  assert.match(editFood.body, /<input class="input" id="radius-custom" name="radius-custom" inputmode="decimal" value="">/);
  assert.match(editFood.body, /<form method="post" action="\/edit" data-kind="food" novalidate>/);

  res = await post(server, alice, "/edit", { id: tableId, name: "Sushi Ya", party: "4", weekdays: ["fri", "sat"], time: "dinner", ahead: "custom", "ahead-custom": "45" });
  assert.deepEqual([res.status, res.headers.location], [303, "/?done=saved"]);
  assert.match((await alice.page()).body, /<strong>Sushi Ya<\/strong><span>Table for 4, Fri or Sat, 17:00 to 22:00, in the next 45 days<\/span>/);
  res = await post(server, alice, "/edit", { id: foodId, ...area, price: "any", radius: "custom", "radius-custom": "2,5" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.deepEqual(configOf(alice).shops.map((shop) => shop.shop), ["https://www.tablecheck.com/en/shops/sushi-ya/reserve", "50.09617,14.45907"]);
  assert.deepEqual(configOf(alice).shops[1], { provider: "nesnezeno", shop: "50.09617,14.45907", name: "Karlín, Praha 8", radius: 2.5, targets: [] }, "Any price takes the cap off");

  // Stop watching: the entry's own id; an empty list leaves no config.
  for (let left = 2; left; left--) {
    res = await post(server, alice, "/remove", { id: (await watchIds(alice))[0] });
    assert.deepEqual([res.status, res.headers.location], [303, "/?done=removed"]);
  }
  assert.equal(fs.existsSync(path.join(alice.dir, "config.json")), false);
  assert.match((await alice.page("/?done=removed")).body, /Stopped watching\.[\s\S]*What do you want to watch\?/);
  const list = await cli(["list", "--dir", data]);
  assert.match(list.stdout, /^Alice\talerts: ntfy\t0 restaurants, 0 areas\tinvited /m);
});

test("a refused form says why, keeps what was typed and lands on what to fix; the hosted limits hold for posts the page would not offer", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");
  assert.equal((await post(server, alice, "/restaurants/add", restaurant)).status, 303);

  let res = await post(server, alice, "/restaurants/add", restaurant);
  assert.equal(res.status, 400);
  assert.equal(errorOf(res.body), "You&#39;re already watching that restaurant.");
  assert.match(res.body, /value="Sushi &lt;Ya&gt;"/);
  assert.match(res.body, /<form method="post" action="\/restaurants\/add" data-kind="table" novalidate>/);
  for (const [fields, message, field] of [
    [{ name: "" , url: "https://bookings.zenchef.com/results?rid=366142" }, /^Give this restaurant a name/, "name"],
    [{ party: "21" }, /^People must be a whole number from 1 to 20\./, "party"],
    [{ ahead: "custom", "ahead-custom": "61" }, /^Days ahead must be a whole number from 1 to 60\./, "ahead-custom"],
    [{ after: "21:00", before: "18:00" }, /^The earliest time must be before the latest time\./, "after"],
    [{ after: "7pm" }, /^Times must look like 18:30\./, "after"],
    [{ time: "brunch" }, /^Pick a time\./],
    [{ timezone: "Mars/Olympus" }, /^Pick a time zone from the list\./, "timezone"],
  ]) {
    res = await post(server, alice, "/restaurants/add", { ...restaurant, url: "https://www.tablecheck.com/en/shops/other", ...fields });
    assert.equal(res.status, 400, JSON.stringify(fields));
    assert.match(errorOf(res.body), message);
    assert.deepEqual(focused(res.body), field ? [field] : [], "the friend lands on what to fix");
  }
  // A link that names no restaurant this page watches is refused on its own screen.
  for (const [url, message] of [
    ["https://www.example.com/sushi", /^That link isn&#39;t from a booking site this page knows/],
    ["http://www.tablecheck.com/en/shops/plain-http", /^Paste the whole link from the address bar, starting with https:\/\//],
    ["https://widget.guestplan.com/?ak=abc123", /^This page can&#39;t watch Guestplan links/],
    ["https://www.hotpepper.jp/strJ001234567/", /^This page can&#39;t watch Hot Pepper links/],
    ["https://shop.nesnezeno.eco/?latitude=50&longitude=14", /^That&#39;s a food-offer link/],
  ]) {
    res = await alice.page(`/add/table?url=${encodeURIComponent(url)}`);
    assert.equal(res.status, 400, url);
    assert.match(errorOf(res.body), message);
    assert.deepEqual(focused(res.body), ["url"]);
    res = await post(server, alice, "/restaurants/add", { ...restaurant, url });
    assert.equal(res.status, 400, url);
    assert.match(errorOf(res.body), message, "a post skipping the link screen is refused the same");
  }
  for (const [fields, message, field] of [
    [{ radius: "custom", "radius-custom": "26" }, "Distance must be more than 0 and at most 25 km.", "radius-custom"],
    [{ price: "custom", "price-custom": "12.5" }, "The highest price must be a whole number of crowns.", "price-custom"],
    [{ place: "", picked: "", "picked-at": "", lat: "", lon: "" }, "Type an address or area, or use your location.", "place"],
    [{ picked: "", "picked-at": "", lat: "", lon: "", place: "Ka" }, "Type at least 3 letters of an address or area.", "place"],
    [{ place: "", picked: "", lat: "91", lon: "14" }, "Latitude and longitude must be numbers, like 50.0755 and 14.4378.", "lat"],
    // Typed words never picked, and coordinates: neither is dropped for the other.
    [{ picked: "", "picked-at": "", lat: "50.1", lon: "14.4" }, "You typed an address and coordinates. Clear the address to use the coordinates, or clear the coordinates to look the address up.", "place"],
    [{ pick: `50.1,14.4,${"x".repeat(81)}` }, "That place&#39;s name is too long. Pick another, or enter coordinates.", "place"],
  ]) {
    res = await post(server, alice, "/offers/add", { ...area, ...fields });
    assert.equal(res.status, 400, JSON.stringify(fields));
    assert.equal(errorOf(res.body), message);
    assert.deepEqual(focused(res.body), [field]);
  }

  // A picked place's words are display text: control characters never reach the config.
  res = await post(server, alice, "/offers/add", { ...area, pick: "50.11,14.41,Ka\u0007rlín\u0000 8" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.equal(configOf(alice).shops.at(-1).name, "Karlín 8");

  // No 11th restaurant, and no list over 400 checks per cycle.
  const limits = await friend(server, data, "Limits");
  const long = { ...restaurant, ahead: "60", weekdays: [], time: "any" };
  for (let i = 0; i < 6; i++) assert.equal((await post(server, limits, "/restaurants/add", { ...long, url: `https://www.tablecheck.com/en/shops/long-${i}` })).status, 303);
  res = await post(server, limits, "/restaurants/add", { ...long, url: "https://www.tablecheck.com/en/shops/long-6" });
  assert.equal(res.status, 400);
  assert.match(errorOf(res.body), /^That&#39;s more than one list can check every few minutes/);
  // An edit is held to the same limit.
  const [firstId] = await watchIds(limits);
  res = await post(server, limits, "/edit", { ...long, id: firstId, ahead: "60", party: "2" });
  assert.equal(res.status, 303, "an unchanged edit fits");
  for (let i = 6; i < 10; i++) assert.equal((await post(server, limits, "/restaurants/add", { ...long, ahead: "custom", "ahead-custom": "1", url: `https://www.tablecheck.com/en/shops/short-${i}` })).status, 303);
  res = await post(server, limits, "/restaurants/add", { ...long, ahead: "custom", "ahead-custom": "1", url: "https://www.tablecheck.com/en/shops/eleventh" });
  assert.equal(errorOf(res.body), "You can watch at most 10 restaurants. Stop one first.");
  assert.equal(configOf(limits).shops.length, 10);
  assert.match((await limits.page("/add")).body, /<div class="choice table full">/, "a full list offers no more restaurants");
  assert.match((await limits.page()).body, /<span>Table for 2, any day, any time, today<\/span>/, "one day ahead is today, as the form says it");
  const shortId = (await watchIds(limits)).at(-1);
  res = await post(server, limits, "/edit", { ...long, id: shortId });
  assert.equal(res.status, 400);
  assert.match(errorOf(res.body), /^That&#39;s more than one list can check every few minutes/, "an edit cannot grow past the limit");
  assert.deepEqual(configOf(limits).shops.at(-1).targets, [{ days: 1 }]);

  // An unnamed restaurant with a readable link is named by it.
  res = await post(server, alice, "/restaurants/add", { ...restaurant, url: "https://www.tablecheck.com/en/shops/le-petit-bistro/reserve", name: "" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.equal(configOf(alice).shops.at(-1).name, "Le Petit Bistro");
});

test("an edit changes only what its form shows, refuses a duplicate, and a stale id is said plainly", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");
  // Written before this page had an address box, or by hand: a second target,
  // zones the form does or does not show, and an area named by its owner.
  const before = {
    shops: [
      { provider: "zenchef", shop: "https://bookings.zenchef.com/results?rid=366142", name: "Bistro", partySize: 2, timezone: "Europe/Prague", targets: [{ days: 7, after: "19:00" }, { days: 3, weekdays: ["sun"] }] },
      { provider: "nesnezeno", shop: "50.0755,14.4378", name: "Near home", radius: 3, targets: [], filter: { maxPrice: 120 } },
      { provider: "nesnezeno", shop: "49.1951,16.6068", name: "Near 49.1951, 16.6068", radius: 7.5, targets: [] },
      { provider: "tablecheck", shop: "https://www.tablecheck.com/en/shops/tokyo-bar/reserve", name: "Tokyo Bar", partySize: 2, timezone: "Asia/Tokyo", targets: [{ days: 14 }] },
    ],
  };
  validateHosted(before, alice.dir);
  fs.writeFileSync(path.join(alice.dir, "config.json"), JSON.stringify(before));
  const idAt = async (i) => (await watchIds(alice))[i];
  const editForm = async (i) => formOf((await alice.page(`/edit?id=${encodeURIComponent(await idAt(i))}`)).body);
  const listed = (await alice.page()).body;
  assert.match(listed, /<strong>Near home<\/strong><span>Food within 3 km, up to 120 Kč<\/span>/);
  assert.match(listed, /<strong>Bistro<\/strong><span>Table for 2, any day, from 19:00, in the next 7 days<\/span>/);
  const brnoForm = (await alice.page(`/edit?id=${encodeURIComponent(await idAt(2))}`)).body;
  assert.match(brnoForm, /<input type="radio" name="radius" value="custom" checked>/);
  assert.match(brnoForm, /id="radius-custom" [^>]*value="7.5"/);

  let res = await post(server, alice, "/edit", { ...(await editForm(0)), party: "3", time: "custom", after: "19:00", before: "" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.deepEqual(configOf(alice).shops[0], { ...before.shops[0], partySize: 3 });
  // The edit form as the page fills it, posted back: the area keeps its own name and spot.
  res = await post(server, alice, "/edit", { ...(await editForm(1)), radius: "5" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.deepEqual(configOf(alice).shops[1], { ...before.shops[1], radius: 5 });
  // A zone the form shows, cleared, is gone.
  const tokyo = await editForm(3);
  assert.equal(tokyo.timezone, "Asia/Tokyo");
  res = await post(server, alice, "/edit", { ...tokyo, timezone: "" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.deepEqual(configOf(alice).shops[3], (({ timezone, ...rest }) => rest)(before.shops[3]));

  // Two tabs on one watch: the older form, saved after the newer, is stale, whatever it keeps.
  const [tab1, tab2] = [await editForm(1), await editForm(1)];
  assert.equal((await post(server, alice, "/edit", { ...tab2, radius: "10" })).status, 303);
  res = await post(server, alice, "/edit", { ...tab1, price: "150" });
  assert.equal(res.status, 404);
  assert.deepEqual(configOf(alice).shops[1], { ...before.shops[1], radius: 10 });
  assert.equal((await post(server, alice, "/remove", tab1)).status, 404, "nor does it stop the watch");
  assert.equal(configOf(alice).shops.length, 4);

  // Coordinates typed over a picked place are not that place.
  res = await post(server, alice, "/edit", { ...(await editForm(1)), lat: "50.08" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.deepEqual([configOf(alice).shops[1].shop, configOf(alice).shops[1].name], ["50.08,14.4378", "Near 50.08, 14.4378"]);

  // One area cannot become another.
  res = await post(server, alice, "/edit", { id: await idAt(2), ...picked("Near 50.08, 14.4378", "50.08", "14.4378"), radius: "3", price: "any" });
  assert.equal(res.status, 400);
  assert.equal(errorOf(res.body), "You&#39;re already watching that spot.");
  assert.equal(configOf(alice).shops[2].shop, "49.1951,16.6068");

  // Words changed after picking are looked up again, never saved with the old spot.
  const saved = fs.readFileSync(path.join(alice.dir, "config.json"), "utf8");
  res = await post(server, alice, "/edit", { ...(await editForm(1)), place: "Karlin" });
  assert.equal(res.status, 200);
  assert.match(res.body, /Which place do you mean\?/);
  assert.equal(fs.readFileSync(path.join(alice.dir, "config.json"), "utf8"), saved);

  // A watch changed or stopped elsewhere: said plainly, nothing changed.
  for (const response of [
    await alice.page(`/edit?id=${encodeURIComponent(`${await idAt(0)}x`)}`),
    await post(server, alice, "/edit", { ...tab2, name: "x" }),
    await post(server, alice, "/remove", { id: "7|nowhere" }),
  ]) {
    assert.equal(response.status, 404);
    assert.match(response.body, /That watch isn't on your list any more\./);
  }
  assert.equal(fs.readFileSync(path.join(alice.dir, "config.json"), "utf8"), saved);
});

test("a stored link the page no longer takes still opens, says so, and can be stopped", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");
  const kept = { provider: "zenchef", shop: "https://bookings.zenchef.com/results?rid=366142", name: "Bistro", partySize: 2, targets: [{ days: 7 }] };
  const refused = { provider: "tablecheck", shop: "http://www.tablecheck.com/en/shops/plain-http/reserve", name: "Plain", partySize: 2, targets: [{ days: 7 }] };
  fs.writeFileSync(path.join(alice.dir, "config.json"), JSON.stringify({ shops: [kept, refused] }));
  const id = (await watchIds(alice))[1];
  const page = await alice.page(`/edit?id=${encodeURIComponent(id)}`);
  assert.equal(page.status, 200);
  assert.equal(errorOf(page.body), "This page can&#39;t watch this link any more. You can stop watching it.");
  assert.match(page.body, /TableCheck: <a href="http:\/\/www\.tablecheck\.com\/en\/shops\/plain-http\/reserve"/);
  assert.doesNotMatch(page.body, /id="timezone"/);
  let res = await post(server, alice, "/edit", formOf(page.body));
  assert.equal(res.status, 400);
  assert.equal(errorOf(res.body), "This page can&#39;t watch this link any more. You can stop watching it.");
  res = await post(server, alice, "/remove", formOf(page.body));
  assert.deepEqual([res.status, res.headers.location], [303, "/?done=removed"]);
  assert.deepEqual(configOf(alice).shops, [kept]);
});

test("addresses are looked up through this server only, for signed-in friends, with and without JavaScript", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  let photon = (req, res) => res.writeHead(200, { "Content-Type": "application/json" }).end(PHOTON);
  const server = await serve(t, data, { answer: (req, res) => (req.url.startsWith("/api/") ? photon(req, res) : accept(req, res)) });
  const alice = await friend(server, data, "Alice");

  // The suggestions: Czech places only, as data the page's script puts in as text.
  const sent = server.hub.requests.length;
  let res = await alice.page("/places?q=Karlin");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /^application\/json/);
  assert.deepEqual(JSON.parse(res.body), { places: [{ label: "Karlín, Praha 8", lat: 50.09617, lon: 14.45907 }, { label: "<img src=x onerror=alert(1)>, Praha", lat: 50.09, lon: 14.45 }] });
  const asked = server.hub.requests.slice(sent);
  assert.deepEqual(asked.map((r) => [r.method, r.url]), [["GET", "/api/?q=Karlin&limit=12&bbox=12.09%2C48.55%2C18.87%2C51.06"]]);
  assert.equal((await request(server, "/places?q=Karlin")).status, 404, "no session, no lookup");
  assert.deepEqual(JSON.parse((await alice.page("/places?q=Ka")).body), { error: "Type at least 3 letters of an address or area." });
  const form = (await alice.page("/add/food")).body;
  assert.match(form, /<input class="input" id="place" name="place" autocomplete="off" aria-describedby="place-status"/, "a plain text box without JavaScript");
  assert.match(form, /\["role", "combobox"\], \["aria-autocomplete", "list"\]/, "a combobox with it");
  assert.match(form, /href="https:\/\/www\.openstreetmap\.org\/copyright" hidden>© OpenStreetMap contributors/);

  // Without JavaScript the words post to the places, escaped, and the pick posts the rest along.
  res = await post(server, alice, "/offers/add", { place: "Karlin", radius: "custom", "radius-custom": "2,5", price: "100", 'x"><b>': "1", extra: "kept?" });
  assert.equal(res.status, 200);
  assert.match(res.body, /Which place do you mean\?/);
  assert.match(res.body, /<span>&lt;img src=x onerror=alert\(1\)&gt;, Praha<\/span>/);
  assert.doesNotMatch(res.body, /<img/);
  assert.match(res.body, /© OpenStreetMap contributors/);
  const carried = Object.fromEntries([...res.body.matchAll(/<input type="hidden" name="([\w-]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(carried, { csrf: alice.csrf, radius: "custom", "radius-custom": "2,5", price: "100" }, "only the form's own fields ride along");
  const coordinates = [...res.body.matchAll(/<form [\s\S]*?<\/form>/g)].map(([html]) => html).filter((html) => html.includes('name="lat"'));
  assert.equal(coordinates.length, 1);
  assert.doesNotMatch(coordinates[0], /name="place"/, "typed coordinates are posted without the words");
  const choice = res.body.match(/name="pick" value="([^"]+)" checked/)[1];
  assert.equal(choice, "50.09617,14.45907,Karlín, Praha 8");
  res = await post(server, alice, "/offers/add", { ...carried, pick: choice });
  assert.deepEqual([res.status, res.headers.location], [303, "/?done=added"]);
  assert.deepEqual(configOf(alice).shops, [{ provider: "nesnezeno", shop: "50.09617,14.45907", name: "Karlín, Praha 8", radius: 2.5, targets: [], filter: { maxPrice: 100 } }]);
  // Coordinates typed instead.
  res = await post(server, alice, "/offers/add", { ...carried, place: "", lat: "50,0755", lon: "14,4378" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.equal(configOf(alice).shops[1].name, "Near 50.0755, 14.4378");

  // Lookup down: said plainly, with coordinates to type instead.
  photon = (req, res) => res.writeHead(503).end();
  res = await post(server, alice, "/offers/add", { place: "Smichov", radius: "3", price: "any" });
  assert.equal(res.status, 200);
  assert.equal(errorOf(res.body), "Address search isn&#39;t working right now. Enter coordinates instead, or try again later.");
  assert.match(res.body, /<details open><summary>Enter coordinates instead/);
  res = await alice.page("/places?q=Smichov");
  assert.deepEqual([res.status, JSON.parse(res.body).error], [503, "Address search isn't working right now. Enter coordinates instead, or try again later."]);

  // Nothing the friend typed reaches the log or the server's output.
  const log = fs.readFileSync(path.join(data, "host.log"), "utf8") + server.output();
  for (const words of ["Karlin", "Smichov"]) assert.ok(!log.includes(words), `the log names ${words}`);
  assert.match(log, /"event":"place-lookup-failed".*"reason":"down"/);
});

test("the font is served to anyone on this host, cacheable, from a path that changes with it", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice", { alerts: false });
  const font = (await alice.page()).body.match(/src:url\((\/fonts\/gabarito-[0-9a-f]{12}\.woff2)\) format\("woff2"\);font-weight:500 700/)[1];
  const res = await request(server, font);
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "font/woff2");
  assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.deepEqual(res.bytes, fs.readFileSync(path.join(root, "fonts/gabarito.woff2")));
  assert.equal((await request(server, "/fonts/gabarito-000000000000.woff2")).status, 404);
  assert.equal((await request(server, font, { headers: { Host: "attacker.example" } })).status, 400);
});

test("a carried field's name is escaped like its value", () => {
  const html = renderPlaces({ nonce: "n", csrf: "c", action: "/offers/add", query: "Karlin", places: [], refusal: null, carried: [['x"><b>', '"><i>']] });
  assert.match(html, /<input type="hidden" name="x&quot;&gt;&lt;b&gt;" value="&quot;&gt;&lt;i&gt;">/);
  assert.doesNotMatch(html, /<[bi]>/);
});

test("the header says only what the runner did", async () => {
  const page = (status, { watches = [{ id: "0|x", kind: "table", name: "X", text: "" }], alerts = { kind: "ntfy" } } = {}) =>
    stripTags(renderHome({ nonce: "n", name: "Eva", watches, alerts, counts: { restaurants: 1, areas: 0 }, status: { now: 10 * 60_000, failed: false, stale: false, idle: false, check: null, ...status } }).match(/<header[\s\S]*?<\/header>/)[0]);
  assert.equal(page({}, { watches: [] }), "Hi Eva I keep watch, so you don't have to.");
  assert.equal(page({}, { alerts: { kind: null } }), "Hi Eva I'm not checking yet: your alerts have nowhere to go.");
  assert.equal(page({}), "I'm on it, Eva Not checked yet. The first check is on its way.");
  assert.equal(page({ failed: true }), "I'm on it, Eva The first check didn't go through. Trying again soon.");
  const idle = "I'm on it, Eva Nothing to check yet: none of the days you picked falls within how far ahead you look.";
  assert.equal(page({ idle: true }), idle);
  const check = { at: 7 * 60_000, partial: false };
  assert.equal(page({ check, idle: true }), idle, "a list with no date in range says so over an older check");
  assert.equal(page({ check }), "I'm on it, Eva Checked 3 minutes ago");
  assert.equal(page({ check: { ...check, at: 9.5 * 60_000 } }), "I'm on it, Eva Checked just now");
  assert.equal(page({ check: { ...check, partial: true } }), "I'm on it, Eva Checked 3 minutes ago; some sites weren't checked.");
  assert.equal(page({ check, stale: true }), "I'm on it, Eva Checked 3 minutes ago, before your latest change.");
  assert.equal(page({ check, failed: true }), "I'm on it, Eva Checked 3 minutes ago; the latest check didn't go through.");
});

test("one friend can neither read nor change another's data, and forged or foreign requests are refused", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");
  const bob = await friend(server, data, "Bob");
  await post(server, alice, "/restaurants/add", restaurant);
  assert.equal((await post(server, alice, "/alerts/discord", { webhook: WEBHOOK })).status, 303);
  const aliceFiles = () => fs.readdirSync(alice.dir).sort().map((name) => [name, fs.readFileSync(path.join(alice.dir, name), "utf8")]);
  const before = aliceFiles();
  const aliceId = path.basename(alice.dir);

  const [aliceWatch] = await watchIds(alice);
  for (const route of ["/", "/alerts", "/alerts?via=discord", "/add", `/edit?id=${encodeURIComponent(aliceWatch)}`]) {
    const page = (await bob.page(route)).body;
    for (const secret of ["Sushi &lt;Ya&gt;", "sushi-ya", "webhook-secret-token", aliceId, alice.csrf]) assert.ok(!page.includes(secret), `Bob's ${route} shows ${secret}`);
  }
  // Bob's requests name only Bob's data, whatever they carry.
  for (const [route, fields] of [["/remove", { id: aliceWatch }], ["/edit", { ...restaurant, id: aliceWatch }], ["/restaurants/add", { ...restaurant, user: aliceId, dir: alice.dir }]]) {
    await post(server, bob, route, fields);
  }
  assert.deepEqual(aliceFiles(), before);
  assert.equal(readUsers(data).find((entry) => entry.user.name === "Bob").user.discord, undefined);
  for (const route of [`/users/${aliceId}/config.json`, `/${aliceId}`, "/config.json", "/../users", "/fonts/OFL.txt", "/fonts/gabarito.woff2"]) {
    assert.equal((await request(server, route, { cookie: bob.cookie })).status, 404, route);
  }

  // Every post: Alice's CSRF value is no good with Bob's session, nor is none, nor another site's Origin.
  for (const route of ["/alerts/ntfy", "/alerts/discord", "/alerts/test", "/restaurants/add", "/offers/add", "/edit", "/remove", "/switch"]) {
    assert.equal((await request(server, route, { method: "POST", cookie: bob.cookie, form: { csrf: alice.csrf } })).status, 403, route);
    assert.equal((await request(server, route, { method: "POST", cookie: alice.cookie, form: {} })).status, 403, route);
    assert.equal((await request(server, route, { method: "POST", cookie: alice.cookie, form: { csrf: alice.csrf }, headers: { Origin: "https://evil.example" } })).status, 403, route);
    assert.equal((await request(server, route, { method: "POST", cookie: alice.cookie, form: { csrf: alice.csrf }, headers: { Origin: "null" } })).status, 403, route);
  }
  // No GET changes anything, whatever it carries.
  for (const route of ["/alerts/ntfy", "/remove", `/edit?id=${encodeURIComponent(aliceWatch)}&name=x`, `/add/table?url=${encodeURIComponent("https://www.tablecheck.com/en/shops/get-place")}`, "/offers/add?place=Karlin"]) {
    await request(server, route, { cookie: alice.cookie });
  }
  assert.deepEqual(aliceFiles(), before);
  // A JSON body cannot smuggle a watch list, booking or not.
  const smuggled = await request(server, "/restaurants/add", {
    method: "POST",
    cookie: alice.cookie,
    headers: { "Content-Type": "application/json" },
  });
  assert.equal(smuggled.status, 403);
  // Form fields the page does not have are ignored: booking never reaches the config.
  await post(server, alice, "/restaurants/add", { ...restaurant, url: "https://www.tablecheck.com/en/shops/other-place", booking: "true", "booking[enabled]": "true", pay: "1" });
  assert.doesNotMatch(fs.readFileSync(path.join(alice.dir, "config.json"), "utf8"), /booking|pay/);

  // Unknown and revoked tokens look like any unknown path, unless the browser
  // still holds a sign-in that stopped working: that one is told what to do.
  const unknown = await request(server, "/nowhere");
  assert.deepEqual([unknown.status, unknown.body], [404, "Not found\n"]);
  assert.equal((await request(server, "/")).body, unknown.body, "no session");
  assert.equal((await request(server, `/i/${"A".repeat(43)}`)).body, unknown.body);
  const stale = await request(server, "/", { cookie: "seatgoblin=nonsense" });
  assert.equal(stale.status, 404);
  assert.match(stale.body, /Open your invite link again/);
  assert.equal((await request(server, "/", { headers: { Host: "attacker.example" }, cookie: bob.cookie })).status, 400);
  assert.equal((await request(server, "/", { headers: { Host: `localhost:${server.port}` }, cookie: bob.cookie })).status, 200);
  const revoked = await cli(["revoke", "--dir", data, "--name", "Bob"]);
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.equal((await request(server, `/i/${bob.token}`)).body, unknown.body);
  assert.match((await bob.page()).body, /Open your invite link again/);
  assert.match((await post(server, bob, "/alerts/ntfy")).body, /Open your invite link again/);
  assert.equal((await cli(["revoke", "--dir", data, "--name", "Bob"])).code, 1);

  // A new link for a known name: the old one stops working, and so does the old alert channel.
  const oldTopic = JSON.parse(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8")).ntfy;
  const again = await cli(["invite", "--dir", data, "--name", "Alice", "--url", PUBLIC]);
  assert.match(again.stderr, /previous link for Alice no longer works\. Their alert channel changed too: they need to subscribe again from their page\./);
  assert.match((await alice.page()).body, /Open your invite link again/);
  const newTopic = JSON.parse(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8")).ntfy;
  assert.match(newTopic, /^https:\/\/ntfy\.sh\/seatgoblin-[a-z2-7]{24}$/);
  assert.notEqual(newTopic, oldTopic);
});

test("a held request from a replaced link cannot undo the replacement or change anything", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  let alice = await friend(server, data, "Alice");
  await post(server, alice, "/restaurants/add", restaurant);
  const [id] = await watchIds(alice);
  for (const [route, fields] of [
    ["/alerts/discord", { webhook: WEBHOOK }],
    ["/restaurants/add", { ...restaurant, url: "https://www.tablecheck.com/en/shops/held-place" }],
    ["/edit", { ...restaurant, id, party: "5" }],
    ["/remove", { id }],
  ]) {
    const files = () => ["user.json", "config.json"].map((name) => JSON.parse(fs.readFileSync(path.join(alice.dir, name), "utf8")));
    let release;
    const hold = new Promise((resolve) => (release = resolve));
    // The old link's post is in flight, headers sent, body not yet, while the link is replaced.
    const form = new URLSearchParams({ csrf: alice.csrf, ...fields });
    const held = request(server, route, { method: "POST", cookie: alice.cookie, form, hold });
    // A later request answered means the held one's headers, sent first, are in.
    await request(server, "/nowhere");
    const again = await cli(["invite", "--dir", data, "--name", "Alice", "--url", PUBLIC]);
    const [user, config] = files();
    release();
    const res = await held;
    assert.equal(res.status, 404, route);
    assert.deepEqual(files(), [user, config], `${route}: the old link changed nothing`);
    const token = again.stdout.trim().split("/i/")[1];
    const page = await request(server, "/add/food", { cookie: `seatgoblin=${token}` });
    assert.equal(page.status, 200, "the new link still works");
    alice = { ...alice, token, cookie: `seatgoblin=${token}`, csrf: page.body.match(/name="csrf" value="([^"]+)"/)[1] };
  }
});

test("an invite link opened while signed in as someone else asks before switching", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");
  const bob = await friend(server, data, "Bob");
  const prompt = await request(server, `/i/${alice.token}`, { cookie: bob.cookie });
  assert.equal(prompt.status, 200);
  assert.equal(prompt.headers["set-cookie"], undefined, "nothing is set by opening the link");
  assert.equal(prompt.headers["referrer-policy"], "strict-origin");
  assert.match(prompt.body, /You&#39;re signed in as Bob/);
  assert.match(prompt.body, /<form method="post" action="\/switch">/);
  assert.equal((await bob.page()).body.match(/Hi (\w+)/)[1], "Bob");

  // Only the button switches, with Bob's own CSRF value and a link that works.
  const invite = prompt.body.match(/name="invite" value="([^"]+)"/)[1];
  assert.equal((await request(server, "/switch", { method: "POST", cookie: bob.cookie, form: { csrf: alice.csrf, invite } })).status, 403, "Alice's CSRF value is not Bob's");
  assert.equal((await post(server, bob, "/switch", { invite: "A".repeat(43) })).status, 404);
  const switched = await post(server, bob, "/switch", { invite });
  assert.deepEqual([switched.status, switched.headers.location], [303, "/"]);
  const cookie = switched.headers["set-cookie"][0].split(";")[0];
  assert.match((await request(server, "/", { cookie })).body, /Hi Alice/);
  // A switch to a link that stopped working leaves Bob signed in, and says so.
  const dead = await post(server, bob, "/switch", { invite: bob.token.replace(/^./, (c) => (c === "A" ? "B" : "A")) });
  assert.equal(dead.status, 404);
  assert.match(dead.body, /That invite link no longer works/);
  assert.match(dead.body, /You&#39;re still signed in as Bob/);
  assert.equal(dead.headers["set-cookie"], undefined);

  // The same friend's own link just signs in again.
  assert.match((await request(server, `/i/${bob.token}`, { cookie: bob.cookie })).headers["set-cookie"][0], /^seatgoblin=/);
});

test("an invite link opened from another site sets nothing until it reopens itself from here", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");
  const bob = await friend(server, data, "Bob");
  // Another site's navigation: SameSite=Strict keeps Bob's cookie out of it.
  const bounce = await request(server, `/i/${alice.token}`, { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(bounce.status, 200);
  assert.equal(bounce.headers["set-cookie"], undefined, "nothing is set from another site");
  assert.equal(bounce.headers["referrer-policy"], "no-referrer");
  assert.match(bounce.body, new RegExp(`<meta http-equiv="refresh" content="0;url=/i/${alice.token}\\?continue">`));
  assert.equal((await request(server, `/i/${alice.token}`, { headers: { "Sec-Fetch-Site": "same-site" } })).headers["set-cookie"], undefined);

  // The refresh comes from this origin, with whatever cookie the browser holds.
  const followUp = { "Sec-Fetch-Site": "same-origin" };
  const prompt = await request(server, `/i/${alice.token}?continue`, { cookie: bob.cookie, headers: followUp });
  assert.equal(prompt.headers["set-cookie"], undefined);
  assert.match(prompt.body, /You&#39;re signed in as Bob/);
  const signedIn = await request(server, `/i/${alice.token}?continue`, { headers: followUp });
  assert.match(signedIn.headers["set-cookie"][0], /^seatgoblin=/);

  // A browser that still calls its own refresh cross-site gets a link, never another refresh.
  const again = await request(server, `/i/${alice.token}?continue`, { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(again.headers["set-cookie"], undefined);
  assert.doesNotMatch(again.body, /http-equiv="refresh"/);
  assert.match(again.body, new RegExp(`<a [^>]*href="/i/${alice.token}\\?continue">`));
  // No Sec-Fetch-Site at all (an older browser, an in-app view): it signs in as before.
  assert.match((await request(server, `/i/${alice.token}`)).headers["set-cookie"][0], /^seatgoblin=/);
});

test("a cycle that throws ends the server non-zero, with the reason logged", { timeout: 30_000, skip: process.getuid?.() === 0 && "root reads an unreadable directory" }, async (t) => {
  const data = scratch(t);
  // An unreadable users directory fails the first cycle as a whole.
  fs.mkdirSync(path.join(data, "users"), { recursive: true });
  const hub = await serveHub(accept);
  t.after(() => hub.close());
  fs.chmodSync(path.join(data, "users"), 0o000);
  let result;
  try {
    result = await readChild(start(["host", "serve", "--dir", data, "--url", PUBLIC, "--port", "0"], { FAKE_ORIGIN: hub.origin }));
  } finally {
    fs.chmodSync(path.join(data, "users"), 0o700);
  }
  assert.equal(result.code, 1);
  const stopped = fs.readFileSync(path.join(data, "host.log"), "utf8").split("\n").filter(Boolean).map(JSON.parse).find((line) => line.event === "runner-stopped");
  assert.match(stopped.error, /EACCES/);
});

test("an https address names the cookie __Host- and marks it Secure", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data, { url: "https://alerts.test" });
  const invited = await cli(["invite", "--dir", data, "--name", "Alice", "--url", "https://alerts.test"]);
  const res = await request(server, `/i/${invited.stdout.trim().split("/i/")[1]}`);
  assert.match(res.headers["set-cookie"][0], /^__Host-seatgoblin=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
});

test("only Discord webhooks may be pasted, and a test alert goes to that friend's channel only", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");
  const bob = await friend(server, data, "Bob");
  const bobTopic = (await bob.page("/alerts")).body.match(/<code id="topic">([^<]+)</)[1];
  const userFile = path.join(alice.dir, "user.json");
  const saved = fs.readFileSync(userFile, "utf8");

  for (const webhook of [
    "http://169.254.169.254/",
    "http://169.254.169.254/api/webhooks/1/x",
    "https://discord.com.evil.example/api/webhooks/1/x",
    "https://evil.example/discord.com/api/webhooks/1/x",
    "https://ntfy.sh/seatgoblin-abcdefghijklmnopqrstuvwx",
    "https://ntfy.example.com/mytopic",
    "https://discord.com/api/v10/channels/1/messages",
    "https://discord.com/api/webhooks/1/x?wait=true",
    "http://discord.com/api/webhooks/1/x",
    "https://user:pass@discord.com/api/webhooks/1/x",
    "https://discord.com:8443/api/webhooks/1/x",
    "file:///etc/passwd",
  ]) {
    const res = await post(server, alice, "/alerts/discord", { webhook });
    assert.equal(res.status, 400, webhook);
    assert.match(errorOf(res.body), /^That isn&#39;t a Discord webhook link\./, webhook);
  }
  assert.equal(fs.readFileSync(userFile, "utf8"), saved, "nothing refused was saved");

  assert.equal((await post(server, alice, "/alerts/discord", { webhook: WEBHOOK })).status, 303);
  const page = (await alice.page("/alerts")).body;
  assert.match(page, /webhook ending in <code>…oken<\/code>/);
  assert.match(page, /<a href="\/alerts\?via=discord" aria-current="page">Discord<\/a>/);
  assert.ok(!page.includes("webhook-secret-token"), "a pasted webhook is never shown back in full");

  const sent = server.hub.requests.length;
  assert.deepEqual([(await post(server, alice, "/alerts/test")).headers.location], ["/alerts?done=test"]);
  const posts = server.hub.requests.slice(sent);
  assert.deepEqual(posts.map((r) => [r.method, r.url]), [["POST", "/api/webhooks/123456/webhook-secret-token"]]);
  assert.equal(JSON.parse(posts[0].body).embeds[0].title, "Test alert from SeatGoblin");
  assert.match(errorOf((await post(server, alice, "/alerts/test")).body), /few seconds/, "one test at a time");

  const bobSent = server.hub.requests.length;
  await post(server, bob, "/alerts/test");
  const bobPosts = server.hub.requests.slice(bobSent);
  assert.deepEqual(bobPosts.map((r) => [r.url, JSON.parse(r.body).topic]), [["/", bobTopic]]);

  // Back to ntfy: her own topic, the same as before.
  const topic = JSON.parse(saved).ntfy;
  await post(server, alice, "/alerts/ntfy");
  assert.equal(JSON.parse(fs.readFileSync(userFile, "utf8")).ntfy, topic);
  assert.equal(JSON.parse(fs.readFileSync(userFile, "utf8")).discord, undefined);

  // Nothing secret reaches the log or the server's output.
  const log = fs.readFileSync(path.join(data, "host.log"), "utf8") + server.output();
  for (const secret of ["webhook-secret-token", topic.split("/").at(-1), bobTopic, alice.token, bob.token, alice.csrf]) {
    assert.ok(!log.includes(secret), `the log names ${secret}`);
  }
});

test("a test alert is one quick attempt that follows no redirect, and a failure is said in plain words", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  let origin;
  // The ntfy server answers a publish with a redirect elsewhere.
  const server = await serve(t, data, { answer: (req, res) => res.writeHead(307, { Location: `${origin}/followed` }).end() });
  origin = server.hub.origin;
  const alice = await friend(server, data, "Alice");
  const sent = server.hub.requests.length;
  const res = await post(server, alice, "/alerts/test");
  assert.equal(res.status, 400);
  assert.equal(errorOf(res.body), "The test alert didn&#39;t go through. Try again in a minute.");
  assert.deepEqual(server.hub.requests.slice(sent).map((r) => [r.method, r.url]), [["POST", "/"]]);
});

test("host help and bad options exit before serving", async () => {
  const help = await cli(["--help"]);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /^usage: .*host <command>/);
  for (const [args, message] of [
    [["serve", "--dir", "x", "--url", "http://a.test/path"], /--url must be/],
    [["serve", "--dir", "x", "--url", PUBLIC, "--ntfy", "http://ntfy.example"], /--ntfy must be an https URL/],
    [["invite", "--dir", "x", "--url", PUBLIC, "--name", "a/b"], /--name must be/],
    [["bogus", "--dir", "x"], /unknown command "bogus"/],
  ]) {
    const result = await cli(args);
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.stderr, message);
  }
});
