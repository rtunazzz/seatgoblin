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
import { PHOTOS, fit, renderChoose, renderPlaces, renderTabs, stateLine } from "../src/host-page.mjs";
import { D, SAMPLE, alertPicture, lookOf, pictures } from "../src/host-guide.mjs";
import { STYLE } from "../src/host-style.mjs";
import { offerEmbed } from "../src/embeds.mjs";
import { pushMessage } from "../src/notify.mjs";
import { places, readUsers, testedTarget, validateHosted } from "../src/host-store.mjs";
import { browserSubscription, decrypt, vapidClaims } from "./helpers/push.mjs";
import { addDays, localParts } from "../src/time.mjs";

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

const feature = (lon, lat, properties) => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [lon, lat] },
  properties: { countrycode: "CZ", ...properties },
});
// Photon's answer to any words: two places in Prague, one with a name that is markup.
// Photon's reverse answer for a spot in Nymburk: the nearest house, with its town.
const NYMBURK = JSON.stringify({
  features: [
    feature(15.0401, 50.1899, { type: "house", street: "Havlíčkova", housenumber: "538/7", district: "Všechlapský vrch", city: "Nymburk" }),
  ],
});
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
    const req = http.request(
      {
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
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            bytes: Buffer.concat(chunks),
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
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

/**
 * Invite `name` and open their link: their session cookie, CSRF value and
 * token; with `alerts`, their own ntfy topic too, and with `confirm`, a test
 * they said arrived.
 */
async function friend(server, data, name, { alerts = true, confirm = alerts } = {}) {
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
  assert.match(
    page.body,
    /What should SeatGoblin watch for you\?<\/p><ul class="choices"><li><a class="r" href="\/add\/food">[\s\S]*<a class="r" href="\/add\/table">/,
    "a first visit starts at the two choices",
  );
  assert.doesNotMatch(page.body, /<form/, "and changes nothing");
  const csrf = (await request(server, "/add/food", { cookie: session })).body.match(/name="csrf" value="([^"]+)"/)[1];
  const dir = readUsers(data).find((entry) => entry.user.name === name).dir;
  const who = { token, cookie: session, csrf, dir, page: (route = "/") => request(server, route, { cookie: session }) };
  if (alerts) {
    const ntfy = await post(server, who, "/alerts/ntfy");
    assert.deepEqual([ntfy.status, ntfy.headers.location], [303, "/alerts?place=ntfy&done=ntfy"]);
  }
  if (confirm) {
    // As if a test went to their topic, without spending the test's cooldown.
    const sent = testedTarget(JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8")), "ntfy");
    const confirmed = await post(server, who, "/alerts/confirm", { place: "ntfy", sent });
    assert.deepEqual([confirmed.status, confirmed.headers.location], [303, "/alerts?done=on&on=ntfy"]);
  }
  return who;
}

function post(server, who, route, fields = {}) {
  const form = new URLSearchParams(Object.entries(fields).flatMap(([name, value]) => [value].flat().map((one) => [name, String(one)])));
  form.set("csrf", who.csrf);
  return request(server, route, { method: "POST", cookie: who.cookie, form });
}
const restaurant = {
  url: "https://www.tablecheck.com/en/shops/sushi-ya/reserve",
  name: "Sushi <Ya>",
  party: "2",
  ahead: "14",
  weekdays: "fri",
  time: "custom",
  after: "18:00",
  before: "21:00",
};
// A place as the address box picks it: its words and the coordinates they were picked for.
const picked = (label, lat, lon) => ({ place: label, picked: label, "picked-at": `${lat},${lon}`, lat: String(lat), lon: String(lon) });
const area = { ...picked("Karlín, Praha 8", 50.09617, 14.45907), radius: "3", price: "custom", "price-custom": "120" };
const errorOf = (body) => body.match(/<p class="error[^"]*"(?: id="[\w-]+")? role="alert">([^<]*)</)?.[1];
// The field the friend lands on: focused, marked invalid, and described by the error right under it.
const focused = (body) =>
  [...body.matchAll(/<(?:input|select) [^>]*id="([\w-]+)"[^>]* autofocus aria-invalid="true" aria-describedby="([\w-]+)-error">/g)].map(
    (m) => {
      assert.match(body, new RegExp(`<p class="error" id="${m[2]}-error" role="alert">`));
      return m[1];
    },
  );
// Each watch's Edit link, in the order of the list: the id starts with its place in it.
const watchIds = async (who) =>
  [...(await who.page()).body.matchAll(/<a class="edit" href="\/edit\?id=([^"]+)"/g)]
    .map((m) => decodeURIComponent(m[1]))
    .sort((a, b) => parseInt(a) - parseInt(b));
// The tab a page shows, and the heading and line of each watch on it.
const tabOf = (body) => body.match(/<a class="tab" href="\/(\w+)" data-to="\w+" aria-current="page">/)?.[1];
const headings = (body) =>
  [...body.matchAll(/<h2>([^<]*)<\/h2><a class="edit"[^>]*>Edit<\/a><\/div><p class="sub">([^<]*)<\/p>/g)].map((m) => `${m[1]}: ${m[2]}`);
const topicOf = (body) => body.match(/<code id="topic">([^<]+)<\/code>/)?.[1];
const configOf = (who) => JSON.parse(fs.readFileSync(path.join(who.dir, "config.json"), "utf8"));
const unescape = (text) =>
  text.replace(/&(lt|gt|quot|#39|amp);/g, (_, name) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", amp: "&" })[name]);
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
  for (const [, name, options] of html.matchAll(/<select [^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g))
    add(name, unescape(options.match(/<option selected>([^<]*)</)?.[1] ?? ""));
  return fields;
}

test(
  "a friend's first restaurant, their alerts, an area by search, an edit and a stop: the files on disk are valid hosted configs",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice", { alerts: false });

    const home = await alice.page();
    assert.equal(home.headers["cache-control"], "no-store");
    assert.equal(home.headers["x-content-type-options"], "nosniff");
    assert.equal(home.headers["referrer-policy"], "same-origin");
    const csp = home.headers["content-security-policy"];
    assert.match(
      csp,
      /^default-src 'none'; style-src 'nonce-[^']+'; script-src 'nonce-[^']+'; img-src 'self' https:\/\/ecommerce-assets\.service\.munch\.eco; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'$/,
      "offer photos, from Nesnězeno's image host only",
    );
    // The status bar is the page's own colour, in either scheme.
    assert.match(
      home.body,
      /<meta name="theme-color" content="#ffffff" media="\(prefers-color-scheme: light\)"><meta name="theme-color" content="#000000" media="\(prefers-color-scheme: dark\)">/,
    );
    assert.equal(tabOf(home.body), "food");
    assert.match(
      home.body,
      /<a class="add glass" href="\/add\?from=food" data-opens="add-sheet" aria-label="Add a watch">/,
      "+ is a link before it is a sheet",
    );
    // Without the sheet, Add goes back to the tab it was opened from; an unknown one is Food.
    assert.match((await alice.page("/add?from=tables")).body, /<a class="back glass" href="\/tables" aria-label="Back">/);
    assert.match((await alice.page("/add?from=../x")).body, /<a class="back glass" href="\/food" aria-label="Back">/);
    // A watch's own screen is gone, and no alert ever linked to it.
    assert.equal((await alice.page("/watch?id=0.x")).status, 404);
    assert.equal(fs.statSync(path.join(data, "host.log")).mode & 0o777, 0o600);

    // The restaurant: its link first, then its details, named by the link.
    const linkScreen = await alice.page("/add/table");
    assert.match(linkScreen.body, /<form method="get" action="\/add\/table">/);
    assert.match(linkScreen.body, /TableCheck, Tabelog, Pocket Concierge, Resy, Dish Cult, RestaurantWeek, Zenchef\./);
    const details = await alice.page(`/add/table?url=${encodeURIComponent(restaurant.url)}`);
    assert.equal(details.status, 200);
    const nonce = details.headers["content-security-policy"].match(/'nonce-([^']+)'/)[1];
    assert.equal(
      [...details.body.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag).join(),
      `<script nonce="${nonce}">`,
      "one script, nonce'd",
    );
    assert.match(details.body, /id="name" [^>]*value="Sushi Ya"/);
    assert.match(details.body, /id="party" [^>]*max="20"/, "the form limits are the server's own");
    // A custom box hidden by its pills has no browser limits: a leftover value can never block a save.
    assert.match(details.body, /<input class="input" id="ahead-custom" name="ahead-custom" inputmode="numeric" value="">/);
    assert.match(details.body, /<select class="gap" id="timezone"/, "TableCheck has no time zone of its own");
    assert.match(
      details.body,
      /<p class="sentence" id="sentence" aria-live="polite" hidden><\/p>/,
      "the script writes it as the form changes; without it there is none",
    );
    assert.match(details.body, /<summary>Restaurant not in Japan\?<\/summary>/, "Japan's zone goes unsaid, and can still be changed");
    assert.match(
      details.body,
      /<a href="https:\/\/www\.tablecheck\.com\/en\/shops\/sushi-ya\/reserve" rel="noreferrer">Sushi Ya on TableCheck<\/a>/,
      "the link by its restaurant and site, not its address",
    );
    assert.match(details.body, /Next, turn on notifications\./, "while notifications aren't set up");
    const zoned = await alice.page(`/add/table?url=${encodeURIComponent("https://bookings.zenchef.com/results?rid=366142")}`);
    assert.match(zoned.body, /id="name" [^>]*value=""/, "a number names nothing");
    assert.doesNotMatch(zoned.body, /id="timezone"/, "Zenchef knows its own zone");

    // The first save, with nowhere to send alerts, goes on to setting them up.
    let res = await post(server, alice, "/restaurants/add", restaurant);
    assert.deepEqual([res.status, res.headers.location], [303, "/alerts?done=first"]);
    const first = await alice.page("/");
    assert.equal(tabOf(first.body), "tables", "a friend watching only restaurants lands on Tables");
    assert.match(
      first.body,
      /<div class="card setup"><strong>One more step: turn on notifications<\/strong><p class="sub">Nothing is watched until you do\.<\/p><a class="btn" href="\/alerts">Set up notifications<\/a><\/div><section class="sec rest"/,
      "setup comes first, above the list",
    );
    assert.match(
      first.body,
      /<p class="state">Not watched until notifications are set up\.<\/p>/,
      "a friend with nowhere to send alerts is not polled",
    );
    assert.doesNotMatch(first.body, /class="status/, "no check to speak of yet");
    assert.match(first.body, /<i class="dot"><\/i><span class="vh">, not set up<\/span>/, "Alerts is marked until it is set up");
    // The empty Food tab says what it does and adds the first area.
    assert.match(
      first.body,
      /<div class="empty"><h2>Food nearby<\/h2><p class="sub">[^<]+<\/p><a class="btn" href="\/add\/food">Add a food area<\/a><\/div>/,
    );
    // An edit is a save too: it leads on to the setup, never to a promised check that won't run.
    const pending = formOf((await alice.page(`/edit?id=${encodeURIComponent((await watchIds(alice))[0])}`)).body);
    assert.equal(pending.party, "2");
    res = await post(server, alice, "/edit", pending);
    assert.deepEqual([res.status, res.headers.location], [303, "/alerts?done=first"]);
    // Alerts lists where alerts can go; nothing is set up, so that comes first.
    let alerts = await alice.page("/alerts?done=first");
    assert.equal(tabOf(alerts.body), "alerts");
    assert.match(alerts.body, /<div class="card setup"><strong>One more step: turn on notifications<\/strong>/);
    assert.match(
      alerts.body,
      /<a class="r" href="\/alerts\?place=ntfy"><span class="t">ntfy<span class="sub">An app for your phone<\/span><\/span><span class="go">Set up<\/span>/,
    );
    // Asked on a computer: the topic to copy, no browser link or code to scan that would look like success.
    alerts = await alice.page("/alerts?place=ntfy");
    assert.match(alerts.body, /<button class="primary" type="submit" data-busy="Creating…">Create my topic<\/button>/);
    assert.match(alerts.body, /<li class="not-yet">[\s\S]*?Send a test alert/, "the last step waits for the topic");
    res = await post(server, alice, "/alerts/ntfy");
    alerts = await alice.page(res.headers.location);
    assert.match(alerts.body, /Your topic is ready\./);
    const topic = alerts.body.match(/<code id="topic">(seatgoblin-[a-z2-7]{24})<\/code>/)[1];
    assert.match(alerts.body, /Or open your invite link on your phone to set it up there\./);
    assert.doesNotMatch(alerts.body, new RegExp(`https://ntfy\\.sh/${topic}|ntfy://|<svg class="qr"`));
    assert.doesNotMatch(alerts.body, /ntfy\.sh<|Use another server/, "ntfy.sh is ntfy's own default: no server to type");
    // Each phone gets its own steps, by its User-Agent or by asking.
    const iphone = (
      await request(server, "/alerts?place=ntfy", {
        cookie: alice.cookie,
        headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" },
      })
    ).body;
    assert.match(iphone, /apps\.apple\.com/);
    assert.doesNotMatch(iphone, /play\.google\.com|ntfy:\/\//, "no Android link and no open-in-app on an iPhone");
    assert.match(iphone, /Copy it, then in ntfy tap \+ and paste it\./);
    const android = (
      await request(server, "/alerts?place=ntfy", {
        cookie: alice.cookie,
        headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8)" },
      })
    ).body;
    assert.match(android, new RegExp(`<a class="outline wide" href="ntfy://ntfy\\.sh/${topic}">Open my topic in ntfy</a>`));
    assert.doesNotMatch(android, /apps\.apple\.com/);
    assert.match((await alice.page("/alerts?place=ntfy&phone=android")).body, /play\.google\.com/, "the switch works without JavaScript");
    assert.match(
      alerts.body,
      /<a href="\/alerts\?place=ntfy&amp;phone=iphone">iPhone<\/a> or <a href="\/alerts\?place=ntfy&amp;phone=android">Android<\/a>/,
    );
    assert.match(alerts.body, /maxTouchPoints/, "an iPad naming itself a Mac is corrected by the script");
    assert.doesNotMatch(android, /maxTouchPoints/);
    assert.match(
      (await alice.page("/")).body,
      /<strong>Finish setting up notifications<\/strong><p class="sub">Nothing is watched until a test arrives\./,
    );
    assert.match(
      (await alice.page("/alerts")).body,
      /<a class="r" href="\/alerts\?place=ntfy"><span class="t">ntfy<span class="sub">Not tested yet<\/span><\/span><span class="go">Set up<\/span>/,
      "a topic not tested yet is set up from its row, with no switch",
    );
    // Test, then say whether it arrived; nothing arrived says what to check.
    // A phone picked by hand stays picked through each step.
    res = await post(server, alice, "/alerts/test", { place: "ntfy", phone: "android" });
    assert.equal(res.status, 303);
    const sent = new URL(res.headers.location, PUBLIC).searchParams;
    assert.deepEqual([...sent.keys()], ["place", "phone", "sent", "done"]);
    assert.deepEqual([sent.get("place"), sent.get("phone"), sent.get("done")], ["ntfy", "android", "test"]);
    const asked = (await alice.page(res.headers.location)).body;
    assert.match(
      asked,
      /<strong>A test is on its way to the ntfy app<\/strong><p class="sub">Did it arrive\? It can take a few seconds\.<\/p><form method="post" action="\/alerts\/confirm">/,
    );
    assert.match(
      asked,
      new RegExp(
        `<input type="hidden" name="phone" value="android"><input type="hidden" name="place" value="ntfy"><input type="hidden" name="sent" value="${sent.get("sent")}">`,
      ),
    );
    assert.match(asked, /<a class="quiet gap" href="\/alerts\?place=ntfy&amp;phone=android&amp;trouble">Nothing arrived<\/a>/);
    assert.match(asked, /<a class="back glass" href="\/alerts" aria-label="Back">/, "the question has only a way back");
    const trouble = (await alice.page("/alerts?place=ntfy&phone=android&trouble")).body;
    assert.match(trouble, /you added the topic you copied, exactly\.[\s\S]*Notifications are allowed for ntfy/);
    assert.match(
      trouble,
      /<input type="hidden" name="phone" value="android"><input type="hidden" name="place" value="ntfy"><button class="primary" type="submit" data-busy="Sending…">Send a test alert/,
    );
    // A confirmation counts only for the target the test went to.
    res = await post(server, alice, "/alerts/confirm", { place: "ntfy", sent: "another-target" });
    assert.equal(res.status, 409);
    assert.equal(errorOf(res.body), "This changed since that test. Send a new one.");
    assert.match((await alice.page("/")).body, /<strong>Finish setting up notifications<\/strong>/);
    res = await post(server, alice, "/alerts/confirm", { place: "ntfy", sent: sent.get("sent"), phone: "android" });
    assert.deepEqual([res.status, res.headers.location], [303, "/alerts?done=on&on=ntfy"]);
    const set = (await alice.page(res.headers.location)).body;
    assert.match(set, /<p class="toast" role="status">ntfy is on\.<\/p>/);
    assert.doesNotMatch(set, /not set up/, "Alerts is unmarked once a test arrived");
    assert.match(
      set,
      /<li class="sr"><a class="r" href="\/alerts\?place=ntfy"><span class="t">ntfy<\/span><\/a><form method="post" action="\/alerts\/switch" class="swf">[^]*?<button class="sw" type="submit" name="on" value="0" role="switch" aria-checked="true" aria-label="ntfy"><\/button><\/form><\/li>/,
      "a switch, on, that works without JavaScript; a topic is removed on its own screen alone",
    );
    assert.match(
      set,
      /<p class="foot">Used for everything you watch\. You can choose other places when you edit an area or restaurant\.<\/p>/,
    );
    assert.match(set, /data-busy="Sending…">Send a test alert<\/button>/);
    const watching = (await alice.page("/")).body;
    assert.match(watching, /<p class="checked sub">(Waiting for the first check|Checked .*?)\.<\/p>/);
    assert.doesNotMatch(watching, /class="card setup"/);
    assert.doesNotMatch((await alice.page("/add/food")).body, /Next, turn on notifications/);

    // The area, picked from the suggestions: saved approximately, and the friend lands on it, told what comes next.
    res = await post(server, alice, "/offers/add", area);
    assert.match(res.headers.location, /^\/food\?watch=1\.[\w-]+&done=added$/, "back on the tab the area is on");
    const saved = (await alice.page(res.headers.location)).body;
    assert.match(
      saved,
      /Saved\. The first check is (within a few minutes|within a minute|in about \d+ minutes)\. What&#39;s on sale nearby will show here, and you&#39;ll get an alert for each offer that goes on sale from then on\./,
    );
    // The same form sent again, as a page without its script can: it lands on what the first one saved.
    const again = await post(server, alice, "/offers/add", area);
    assert.deepEqual([again.status, again.headers.location], [303, res.headers.location]);
    const listed = (await alice.page("/")).body;
    assert.equal(tabOf(listed), "food", "with an area, Food comes first");
    assert.deepEqual(headings(listed), [
      "Karlín, Praha 8: Within 3 km, up to 120 Kč",
      "Sushi &lt;Ya&gt;: Table for 2, Fri, 18:00 to 21:00, next 14 days",
    ]);
    assert.doesNotMatch(listed, /class="chips"/, "one area needs no chips");

    const raw = configOf(alice);
    assert.deepEqual(Object.keys(raw), ["shops"]);
    const cfg = validateHosted(raw, alice.dir);
    assert.deepEqual(
      cfg.shops.map((shop) => [shop.provider, shop.shop, shop.name, shop.booking.enabled]),
      [
        ["tablecheck", "sushi-ya", "Sushi <Ya>", false],
        ["nesnezeno", "50.1,14.46", "Karlín, Praha 8", false],
      ],
      "no exact spot is stored",
    );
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
    // The browser never blocks a save, even on a hidden field: the server says what's wrong. Stop is a form of its own.
    assert.match(editTable.body, /<form method="post" action="\/edit" data-kind="table" novalidate>/);
    assert.match(
      editTable.body,
      /<form method="post" action="\/remove"><input type="hidden" name="csrf" value="[^"]+"><input type="hidden" name="id" value="[^"]+"><button class="stop later" type="submit">Stop watching</,
    );
    const editFood = await alice.page(`/edit?id=${encodeURIComponent(foodId)}`);
    assert.match(editFood.body, /id="place" [^>]*value="Karlín, Praha 8"/);
    assert.match(editFood.body, /<input type="radio" name="price" value="custom" checked>/);
    assert.match(editFood.body, /<input class="input" id="price-custom" name="price-custom" inputmode="numeric" value="120">/);
    assert.match(editFood.body, /<input class="input" id="radius-custom" name="radius-custom" inputmode="decimal" value="">/);
    assert.match(
      editFood.body,
      /<form method="post" action="\/edit" data-kind="food" novalidate autocomplete="off">/,
      "after Back the browser restores none of it, so it shows what was saved",
    );

    res = await post(server, alice, "/edit", {
      id: tableId,
      name: "Sushi Ya",
      party: "4",
      weekdays: ["fri", "sat"],
      time: "dinner",
      ahead: "custom",
      "ahead-custom": "45",
    });
    assert.match(res.headers.location, /^\/tables\?watch=0\.[\w-]+&done=saved$/);
    assert.notEqual(res.headers.location.split(/[=&]/)[1], encodeURIComponent(tableId), "an edit is another version");
    assert.match((await alice.page(res.headers.location)).body, /Changes saved\. The next check is /);
    assert.ok(headings((await alice.page()).body).includes("Sushi Ya: Table for 4, Fri or Sat, 17:00 to 22:00, next 45 days"));
    res = await post(server, alice, "/edit", { id: foodId, ...area, price: "any", radius: "custom", "radius-custom": "2,5" });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual(
      configOf(alice).shops.map((shop) => shop.shop),
      ["https://www.tablecheck.com/en/shops/sushi-ya/reserve", "50.1,14.46"],
    );
    assert.deepEqual(
      configOf(alice).shops[1],
      { provider: "nesnezeno", shop: "50.1,14.46", name: "Karlín, Praha 8", radius: 2.5, targets: [] },
      "Any price takes the cap off",
    );

    // Stop watching: the entry's own id; an empty list leaves no config.
    for (const tab of ["tables", "food"]) {
      res = await post(server, alice, "/remove", { id: (await watchIds(alice))[0] });
      assert.deepEqual([res.status, res.headers.location], [303, `/${tab}?done=removed`], "back on the tab it was on");
    }
    assert.equal(fs.existsSync(path.join(alice.dir, "config.json")), false);
    assert.match((await alice.page("/food?done=removed")).body, /Stopped watching\.[\s\S]*What should SeatGoblin watch for you\?/);
    const list = await cli(["list", "--dir", data]);
    assert.match(list.stdout, /^Alice\talerts: ntfy on\t0 restaurants, 0 areas\tinvited /m);
  },
);

test(
  "a refused form says why, keeps what was typed and lands on what to fix; the hosted limits hold for posts the page would not offer",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice");
    assert.equal((await post(server, alice, "/restaurants/add", restaurant)).status, 303);

    let res = await post(server, alice, "/restaurants/add", { ...restaurant, party: "3" });
    assert.equal(res.status, 400);
    assert.equal(errorOf(res.body), "You&#39;re already watching that restaurant.");
    assert.match(res.body, /value="Sushi &lt;Ya&gt;"/);
    assert.match(res.body, /<form method="post" action="\/restaurants\/add" data-kind="table" novalidate>/);
    for (const [fields, message, field] of [
      [{ name: "", url: "https://bookings.zenchef.com/results?rid=366142" }, /^Give this restaurant a name/, "name"],
      [{ party: "21" }, /^People must be a whole number from 1 to 20\./, "party"],
      [{ ahead: "custom", "ahead-custom": "61" }, /^Days ahead must be a whole number from 1 to 60\./, "ahead-custom"],
      [{ after: "21:00", before: "18:00" }, /^End time must be after start time\./, "before"],
      [{ after: "7pm" }, /^Times must look like 18:30\./, "after"],
      [{ time: "brunch" }, /^Pick a time\./],
      [{ timezone: "Mars/Olympus" }, /^Pick a time zone from the list\./, "timezone"],
      // Resy has no zone of its own and no usual one: it is asked, and must be answered.
      [
        { url: "https://resy.com/cities/new-york-ny/venues/corner-bistro" },
        /^Pick the restaurant&#39;s time zone: the city or region it is in\./,
        "timezone",
      ],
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
      assert.equal(
        /<details open><summary>Which booking sites work\?/.test(res.body),
        /booking site this page|can&#39;t watch/.test(errorOf(res.body)),
        "a site refused opens the list of those that work",
      );
      res = await post(server, alice, "/restaurants/add", { ...restaurant, url });
      assert.equal(res.status, 400, url);
      assert.match(errorOf(res.body), message, "a post skipping the link screen is refused the same");
    }
    for (const [fields, message, field] of [
      [{ radius: "custom", "radius-custom": "26" }, "Distance must be from 1 to 25 km.", "radius-custom"],
      [{ radius: "custom", "radius-custom": "0,5" }, "Distance must be from 1 to 25 km.", "radius-custom"],
      [{ price: "custom", "price-custom": "12.5" }, "The highest price must be a whole number of crowns.", "price-custom"],
      [{ place: "", picked: "", "picked-at": "", lat: "", lon: "" }, "Type an address or area, or use your location.", "place"],
      [{ picked: "", "picked-at": "", lat: "", lon: "", place: "Ka" }, "Type at least 3 letters of an address or area.", "place"],
      [
        { place: "", picked: "", lat: "91", lon: "14" },
        "Latitude goes from -90 to 90 and longitude from -180 to 180, like 50.08 and 14.44.",
        "lat",
      ],
      [{ place: "", picked: "", lat: "north", lon: "14" }, "Latitude and longitude must be numbers, like 50.08 and 14.44.", "lat"],
      // Typed words never picked, and coordinates: neither is dropped for the other.
      [
        { picked: "", "picked-at": "", lat: "50.1", lon: "14.4" },
        "You typed an address and coordinates. Clear the address to use the coordinates, or clear the coordinates to look the address up.",
        "place",
      ],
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
    for (let i = 0; i < 6; i++)
      assert.equal(
        (await post(server, limits, "/restaurants/add", { ...long, url: `https://www.tablecheck.com/en/shops/long-${i}` })).status,
        303,
      );
    res = await post(server, limits, "/restaurants/add", { ...long, url: "https://www.tablecheck.com/en/shops/long-6" });
    assert.equal(res.status, 400);
    assert.match(errorOf(res.body), /^That&#39;s more than one list can check every few minutes/);
    // An edit is held to the same limit.
    const [firstId] = await watchIds(limits);
    res = await post(server, limits, "/edit", { ...long, id: firstId, ahead: "60", party: "2" });
    assert.equal(res.status, 303, "an unchanged edit fits");
    for (let i = 6; i < 10; i++)
      assert.equal(
        (
          await post(server, limits, "/restaurants/add", {
            ...long,
            ahead: "custom",
            "ahead-custom": "1",
            url: `https://www.tablecheck.com/en/shops/short-${i}`,
          })
        ).status,
        303,
      );
    res = await post(server, limits, "/restaurants/add", {
      ...long,
      ahead: "custom",
      "ahead-custom": "1",
      url: "https://www.tablecheck.com/en/shops/eleventh",
    });
    assert.equal(errorOf(res.body), "You can watch at most 10 restaurants. Stop one first.");
    assert.equal(configOf(limits).shops.length, 10);
    assert.match(
      (await limits.page("/add")).body,
      /<div class="r full"><span class="icn">[\s\S]*?<\/span><span class="t">Restaurant<span class="sub">You're watching 10 restaurants, the most you can\./,
      "a full list offers no more restaurants",
    );
    assert.match(
      (await limits.page()).body,
      /<a class="add glass" href="\/add\?from=tables" data-opens="add-sheet"[\s\S]*<div class="r full">[\s\S]*Restaurant/,
      "nor does the + sheet",
    );
    assert.match(
      (await limits.page()).body,
      /<p class="sub">Table for 2, any day, any time, today<\/p>/,
      "one day ahead is today, as the form says it",
    );
    const shortId = (await watchIds(limits)).at(-1);
    res = await post(server, limits, "/edit", { ...long, id: shortId });
    assert.equal(res.status, 400);
    assert.match(errorOf(res.body), /^That&#39;s more than one list can check every few minutes/, "an edit cannot grow past the limit");
    assert.deepEqual(configOf(limits).shops.at(-1).targets, [{ days: 1 }]);

    // An unnamed restaurant with a readable link is named by it.
    res = await post(server, alice, "/restaurants/add", {
      ...restaurant,
      url: "https://www.tablecheck.com/en/shops/le-petit-bistro/reserve",
      name: "",
    });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.equal(configOf(alice).shops.at(-1).name, "Le Petit Bistro");
  },
);

test(
  "a restaurant's time zone: TableCheck's assumed and named once chosen, Resy's asked outright, and an old Resy watch says what it runs on",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice");
    const resy = "https://resy.com/cities/new-york-ny/venues/corner-bistro";
    const asked = (await alice.page(`/add/table?url=${encodeURIComponent(resy)}`)).body;
    assert.match(
      asked,
      /<label class="label" for="timezone">Where is the restaurant\?<\/label><select id="timezone" name="timezone"><option value="">Pick its time zone<\/option>/,
    );
    assert.doesNotMatch(asked, /not in Japan/);
    // Until the zone is known, a date is open while it isn't over anywhere; -12:00 is where it ends last.
    const open = [0, 1].map((after) => new Date(Date.now() - 12 * 3600_000 - after * 60_000).toISOString().slice(0, 10));
    assert.ok(open.includes(asked.match(/type="date" min="([^"]+)"/)[1]));
    let res = await post(server, alice, "/restaurants/add", { ...restaurant, url: resy, timezone: "America/New_York" });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.equal(configOf(alice).shops[0].timezone, "America/New_York");
    // A TableCheck zone picked is named on the closed line.
    res = await post(server, alice, "/restaurants/add", { ...restaurant, timezone: "Europe/Prague", party: "0" });
    assert.equal(res.status, 400);
    assert.match(res.body, /<summary>Time zone: Europe\/Prague<\/summary>/);
    // Saved before the question, on the default: its form says so, and saving asks for a zone.
    fs.writeFileSync(
      path.join(alice.dir, "config.json"),
      JSON.stringify({ shops: [{ provider: "resy", shop: resy, name: "Corner Bistro", partySize: 2, targets: [{ days: 14 }] }] }),
    );
    const id = (await watchIds(alice))[0];
    const old = (await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body;
    assert.match(old, /<select id="timezone" name="timezone" aria-describedby="timezone-now">/);
    assert.match(old, /id="timezone-now">Until you pick one, its days follow Asia\/Tokyo time\./);
    res = await post(server, alice, "/edit", formOf(old));
    assert.equal(res.status, 400);
    assert.deepEqual(focused(res.body), ["timezone"]);
    res = await post(server, alice, "/edit", { ...formOf(old), timezone: "America/New_York" });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.equal(configOf(alice).shops[0].timezone, "America/New_York");
  },
);

test("an edit changes only what its form shows, refuses a duplicate, and a stale id is said plainly", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");
  // Written before this page had an address box, or by hand: a second target,
  // zones the form does or does not show, and an area named by its owner.
  const before = {
    shops: [
      {
        provider: "zenchef",
        shop: "https://bookings.zenchef.com/results?rid=366142",
        name: "Bistro",
        partySize: 2,
        timezone: "Europe/Prague",
        targets: [
          { days: 7, after: "19:00" },
          { days: 3, weekdays: ["sun"] },
        ],
      },
      { provider: "nesnezeno", shop: "50.0755,14.4378", name: "Near home", radius: 0.5, targets: [], filter: { maxPrice: 120 } },
      { provider: "nesnezeno", shop: "49.1951,16.6068", name: "Near 49.1951, 16.6068", radius: 7.5, targets: [] },
      {
        provider: "tablecheck",
        shop: "https://www.tablecheck.com/en/shops/tokyo-bar/reserve",
        name: "Tokyo Bar",
        partySize: 2,
        timezone: "Asia/Tokyo",
        targets: [{ days: 14 }],
      },
    ],
  };
  validateHosted(before, alice.dir);
  fs.writeFileSync(path.join(alice.dir, "config.json"), JSON.stringify(before));
  const idAt = async (i) => (await watchIds(alice))[i];
  const editForm = async (i) => formOf((await alice.page(`/edit?id=${encodeURIComponent(await idAt(i))}`)).body);
  const listed = (await alice.page()).body;
  assert.ok(
    headings(listed).includes("Near home: Within 0.5 km, up to 120 Kč"),
    "an area saved before with a smaller distance still loads",
  );
  assert.ok(headings(listed).includes("Bistro: Table for 2, any day, from 19:00, next 7 days"));
  assert.match(
    listed,
    /<nav class="chips" aria-label="Areas"><a class="chip" href="\/food" data-show="" aria-current="true">All<\/a><a class="chip" href="\/food\?area=1\.[\w-]+" data-show="1\.[\w-]+" aria-current="false">Near home<\/a>/,
    "two areas: chips to show one",
  );
  const brnoForm = (await alice.page(`/edit?id=${encodeURIComponent(await idAt(2))}`)).body;
  assert.match(brnoForm, /<input type="radio" name="radius" value="custom" checked>/);
  assert.match(brnoForm, /id="radius-custom" [^>]*value="7.5"/);

  let res = await post(server, alice, "/edit", { ...(await editForm(0)), party: "3", time: "custom", after: "19:00", before: "" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.deepEqual(configOf(alice).shops[0], { ...before.shops[0], partySize: 3 });
  // Saved again as it is, it is held to the smallest distance; given one, its spot is stored rounded, its own name kept.
  res = await post(server, alice, "/edit", await editForm(1));
  assert.equal(res.status, 400);
  assert.equal(errorOf(res.body), "Distance must be from 1 to 25 km.");
  assert.deepEqual(configOf(alice).shops[1], before.shops[1]);
  res = await post(server, alice, "/edit", { ...(await editForm(1)), radius: "5" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.deepEqual(configOf(alice).shops[1], { ...before.shops[1], shop: "50.08,14.44", radius: 5 });
  // An area named after its exact spot is named after the rounded one.
  res = await post(server, alice, "/edit", { ...(await editForm(2)), price: "custom", "price-custom": "90" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.deepEqual(configOf(alice).shops[2], {
    ...before.shops[2],
    shop: "49.2,16.61",
    name: "Near 49.2, 16.61",
    filter: { maxPrice: 90 },
  });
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
  assert.deepEqual(configOf(alice).shops[1], { ...before.shops[1], shop: "50.08,14.44", radius: 10 });
  assert.equal((await post(server, alice, "/remove", tab1)).status, 404, "nor does it stop the watch");
  assert.equal(configOf(alice).shops.length, 4);

  // Coordinates typed over a picked place are not that place.
  res = await post(server, alice, "/edit", { ...(await editForm(1)), lat: "50.1234" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.deepEqual(
    [configOf(alice).shops[1].shop, configOf(alice).shops[1].name],
    ["50.12,14.44", "Near 50.12, 14.44"],
    "a new spot is approximate",
  );

  // One area cannot become another, nor can a new one sit on one saved before: spots are compared rounded.
  res = await post(server, alice, "/edit", {
    id: await idAt(2),
    ...picked("Near 50.1201, 14.4391", "50.1201", "14.4391"),
    radius: "3",
    price: "any",
  });
  assert.equal(res.status, 400);
  assert.equal(errorOf(res.body), "You&#39;re already watching that spot.");
  assert.equal(configOf(alice).shops[2].shop, "49.2,16.61");
  res = await post(server, alice, "/offers/add", { ...picked("Brno", "49.1952", "16.6072"), radius: "3", price: "any" });
  assert.equal(errorOf(res.body), "You&#39;re already watching that spot.");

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
    assert.match(response.body, /That watch was changed or stopped\./);
  }
  assert.equal(fs.readFileSync(path.join(alice.dir, "config.json"), "utf8"), saved);

  // Two areas saved before, 300 m apart, round to one spot: each still takes
  // an edit that leaves it where it is. The first is stored rounded; the
  // second, as that spot is taken, keeps its own, so the list never holds one area twice.
  const bob = await friend(server, data, "Bob");
  const near = [
    { provider: "nesnezeno", shop: "50.0812,14.4212", name: "Home", radius: 1, targets: [] },
    { provider: "nesnezeno", shop: "50.0839,14.4241", name: "Work", radius: 2, targets: [] },
  ];
  fs.writeFileSync(path.join(bob.dir, "config.json"), JSON.stringify({ shops: near }));
  const bobForm = async (i) => formOf((await bob.page(`/edit?id=${encodeURIComponent((await watchIds(bob))[i])}`)).body);
  res = await post(server, bob, "/edit", { ...(await bobForm(1)), price: "100" });
  assert.equal(res.status, 303, errorOf(res.body));
  res = await post(server, bob, "/edit", { ...(await bobForm(0)), price: "100" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.deepEqual(
    configOf(bob).shops.map((shop) => shop.shop),
    ["50.0812,14.4212", "50.08,14.42"],
  );
  validateHosted(configOf(bob), bob.dir);
  // Moved, it is held to the rule for any spot: none another area rounds to.
  res = await post(server, bob, "/edit", { ...(await bobForm(0)), ...picked("Vinohrady", "50.0751", "14.4412") });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.equal(configOf(bob).shops[0].shop, "50.08,14.44");
  res = await post(server, bob, "/edit", { ...(await bobForm(0)), ...picked("Old Town", "50.079", "14.418") });
  assert.equal(errorOf(res.body), "You&#39;re already watching that spot.");
});

test(
  "an area may have a name and alert times; neither changes its id, and a window past midnight is refused in plain words",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice");
    const added = await post(server, alice, "/offers/add", area);
    assert.equal(added.status, 303, errorOf(added.body));
    const [id] = await watchIds(alice);
    const form = formOf((await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body);
    assert.deepEqual(
      [form.when, form["alert-days"], form["alert-after"], form["alert-before"]],
      ["any", ["mon", "tue", "wed", "thu", "fri"], "09:00", "17:00"],
      "any time, with working hours ready to choose",
    );

    let res = await post(server, alice, "/edit", {
      ...form,
      label: "Work",
      when: "custom",
      "alert-after": "22:00",
      "alert-before": "02:00",
    });
    assert.equal(res.status, 400);
    assert.equal(unescape(errorOf(res.body)), "Alerts can't run past midnight: pick an end time after the start.");
    assert.deepEqual(focused(res.body), ["alert-before"]);
    res = await post(server, alice, "/edit", { ...form, label: "x".repeat(41) });
    assert.deepEqual(focused(res.body), ["label"]);
    res = await post(server, alice, "/edit", { ...form, label: " Work ", when: "custom" });
    assert.equal(res.status, 303, errorOf(res.body));
    const shop = configOf(alice).shops[0];
    assert.deepEqual(
      [shop.name, shop.label, shop.window],
      ["Karlín, Praha 8", "Work", { weekdays: ["mon", "tue", "wed", "thu", "fri"], after: "09:00", before: "17:00" }],
    );
    assert.deepEqual(await watchIds(alice), [id], "the same watch: its results and its form stay");
    const food = (await alice.page("/food")).body;
    assert.match(
      food,
      /<h2>Work<\/h2>.*<p class="sub">Karlín, Praha 8 · Within 3 km, up to 120 Kč<span class="to">Alerts Mon to Fri, 9:00 to 17:00<\/span><\/p>/,
    );
    assert.match((await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body, /<h1>Work<\/h1>/);
    // The same area added again by its words, without JavaScript: its name and times ride through "Which place?" and are saved over the first.
    const again = {
      place: "Karlin",
      radius: "3",
      price: "custom",
      "price-custom": "120",
      label: "Weekend",
      when: "custom",
      "alert-days": ["sat", "sun"],
      "alert-after": "10:00",
      "alert-before": "14:00",
    };
    res = await post(server, alice, "/offers/add", again);
    assert.equal(res.status, 200);
    const carried = [...res.body.match(/<form [\s\S]*?<\/form>/)[0].matchAll(/<input type="hidden" name="([\w-]+)" value="([^"]*)">/g)]
      .map((m) => [m[1], m[2]])
      .filter(([name]) => name !== "csrf");
    assert.deepEqual(carried, [
      ["radius", "3"],
      ["price", "custom"],
      ["price-custom", "120"],
      ["label", "Weekend"],
      ["when", "custom"],
      ["alert-days", "sat"],
      ["alert-days", "sun"],
      ["alert-after", "10:00"],
      ["alert-before", "14:00"],
    ]);
    const pick = res.body.match(/name="pick" required value="([^"]+)"/)[1];
    res = await post(server, alice, "/offers/add", {
      ...Object.fromEntries(Object.entries(again).filter(([name]) => name !== "place")),
      pick,
    });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.equal(configOf(alice).shops.length, 1, "a repeat, not a second area");
    assert.deepEqual(
      [configOf(alice).shops[0].label, configOf(alice).shops[0].window],
      ["Weekend", { weekdays: ["sat", "sun"], after: "10:00", before: "14:00" }],
    );
    // Back to any time, unnamed.
    res = await post(server, alice, "/edit", {
      ...formOf((await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body),
      label: "",
      when: "any",
    });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual(Object.keys(configOf(alice).shops[0]).sort(), ["filter", "name", "provider", "radius", "shop", "targets"]);
  },
);

test(
  "a watch, or everything, pauses until tomorrow, for a week or until resumed, and the page says until when, with Resume",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice");
    assert.equal((await post(server, alice, "/offers/add", area)).status, 303);
    const [id] = await watchIds(alice);
    const edit = (await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body;
    assert.match(
      edit,
      /<\/form><div class="later"><p class="label">Pause alerts<\/p><ul class="box"><li><form method="post" action="\/pause"><input type="hidden" name="csrf" value="[^"]+"><input type="hidden" name="id" value="[^"]+"><button class="r" type="submit" data-busy="Saving…" name="for" value="tomorrow">Until tomorrow<\/button><\/form>/,
      "a watch's pause is on its Edit screen, under its form: it sends none of the edits",
    );

    let res = await post(server, alice, "/pause", { id, for: "tomorrow" });
    assert.deepEqual([res.status, res.headers.location], [303, `/food?watch=${encodeURIComponent(id)}&done=paused`]);
    const until = configOf(alice).shops[0].paused;
    const prague = localParts(Date.now(), "Europe/Prague");
    // Before 4:00 the night isn't over: "until tomorrow" is 6:00 that same morning.
    const [day, word] = prague.seconds < 4 * 3600 ? [prague.date, "today"] : [addDays(prague.date, 1), "tomorrow"];
    assert.deepEqual([localParts(Date.parse(until), "Europe/Prague").date, localParts(Date.parse(until), "Europe/Prague").hour], [day, 6]);
    assert.deepEqual(await watchIds(alice), [id]);
    let food = (await alice.page("/food")).body;
    assert.match(
      food,
      new RegExp(
        `<form method="post" action="/pause" class="toast act">.*<span>Alerts paused until ${word}, 6:00\\.</span><button class="quiet" type="submit" data-busy="Saving…" name="for" value="none">Resume</button></form>`,
      ),
    );
    assert.match(
      (await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body,
      new RegExp(`Paused until ${word}, 6:00[\\s\\S]*value="none">Resume alerts<`),
    );
    res = await post(server, alice, "/pause", { id, for: "none" });
    assert.equal(res.headers.location, `/food?watch=${encodeURIComponent(id)}&done=resumed`);
    assert.equal("paused" in configOf(alice).shops[0], false);
    assert.equal((await post(server, alice, "/pause", { id, for: "forever" })).status, 400);
    assert.equal((await post(server, alice, "/pause", { id: "0.stale", for: "week" })).status, 404);

    // Everything, from Alerts.
    assert.match((await alice.page("/alerts")).body, /<h3>Pause alerts<\/h3>/);
    res = await post(server, alice, "/pause", { for: "always" });
    assert.equal(res.headers.location, "/alerts?done=paused");
    assert.equal(JSON.parse(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8")).paused, true);
    const alerts = (await alice.page("/alerts")).body;
    assert.match(alerts, /<strong>Alerts paused until you resume<\/strong>/);
    assert.doesNotMatch(alerts, /<h3>Pause alerts<\/h3>/);
    food = (await alice.page("/food")).body;
    assert.match(food, /<strong>Alerts paused until you resume<\/strong>[\s\S]*name="back" value="food"><button class="btn"/);
    res = await post(server, alice, "/pause", { for: "none", back: "food" });
    assert.equal(res.headers.location, "/food?done=resumed");
    assert.equal("paused" in JSON.parse(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8")), false);
    assert.match((await alice.page("/food?done=resumed")).body, /<p class="toast" role="status">Alerts are back on\.<\/p>/);

    // Everything "until tomorrow" is by the clock of the friend's area, though a restaurant in Tokyo comes first.
    fs.writeFileSync(
      path.join(alice.dir, "config.json"),
      JSON.stringify({
        shops: [
          { provider: "tablecheck", shop: restaurant.url, name: "Sushi", partySize: 2, targets: [{ days: 7 }] },
          ...configOf(alice).shops,
        ],
      }),
    );
    await post(server, alice, "/pause", { for: "tomorrow" });
    assert.equal(
      localParts(Date.parse(JSON.parse(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8")).paused), "Europe/Prague").hour,
      6,
    );

    // Paused, with nothing left watched: every page still opens, and Resume is there.
    await post(server, alice, "/pause", { for: "always" });
    fs.rmSync(path.join(alice.dir, "config.json"));
    for (const route of ["/", "/food", "/tables", "/alerts"]) assert.equal((await alice.page(route)).status, 200, route);
    assert.match((await alice.page("/alerts")).body, /<strong>Alerts paused until you resume<\/strong>[\s\S]*value="none"/);
    assert.equal((await post(server, alice, "/pause", { for: "week" })).status, 303);
    assert.equal((await post(server, alice, "/pause", { for: "none" })).status, 303);
  },
);

test(
  "a shop hidden from an offer's sheet, or from an area's list without JavaScript, can be undone and shown again",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice");
    assert.equal((await post(server, alice, "/offers/add", area)).status, 303);
    const [id] = await watchIds(alice);
    assert.match(
      (await alice.page("/food")).body,
      /<form method="post" action="\/hide" class="two" data-hide>.*<input type="hidden" name="vendor" data-value="vendor">/,
      "the offer sheet can hide its shop",
    );
    assert.doesNotMatch((await alice.page("/food")).body, /href="\/hidden"/, "no hidden shops: no list of them");

    let res = await post(server, alice, "/hide", { vendor: "8572", name: "Pekárna <U Nás>" });
    assert.deepEqual([res.status, res.headers.location], [303, "/food?shop=8572&done=hidden"]);
    const user = () => JSON.parse(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8"));
    assert.deepEqual(user().hidden, [{ id: "8572", name: "Pekárna <U Nás>" }]);
    const food = (await alice.page(res.headers.location)).body;
    assert.match(
      food,
      /<form method="post" action="\/unhide" class="toast act" role="status">.*name="vendor" value="8572"><span>Pekárna &lt;U Nás&gt; is hidden\.<\/span><button class="quiet"[^>]*>Undo<\/button><\/form>/,
    );
    assert.match(food, /<a class="r" href="\/hidden"><span class="t">Hidden shops<\/span><span class="go">1<\/span>/);
    assert.match(
      (await alice.page("/hidden")).body,
      /Pekárna &lt;U Nás&gt;<\/span><\/span><form method="post" action="\/unhide" class="swf">/,
    );
    res = await post(server, alice, "/unhide", { vendor: "8572" });
    assert.deepEqual([res.status, res.headers.location], [303, "/food?done=shown"]);
    assert.equal("hidden" in user(), false);
    assert.equal((await post(server, alice, "/hide", { vendor: "../8572", name: "x" })).status, 400);

    // Without the sheet: the area's Edit screen leads to its shops.
    assert.match((await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body, /href="\/hidden\?area=[^"]+"><span class="t">Hide a shop/);
    const list = (await alice.page(`/hidden?area=${encodeURIComponent(id)}`)).body;
    assert.match(list, /<h1>Hide a shop<\/h1>[\s\S]*No shops have offers here right now\./);
    res = await post(server, alice, "/hide", { vendor: "77", name: "Bistro", area: id });
    assert.equal(res.headers.location, `/hidden?area=${encodeURIComponent(id)}&done=hidden`);
    res = await post(server, alice, "/unhide", { vendor: "77", back: id });
    assert.equal(res.headers.location, `/hidden?area=${encodeURIComponent(id)}&done=shown`);
    assert.equal(
      (await request(server, "/hide", { method: "POST", cookie: alice.cookie, form: { vendor: "1", name: "x" } })).status,
      403,
      "the CSRF check holds",
    );

    // Food leaves a hidden shop's offers out: the same server, now with offers to find.
    await post(server, alice, "/hide", { vendor: "v2", name: "Shop v2" });
    server.child.kill("SIGKILL");
    const tomorrow = addDays(localParts(Date.now(), "Europe/Prague").date, 1);
    const bag = (vendor) => ({
      __typename: "Product",
      id: `p-${vendor}`,
      slug: `p-${vendor}`,
      name: "Bag",
      currency: "CZK",
      pickup_date: tomorrow,
      pickup_intervals: "10:00 - 12:00",
      stock_quantity: 2,
      price_formatted: "4900",
      regular_price_formatted: "15000",
      vendor: { id: vendor, name: `Shop ${vendor}` },
    });
    const found = JSON.stringify({ meta: { page: 1, total_found: 2 }, data: [bag("v1"), bag("v2")] });
    const again = await serve(t, data, {
      answer: (req, res) =>
        req.url.startsWith("/v1/products/discover")
          ? res.writeHead(200, { "Content-Type": "application/json" }).end(found)
          : accept(req, res),
    });
    const page = () => request(again, "/food", { cookie: alice.cookie }).then((res) => res.body);
    let shown = await page();
    for (let i = 0; i < 100 && !shown.includes("Shop v1"); i++) {
      await Bun.sleep(100);
      shown = await page();
    }
    assert.ok(shown.includes("Shop v1"), "the round found the offers");
    assert.ok(!shown.includes("Shop v2"), "but Food doesn't show the hidden shop's");
  },
);

test(
  "a restaurant on certain dates: a list or a range, from today on, shown in words; once they have all passed it says so",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice");
    const today = localParts(Date.now(), "Asia/Tokyo").date;
    const [soon, later] = [addDays(today, 3), addDays(today, 5)];
    const words = (date) =>
      new Date(`${date}T12:00:00Z`)
        .toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" })
        .replace(",", "");
    let res = await post(server, alice, "/restaurants/add", {
      ...restaurant,
      ahead: "dates",
      span: "list",
      dates: [addDays(today, -2), addDays(today, -1)],
    });
    assert.equal(errorOf(res.body), "Pick dates from today on.");
    assert.deepEqual(focused(res.body), ["dates"]);
    res = await post(server, alice, "/restaurants/add", {
      ...restaurant,
      ahead: "dates",
      span: "range",
      "from-date": addDays(today, -3),
      "to-date": addDays(today, -1),
    });
    assert.deepEqual(focused(res.body), ["to-date"]);
    res = await post(server, alice, "/restaurants/add", { ...restaurant, ahead: "dates", span: "list", dates: [later, "", soon] });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual(
      configOf(alice).shops[0].targets,
      [
        { date: soon, after: "18:00", before: "21:00" },
        { date: later, after: "18:00", before: "21:00" },
      ],
      "a list is its dates, whatever the days say",
    );
    assert.deepEqual(headings((await alice.page("/tables")).body), [
      `Sushi &lt;Ya&gt;: Table for 2, 18:00 to 21:00, on ${words(soon)} or ${words(later)}`,
    ]);
    const [id] = await watchIds(alice);
    const form = formOf((await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body);
    assert.deepEqual([form.ahead, form.span, form.dates], ["dates", "list", [soon, later, "", ""]]);

    res = await post(server, alice, "/edit", { ...form, span: "range", "from-date": later, "to-date": soon });
    assert.equal(unescape(errorOf(res.body)), "The last date can't be before the first.");
    res = await post(server, alice, "/edit", { ...form, span: "range", "from-date": soon, "to-date": addDays(today, 70) });
    assert.equal(errorOf(res.body), "A restaurant can be watched at most 60 days ahead.");
    res = await post(server, alice, "/edit", { ...form, span: "range", "from-date": soon, "to-date": later, weekdays: "sat" });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual(
      configOf(alice).shops[0].targets,
      [{ from: soon, to: later, weekdays: ["sat"], after: "18:00", before: "21:00" }],
      "a range keeps its days",
    );
    res = await post(server, alice, "/edit", {
      ...formOf((await alice.page(`/edit?id=${encodeURIComponent((await watchIds(alice))[0])}`)).body),
      weekdays: ["fri", "sat"],
      ahead: "14",
    });
    assert.deepEqual(
      configOf(alice).shops[0].targets,
      [{ days: 14, weekdays: ["fri", "sat"], after: "18:00", before: "21:00" }],
      "back to looking ahead",
    );

    // Under way: a date that passed, or a range that began, doesn't stop an edit of the rest.
    const raw = configOf(alice);
    const under = async (targets, party) => {
      fs.writeFileSync(path.join(alice.dir, "config.json"), JSON.stringify({ shops: [{ ...raw.shops[0], targets }] }));
      const edited = await post(server, alice, "/edit", {
        ...formOf((await alice.page(`/edit?id=${encodeURIComponent((await watchIds(alice))[0])}`)).body),
        party,
      });
      assert.equal(edited.status, 303, errorOf(edited.body));
      return configOf(alice).shops[0];
    };
    let shop = await under([{ date: addDays(today, -1) }, { date: soon }], "3");
    assert.deepEqual([shop.partySize, shop.targets.map((target) => target.date)], [3, [soon]], "the passed date is dropped");
    shop = await under([{ from: addDays(today, -1), to: later }], "4");
    assert.deepEqual([shop.partySize, shop.targets[0].from, shop.targets[0].to], [4, today, later], "the range goes on from today");

    raw.shops[0].targets = [{ date: addDays(today, -2) }, { date: addDays(today, -1) }];
    fs.writeFileSync(path.join(alice.dir, "config.json"), JSON.stringify(raw));
    const tables = (await alice.page("/tables")).body;
    assert.match(tables, /Your dates have passed\. <a href="\/edit\?id=[^"]+">Pick new dates<\/a>/);
  },
);

test("a stored link the page no longer takes still opens, says so, and can be stopped", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");
  const kept = {
    provider: "zenchef",
    shop: "https://bookings.zenchef.com/results?rid=366142",
    name: "Bistro",
    partySize: 2,
    targets: [{ days: 7 }],
  };
  const refused = {
    provider: "tablecheck",
    shop: "http://www.tablecheck.com/en/shops/plain-http/reserve",
    name: "Plain",
    partySize: 2,
    targets: [{ days: 7 }],
  };
  fs.writeFileSync(path.join(alice.dir, "config.json"), JSON.stringify({ shops: [kept, refused] }));
  const id = (await watchIds(alice))[1];
  const page = await alice.page(`/edit?id=${encodeURIComponent(id)}`);
  assert.equal(page.status, 200);
  assert.equal(errorOf(page.body), "This page can&#39;t watch this link any more. You can stop watching it.");
  assert.match(
    page.body,
    /<a href="http:\/\/www\.tablecheck\.com\/en\/shops\/plain-http\/reserve" rel="noreferrer">[^<]* on TableCheck<\/a>/,
  );
  assert.doesNotMatch(page.body, /id="timezone"/);
  let res = await post(server, alice, "/edit", formOf(page.body));
  assert.equal(res.status, 400);
  assert.equal(errorOf(res.body), "This page can&#39;t watch this link any more. You can stop watching it.");
  res = await post(server, alice, "/remove", formOf(page.body));
  assert.deepEqual([res.status, res.headers.location], [303, "/tables?done=removed"]);
  assert.deepEqual(configOf(alice).shops, [kept]);
});

test(
  "addresses are looked up through this server only, for signed-in friends, with and without JavaScript",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    let photon = (req, res) =>
      res.writeHead(200, { "Content-Type": "application/json" }).end(req.url.startsWith("/reverse") ? NYMBURK : PHOTON);
    const server = await serve(t, data, {
      answer: (req, res) => (/^\/(api\/|reverse\?)/.test(req.url) ? photon(req, res) : accept(req, res)),
    });
    const alice = await friend(server, data, "Alice");

    // The suggestions: Czech places only, as data the page's script puts in as text.
    const sent = server.hub.requests.length;
    let res = await alice.page("/places?q=Karlin");
    assert.equal(res.status, 200);
    assert.match(res.headers["content-type"], /^application\/json/);
    assert.deepEqual(JSON.parse(res.body), {
      places: [
        { label: "Karlín, Praha 8", lat: 50.1, lon: 14.46 },
        { label: "<img src=x onerror=alert(1)>, Praha", lat: 50.09, lon: 14.45 },
      ],
    });
    const asked = server.hub.requests.slice(sent);
    assert.deepEqual(
      asked.map((r) => [r.method, r.url]),
      [["GET", "/api/?q=Karlin&limit=12&bbox=12.09%2C48.55%2C18.87%2C51.06"]],
    );
    assert.equal((await request(server, "/places?q=Karlin")).status, 404, "no session, no lookup");
    assert.deepEqual(JSON.parse((await alice.page("/places?q=Ka")).body), { error: "Type at least 3 letters of an address or area." });
    const form = (await alice.page("/add/food")).body;
    assert.match(
      form,
      /<input class="input" id="place" name="place" autocomplete="off" aria-describedby="place-note"/,
      "a plain text box without JavaScript",
    );
    assert.match(form, /<p class="muted gap" id="place-note">Kept approximate, to about 1 km\.<\/p>/);
    assert.match(form, /<input type="radio" name="radius" value="5" checked>/, "5 km unless the friend picks another");
    assert.match(form, /\["role", "combobox"\], \["aria-autocomplete", "list"\]/, "a combobox with it");
    assert.match(form, /href="https:\/\/www\.openstreetmap\.org\/copyright" hidden>© OpenStreetMap contributors/);

    // Without JavaScript the words post to the places, escaped, and the pick posts the rest along.
    res = await post(server, alice, "/offers/add", {
      place: "Karlin",
      radius: "custom",
      "radius-custom": "2,5",
      price: "100",
      'x"><b>': "1",
      extra: "kept?",
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /Which place do you mean\?/);
    assert.match(res.body, /<span>&lt;img src=x onerror=alert\(1\)&gt;, Praha<\/span>/);
    assert.doesNotMatch(res.body, /<img/);
    assert.match(res.body, /© OpenStreetMap contributors/);
    const carried = Object.fromEntries(
      [...res.body.matchAll(/<input type="hidden" name="([\w-]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2]]),
    );
    assert.deepEqual(
      carried,
      { csrf: alice.csrf, radius: "custom", "radius-custom": "2,5", price: "100" },
      "only the form's own fields ride along",
    );
    const coordinates = [...res.body.matchAll(/<form [\s\S]*?<\/form>/g)]
      .map(([html]) => html)
      .filter((html) => html.includes('name="lat"'));
    assert.equal(coordinates.length, 1);
    assert.doesNotMatch(coordinates[0], /name="place"/, "typed coordinates are posted without the words");
    assert.doesNotMatch(res.body, /name="pick"[^>]* checked/, "of several places, none is picked for the friend");
    const choice = res.body.match(/name="pick" required value="([^"]+)"/)[1];
    assert.equal(choice, "50.1,14.46,Karlín, Praha 8");
    res = await post(server, alice, "/offers/add", { ...carried, pick: choice });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual(configOf(alice).shops, [
      { provider: "nesnezeno", shop: "50.1,14.46", name: "Karlín, Praha 8", radius: 2.5, targets: [], filter: { maxPrice: 100 } },
    ]);
    // Coordinates typed instead: kept approximate too.
    res = await post(server, alice, "/offers/add", { ...carried, place: "", lat: "50,0755", lon: "14,4378" });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual([configOf(alice).shops[1].shop, configOf(alice).shops[1].name], ["50.08,14.44", "Near 50.08, 14.44"]);

    // The browser's location, already rounded by the page, named by the town around it; the server rounds it again.
    const before = server.hub.requests.length;
    res = await alice.page("/places/reverse?lat=50.189912&lon=15.041234");
    assert.deepEqual(JSON.parse(res.body), { place: { label: "Nymburk", lat: 50.19, lon: 15.04 } });
    assert.deepEqual(
      server.hub.requests.slice(before).map((r) => r.url),
      ["/reverse?lat=50.19&lon=15.04"],
      "only the rounded spot is sent",
    );
    assert.equal((await request(server, "/places/reverse?lat=50.19&lon=15.04")).status, 404, "no session, no lookup");
    assert.equal((await alice.page("/places/reverse?lat=north&lon=15")).status, 400);
    res = await post(server, alice, "/offers/add", { ...picked("Nymburk", "50.19", "15.04"), radius: "5", price: "any" });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual(configOf(alice).shops[2], { provider: "nesnezeno", shop: "50.19,15.04", name: "Nymburk", radius: 5, targets: [] });

    // Lookup down: said plainly, with coordinates to type instead.
    photon = (req, res) => res.writeHead(503).end();
    res = await post(server, alice, "/offers/add", { place: "Smichov", radius: "3", price: "any" });
    assert.equal(res.status, 200);
    assert.equal(errorOf(res.body), "Address search isn&#39;t working right now. Enter coordinates instead, or try again later.");
    assert.match(res.body, /<details id="coordinates" open><summary>Can't find your area\?/);
    res = await alice.page("/places?q=Smichov");
    assert.deepEqual(
      [res.status, JSON.parse(res.body).error],
      [503, "Address search isn't working right now. Enter coordinates instead, or try again later."],
    );
    // A location that cannot be named: the page keeps its own "Near …", and saving never waits on it.
    res = await alice.page("/places/reverse?lat=49.123456&lon=16.654321");
    assert.deepEqual(
      [res.status, JSON.parse(res.body).error],
      [503, "Address search isn't working right now. Enter coordinates instead, or try again later."],
    );

    // Nothing the friend typed, and no spot of theirs, reaches the log or the server's output.
    const log = fs.readFileSync(path.join(data, "host.log"), "utf8") + server.output();
    for (const words of ["Karlin", "Smichov", "50.1899", "15.0412", "49.12", "16.65"])
      assert.ok(!log.includes(words), `the log names ${words}`);
    assert.match(log, /"event":"place-lookup-failed".*"reason":"down"/);
  },
);

test(
  "only the screens that show an area load Leaflet, from this host, and may load OpenStreetMap's tiles",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice");
    const POLICY = (tiles) =>
      new RegExp(
        `^default-src 'none'; style-src 'nonce-([^']+)'; script-src 'nonce-\\1'; img-src 'self'${tiles ? " https://tile\\.openstreetmap\\.org" : ""}; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'$`,
      );
    const leaflet = (body) => [...body.matchAll(/<(?:script|link)\b[^>]*leaflet[^>]*>/g)].map(([tag]) => tag);

    await post(server, alice, "/restaurants/add", restaurant);
    await post(server, alice, "/offers/add", area);
    const [tableId, foodId] = await watchIds(alice);
    for (const route of [
      "/add",
      "/add/table",
      `/add/table?url=${encodeURIComponent(restaurant.url)}`,
      "/alerts",
      `/edit?id=${encodeURIComponent(tableId)}`,
    ]) {
      const res = await alice.page(route);
      assert.match(res.headers["content-security-policy"], POLICY(false), route);
      assert.deepEqual(leaflet(res.body), [], `${route} loads no map`);
    }
    // Without JavaScript the words post to a screen of places: no map there either.
    const places = await post(server, alice, "/offers/add", { place: "Karlin", radius: "3", price: "any" });
    assert.match(places.body, /Which place do you mean\?/);
    assert.match(places.headers["content-security-policy"], POLICY(false));

    const assets = {};
    for (const route of ["/", "/food", "/tables"]) assert.deepEqual(leaflet((await alice.page(route)).body), [], `${route} loads no map`);
    for (const route of ["/add/food", `/edit?id=${encodeURIComponent(foodId)}`]) {
      const res = await alice.page(route);
      const nonce = res.headers["content-security-policy"].match(POLICY(true))?.[1];
      assert.ok(nonce, `${route}: ${res.headers["content-security-policy"]}`);
      assert.equal(res.headers["referrer-policy"], "same-origin", "the page's own policy is unchanged");
      const [css, js] = leaflet(res.body);
      const n = nonce.replace(/[+/]/g, "\\$&");
      assert.match(
        css,
        new RegExp(`^<link rel="stylesheet" id="leaflet-css" href="(/vendor/leaflet/leaflet-[0-9a-f]{12}\\.css)" nonce="${n}">$`),
      );
      assert.match(
        js,
        new RegExp(`^<script nonce="${n}" id="leaflet" src="(/vendor/leaflet/leaflet-[0-9a-f]{12}\\.js)" async>$`),
        "loaded without holding up the page's own script",
      );
      assert.doesNotThrow(() => new Function(res.body.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1]), `${route}'s script parses`);
      assets.css = css.match(/href="([^"]+)"/)[1];
      assets.js = js.match(/src="([^"]+)"/)[1];
      // Hidden until it draws: without JavaScript, or when Leaflet or the tiles fail, there is no empty box.
      assert.match(
        res.body,
        /<div class="area-map" id="area-map"[^>]* hidden><div class="map" aria-hidden="true"><\/div><p class="muted"><span>[^<]*<\/span><a class="credit" href="https:\/\/www\.openstreetmap\.org\/copyright">© OpenStreetMap contributors<\/a><\/p><\/div>/,
      );
      // The tiles: OpenStreetMap's own, sent this page's origin and never its path.
      assert.match(
        res.body,
        /\("https:\/\/tile\.openstreetmap\.org\/\{z\}\/\{x\}\/\{y\}\.png", \{ maxZoom: 19, referrerPolicy: "strict-origin" \}\)/,
      );
    }
    const form = (await alice.page(`/edit?id=${encodeURIComponent(foodId)}`)).body;
    assert.match(form, /<span>Drag the dot to move the area\.<\/span>/, "the form's one instruction");
    assert.match(form, /<p class="error" id="away" role="status" hidden>Your location may be outside this area now\.<\/p>/);
    assert.match(form, /const rough = \(n\) => Math\.round\(n \* 100\) \/ 100;/, "the page rounds as the server does");
    assert.match(form, /function holds\(spot, km, here\)/);

    // Leaflet's own files, byte for byte, cacheable for good under paths that change with them.
    for (const [route, file, type] of [
      [assets.js, "leaflet.js", "text/javascript; charset=utf-8"],
      [assets.css, "leaflet.css", "text/css; charset=utf-8"],
    ]) {
      const res = await request(server, route);
      assert.equal(res.status, 200, route);
      assert.equal(res.headers["content-type"], type);
      assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.deepEqual(res.bytes, fs.readFileSync(path.join(root, "vendor/leaflet", file)));
      assert.equal((await request(server, route, { headers: { Host: "attacker.example" } })).status, 400);
    }
    for (const route of ["/vendor/leaflet/leaflet.js", "/vendor/leaflet/leaflet-000000000000.js", "/vendor/leaflet/LICENSE"])
      assert.equal((await request(server, route)).status, 404, route);
  },
);

test("a carried field's name is escaped like its value", () => {
  const html = renderPlaces({
    nonce: "n",
    csrf: "c",
    action: "/offers/add",
    query: "Karlin",
    places: [],
    refusal: null,
    carried: [['x"><b>', '"><i>']],
  });
  assert.match(html, /<input type="hidden" name="x&quot;&gt;&lt;b&gt;" value="&quot;&gt;&lt;i&gt;">/);
  assert.doesNotMatch(html, /<[bi]>/);
});

// Food and Tables as the server renders them for `model`, at `now`, alerts confirmed unless it says otherwise.
const NOW = Date.parse("2026-12-16T12:00:00Z");
const tabs = (model = {}) =>
  renderTabs({
    nonce: "n",
    tab: "food",
    watches: [],
    area: null,
    counts: { restaurants: 0, areas: 0 },
    csrf: "c",
    publicKey: "k",
    now: NOW,
    notice: null,
    ...model,
    alerts: {
      watching: true,
      confirmed: true,
      places: [{ id: "ntfy", kind: "ntfy", name: "ntfy", on: true, confirmed: true, ready: true }],
      usual: ["ntfy"],
      devices: [],
      lost: [],
      here: { id: null, name: "This computer" },
      ...model.alerts,
    },
    status: { now: 10 * 60_000, failed: false, stale: false, idle: false, check: null, ...model.status },
  });
const offerItem = (n, rest = {}) => ({
  kind: "offer",
  vendor: `Pekárna <${n}>`,
  name: "Bag",
  price: 49 + n,
  originalPrice: 150,
  stock: 2,
  pickupDate: "2026-12-16",
  pickupWindow: "17:00 - 19:00",
  url: `https://shop.nesnezeno.eco/product/${n}`,
  image: `${PHOTOS}/preview/${n}.jpg`,
  ends: NOW + 3_600_000,
  ...rest,
});
const slotItem = (rest = {}) => ({
  kind: "slot",
  date: "2026-12-17",
  time: "19:00",
  party: 2,
  mode: null,
  ends: NOW + 86_400_000,
  url: "https://www.tablecheck.com/en/shops/x/reserve",
  opened: null,
  ...rest,
});
const areaWatch = (id, sight, rest = {}) => ({
  id,
  kind: "food",
  name: `Near <${id}>`,
  text: "Within 3 km, any price",
  site: "Nesnězeno",
  sight: sight && {
    at: NOW - 60_000,
    total: sight.items?.length ?? 0,
    timezone: "Europe/Prague",
    link: "https://shop.nesnezeno.eco",
    partial: false,
    ...sight,
  },
  ...rest,
});
const tableWatch = (id, sight, rest = {}) => ({
  id,
  kind: "table",
  name: `Bistro ${id}`,
  text: "Table for 2, any day, any time, next 30 days",
  site: "TableCheck",
  sight: sight && {
    at: NOW - 60_000,
    total: sight.items?.length ?? 0,
    timezone: "Asia/Tokyo",
    link: "https://www.tablecheck.com/en/shops/x/reserve",
    partial: false,
    ...sight,
  },
  ...rest,
});

test("the status line says only what the runner did, once there is something to check and somewhere to send it", () => {
  const html = (status, model = {}) =>
    tabs({ watches: [tableWatch("0.x", null)], ...model, status }).match(/<p class="checked sub">(.*?)<\/p>/)?.[1];
  const line = (status, model) => html(status, model)?.replace(/<[^>]+>/g, "");
  assert.equal(line({}, { watches: [] }), undefined, "nothing watched: the choices say it all");
  assert.equal(
    line({}, { alerts: { watching: false, confirmed: false, places: [], usual: [] } }),
    undefined,
    "nowhere to send alerts: the setup card says it all",
  );
  assert.equal(line({}, { alerts: { watching: true, confirmed: false } }), "Waiting for the first check.");
  assert.equal(line({ failed: true }), "Couldn't check yet. Retrying soon.");
  const idle = "No selected days in range. Try looking further ahead.";
  assert.equal(line({ idle: true }), idle);
  const check = { at: 7 * 60_000, partial: false };
  assert.equal(line({ check, idle: true }), idle, "a list with no date in range says so over an older check");
  assert.equal(
    line({ idle: true }, { watches: [tableWatch("0.x", null, { past: true })] }),
    undefined,
    "dates all passed: each watch says so, and nothing tells to look further ahead",
  );
  assert.equal(line({ check }), "Checked 3 minutes ago.");
  assert.equal(line({ check: { ...check, at: 9.5 * 60_000 } }), "Checked just now.");
  assert.equal(line({ check: { ...check, partial: true } }), "Checked 3 minutes ago; some sites weren't checked.");
  assert.equal(line({ check, stale: true }), "Checked 3 minutes ago, before your latest change.");
  assert.equal(line({ check, failed: true }), "Checked 3 minutes ago; the latest check didn't go through.");
  // The age is kept true by the page's script, from when it was.
  assert.equal(html({ check }), `Checked <span data-since="${7 * 60_000}">3 minutes ago</span>.`);
  assert.equal(line({ check: { ...check, at: 10 * 60_000 - 30 * 3_600_000 } }), "Checked 30 hours ago.");
  assert.equal(line({ check: { ...check, at: 10 * 60_000 - 3 * 86_400_000 } }), "Checked 3 days ago.");
  assert.equal(line({ check: { ...check, at: 11 * 60_000 } }), "Checked.", 'a clock set back gives no age, never "just now"');
});

test("a watch's line says only what its last answer said", () => {
  const offers = (sight) => areaWatch("0.x", sight);
  const tables = (sight) => tableWatch("0.x", sight);
  assert.equal(stateLine(offers({ items: [offerItem(0)] }), NOW), "", "its offers say it all");
  const text = (html) => html.replace(/<[^>]+>/g, "");
  assert.equal(
    stateLine(offers({ items: [offerItem(0)], old: true, at: NOW - 25 * 60_000 }), NOW),
    `As of <span data-since="${NOW - 25 * 60_000}">25 minutes ago</span>.`,
  );
  assert.equal(stateLine(offers({ items: [offerItem(0)], old: true, at: NOW + 60_000 }), NOW), "", "no age from a clock set back");
  assert.equal(
    stateLine(offers({ items: [offerItem(0, { ends: NOW - 1 })], total: 1 }), NOW),
    "Nothing on sale right now. You'll get an alert when something is.",
    "an ended pickup is not on sale",
  );
  assert.equal(
    stateLine(offers({ items: [], partial: true }), NOW),
    "No offers found, but Nesnězeno didn't answer in full.",
    "a partial answer is never nothing",
  );
  assert.equal(stateLine(offers({ items: [offerItem(0)], partial: true }), NOW), "Nesnězeno didn't answer in full, so there may be more.");
  assert.equal(stateLine(tables({ items: [] }), NOW), "Nothing free right now. You'll get an alert when a table opens.");
  assert.equal(stateLine(tables({ items: [], partial: true }), NOW), "No free table found, but not every date could be checked.");
  assert.equal(stateLine(tables(null), NOW), "Waiting for the first check.");
  assert.equal(stateLine(tables({ failed: true, at: undefined }), NOW), "TableCheck didn't answer. Retrying soon.");
  const missing =
    "TableCheck says this restaurant's page doesn't exist. Check its link: stop this watch and add it again with the right one.";
  assert.equal(stateLine(tables({ failed: true, missing: true, at: undefined }), NOW), missing, "a page the site doesn't have is no wait");
  assert.equal(stateLine(tables({ failed: true, missing: true, at: NOW - 30 * 60_000, items: [slotItem()] }), NOW), missing);
  assert.equal(
    text(stateLine(tables({ failed: true, at: NOW - 30 * 60_000, items: [slotItem()] }), NOW)),
    "TableCheck didn't answer the last check. This is from 30 minutes ago.",
    "a failure is said over an older answer",
  );
  assert.equal(
    stateLine({ ...tables({ failed: true, at: undefined }), site: "<b>" }, NOW),
    "&lt;b&gt; didn't answer. Retrying soon.",
    "the site's name is escaped",
  );
  assert.equal(stateLine(tables({ idle: true, at: undefined }), NOW), "No selected days in range. Try looking further ahead.");
  assert.equal(stateLine(tables({ items: [slotItem()] }), NOW, false), "Not watched until notifications are set up.");
});

test("Food shows each area's offers, escaped, linked only to https pages, with photos only from Nesnězeno's image host", () => {
  const many = Array.from({ length: 25 }, (_, n) =>
    offerItem(
      n,
      {
        1: { url: "javascript:alert(1)" },
        2: { url: "http://shop.nesnezeno.eco/product/2" },
        3: { image: "https://elsewhere.example/3.jpg" },
        4: { image: null },
        5: { image: `${PHOTOS.replace("https", "http")}/5.jpg` },
      }[n],
    ),
  );
  const html = tabs({
    watches: [areaWatch("0.a", { items: many, total: 30 }), areaWatch("1.b", { items: [offerItem(90)] })],
    counts: { areas: 2, restaurants: 0 },
  });
  const food = html.match(/<section class="tabview" data-view="food"[\s\S]*?<\/section><section class="tabview"/)[0];
  // The first area's first offer is large and loads at once; the rest load as they scroll in.
  assert.match(
    food,
    /<a class="hero" href="https:\/\/shop\.nesnezeno\.eco\/product\/0" rel="noreferrer" data-opens="offer-sheet" data-sheet="[^"]*"><span class="photo"><svg class="ph"[^>]*>[\s\S]*?<\/svg><img src="https:\/\/ecommerce-assets\.service\.munch\.eco\/preview\/0\.jpg" alt="" loading="eager" decoding="async" referrerpolicy="no-referrer"><\/span>/,
  );
  assert.equal((food.match(/<a class="hero"/g) ?? []).length, 1, "one large card on the tab");
  assert.equal((food.match(/<li>/g) ?? []).length, 19 + 1, "the first area shows 20 offers in all; the second its one");
  assert.match(food, /And 10 more\. <a href="https:\/\/shop\.nesnezeno\.eco" rel="noreferrer">See them on Nesnězeno<\/a>/);
  assert.doesNotMatch(
    food,
    /javascript:|http:\/\/shop|elsewhere\.example|http:\/\/ecommerce/,
    "only https links, and photos only from the one host",
  );
  assert.match(
    food,
    /<div class="item"><span class="photo">(?:(?!<\/span>)[\s\S])*<\/span><span class="line"><strong>Bag<\/strong><span class="price num">50 Kč<\/span><span class="sub">Pekárna &lt;1&gt;<\/span>/,
    "an offer without an https link is text",
  );
  const photos = [...food.matchAll(/<img src="([^"]+)" alt="" loading="(\w+)"/g)];
  assert.equal(photos.length, 18, "no photo for the three that have none from the host");
  assert.ok(photos.slice(1).every(([, , loading]) => loading === "lazy"));
  assert.doesNotMatch(html, /<[0-9]/, "every vendor's name is escaped");
  // Each area: its heading, Edit beside it, and its chip.
  assert.match(food, /<h2>Near &lt;0\.a&gt;<\/h2><a class="edit" href="\/edit\?id=0\.a" aria-label="Edit Near &lt;0\.a&gt;">Edit<\/a>/);
  assert.match(
    food,
    /<nav class="chips" aria-label="Areas"><a class="chip" href="\/food" data-show="" aria-current="true">All<\/a><a class="chip" href="\/food\?area=0\.a" data-show="0\.a" aria-current="false">/,
  );
  // An area picked by its chip, without the script: the other is hidden, and the large card is the picked one's.
  const picked = tabs({
    watches: [areaWatch("0.a", { items: [offerItem(0)] }), areaWatch("1.b", { items: [offerItem(90)] })],
    area: "1.b",
  });
  assert.match(picked, /<section class="sec" id="w-0\.a" data-group="0\.a" hidden>/);
  assert.match(picked, /<a class="hero" href="https:\/\/shop\.nesnezeno\.eco\/product\/90"/);
  assert.match(picked, /aria-current="true">Near &lt;1\.b&gt;<\/a>/);
  // An area with nothing found still shows its heading, its line and Edit.
  const quiet = tabs({ watches: [areaWatch("0.a", { items: [] })] });
  assert.match(
    quiet,
    /<h2>Near &lt;0\.a&gt;<\/h2><a class="edit"[^>]*>Edit<\/a><\/div><p class="sub">Within 3 km, any price<\/p><p class="state">Nothing on sale right now\./,
  );
  assert.doesNotMatch(quiet, /class="chips"/, "one area needs no chips");
  assert.match(quiet, /<a class="btn" href="\/add\/table">Add a restaurant<\/a>/, "the empty Tables tab adds the first restaurant");
});

test("Food and Tables carry the server's clock and the round's length, for the script that keeps them current; no other screen has that script", () => {
  const html = tabs({
    watches: [tableWatch("0.x", { items: [slotItem({ opened: NOW - 60_000 })] })],
    every: 125_000,
    status: { now: NOW, check: { at: NOW - 60_000, partial: false } },
  });
  assert.match(html, new RegExp(`<div hidden data-now="${NOW}" data-every="125000"></div>`));
  const script = html.match(/<script nonce="n">([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script), "the page's script parses");
  assert.match(script, /const ago = function ago\(ms\)/, "ages are counted by the server's own words");
  assert.match(
    script,
    /fetch\("\/" \+ shown\(\) \+ \(\/\[\?&\]done=hidden\(&\|\$\)\/\.test\(location\.search\) \? location\.search : ""\), \{ cache: "no-store" \}\)/,
    "it asks for the tab shown, with a shop's Undo while the address still has it",
  );
  assert.match(script, /res\.status === 404\) return location\.reload\(\)/, "a friend signed out meanwhile gets the page that says so");
  // What lands is fitted to the tab and area of that moment, read after the answer, not before the asking.
  const after = script.slice(script.indexOf("await fetch("));
  assert.match(after, /fit\(main, shown\(\), chosen\(\)\);[\s\S]*replaceWith\(document\.adoptNode\(main\)\)/);
  assert.match(after, /alike\(document, held\)\[nth\]\?\.focus\(/, "focus stays on the same item");
  assert.match(after, /data-to="alerts"/, "the Alerts dot is refreshed with the rest");
  assert.match(
    script,
    /views\(\)\.some\(\(v\) => v\.dataset\.view === event\.target\.closest\("\[data-to\]"\)\?\.dataset\.to\) && refresh\(\)/,
    "tapping Alerts refreshes nothing",
  );
  assert.match(script, /document\.addEventListener\("submit"/, "a form that arrives with a refresh takes no second press either");
  assert.match(script, /dialog\[open\]/, "never under an open sheet");
  assert.match(script, /visibilityState !== "visible"/, "nor in the background");
  assert.equal(
    (html.match(/<span data-since="/g) ?? []).length,
    3,
    "each age shown can count on: the check line twice (one per tab), and the opening",
  );
  assert.doesNotMatch(renderChoose({ nonce: "n", counts: { areas: 0, restaurants: 0 }, from: "food" }), /data-every|DOMParser/);
});

test("content asked for one tab and area and landing after the friend tapped another shows the one they are at now", () => {
  // The page's own nodes, as far as fit reads them.
  const node = (dataset, hidden = false) => ({
    dataset,
    hidden,
    attrs: {},
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
  });
  const root = (nodes) => ({ querySelectorAll: (selector) => nodes[selector] ?? [] });
  // Rendered for Tables with area a picked; the friend has since gone to Food, all areas.
  const views = [node({ view: "food" }, true), node({ view: "tables" })];
  const chips = [node({ show: "" }), node({ show: "a" }), node({ show: "b" })];
  const groups = [node({ group: "a" }), node({ group: "b" }, true)];
  fit(root({ "[data-view]": views, ".chip": chips, "[data-group]": groups }), "food", "");
  assert.deepEqual(
    views.map((v) => v.hidden),
    [false, true],
  );
  assert.deepEqual(
    chips.map((c) => c.attrs["aria-current"]),
    ["true", "false", "false"],
  );
  assert.deepEqual(
    groups.map((g) => g.hidden),
    [false, false],
  );
  fit(root({ "[data-view]": views, ".chip": chips, "[data-group]": groups }), "food", "b");
  assert.deepEqual(
    chips.map((c) => c.attrs["aria-current"]),
    ["false", "false", "true"],
  );
  assert.deepEqual(
    groups.map((g) => g.hidden),
    [true, false],
  );
  // The area was stopped or edited on another device: all of them, never a blank page.
  fit(root({ "[data-view]": views, ".chip": chips, "[data-group]": groups }), "food", "gone");
  assert.deepEqual(
    chips.map((c) => c.attrs["aria-current"]),
    ["true", "false", "false"],
  );
  assert.deepEqual(
    groups.map((g) => g.hidden),
    [false, false],
  );
});

test("Tables leads with the table that opened last, when the runner saw it open, else the soonest", () => {
  const lead = (html) => html.match(/<a class="next" href="([^"]+)"[\s\S]*?<\/section>/)?.[0];
  const soon = slotItem({
    url: "https://www.tablecheck.com/en/shops/x/reserve?soon",
    ends: NOW + 3_600_000,
    date: "2026-12-16",
    time: "21:30",
  });
  const late = slotItem({ url: "https://www.tablecheck.com/en/shops/x/reserve?late", date: "2026-12-18" });
  const unknown = lead(tabs({ tab: "tables", watches: [tableWatch("0.x", { items: [late, soon] })] }));
  assert.match(unknown, /\?soon"/);
  assert.doesNotMatch(unknown, /Opened/, "never a time it doesn't know");
  const opened = lead(
    tabs({
      tab: "tables",
      watches: [
        tableWatch("0.x", { items: [soon, { ...late, opened: NOW - 5 * 60_000 }] }),
        tableWatch("1.y", { items: [{ ...soon, url: "https://www.tablecheck.com/en/shops/y/reserve", opened: NOW - 9 * 60_000 }] }),
      ],
    }),
  );
  assert.match(
    opened,
    /\?late" rel="noreferrer" data-opens="table-sheet" data-sheet="[^"]*"><span class="when">Friday 18 December<\/span><b class="num">19:00<\/b><span class="who"><span><strong>Bistro 0\.x<\/strong>Table for 2<\/span><em>Book<\/em><\/span><\/a><p class="sub fresh">Opened <span data-since="\d+">5 minutes ago<\/span><\/p>/,
  );
  // A known opening leads only while it is recent, and never from a clock set back; else the soonest.
  for (const when of [NOW - 25 * 3_600_000, NOW + 60_000]) {
    const card = lead(tabs({ tab: "tables", watches: [tableWatch("0.x", { items: [soon, { ...late, opened: when }] })] }));
    assert.match(card, /\?soon"/);
    assert.doesNotMatch(card, /Opened/);
  }
  // Each time links to the provider's own page, named in the sheet; one without an https link is text.
  const html = tabs({
    tab: "tables",
    watches: [
      tableWatch("0.x", { items: [slotItem({ url: "http://www.tablecheck.com/x" }), slotItem({ time: "20:00", mode: "waitlist" })] }),
    ],
  });
  assert.match(
    html,
    /<li><span>Tomorrow<\/span><div><span class="time">19:00<\/span><a class="time" href="https:\/\/www\.tablecheck\.com\/en\/shops\/x\/reserve" rel="noreferrer" aria-label="Tomorrow, 20:00, waitlist" data-opens="table-sheet" data-sheet="[^"]*Book on TableCheck[^"]*">20:00<small>waitlist<\/small><\/a><\/div><\/li>/,
  );
  assert.doesNotMatch(html, /http:\/\/www/);
  assert.equal(tabOf(html), "tables");
  assert.match(html, /<a class="btn" href="\/add\/food">Add a food area<\/a>/, "the empty Food tab adds the first area");
  // Nothing found, or not checked yet: the heading, its line and Edit all the same.
  assert.match(
    tabs({ tab: "tables", watches: [tableWatch("0.x", null)] }),
    /<h2>Bistro 0\.x<\/h2><a class="edit" href="\/edit\?id=0\.x" aria-label="Edit Bistro 0\.x">Edit<\/a><\/div><p class="sub">Table for 2, any day, any time, next 30 days<\/p><p class="state">Waiting for the first check\.<\/p>/,
  );
});

test(
  "one friend can neither read nor change another's data, and forged or foreign requests are refused",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice");
    const bob = await friend(server, data, "Bob");
    await post(server, alice, "/restaurants/add", restaurant);
    assert.equal((await post(server, alice, "/alerts/discord", { webhook: WEBHOOK })).status, 303);
    const aliceFiles = () =>
      fs
        .readdirSync(alice.dir)
        .sort()
        .map((name) => [name, fs.readFileSync(path.join(alice.dir, name), "utf8")]);
    const before = aliceFiles();
    const aliceId = path.basename(alice.dir);

    const [aliceWatch] = await watchIds(alice);
    for (const route of ["/", "/alerts", "/alerts?via=discord", "/add", `/edit?id=${encodeURIComponent(aliceWatch)}`, "/food", "/tables"]) {
      const page = (await bob.page(route)).body;
      for (const secret of ["Sushi &lt;Ya&gt;", "sushi-ya", "webhook-secret-token", aliceId, alice.csrf])
        assert.ok(!page.includes(secret), `Bob's ${route} shows ${secret}`);
    }
    // Bob's requests name only Bob's data, whatever they carry.
    for (const [route, fields] of [
      ["/remove", { id: aliceWatch }],
      ["/edit", { ...restaurant, id: aliceWatch }],
      ["/restaurants/add", { ...restaurant, user: aliceId, dir: alice.dir }],
    ]) {
      await post(server, bob, route, fields);
    }
    assert.deepEqual(aliceFiles(), before);
    assert.equal(readUsers(data).find((entry) => entry.user.name === "Bob").user.discord, undefined);
    for (const route of [`/users/${aliceId}/config.json`, `/${aliceId}`, "/config.json", "/../users"]) {
      assert.equal((await request(server, route, { cookie: bob.cookie })).status, 404, route);
    }

    // Every post: Alice's CSRF value is no good with Bob's session, nor is none, nor another site's Origin.
    for (const route of [
      "/alerts/ntfy",
      "/alerts/discord",
      "/alerts/test",
      "/alerts/confirm",
      "/restaurants/add",
      "/offers/add",
      "/edit",
      "/remove",
      "/switch",
    ]) {
      assert.equal((await request(server, route, { method: "POST", cookie: bob.cookie, form: { csrf: alice.csrf } })).status, 403, route);
      assert.equal((await request(server, route, { method: "POST", cookie: alice.cookie, form: {} })).status, 403, route);
      assert.equal(
        (
          await request(server, route, {
            method: "POST",
            cookie: alice.cookie,
            form: { csrf: alice.csrf },
            headers: { Origin: "https://evil.example" },
          })
        ).status,
        403,
        route,
      );
      assert.equal(
        (await request(server, route, { method: "POST", cookie: alice.cookie, form: { csrf: alice.csrf }, headers: { Origin: "null" } }))
          .status,
        403,
        route,
      );
    }
    // No GET changes anything, whatever it carries.
    for (const route of [
      "/alerts/ntfy",
      "/alerts/confirm",
      "/remove",
      `/edit?id=${encodeURIComponent(aliceWatch)}&name=x`,
      `/add/table?url=${encodeURIComponent("https://www.tablecheck.com/en/shops/get-place")}`,
      "/offers/add?place=Karlin",
    ]) {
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
    await post(server, alice, "/restaurants/add", {
      ...restaurant,
      url: "https://www.tablecheck.com/en/shops/other-place",
      booking: "true",
      "booking[enabled]": "true",
      pay: "1",
    });
    assert.doesNotMatch(fs.readFileSync(path.join(alice.dir, "config.json"), "utf8"), /booking|pay/);

    // Unknown and revoked tokens look like any unknown path, unless the browser
    // still holds a sign-in that stopped working: that one is told what to do.
    const unknown = await request(server, "/nowhere");
    assert.deepEqual([unknown.status, unknown.body], [404, "Not found\n"]);
    // A browser opening one gets a page that says so, the same for an unknown path and an unknown or dead invite.
    const html = { headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" } };
    const shown = await request(server, "/nowhere", html);
    assert.deepEqual([shown.status, shown.headers["content-type"]], [404, "text/html; charset=utf-8"]);
    assert.match(shown.body, /<h1>This link doesn(&#39;|')t work<\/h1>/);
    const unnonced = (body) => body.replace(/nonce="[^"]+"/g, "");
    assert.equal(unnonced((await request(server, `/i/${"A".repeat(43)}`, html)).body), unnonced(shown.body));
    // A page opened with no sign-in at all (an icon added to the Home Screen from it) says what to do, and nothing else.
    const signedOut = await request(server, "/");
    assert.equal(signedOut.status, 404);
    assert.match(signedOut.body, /<h1>Open your invite link<\/h1>/);
    assert.match(signedOut.body, /Delete it \(press and hold it, then Remove App\)/);
    // A form posted from a page whose sign-in is gone says the same, refused.
    const postedOut = await request(server, "/pause", { method: "POST", form: { for: "always" }, headers: { Accept: "text/html" } });
    assert.equal(postedOut.status, 403);
    assert.match(postedOut.body, /<h1>Open your invite link<\/h1>/);
    assert.deepEqual(
      [(await request(server, "/pause", { method: "POST", form: { for: "always" } })).body],
      ["Not found\n"],
      "the page's script still gets a plain answer",
    );
    assert.equal((await request(server, `/i/${"A".repeat(43)}`)).body, unknown.body);
    const stale = await request(server, "/", { cookie: "seatgoblin=nonsense" });
    assert.equal(stale.status, 404);
    assert.match(stale.body, /Open your invite link again/);
    assert.equal((await request(server, "/", { headers: { Host: "attacker.example" }, cookie: bob.cookie })).status, 400);
    assert.equal((await request(server, "/", { headers: { Host: `localhost:${server.port}` }, cookie: bob.cookie })).status, 200);
    const revoked = await cli(["revoke", "--dir", data, "--name", "Bob"]);
    assert.equal(revoked.code, 0, revoked.stderr);
    assert.equal((await request(server, `/i/${bob.token}`)).body, unknown.body);
    assert.equal(unnonced((await request(server, `/i/${bob.token}`, html)).body), unnonced(shown.body));
    assert.match((await bob.page()).body, /Open your invite link again/);
    assert.match((await post(server, bob, "/alerts/ntfy")).body, /Open your invite link again/);
    assert.equal((await cli(["revoke", "--dir", data, "--name", "Bob"])).code, 1);

    // A new link for a known name: the old one stops working, and so does the old alert channel.
    const again = await cli(["invite", "--dir", data, "--name", "Alice", "--url", PUBLIC]);
    assert.match(
      again.stderr,
      /previous link for Alice no longer works\. Every place their alerts went was reset too \(ntfy, page notifications, Discord\): nothing reaches them until they set alerts up again from their page\./,
    );
    assert.match((await alice.page()).body, /Open your invite link again/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8")).ntfy, undefined);
  },
);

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
  const [aliceTopic, bobTopic] = [
    topicOf((await alice.page("/alerts?place=ntfy")).body),
    topicOf((await bob.page("/alerts?place=ntfy")).body),
  ];
  assert.notEqual(aliceTopic, bobTopic);

  // Only the button switches, with Bob's own CSRF value and a link that works.
  const invite = prompt.body.match(/name="invite" value="([^"]+)"/)[1];
  assert.equal(
    (await request(server, "/switch", { method: "POST", cookie: bob.cookie, form: { csrf: alice.csrf, invite } })).status,
    403,
    "Alice's CSRF value is not Bob's",
  );
  assert.equal((await post(server, bob, "/switch", { invite: "A".repeat(43) })).status, 404);
  const switched = await post(server, bob, "/switch", { invite });
  assert.deepEqual([switched.status, switched.headers.location], [303, "/"]);
  const cookie = switched.headers["set-cookie"][0].split(";")[0];
  assert.equal(topicOf((await request(server, "/alerts?place=ntfy", { cookie })).body), aliceTopic);
  assert.equal(topicOf((await bob.page("/alerts?place=ntfy")).body), bobTopic, "Bob's own browser is still Bob's");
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
  assert.equal(
    (await request(server, `/i/${alice.token}`, { headers: { "Sec-Fetch-Site": "same-site" } })).headers["set-cookie"],
    undefined,
  );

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

test(
  "a cycle that throws ends the server non-zero, with the reason logged",
  { timeout: 30_000, skip: process.getuid?.() === 0 && "root reads an unreadable directory" },
  async (t) => {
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
    const stopped = fs
      .readFileSync(path.join(data, "host.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse)
      .find((line) => line.event === "runner-stopped");
    assert.match(stopped.error, /EACCES/);
  },
);

test(
  "a friend whose list the server can't read gets a plain page, a log that can't be written ends nothing, and a broken user.json is never guessed at",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const broken = await friend(server, data, "Broken");
    const fine = await friend(server, data, "Fine");
    fs.writeFileSync(path.join(broken.dir, "config.json"), "{not json");
    // The disk is full, as far as the log can tell.
    fs.rmSync(path.join(data, "host.log"));
    fs.mkdirSync(path.join(data, "host.log"));
    for (const route of ["/", "/tables", "/alerts"]) {
      const page = await broken.page(route);
      assert.equal(page.status, 500);
      assert.match(page.body, /Your list can(&#39;|')t be read[\s\S]*Ask whoever runs this SeatGoblin to fix it/);
      assert.doesNotMatch(page.body, new RegExp(`${data}|\\.mjs|config\\.json`), "no path or source");
    }
    for (const text of ["null", '{"shops":{}}', '{"shops":[1]}']) {
      fs.writeFileSync(path.join(broken.dir, "config.json"), text);
      assert.equal((await broken.page("/")).status, 500, text);
    }
    // A list the runner refuses but that reads is shown, so the watch it refuses can be stopped.
    fs.writeFileSync(
      path.join(broken.dir, "config.json"),
      JSON.stringify({
        shops: [{ shop: "https://www.tablecheck.com/en/shops/odd/reserve", name: "Odd", partySize: 2, targets: [], extra: true }],
      }),
    );
    assert.equal((await broken.page("/tables")).status, 200);
    const odd = (await watchIds(broken))[0];
    assert.equal((await post(server, broken, "/remove", { id: odd })).status, 303);
    assert.equal(fs.existsSync(path.join(broken.dir, "config.json")), false);
    assert.equal((await fine.page("/")).status, 200, "the others are served as before");
    assert.equal((await post(server, fine, "/pause", { for: "always" })).status, 303, "and what they change is logged to stdout alone");
    assert.equal(server.child.exitCode, null, "the server is still up");
    assert.equal((await post(server, fine, "/pause", { for: "none" })).status, 303);
    // The child's stderr may reach this process after the response does.
    for (let i = 0; i < 40 && !server.output().includes('"event":"log-not-written"'); i++) await Bun.sleep(50);
    assert.equal(server.output().match(/"event":"log-not-written"/g)?.length, 1, "said once while it keeps failing");

    // A user.json that can't be read may be the friend named: neither invite nor revoke guesses.
    fs.writeFileSync(path.join(broken.dir, "user.json"), "{");
    for (const command of ["invite", "revoke"]) {
      const refused = await cli([command, "--dir", data, "--name", "Broken", ...(command === "invite" ? ["--url", PUBLIC] : [])]);
      assert.equal(refused.code, 1);
      assert.ok(refused.stderr.includes(path.join(broken.dir, "user.json")), refused.stderr);
      assert.match(refused.stderr, /delete its directory to remove that friend/);
    }
    assert.equal(readUsers(data).length, 2, "no second Broken");
    assert.equal((await cli(["revoke", "--dir", data, "--name", "Fine"])).code, 0, "a friend who can be read is found");
  },
);

test(
  "a request that fails gets a page that names nothing of the failure, or a plain answer for the page's script",
  { timeout: 30_000, skip: process.getuid?.() === 0 && "root writes a read-only directory" },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice");
    fs.chmodSync(alice.dir, 0o500);
    const fields = { csrf: alice.csrf, for: "always" };
    const shown = await request(server, "/pause", { method: "POST", cookie: alice.cookie, form: fields, headers: { Accept: "text/html" } });
    assert.deepEqual([shown.status, shown.headers["content-type"]], [500, "text/html; charset=utf-8"]);
    assert.match(shown.body, /<h1>Something went wrong<\/h1>/);
    assert.doesNotMatch(shown.body, new RegExp(`${data}|\\.mjs|EACCES|user\\.json`), "no path, source or reason");
    const nonce = shown.headers["content-security-policy"].match(/'nonce-([^']+)'/)[1];
    assert.ok(shown.body.includes(`<style nonce="${nonce}">`), "its style is allowed");
    const plain = await request(server, "/pause", {
      method: "POST",
      cookie: alice.cookie,
      form: fields,
      headers: { Accept: "application/json" },
    });
    assert.deepEqual([plain.status, plain.body], [500, "Something went wrong\n"]);
    fs.chmodSync(alice.dir, 0o700);
    assert.match(server.output(), /"event":"request-failed"/);
    assert.equal(server.child.exitCode, null, "the server is still up");
  },
);

test("a post that is too large or nobody's is refused without a line in the log", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");
  // Chunked, so no Content-Length gives its size away before it is read.
  const send = (cookie) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: server.port,
          path: "/pause",
          method: "POST",
          headers: {
            Host: "alerts.test",
            Origin: PUBLIC,
            "Content-Type": "application/x-www-form-urlencoded",
            ...(cookie && { Cookie: cookie }),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      for (let i = 0; i < 5; i++) req.write("x".repeat(8 * 1024));
      req.end();
    });
  assert.equal(await send(), 404);
  assert.equal(await send(alice.cookie), 413);
  assert.doesNotMatch(server.output(), /request-failed/);
});

test("the host unit restarts serve only on failure, and reads no .env", () => {
  const unit = fs.readFileSync(path.join(root, "deploy", "seatgoblin-host.service"), "utf8");
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^SuccessExitStatus=130 143$/m);
  assert.match(unit, /^ExecStart=\S*bun --no-env-file \S+ host serve --dir \S+ --url https:\/\/\S+$/m);
  assert.doesNotMatch(unit, /^EnvironmentFile=/m);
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
  const bobTopic = (await bob.page("/alerts?place=ntfy")).body.match(/<code id="topic">([^<]+)</)[1];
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

  let res = await post(server, alice, "/alerts/discord", { webhook: WEBHOOK });
  assert.deepEqual([res.status, res.headers.location], [303, "/alerts?place=discord&done=discord"]);
  let page = (await alice.page("/alerts?place=discord")).body;
  assert.match(page, /webhook ending in <code>…oken<\/code>/);
  assert.match(page, /Not set up yet: send a test, and once it arrives this switches on\./);
  assert.ok(!page.includes("webhook-secret-token"), "a pasted webhook is never shown back in full");
  // A new place takes nothing from the others: ntfy stays on, Discord waits for its test.
  const main = (await alice.page("/alerts")).body;
  assert.match(main, /aria-checked="true" aria-label="ntfy"/);
  assert.match(main, /<a class="r" href="\/alerts\?place=discord"><span class="t">Discord<span class="sub">Not tested yet<\/span>/);
  // A test that went to her topic confirms nothing here.
  const stale = await post(server, alice, "/alerts/confirm", { place: "discord", sent: testedTarget(JSON.parse(saved), "ntfy") });
  assert.equal(stale.status, 409);
  // Switching it on before a test leads to its test instead.
  res = await post(server, alice, "/alerts/switch", { place: "discord", on: "1" });
  assert.deepEqual([res.status, res.headers.location], [303, "/alerts?place=discord"]);
  assert.equal(JSON.parse(fs.readFileSync(userFile, "utf8")).discord.on, false);

  let sent = server.hub.requests.length;
  const tested = (await post(server, alice, "/alerts/test", { place: "discord" })).headers.location;
  assert.match(tested, /^\/alerts\?place=discord&sent=[\w-]{43}&done=test$/);
  assert.match((await alice.page(tested)).body, /A test is on its way to your Discord channel/);
  const posts = server.hub.requests.slice(sent);
  assert.deepEqual(
    posts.map((r) => [r.method, r.url]),
    [["POST", "/api/webhooks/123456/webhook-secret-token"]],
  );
  assert.equal(JSON.parse(posts[0].body).embeds[0].title, "SeatGoblin test");
  assert.match(errorOf((await post(server, alice, "/alerts/test", { place: "discord" })).body), /few seconds/, "one test at a time");
  res = await post(server, alice, "/alerts/confirm", { place: "discord", sent: new URL(tested, PUBLIC).searchParams.get("sent") });
  assert.deepEqual([res.status, res.headers.location], [303, "/alerts?done=on&on=discord"]);
  assert.match((await alice.page(res.headers.location)).body, /<p class="toast" role="status">Discord is on\.<\/p>/);
  assert.deepEqual(
    places(JSON.parse(fs.readFileSync(userFile, "utf8")), "https://ntfy.sh").map(({ id, on, confirmed }) => [id, on, confirmed]),
    [
      ["ntfy", true, true],
      ["discord", true, true],
    ],
    "both on",
  );

  const bobSent = server.hub.requests.length;
  await post(server, bob, "/alerts/test");
  const bobPosts = server.hub.requests.slice(bobSent);
  assert.deepEqual(
    bobPosts.map((r) => [r.url, JSON.parse(r.body).topic]),
    [["/", bobTopic]],
  );

  // Send a test alert: to everything that is on, each once, and the result names each.
  const carol = await friend(server, data, "Carol");
  await post(server, carol, "/alerts/discord", { webhook: WEBHOOK });
  await post(server, carol, "/alerts/confirm", {
    place: "discord",
    sent: testedTarget(JSON.parse(fs.readFileSync(path.join(carol.dir, "user.json"), "utf8")), "discord"),
  });
  sent = server.hub.requests.length;
  res = await post(server, carol, "/alerts/test");
  assert.deepEqual([res.status, res.headers.location], [303, "/alerts?done=sent&ok=ntfy&ok=Discord"]);
  assert.deepEqual(
    server.hub.requests
      .slice(sent)
      .map((r) => r.url)
      .sort(),
    ["/", "/api/webhooks/123456/webhook-secret-token"],
  );
  assert.match(
    (await carol.page(res.headers.location)).body,
    /<p class="toast" role="status">Test sent to ntfy and Discord\. Check that it arrived\.<\/p>/,
  );

  // Switched off and on again: no new test.
  res = await post(server, alice, "/alerts/switch", { place: "ntfy", on: "0" });
  assert.deepEqual([res.status, res.headers.location], [303, "/alerts"]);
  page = (await alice.page("/alerts")).body;
  assert.match(page, /<button class="sw" type="submit" name="on" value="1" role="switch" aria-checked="false" aria-label="ntfy">/);
  res = await request(server, "/alerts/switch", {
    method: "POST",
    cookie: alice.cookie,
    form: { csrf: alice.csrf, place: "ntfy", on: "1" },
    headers: { Accept: "application/json" },
  });
  assert.deepEqual(JSON.parse(res.body), { on: true, next: null, off: false }, "the page's script is answered in JSON");
  // Everything off: said plainly, and nothing to test.
  await post(server, alice, "/restaurants/add", restaurant);
  for (const place of ["ntfy", "discord"]) await post(server, alice, "/alerts/switch", { place, on: "0" });
  page = (await alice.page("/alerts")).body;
  assert.match(
    page,
    /<strong>Alerts are off<\/strong><p class="sub">Nothing is sent until you switch a place on\. Your watches are still checked, so Food and Tables stay current\./,
  );
  assert.doesNotMatch(page, /Send a test alert/);
  assert.match((await alice.page("/")).body, /<strong>Alerts are off<\/strong>/);
  await post(server, alice, "/alerts/switch", { place: "ntfy", on: "1" });

  // Removed: gone, and the topic is kept.
  const topic = JSON.parse(saved).ntfy.url;
  res = await post(server, alice, "/alerts/remove", { place: "discord" });
  assert.deepEqual([res.status, res.headers.location], [303, "/alerts?done=removed"]);
  assert.equal(JSON.parse(fs.readFileSync(userFile, "utf8")).discord, undefined);
  assert.equal(JSON.parse(fs.readFileSync(userFile, "utf8")).ntfy.url, topic);

  // Nothing secret reaches the log or the server's output.
  const log = fs.readFileSync(path.join(data, "host.log"), "utf8") + server.output();
  for (const secret of ["webhook-secret-token", topic.split("/").at(-1), bobTopic, alice.token, bob.token, alice.csrf]) {
    assert.ok(!log.includes(secret), `the log names ${secret}`);
  }
});

test(
  "a watch can send its alerts to places of its own, says so in its line, and goes back to the usual places when they are removed",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data);
    const alice = await friend(server, data, "Alice");
    await post(server, alice, "/restaurants/add", restaurant);
    const [id] = await watchIds(alice);
    // With one place there is nothing to choose.
    assert.doesNotMatch((await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body, /Send alerts to/);
    await post(server, alice, "/alerts/discord", { webhook: WEBHOOK });
    await post(server, alice, "/alerts/confirm", {
      place: "discord",
      sent: testedTarget(JSON.parse(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8")), "discord"),
    });
    await post(server, alice, "/alerts/switch", { place: "discord", on: "0" });
    let form = (await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body;
    assert.match(
      form,
      /<fieldset class="send-to"><legend>Send alerts to<\/legend>[\s\S]*value="usual" checked>[\s\S]*<p class="muted gap usual">Now ntfy\. Change them in Alerts\.<\/p>[\s\S]*name="alerts-to" value="ntfy">[\s\S]*name="alerts-to" value="discord">/,
      "the usual places, or any set up, off ones too",
    );
    // Chosen with nothing ticked is refused; a watch's own choice is not part of its version.
    let res = await post(server, alice, "/edit", { ...formOf(form), alerts: "chosen" });
    assert.equal(res.status, 400);
    assert.equal(errorOf(res.body), "Tick where this watch&#39;s alerts go, or send them to the usual places.");
    res = await post(server, alice, "/edit", { ...formOf(form), alerts: "chosen", "alerts-to": "discord" });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual(configOf(alice).shops[0].alerts, ["discord"]);
    const [same] = await watchIds(alice);
    assert.equal(same, id, "the watch keeps its id");
    assert.match(
      (await alice.page("/tables")).body,
      /<p class="sub">Table for 2, Fri, 18:00 to 21:00, next 14 days<span class="to">Alerts go to Discord<\/span><\/p>/,
    );
    form = (await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body;
    assert.match(form, /value="chosen" checked>[\s\S]*name="alerts-to" value="discord" checked>/);
    // An area found by search carries the choice through "Which place do you mean?".
    res = await post(server, alice, "/offers/add", {
      place: "Karlin",
      radius: "3",
      price: "any",
      alerts: "chosen",
      "alerts-to": ["ntfy", "discord"],
    });
    assert.match(res.body, /Which place do you mean\?/);
    for (const [html] of res.body.matchAll(/<form [\s\S]*?<\/form>/g)) {
      const along = [...html.matchAll(/<input type="hidden" name="(alerts[\w-]*)" value="([^"]*)">/g)].map((m) => `${m[1]}=${m[2]}`);
      assert.deepEqual(along, ["alerts=chosen", "alerts-to=ntfy", "alerts-to=discord"]);
    }
    res = await post(server, alice, "/offers/add", {
      radius: "3",
      price: "any",
      alerts: "chosen",
      "alerts-to": ["ntfy", "discord"],
      pick: res.body.match(/name="pick" required value="([^"]+)"/)[1],
    });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual(configOf(alice).shops[1].alerts, ["ntfy", "discord"]);
    // Removing its only place sends its alerts to the usual places again, and says so.
    res = await post(server, alice, "/alerts/remove", { place: "discord" });
    assert.equal(res.headers.location, "/alerts?done=removed&watches=1");
    assert.match(
      (await alice.page(res.headers.location)).body,
      /Removed\. A watch that sent its alerts only there now uses the usual places\./,
    );
    assert.equal(configOf(alice).shops[0].alerts, undefined);
    assert.match(
      (await alice.page("/tables")).body,
      /<p class="sub">Table for 2, Fri, 18:00 to 21:00, next 14 days<\/p>/,
      "its line no longer names a place",
    );
    // A form without the choice leaves it as it is.
    res = await post(server, alice, "/edit", { ...formOf((await alice.page(`/edit?id=${encodeURIComponent(id)}`)).body), party: "3" });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.equal(configOf(alice).shops[0].partySize, 3);
    assert.equal(configOf(alice).shops[0].alerts, undefined);
    // The add form sent again with another choice keeps the one it sent last.
    res = await post(server, alice, "/restaurants/add", { ...restaurant, party: "3", alerts: "chosen", "alerts-to": "ntfy" });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual(
      configOf(alice).shops.map((shop) => shop.alerts),
      [["ntfy"], ["ntfy"]],
    );
    // A watch whose chosen places all left another way (a device its service dropped) opens on the usual places, and saves.
    await post(server, alice, "/alerts/discord", { webhook: WEBHOOK });
    await post(server, alice, "/alerts/confirm", {
      place: "discord",
      sent: testedTarget(JSON.parse(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8")), "discord"),
    });
    const stored = configOf(alice);
    stored.shops[0].alerts = ["0123456789abcdef"];
    fs.writeFileSync(path.join(alice.dir, "config.json"), JSON.stringify(stored));
    const [left] = await watchIds(alice);
    form = (await alice.page(`/edit?id=${encodeURIComponent(left)}`)).body;
    assert.match(form, /value="usual" checked>/);
    assert.doesNotMatch(form, /name="alerts-to" value="[^"]+" checked>/);
    res = await post(server, alice, "/edit", { ...formOf(form), party: "4" });
    assert.equal(res.status, 303, errorOf(res.body));
    assert.deepEqual([configOf(alice).shops[0].partySize, configOf(alice).shops[0].alerts], [4, undefined]);
  },
);

test("a test alert is one quick attempt that follows no redirect, and a failure is said in plain words", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  let origin;
  // The ntfy server answers a publish with a redirect elsewhere.
  const server = await serve(t, data, { answer: (req, res) => res.writeHead(307, { Location: `${origin}/followed` }).end() });
  origin = server.hub.origin;
  const alice = await friend(server, data, "Alice");
  const sent = server.hub.requests.length;
  const res = await post(server, alice, "/alerts/test", { place: "ntfy" });
  assert.equal(res.status, 400);
  assert.equal(errorOf(res.body), "The test didn&#39;t go through. Try again in a minute.");
  assert.deepEqual(
    server.hub.requests.slice(sent).map((r) => [r.method, r.url]),
    [["POST", "/"]],
  );
  // Sent to everything that is on, the place it didn't reach is named.
  const bob = await friend(server, data, "Bob");
  const all = await post(server, bob, "/alerts/test");
  assert.deepEqual([all.status, all.headers.location], [303, "/alerts?done=sent&failed=ntfy"]);
  const page = (await bob.page(all.headers.location)).body;
  assert.equal(errorOf(page), "The test didn&#39;t reach ntfy. Open it below to check.");
  assert.match(page, /<span class="sub warn">Alerts aren't getting through<\/span>/);
  assert.match(
    page,
    /<i class="dot"><\/i><span class="vh">, not getting through<\/span>/,
    "with every usual place failing, Alerts is marked",
  );
  // Food and Tables say so first.
  await post(server, bob, "/offers/add", area);
  const food = (await bob.page("/food")).body;
  assert.match(
    food,
    /<div class="card setup"><strong>Alerts aren't getting through<\/strong><p class="sub">ntfy doesn(&#39;|')t accept them right now\. [^<]*<\/p><a class="btn" href="\/alerts">Open Alerts<\/a><\/div>/,
  );
  assert.match(food, /<i class="dot"><\/i><span class="vh">, not getting through<\/span>/);
  // A test that reached some places and not others: one notice, and the place it missed is marked.
  const carol = await friend(server, data, "Carol");
  const mixed = (await carol.page("/alerts?done=sent&ok=This%20computer&failed=ntfy")).body;
  assert.match(
    mixed,
    /<p class="toast" role="status">Test sent to this computer\. Check that it arrived\. <span class="warn">It didn(&#39;|')t reach ntfy\. Open it below to check\.<\/span><\/p>/,
  );
  assert.equal(errorOf(mixed), undefined, "no second notice");
  assert.match(mixed, /<span class="t">ntfy<span class="sub warn">Alerts aren't getting through<\/span>/);
  assert.doesNotMatch((await carol.page("/alerts?failed=ntfy")).body, /class="sub warn"/, "only a test's own result marks a row");
  assert.doesNotMatch((await carol.page("/alerts?done=sent&failed=ntfy&via=page")).body, /class="sub warn"/);
  const both = (await carol.page("/alerts?done=sent&ok=ntfy&failed=ntfy")).body;
  assert.equal(
    errorOf(both),
    "The test didn&#39;t reach ntfy. Open it below to check.",
    "a place both reached and missed counts as missed",
  );
  assert.doesNotMatch(both, /Test sent to/);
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

// A browser as Chrome on a Mac and Safari on an iPhone name themselves.
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
const SECURE = "https://alerts.test";

/** The guide's pictures on a page: each one's text alternative, in order. */
const pictureLabels = (body) =>
  [...body.matchAll(/<svg class="pic[^"]*" viewBox="[^"]+" role="img" aria-label="([^"]+)">/g)].map((m) => m[1]);
/** The drawings on a page: each one's size and what it holds. */
const drawings = (body) =>
  [...body.matchAll(/<svg class="pic[^"]*" viewBox="0 0 (\d+) (\d+)"[^>]*>([\s\S]*?)<\/svg>/g)].map(([, w, h, inner]) => ({
    w: Number(w),
    h: Number(h),
    inner,
  }));
/** Every ring of every drawing on a page lies inside its picture, its line too. */
function fitsAll(body) {
  for (const { w, h, inner } of drawings(body)) {
    for (const [, x, y, rw, rh] of inner.matchAll(/<rect class="hl[^"]*" x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)) {
      assert.ok(
        Number(x) >= 2 && Number(y) >= 2 && Number(x) + Number(rw) <= w - 2 && Number(y) + Number(rh) <= h - 2,
        `a ring at ${x},${y} leaves a ${w}x${h} picture`,
      );
    }
  }
}
/** No drawing on a page carries any of `words` (a friend's name, sign-in or the server's address). */
function noOneIn(body, words) {
  const drawings = body.match(/<svg class="pic[\s\S]*?<\/svg>/g) ?? [];
  assert.ok(drawings.length, "there are drawings");
  for (const drawing of drawings) for (const word of words) assert.ok(!drawing.includes(word), `${word} is in a drawing`);
}

/** Invite `name` on the https server and open their link: as `friend`, without alerts set up. */
async function secureFriend(server, data, name) {
  const invited = await cli(["invite", "--dir", data, "--name", name, "--url", SECURE]);
  const token = invited.stdout.trim().split("/i/")[1];
  const welcome = await request(server, `/i/${token}`);
  const cookie = welcome.headers["set-cookie"][0].split(";")[0];
  assert.match(cookie, /^__Host-seatgoblin=/);
  const csrf = (await request(server, "/add/food", { cookie })).body.match(/name="csrf" value="([^"]+)"/)[1];
  const dir = readUsers(data).find((entry) => entry.user.name === name).dir;
  const send = (route, fields = {}, agent = MAC) =>
    request(server, route, { method: "POST", cookie, form: { csrf, ...fields }, headers: { Origin: SECURE, "User-Agent": agent } });
  return {
    token,
    cookie,
    csrf,
    dir,
    send,
    page: (route = "/", agent = MAC) => request(server, route, { cookie, headers: { "User-Agent": agent } }),
    user: () => JSON.parse(fs.readFileSync(path.join(dir, "user.json"), "utf8")),
  };
}

test(
  "page notifications: a computer and a phone each on once its test is taken, encrypted for each browser alone; a dead one is said plainly",
  { timeout: 60_000 },
  async (t) => {
    const data = scratch(t);
    let dies = false;
    const server = await serve(t, data, {
      url: SECURE,
      answer: (req, res) => {
        if (req.url.startsWith("/fcm/send/dies")) return res.writeHead(dies ? 410 : 201).end();
        if (req.url.startsWith("/fcm/") || req.url.startsWith("/wpush/") || req.url.startsWith("/apple/")) return res.writeHead(201).end();
        if (req.url.startsWith("/gone")) return res.writeHead(410).end();
        return accept(req, res);
      },
    });
    const alice = await secureFriend(server, data, "Alice");
    assert.deepEqual([(await alice.send("/offers/add", area)).headers.location], ["/alerts?done=first"]);
    assert.match((await alice.page("/")).body, /<strong>One more step: turn on notifications<\/strong>/);
    const keyFile = path.join(data, "push-key.json");
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    const publicKey = (await alice.page("/alerts?via=page&where=here")).body.match(/data-key="([\w-]+)"/)[1];
    assert.ok(
      !fs.readFileSync(path.join(data, "host.log"), "utf8").includes(JSON.parse(fs.readFileSync(keyFile, "utf8")).d),
      "the private key is never logged",
    );

    // On a computer: this computer first, the most prominent thing, then where else alerts can go.
    let page = await alice.page("/alerts");
    assert.match(page.headers["content-security-policy"], /manifest-src 'self'; worker-src 'self'/);
    assert.match(
      page.body,
      /<div class="card setup"><strong>One more step: turn on notifications<\/strong><p class="sub">Nothing is watched until you do\.<\/p><a class="btn" href="\/alerts\?via=page">Get them on this computer<\/a><\/div>/,
    );
    assert.match(
      page.body,
      /href="\/alerts\?place=ntfy"[\s\S]*href="\/alerts\?place=discord"[\s\S]*href="\/alerts\?via=page&amp;where=another"><span class="t new">Add a phone or computer/,
    );
    page = await alice.page("/alerts?via=page");
    assert.match(page.body, /<h2>Where do you want alerts\?<\/h2>/);
    assert.match(page.body, /<a class="r" href="\/alerts\?via=page&amp;where=here"><span class="t">This computer<span class="sub">/);
    // "My phone": a code and a link that open this friend's own page there, signed in, at this step.
    page = await alice.page("/alerts?via=page&where=phone");
    const link = `${SECURE}/i/${alice.token}?to=alerts`;
    assert.match(page.body, /<svg class="qr"/);
    assert.match(page.body, new RegExp(`<code id="invite">${link.replace(/[?.]/g, "\\$&")}</code>`));
    const opened = await request(server, `/i/${alice.token}?to=alerts`, { headers: { "Sec-Fetch-Site": "none" } });
    assert.match(opened.body, /http-equiv="refresh" content="0;url=\/alerts\?via=page"/);
    const fromChat = await request(server, `/i/${alice.token}?to=alerts`, { headers: { "Sec-Fetch-Site": "cross-site" } });
    assert.match(fromChat.body, new RegExp(`url=/i/${alice.token}\\?to=alerts&amp;continue"`), "reopened from here, still on to the step");
    // "This computer": the steps, one state per what the browser can do, chosen by the script.
    page = await alice.page("/alerts?via=page&where=here");
    for (const state of ["install", "turn-on", "allow", "denied", "dismissed", "unsupported", "old", "inapp", "on"])
      assert.match(page.body, new RegExp(`<div data-state="${state}" hidden>`), state);
    assert.match(page.body, /<p data-state="none">Notifications from this page need JavaScript/, "what shows without JavaScript");
    assert.match(
      page.body,
      /<ol class="guide"><li><div class="head"><span class="n" aria-hidden="true">1<\/span><div><p class="do"><span class="vh">Step 1: <\/span>Click <span class="key">[\s\S]*?Turn on notifications<\/span>\.<\/p><\/div><\/div><button class="primary" type="button" data-turn-on>/,
      "the first step's picture is the button itself",
    );
    assert.match(
      page.body,
      /<span class="vh">Step 2: <\/span>Click <span class="key">Allow<\/span>\.<\/p><\/div><\/div><svg class="pic wide" viewBox="[^"]+" role="img" aria-label="The browser asks under the address, at its left\. Allow is on the right\.">/,
      "Chrome's question",
    );
    assert.match(page.body, /aria-label="A SeatGoblin alert at the top right of your screen\."/, "a Mac shows it at the top right");

    // The service worker: from this server, for anyone, caching nothing.
    const sw = await request(server, "/sw.js");
    assert.equal(sw.status, 200);
    assert.match(sw.headers["content-type"], /^text\/javascript/);
    assert.equal(sw.headers["cache-control"], "no-cache");
    assert.match(sw.body, /showNotification/);
    assert.doesNotMatch(sw.body, /caches|addEventListener\("fetch"/);
    assert.equal(
      sw.headers["content-security-policy"],
      "default-src 'none'; img-src 'self'",
      "it may load the notification's icon and badge, nothing else",
    );

    // A subscription is the browser's word: only the real push services, with real keys.
    const before = fs.readFileSync(path.join(alice.dir, "user.json"), "utf8");
    for (const endpoint of [
      "https://evil.example/fcm/send/x",
      "http://fcm.googleapis.com/fcm/send/x",
      "https://fcm.googleapis.com:444/fcm/send/x",
      "https://127.0.0.1/x",
    ]) {
      const sub = browserSubscription(endpoint);
      const res = await alice.send("/alerts/device", { endpoint, p256dh: sub.p256dh, auth: sub.auth });
      assert.equal(res.status, 400, endpoint);
    }
    const short = browserSubscription();
    assert.equal((await alice.send("/alerts/device", { endpoint: short.endpoint, p256dh: short.p256dh, auth: "AAAA" })).status, 400);
    assert.equal(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8"), before, "nothing refused was saved");
    assert.equal(
      (
        await request(server, "/alerts/device", {
          method: "POST",
          cookie: alice.cookie,
          form: { endpoint: short.endpoint },
          headers: { Origin: SECURE },
        })
      ).status,
      403,
      "the anti-forgery value is required",
    );

    // Turned on for this computer: saved, and a test goes out at once, encrypted for this browser alone.
    const mac = browserSubscription("https://fcm.googleapis.com/fcm/send/mac");
    let seen = server.hub.requests.length;
    let res = await alice.send("/alerts/device", { endpoint: mac.endpoint, p256dh: mac.p256dh, auth: mac.auth });
    assert.equal(res.status, 200);
    const added = JSON.parse(res.body);
    assert.equal(added.next, `/alerts?place=${added.device}&sent=${added.device}&done=test`);
    let pushes = server.hub.requests.slice(seen).filter((r) => r.url.startsWith("/fcm/"));
    assert.equal(pushes.length, 1);
    assert.deepEqual([pushes[0].headers["content-encoding"], pushes[0].headers.ttl], ["aes128gcm", "300"]);
    const claims = vapidClaims(pushes[0].headers.authorization);
    assert.deepEqual([claims.claims.aud, claims.claims.sub, claims.key], ["https://fcm.googleapis.com", SECURE, publicKey]);
    assert.deepEqual(JSON.parse(decrypt(pushes[0].bytes, mac)), {
      title: "SeatGoblin test",
      body: "It works. Your table and food alerts will arrive here.\n\nSeatGoblin",
      found: JSON.parse(decrypt(pushes[0].bytes, mac)).found,
    });
    assert.throws(() => decrypt(pushes[0].bytes, browserSubscription()), "no one else can read it");
    page = await alice.page(added.next);
    // Its push service took the test, so it is set up and on: nothing to confirm.
    assert.match(
      page.body,
      /<strong>Notifications are set up on Chrome on Mac<\/strong><p class="sub">A test is on its way\. It can take a few seconds\.<\/p><a class="btn" href="\/">Done<\/a><a class="quiet gap" href="[^"]*trouble">Nothing arrived<\/a>/,
    );
    assert.doesNotMatch(
      page.body,
      /alerts\/confirm|Something not working|Remove this|class="dock"|id="add-sheet"/,
      "with nothing else on the screen",
    );
    assert.deepEqual(
      alice.user().devices.map((d) => [d.on, d.confirmed]),
      [[true, true]],
    );
    assert.doesNotMatch((await alice.page("/")).body, /class="card setup"|not set up/);
    const trouble = (await alice.page(`/alerts?place=${added.device}&trouble`)).body;
    assert.match(trouble, /Nothing arrived on Chrome on Mac\?[\s\S]*Focus or Do Not Disturb is off\./);

    // And a phone, from the code: its own row, its own test.
    const iphone = browserSubscription("https://web.push.apple.com/apple/iphone");
    seen = server.hub.requests.length;
    res = await alice.send("/alerts/device", { endpoint: iphone.endpoint, p256dh: iphone.p256dh, auth: iphone.auth }, IPHONE);
    const phone = JSON.parse(res.body).device;
    pushes = server.hub.requests.slice(seen).filter((r) => r.url.startsWith("/apple/"));
    assert.equal(JSON.parse(decrypt(pushes[0].bytes, iphone)).title, "SeatGoblin test");
    assert.equal(vapidClaims(pushes[0].headers.authorization).claims.aud, "https://web.push.apple.com");
    // This browser's device is named for it, from the cookie its page's script sets, and comes first.
    page = await request(server, "/alerts", { cookie: `${alice.cookie}; seatgoblin-this=${phone}`, headers: { "User-Agent": IPHONE } });
    assert.deepEqual(
      [...page.body.matchAll(/aria-checked="true" aria-label="([^"]+)"/g)].map((m) => m[1]),
      ["This iPhone", "Chrome on Mac"],
      "both devices, each on",
    );
    assert.doesNotMatch(page.body, /Get alerts on/, "this device is set up: nothing to offer");
    // One test per device on request, at most one every few seconds.
    assert.match(errorOf((await alice.send("/alerts/test", { place: phone })).body), /few seconds/);
    // Removing one leaves the other.
    res = await alice.send("/alerts/remove", { place: added.device });
    assert.deepEqual([res.status, res.headers.location], [303, "/alerts?done=removed"]);
    assert.deepEqual(
      alice.user().devices.map((d) => d.label),
      ["iPhone"],
    );

    // A browser belongs to whoever turned it on last: Bob's sign-in in that browser takes it,
    // but not while Bob's list is full.
    const bob = await secureFriend(server, data, "Bob");
    const filler = (i) => ({
      ...browserSubscription(`https://fcm.googleapis.com/fcm/send/bob${i}`),
      id: `bob${i}`,
      label: `Chrome on Mac ${i}`,
      kind: "other",
      key: alice.user().devices[0].key,
    });
    fs.writeFileSync(
      path.join(bob.dir, "user.json"),
      JSON.stringify({
        ...bob.user(),
        devices: Array.from({ length: 5 }, (_, i) => {
          const { ecdh, secret, ...d } = filler(i);
          return d;
        }),
      }),
    );
    assert.equal(
      (await bob.send("/alerts/device", { endpoint: iphone.endpoint, p256dh: iphone.p256dh, auth: iphone.auth }, IPHONE)).status,
      409,
    );
    assert.deepEqual(
      alice.user().devices.map((d) => d.label),
      ["iPhone"],
      "a full list takes no browser from anyone",
    );
    fs.writeFileSync(path.join(bob.dir, "user.json"), JSON.stringify({ ...bob.user(), devices: [] }));
    await bob.send("/alerts/device", { endpoint: iphone.endpoint, p256dh: iphone.p256dh, auth: iphone.auth }, IPHONE);
    assert.deepEqual(
      bob.user().devices.map((d) => d.label),
      ["iPhone"],
    );
    assert.deepEqual([alice.user().devices, alice.user().lost], [[], undefined], "taken over, not stopped: nothing to report");
    // Alice's page in that browser can't take it back: her renewal is unknown, so her record of it is forgotten.
    res = await alice.send(
      "/alerts/device/renew",
      { device: phone, endpoint: iphone.endpoint, p256dh: iphone.p256dh, auth: iphone.auth },
      IPHONE,
    );
    assert.equal(res.status, 404);
    assert.deepEqual(
      bob.user().devices.map((d) => d.endpoint),
      [iphone.endpoint],
    );

    // A device its push service no longer knows: said plainly, and gone from the list.
    const carol = await secureFriend(server, data, "Carol");
    await carol.send("/offers/add", area);
    const dying = browserSubscription("https://fcm.googleapis.com/fcm/send/dies");
    const keyId = JSON.parse(fs.readFileSync(path.join(alice.dir, "user.json"), "utf8")).devices?.[0]?.key ?? bob.user().devices[0].key;
    fs.writeFileSync(
      path.join(carol.dir, "user.json"),
      JSON.stringify({
        ...carol.user(),
        devices: [
          {
            id: "dying",
            label: "Chrome on Mac",
            kind: "other",
            endpoint: dying.endpoint,
            p256dh: dying.p256dh,
            auth: dying.auth,
            key: keyId,
            confirmed: true,
          },
        ],
      }),
    );
    dies = true;
    res = await carol.send("/alerts/test", { place: "dying" });
    assert.deepEqual([res.status, res.headers.location], [303, "/alerts"], "the last device gone: the page's own notice says it, once");
    assert.deepEqual([carol.user().devices, carol.user().lost.map((entry) => entry.label)], [[], ["Chrome on Mac"]]);
    const home = (await carol.page("/")).body;
    assert.match(home, /Notifications stopped: Chrome on Mac doesn&#39;t accept them any more/);
    assert.match(
      (await carol.page("/alerts")).body,
      /<strong>Notifications stopped: Chrome on Mac doesn&#39;t accept them any more<\/strong><p class="sub">Nothing is watched until you turn them on again\.<\/p><a class="btn" href="\/alerts\?via=page">Turn them on again<\/a>/,
    );
    // From another device, the button is that one's own.
    assert.match((await carol.page("/", IPHONE)).body, /href="\/alerts">Open Alerts</);
    assert.match((await carol.page("/alerts", IPHONE)).body, /href="\/alerts\?via=page">Get them on this iPhone</);
    const dead = browserSubscription("https://fcm.googleapis.com/gone");
    res = await carol.send("/alerts/device", { endpoint: dead.endpoint, p256dh: dead.p256dh, auth: dead.auth });
    assert.equal(res.status, 410, "a browser refused outright is told to make a fresh address");
    // A gone address is never taken back: the page's renewal, or turning on, makes a fresh one, which must be tested again.
    for (const path_ of ["/alerts/device/renew", "/alerts/device"]) {
      res = await carol.send(path_, { device: "dying", endpoint: dying.endpoint, p256dh: dying.p256dh, auth: dying.auth });
      assert.deepEqual(
        [res.status, JSON.parse(res.body).error],
        [
          410,
          "Notifications on this device stopped working and couldn't be started again. Try again later, or use another place in Alerts.",
        ],
      );
    }
    const fresh = browserSubscription("https://fcm.googleapis.com/fcm/send/fresh");
    res = await carol.send("/alerts/device/renew", { device: "dying", endpoint: fresh.endpoint, p256dh: fresh.p256dh, auth: fresh.auth });
    assert.equal(res.status, 200);
    assert.deepEqual(
      carol.user().devices.map((d) => [d.id, d.label, Boolean(d.confirmed)]),
      [["dying", "Chrome on Mac", false]],
      "back, to be tested again",
    );
    assert.match((await carol.page("/")).body, /<strong>Finish setting up notifications<\/strong>/);

    // One phone there twice, as after its icon was added again: the one that isn't this browser says whether it was added earlier or later.
    const twice = ["2026-12-16T11:44:38.114Z", "2026-12-16T18:28:54.800Z"].map((added, i) => ({
      id: `phone${i}`,
      label: i ? "iPhone 2" : "iPhone",
      kind: "iphone",
      endpoint: `${dying.endpoint}${i}`,
      p256dh: dying.p256dh,
      auth: dying.auth,
      key: keyId,
      confirmed: true,
      on: true,
      added,
    }));
    fs.writeFileSync(path.join(carol.dir, "user.json"), JSON.stringify({ ...carol.user(), devices: twice }));
    const two = (await request(server, "/alerts", { cookie: `${carol.cookie}; seatgoblin-this=phone1`, headers: { "User-Agent": IPHONE } }))
      .body;
    assert.match(two, /<span class="t">This iPhone<\/span>[^]*?<span class="t">iPhone<span class="sub">Added earlier<\/span><\/span>/);
    assert.equal(two.match(/>Added /g).length, 1);
    // From a browser that is neither: the newest of the name is the later one. A device of another name says nothing.
    const from = (await carol.page("/alerts")).body;
    assert.match(
      from,
      /<span class="t">iPhone<span class="sub">Added earlier<\/span><\/span>[^]*?<span class="t">iPhone 2<span class="sub">Added later<\/span><\/span>/,
    );
    assert.match(from, /<div class="swipe"><div class="front"><a class="r" href="\/alerts\?place=phone0">/, "a device's row swipes");
    // Three of a name: against this one when it is among them, else only the newest is the later one.
    const third = { ...twice[1], id: "phone2", label: "iPhone 3", endpoint: `${dying.endpoint}2`, added: "2026-12-18T09:00:00.000Z" };
    fs.writeFileSync(path.join(carol.dir, "user.json"), JSON.stringify({ ...carol.user(), devices: [...twice, third] }));
    const subs = (body) =>
      [...body.matchAll(/<span class="t">(This iPhone|iPhone(?: \d)?)(?:<span class="sub">([^<]*)<\/span>)?<\/span>/g)].map((m) => [
        m[1],
        m[2] ?? "",
      ]);
    assert.deepEqual(
      subs(
        (await request(server, "/alerts", { cookie: `${carol.cookie}; seatgoblin-this=phone1`, headers: { "User-Agent": IPHONE } })).body,
      ),
      [
        ["This iPhone", ""],
        ["iPhone", "Added earlier"],
        ["iPhone 3", "Added later"],
      ],
    );
    assert.deepEqual(
      subs(
        (await request(server, "/alerts", { cookie: `${carol.cookie}; seatgoblin-this=phone0`, headers: { "User-Agent": IPHONE } })).body,
      ),
      [
        ["This iPhone", ""],
        ["iPhone 2", "Added later"],
        ["iPhone 3", "Added later"],
      ],
    );
    assert.deepEqual(subs((await carol.page("/alerts")).body), [
      ["iPhone", "Added earlier"],
      ["iPhone 2", "Added earlier"],
      ["iPhone 3", "Added later"],
    ]);
    assert.match(
      two,
      /name="place" value="phone0"><button class="del" type="submit" data-busy="Removing…" aria-label="Remove iPhone">Remove</,
    );
    // One of two stops: said on Home and the screen until it is back or dismissed; one that refuses is shown as not getting alerts.
    const working = browserSubscription("https://fcm.googleapis.com/fcm/send/working");
    const both = {
      ...carol.user(),
      devices: [
        {
          id: "dying",
          label: "iPhone",
          kind: "iphone",
          endpoint: dying.endpoint,
          p256dh: dying.p256dh,
          auth: dying.auth,
          key: keyId,
          confirmed: true,
        },
        {
          id: "working",
          label: "Chrome on Mac",
          kind: "other",
          endpoint: working.endpoint,
          p256dh: working.p256dh,
          auth: working.auth,
          key: keyId,
          confirmed: true,
          failing: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    fs.writeFileSync(path.join(carol.dir, "user.json"), JSON.stringify(both));
    assert.match(
      (await carol.page("/alerts")).body,
      /<span class="t">Chrome on Mac<span class="sub warn">Alerts aren't getting through<\/span><\/span>/,
    );
    // The server's clock is real; a suite that fakes setTimeout for the whole run can't shorten Bun.sleep.
    await Bun.sleep(15_100);
    res = await carol.send("/alerts/test", { place: "dying" });
    assert.deepEqual(
      carol.user().devices.map((d) => d.label),
      ["Chrome on Mac"],
    );
    // Every usual place failing too: Food and Tables say only that; Alerts names no failing place as still getting them.
    const failingHome = (await carol.page("/")).body;
    assert.match(
      failingHome,
      /<strong>Alerts aren't getting through<\/strong><p class="sub">Chrome on Mac doesn(&#39;|')t accept them right now\./,
    );
    assert.doesNotMatch(failingHome, /Notifications stopped/);
    const ownFailing = (await request(server, "/", { cookie: `${carol.cookie}; seatgoblin-this=working`, headers: { "User-Agent": MAC } }))
      .body;
    assert.match(ownFailing, /<p class="sub">This computer doesn(&#39;|')t accept them right now\./);
    assert.match(
      (await carol.page("/alerts")).body,
      /<strong>Notifications stopped on iPhone<\/strong><p class="sub">It doesn't accept them any more\. To turn them on again, open SeatGoblin on it\.<\/p>/,
    );
    fs.writeFileSync(
      path.join(carol.dir, "user.json"),
      JSON.stringify({ ...carol.user(), devices: carol.user().devices.map(({ failing, ...device }) => device) }),
    );
    const stopped =
      /<strong>Notifications stopped on iPhone<\/strong><p class="sub">It doesn't accept them any more\. Your alerts still go to Chrome on Mac\.<\/p>/;
    // On another device than the one that stopped: where to go for that one, and this one's own steps as usual.
    const elsewhere = /Your alerts still go to Chrome on Mac\. To turn them on again, open SeatGoblin on it\.<\/p><form/;
    const onMac = (await carol.page("/")).body;
    assert.match(onMac, elsewhere);
    assert.doesNotMatch(onMac, /Turn them on again/);
    const macAlerts = (await carol.page("/alerts")).body;
    assert.match(macAlerts, elsewhere);
    assert.equal(macAlerts.match(/href="\/alerts\?via=page"/g)?.length, 1, "this computer's own steps");
    assert.match(macAlerts, /Get alerts on this computer/);
    // On the phone itself: one card, whose button is the way to its steps.
    for (const [route, cards] of [
      ["/", 2],
      ["/alerts", 1],
    ]) {
      const onPhone = (await carol.page(route, IPHONE)).body;
      assert.match(onPhone, stopped);
      assert.equal(onPhone.match(/href="\/alerts\?via=page"/g)?.length, cards, `${route}: one a tab`);
      assert.match(onPhone, /href="\/alerts\?via=page">Turn them on again</);
      assert.doesNotMatch(onPhone, /Want them on this iPhone too/);
    }
    // Several stopped, a second phone of the name among them: its button is for this one alone.
    const onlyPhone = carol.user();
    fs.writeFileSync(
      path.join(carol.dir, "user.json"),
      JSON.stringify({
        ...onlyPhone,
        lost: [
          { ...onlyPhone.lost.at(-1), label: "iPhone 2" },
          { ...onlyPhone.lost.at(-1), id: "tablet", label: "Android phone" },
        ],
      }),
    );
    assert.match(
      (await carol.page("/alerts", IPHONE)).body,
      /<strong>Notifications stopped on iPhone 2 and Android phone<\/strong>[\s\S]*?href="\/alerts\?via=page">Turn them on here</,
    );
    fs.writeFileSync(path.join(carol.dir, "user.json"), JSON.stringify(onlyPhone));
    // Dismissed from a tab, the friend stays on it.
    const tabsPage = (await carol.page("/")).body;
    assert.match(tabsPage, /data-view="food"[\s\S]*name="back" value="food"[\s\S]*data-view="tables"[\s\S]*name="back" value="tables"/);
    res = await carol.send("/alerts/lost/dismiss", { back: "tables" });
    assert.deepEqual([res.status, res.headers.location], [303, "/tables"]);
    assert.doesNotMatch((await carol.page("/")).body, /Notifications stopped/);

    for (const sub of [mac, iphone, dying]) {
      assert.ok(!fs.readFileSync(path.join(data, "host.log"), "utf8").includes(sub.endpoint), "no endpoint is logged");
      assert.ok(!fs.readFileSync(path.join(data, "host.log"), "utf8").includes(sub.p256dh));
    }
  },
);

test(
  "on an iPhone, the Home Screen icon opens the friend's own sign-in link, which no one else's manifest names",
  { timeout: 30_000 },
  async (t) => {
    const data = scratch(t);
    const server = await serve(t, data, { url: SECURE });
    const alice = await secureFriend(server, data, "Alice");
    const guide = (await alice.page("/alerts?via=page", IPHONE)).body;
    assert.match(
      guide,
      /<div data-state="install" hidden><p>On an iPhone or iPad, notifications come through a SeatGoblin icon on your Home Screen\.[^<]*<\/p><a class="primary" href="\/alerts\/app">Start<\/a>/,
    );
    assert.match(
      guide,
      /<span class="vh">Step 4: <\/span>Tap <span class="key">[\s\S]*?Turn on notifications<\/span>\.<\/p><\/div><\/div><button class="primary" type="button" data-turn-on>/,
      "on from the icon, the steps go on from 4",
    );
    assert.match(
      guide,
      /<span class="vh">Step 5: <\/span>Tap <span class="key">Allow<\/span>\.<\/p><\/div><\/div><svg class="pic" [^>]*aria-label="Your iPhone asks to send notifications\. Allow is on the right\.">/,
    );
    assert.match(
      guide,
      /<p class="later">Then alerts arrive like this:<\/p><svg class="pic" [^>]*aria-label="A SeatGoblin alert on the lock screen\.">/,
    );
    assert.doesNotMatch(guide, new RegExp(alice.token), "the sign-in link is not on the page");
    const start = await alice.page("/alerts/app", IPHONE);
    assert.deepEqual(
      [start.status, start.headers.location, start.headers["referrer-policy"]],
      [303, `/i/${alice.token}?app`, "no-referrer"],
    );
    // In Safari, the page whose address the icon keeps: its steps, its manifest and its icon.
    const app = await request(server, `/i/${alice.token}?app`, {
      cookie: alice.cookie,
      headers: { "User-Agent": IPHONE, "Sec-Fetch-Site": "same-origin" },
    });
    assert.equal(app.status, 200);
    assert.match(app.headers["set-cookie"][0], /^__Host-seatgoblin=/, "a Home Screen app with its own cookies is signed in from here");
    assert.equal(app.headers["referrer-policy"], "no-referrer");
    assert.match(
      app.body,
      new RegExp(`<link rel="manifest" href="/i/${alice.token}/manifest\\.webmanifest" crossorigin="use-credentials">`),
    );
    assert.match(app.body, /<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon-[0-9a-f]{12}\.png">/);
    // Added from any other page instead, the icon has the same name and picture and opens the same link.
    for (const route of ["/food", "/alerts", "/add/food"]) {
      const { body } = await alice.page(route, IPHONE);
      assert.match(
        body,
        /<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials"><link rel="apple-touch-icon" [^>]*>.*<meta name="apple-mobile-web-app-title" content="SeatGoblin">/,
        route,
      );
      assert.doesNotMatch(body, new RegExp(alice.token), "the sign-in link is not on the page");
    }
    const mine = await request(server, "/manifest.webmanifest", { cookie: alice.cookie });
    assert.deepEqual(
      [mine.status, mine.headers["cache-control"], JSON.parse(mine.body).start_url],
      [200, "no-store", `/i/${alice.token}?app`],
    );
    assert.equal((await request(server, "/manifest.webmanifest")).status, 404, "nobody's without their cookie");
    // All three on one screen, each with what the screen looks like: the share sheet covers the page.
    assert.match(
      app.body,
      /<p class="lead">This makes SeatGoblin open like an app\. It's what lets an iPhone show its notifications\.<\/p>/,
    );
    assert.equal(
      (app.body.match(/class="[^"]*\bapp\b/g) ?? []).length,
      1,
      "only the page itself is laid out as one, not an icon in a step",
    );
    assert.match(
      app.body,
      /<ol class="guide"><li><div class="head"><span class="n" aria-hidden="true">1<\/span><div><p class="do"><span class="vh">Step 1: <\/span>Tap <span class="key" role="img" aria-label="More"><svg[^>]*>.*?<\/svg><\/span> beside the address, then <span class="key"><svg[^>]*>.*?<\/svg>Share<\/span>\.<\/p><\/div><\/div><svg/,
      "Safari 26 leads with •••, its picture right after",
    );
    assert.match(
      app.body,
      /<span class="vh">Step 2: <\/span>Tap <span class="key"><svg[^>]*>.*?<\/svg>Add to Home Screen<\/span>, then <span class="key">Add<\/span>\.<\/p><p class="muted">Not in the list\? Tap View More, or Edit Actions at the bottom to add it\./,
    );
    assert.match(
      app.body,
      /<span class="vh">Step 3: <\/span>Open <span class="key"><svg[^>]*>.*?<\/svg>SeatGoblin<\/span> from your Home Screen\.<\/p>/,
    );
    assert.deepEqual(
      pictureLabels(app.body),
      [
        "Safari's •••, at the right of the address, and the menu it opens, Share at its top.",
        "The bar at the bottom of the browser, Share in its middle.",
        "Safari's three lines, at the left of the address, and the menu they open, Share at its top.",
        "The list Share opens. Add to Home Screen is near the bottom; View More shows the rest.",
        "The Add to Home Screen screen: Add at the top right, Open as Web App on.",
        "A Home Screen with the SeatGoblin icon among the apps.",
      ],
      "each step's pictures in order, the other places Share hides folded in after the first",
    );
    assert.match(app.body, /<details class="other"><summary>Yours looks different\?<\/summary>/);
    assert.equal(app.body.match(/<symbol id="sg-icon"/g).length, 1, "the icon is drawn once and reused");
    noOneIn(app.body, ["Alice", alice.token, "alerts.test"]);
    fitsAll(app.body);
    assert.doesNotMatch(app.body, /Next<\/button>|Step \d of/);
    assert.match(app.body, /display-mode: standalone/, "opened from the icon, it goes on by itself");
    const manifest = await request(server, `/i/${alice.token}/manifest.webmanifest`);
    assert.match(manifest.headers["content-type"], /^application\/manifest\+json/);
    assert.equal(manifest.headers["cache-control"], "no-store");
    const parsed = JSON.parse(manifest.body);
    assert.deepEqual(
      [parsed.start_url, parsed.scope, parsed.display, parsed.name],
      [`/i/${alice.token}?app`, "/", "standalone", "SeatGoblin"],
    );
    assert.equal(parsed.background_color, "#10231a", "Android's launch screen is the icon's own ground, never a white flash in dark mode");
    for (const icon of parsed.icons) assert.equal((await request(server, icon.src)).headers["content-type"], "image/png");
    assert.equal((await request(server, `/i/${"x".repeat(43)}/manifest.webmanifest`)).status, 404);
    assert.equal((await request(server, `/i/${alice.token}/other`)).status, 404);
    // A working ntfy topic: another browser is asked once whether alerts should come there too, never inside another app.
    await alice.send("/alerts/ntfy");
    const tested = new URL((await alice.send("/alerts/test", { place: "ntfy" })).headers.location, SECURE).searchParams.get("sent");
    await alice.send("/alerts/confirm", { place: "ntfy", sent: tested });
    await alice.send("/offers/add", area);
    const ask =
      /<div class="card setup ask"><strong>Your alerts go to the ntfy app\. Want them on this iPhone too\?<\/strong><form method="post" action="\/alerts\/ask">[\s\S]*?value="yes">Also here<\/button><button [^>]*value="no">Just the ntfy app<\/button>/;
    assert.match((await alice.page("/", IPHONE)).body, ask);
    // Nothing getting through: that card leads, and nothing else is asked.
    fs.writeFileSync(
      path.join(alice.dir, "user.json"),
      JSON.stringify({ ...alice.user(), ntfy: { ...alice.user().ntfy, failing: "2026-01-01T00:00:00.000Z" } }),
    );
    const failing = (await alice.page("/", IPHONE)).body;
    assert.match(failing, /<strong>Alerts aren't getting through<\/strong>/);
    assert.doesNotMatch(failing, /class="card setup ask"/);
    fs.writeFileSync(
      path.join(alice.dir, "user.json"),
      JSON.stringify({ ...alice.user(), ntfy: (({ failing: _, ...rest }) => rest)(alice.user().ntfy) }),
    );
    // The steps are headed for the device they set up.
    const h1Of = async (route) => (await alice.page(route)).body.match(/<h1>([^<]*)<\/h1>/)[1];
    assert.equal(await h1Of("/alerts?via=page&where=another"), "Notifications on another device");
    assert.equal(await h1Of("/alerts?via=page&phone=android"), "Notifications on your Android phone");
    assert.equal(await h1Of("/alerts?via=page&where=phone"), "Notifications on your phone");
    // While everything is paused, Resume is the one thing asked: neither tab nor Alerts offers this device.
    await alice.send("/pause", { for: "week" }, IPHONE);
    const paused = (await alice.page("/", IPHONE)).body;
    assert.match(paused, /<strong>Alerts paused /);
    assert.doesNotMatch(paused, /class="card setup ask"/);
    assert.doesNotMatch((await alice.page("/alerts", IPHONE)).body, /Get alerts on this iPhone/);
    await alice.send("/pause", { for: "none" }, IPHONE);
    assert.match((await alice.page("/", IPHONE)).body, ask, "and once resumed it is asked again");
    assert.doesNotMatch(
      (
        await alice.page(
          "/",
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/400.0 Mobile/15E148 Safari/604.1",
        )
      ).body,
      /class="card setup ask"/,
    );
    let res = await alice.send("/alerts/ask", { answer: "no", back: "tables" }, IPHONE);
    assert.deepEqual([res.status, res.headers.location], [303, "/tables"]);
    assert.match(res.headers["set-cookie"][0], /^seatgoblin-asked=no; Path=\/; SameSite=Strict; Max-Age=\d+; Secure$/);
    const answered = (await request(server, "/", { cookie: `${alice.cookie}; seatgoblin-asked=no`, headers: { "User-Agent": IPHONE } }))
      .body;
    assert.doesNotMatch(answered, /class="card setup ask"/, "either answer is kept: never asked again");
    assert.doesNotMatch(
      (await request(server, "/alerts", { cookie: `${alice.cookie}; seatgoblin-asked=no`, headers: { "User-Agent": IPHONE } })).body,
      /Get alerts on this iPhone/,
      "and Alerts no longer leads with it",
    );
    assert.match(
      (await alice.page("/alerts", IPHONE)).body,
      /<div class="card setup"><strong>Get alerts on this iPhone<\/strong>[\s\S]*?<a class="btn" href="\/alerts\?via=page">Turn on notifications<\/a>/,
      "unasked, this device leads Alerts",
    );
    res = await alice.send("/alerts/ask", { answer: "yes" }, IPHONE);
    assert.deepEqual([res.status, res.headers.location], [303, "/alerts?via=page&where=here"]);
    // On a computer, "Also here" goes straight to this computer's steps, not to asking where.
    assert.match((await alice.page("/alerts?via=page", MAC)).body, /Where do you want alerts\?/);
    assert.doesNotMatch((await alice.page(res.headers.location, MAC)).body, /Where do you want alerts\?/);
    // Turning on the device turns nothing else off.
    const sub = browserSubscription("https://web.push.apple.com/apple/a");
    const on = JSON.parse(
      (await alice.send("/alerts/device", { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth }, IPHONE)).body,
    ).device;
    assert.deepEqual(
      places(alice.user(), "https://ntfy.sh")
        .filter((place) => place.on)
        .map((place) => place.kind),
      ["iphone", "ntfy"],
    );
    // Safari beside the Home Screen icon is not asked about the iPhone that is on; another browser still is.
    assert.doesNotMatch((await alice.page("/", IPHONE)).body, /class="card setup ask"/);
    assert.match((await alice.page("/", MAC)).body, /Want them on this computer too\?/);

    // An iPad names itself a Mac; once the page's script marks it, it gets the iPhone and iPad steps, and its name.
    const IPAD = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
    const asMac = (await alice.page("/alerts?via=page", IPAD)).body;
    assert.match(asMac, /seatgoblin-ipad=1/, "the script that marks an iPad");
    const asIpad = (
      await request(server, "/alerts?via=page", { cookie: `${alice.cookie}; seatgoblin-ipad=1`, headers: { "User-Agent": IPAD } })
    ).body;
    assert.match(asIpad, /<a class="primary" href="\/alerts\/app">Start<\/a>/);
    assert.doesNotMatch(asIpad, /seatgoblin-ipad=1|<svg class="qr"/);
    const pad = browserSubscription("https://web.push.apple.com/apple/pad");
    await request(server, "/alerts/device", {
      method: "POST",
      cookie: `${alice.cookie}; seatgoblin-ipad=1`,
      form: { csrf: alice.csrf, endpoint: pad.endpoint, p256dh: pad.p256dh, auth: pad.auth },
      headers: { Origin: SECURE, "User-Agent": IPAD },
    });
    assert.deepEqual(
      alice.user().devices.map((d) => d.label),
      ["iPhone", "iPad"],
    );
    const ipadApp = (
      await request(server, `/i/${alice.token}?app`, {
        cookie: `${alice.cookie}; seatgoblin-ipad=1`,
        headers: { "User-Agent": IPAD, "Sec-Fetch-Site": "same-origin" },
      })
    ).body;
    assert.match(
      ipadApp,
      /<span class="vh">Step 1: <\/span>Tap <span class="key"><svg[^>]*>.*?<\/svg>Share<\/span> at the top right\.<\/p><\/div><\/div><svg class="pic wide" [^>]*aria-label="The top of Safari on an iPad\. Share is at the right of the address\.">/,
      "an iPad's Share is at the top",
    );
    assert.match(ipadApp, /what lets an iPad show its notifications/);

    // Alerts offers this browser's notifications on a second computer of the same name, never on Safari beside the iPhone's Home Screen app.
    const turnOn = /href="\/alerts\?via=page">/;
    assert.doesNotMatch((await alice.page("/alerts", IPHONE)).body, turnOn);
    const mac = browserSubscription("https://fcm.googleapis.com/fcm/send/mac");
    const macId = JSON.parse(
      (await alice.send("/alerts/device", { endpoint: mac.endpoint, p256dh: mac.p256dh, auth: mac.auth }, MAC)).body,
    ).device;
    assert.ok(places(alice.user(), "https://ntfy.sh").some((place) => place.id === macId && place.on));
    assert.match((await alice.page("/alerts", MAC)).body, turnOn);

    // After a re-invite, the old icon says to delete it and add a new one.
    await cli(["invite", "--dir", data, "--name", "Alice", "--url", SECURE]);
    const old = await request(server, `/i/${alice.token}?app`, { cookie: alice.cookie, headers: { "User-Agent": IPHONE } });
    assert.equal(old.status, 404);
    assert.match(old.body, /<h1>This icon no longer works<\/h1>[\s\S]*Delete this icon: press and hold it, then Remove App\./);
  },
);

test("the app's stylesheet styles nothing inside the guide's drawings", () => {
  // Both are on one page: a class they shared once drew a small icon as tall as the screen.
  const drawn = [
    pictures("iphone", { share: "menu" }),
    pictures("android"),
    pictures("other"),
    alertPicture("iphone"),
    alertPicture("other", { system: "mac" }),
  ]
    .flat(2)
    .join("");
  const classes = new Set([...drawn.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(" ")));
  assert.ok(classes.has("pic") && classes.has("hl"), [...classes].join(" "));
  for (const name of classes)
    assert.doesNotMatch(STYLE, new RegExp(`(?:^|[}{,\\s])(?:svg|rect|path|text)?\\.${name}(?![\\w-])`), `.${name}`);
});

test("the guide reads where Share is, and which browser and system, from the User-Agent", () => {
  const ios = (tail) => `Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ${tail}`;
  assert.equal(lookOf(ios("Version/27.0 Mobile/15E148 Safari/604.1")).share, "menu");
  assert.equal(lookOf(ios("Version/28.2 Mobile/15E148 Safari/604.1")).share, "menu", "a later Safari keeps the newest place");
  assert.equal(lookOf(ios("Version/26.1 Mobile/15E148 Safari/604.1")).share, "more");
  assert.equal(lookOf(ios("Version/17.4 Mobile/15E148 Safari/604.1")).share, "bar");
  assert.equal(lookOf(ios("Mobile/15E148")).share, "menu", "no version, as opened from the icon: the newest");
  assert.equal(lookOf(ios("CriOS/143.0 Mobile/15E148 Safari/604.1")).share, "chrome");
  assert.equal(lookOf(ios("FxiOS/146.0 Mobile/15E148 Safari/605.1.15")).share, "firefox");
  assert.equal(lookOf(ios("Version/18.0 EdgiOS/143.0 Mobile/15E148 Safari/605.1.15")).share, "edge");
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
  assert.deepEqual(
    lookOf(mac, true),
    { share: "top", ipad: true, browser: "safari", system: "mac" },
    "an iPad marked by the page's cookie",
  );
  assert.deepEqual(lookOf(mac, false), { browser: "safari", system: "mac" });
  const android = (tail) => `Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) ${tail}`;
  assert.equal(lookOf(android("Chrome/155.0.0.0 Mobile Safari/537.36")).browser, "chrome");
  for (const tail of [
    "SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36",
    "Chrome/143.0.0.0 Mobile Safari/537.36 EdgA/143.0",
    "Chrome/143.0.0.0 Mobile Safari/537.36 OPR/90.0",
    "Chrome/143.0.0.0 Mobile DuckDuckGo/5 Safari/537.36",
  ])
    assert.equal(lookOf(android(tail)).browser, "other", tail);
  assert.equal(lookOf("Mozilla/5.0 (Android 15; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0").browser, "other");
  assert.equal(
    lookOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0")
      .system,
    "windows",
  );
  assert.equal(
    lookOf("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36").system,
    null,
  );
});

test("each device's guide shows its own screens, and the sample alert reads as a real one", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data, { url: SECURE });
  const alice = await secureFriend(server, data, "Alice");
  const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Mobile Safari/537.36";
  const FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0";
  const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
  const SAMSUNG =
    "Mozilla/5.0 (Linux; Android 15; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36";
  const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
  const SAFARI_27 =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.1 Mobile/15E148 Safari/604.1";
  const SAFARI_18 =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
  const CHROME_IOS =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1";
  const FIREFOX_IOS =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/146.0 Mobile/15E148 Safari/605.1.15";
  const EDGE_IOS =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/143.0.3650.70 Mobile/15E148 Safari/605.1.15";
  const IPAD_SAFARI =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15";
  // Each picture once: the question shows in the steps and again while it is asked.
  const guide = async (route, agent) => {
    const body = (await alice.page(route, agent)).body;
    noOneIn(body, ["Alice", alice.token, "alerts.test"]);
    return [...new Set(pictureLabels(body))];
  };
  assert.deepEqual(
    await guide("/alerts?via=page", ANDROID),
    ["Chrome asks under the address: Get notifications? Allow is on the right.", "A SeatGoblin alert among your notifications."],
    "Android: Chrome's question and an alert, no Home Screen",
  );
  assert.deepEqual(await guide("/alerts?via=page&where=here", FIREFOX), [
    "Firefox asks under the address, at its left. Allow is on the right.",
    "A SeatGoblin alert at the bottom right of your screen.",
  ]);
  assert.deepEqual(await guide("/alerts?via=page&where=here", SAFARI), [
    "Safari asks under the address. Allow is on the right.",
    "A SeatGoblin alert at the top right of your screen.",
  ]);
  assert.deepEqual(
    await guide("/alerts?via=page", IPHONE),
    ["Your iPhone asks to send notifications. Allow is on the right.", "A SeatGoblin alert on the lock screen."],
    "the iPhone's question and the lock screen",
  );
  assert.deepEqual(
    await guide("/alerts?via=page", SAMSUNG),
    [
      "Your browser asks under the address whether this page may send notifications. Allow is on the right.",
      "A SeatGoblin alert among your notifications.",
    ],
    "another Android browser: a plain question",
  );
  assert.doesNotMatch(
    drawings((await alice.page("/alerts?via=page", SAMSUNG)).body)
      .map((d) => d.inner)
      .join(""),
    /Chrome/,
    "and no browser named",
  );
  assert.deepEqual(
    await guide("/alerts?via=page&where=here", LINUX),
    ["The browser asks under the address, at its left. Allow is on the right.", "A SeatGoblin alert."],
    "where an alert appears is said only for a Mac or Windows",
  );
  for (const agent of [ANDROID, FIREFOX, SAFARI, LINUX, IPHONE]) {
    const body = (await alice.page("/alerts?via=page&where=here", agent)).body;
    fitsAll(body);
    assert.doesNotMatch(body, /<rect class="bl"/, "a button's own colour isn't overridden");
    for (const [use] of body.matchAll(/<use href="#sg-icon"[^>]*\/>(?!<rect class="ie")/g)) assert.fail(`an icon without its edge: ${use}`);
  }
  // The Home Screen steps by browser: Safari's place by its version first, the others folded; other browsers their own place.
  const app = async (agent, ipad = false) => {
    const body = (
      await request(server, `/i/${alice.token}?app`, {
        cookie: `${alice.cookie}${ipad ? "; seatgoblin-ipad=1" : ""}`,
        headers: { "User-Agent": agent, "Sec-Fetch-Site": "same-origin" },
      })
    ).body;
    noOneIn(body, ["Alice", alice.token, "alerts.test"]);
    fitsAll(body);
    const first = body.slice(body.indexOf('<span class="vh">Step 1: </span>'), body.indexOf('<span class="vh">Step 2: </span>'));
    return { body, first, labels: pictureLabels(first) };
  };
  const safari27 = await app(SAFARI_27);
  assert.match(safari27.first, /Step 1: <\/span>Tap <span class="key" role="img" aria-label="Menu">/);
  assert.deepEqual(safari27.labels.slice(0, 1), [
    "Safari's three lines, at the left of the address, and the menu they open, Share at its top.",
  ]);
  const safari18 = await app(SAFARI_18);
  assert.match(
    safari18.first,
    /Step 1: <\/span>Tap <span class="key"><svg[^>]*><path d="[^"]+"\/><\/svg>Share<\/span> in the bar at the bottom\.<\/p>/,
  );
  assert.deepEqual(safari18.labels, [
    "The bar at the bottom of the browser, Share in its middle.",
    "Safari's three lines, at the left of the address, and the menu they open, Share at its top.",
    "Safari's •••, at the right of the address, and the menu it opens, Share at its top.",
  ]);
  const chrome = await app(CHROME_IOS);
  assert.match(
    chrome.first,
    /Step 1: <\/span>Tap <span class="key">.*?Share<\/span> at the right of the address bar\.<\/p><\/div><\/div><svg/,
  );
  assert.deepEqual(chrome.labels, ["The top of Chrome. Share is at the right of the address bar."]);
  assert.doesNotMatch(chrome.body, /Safari|Yours looks different/, "Chrome is never called Safari");
  for (const [agent, words, instead] of [
    [FIREFOX_IOS, /Tap <span class="key">.*?Share<\/span> in the address bar\./, "Open Firefox's menu, then tap Share."],
    [
      EDGE_IOS,
      /Open Edge's menu at the bottom of the screen, then tap <span class="key">.*?Share<\/span>\./,
      "Open your invite link in Safari instead.",
    ],
  ]) {
    const other = await app(agent);
    assert.match(other.first, words);
    assert.deepEqual(other.labels, [], "a place no source shows is said in words, not drawn");
    assert.ok(other.first.includes(instead), "and has another way");
    assert.doesNotMatch(other.body.replace(instead, ""), /Safari|Yours looks different/);
  }
  const google = (
    await alice.page(
      "/alerts?via=page",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/400.0 Mobile/15E148 Safari/604.1",
    )
  ).body;
  assert.match(google, / data-inapp="[^"]+"/, "the Google app's own browser is inside another app");
  assert.doesNotMatch((await alice.page("/alerts?via=page", SAFARI_27)).body, / data-inapp=/);
  const ipad = await app(IPAD_SAFARI, true);
  assert.match(ipad.first, /Step 1: <\/span>Tap <span class="key">.*?Share<\/span> at the top right\.<\/p>/);
  assert.deepEqual(ipad.labels, [
    "The top of Safari on an iPad. Share is at the right of the address.",
    "The bar at the bottom of the browser, Share in its middle.",
    "Safari's three lines, at the left of the address, and the menu they open, Share at its top.",
    "Safari's •••, at the right of the address, and the menu it opens, Share at its top.",
  ]);
  // The guide's words draw the same Share as its pictures.
  assert.ok(safari27.first.includes(`<path d="${D.share}"/>`));

  // The lock screen's alert is a made-up offer exactly as a push shows it.
  const offer = offerEmbed({
    vendor: "Pekárna Na Rohu",
    name: "Surprise bag",
    url: "https://example.com/o",
    stock: 3,
    price: 89,
    originalPrice: 249,
    pickupDate: "2026-12-17",
    pickupWindow: "18:00 - 19:00",
    change: "new",
    shop: { provider: "nesnezeno", timezone: "Europe/Prague" },
  });
  const pushed = pushMessage(offer, null, 3000);
  assert.equal(pushed.title, SAMPLE.title);
  assert.deepEqual(pushed.body.split("\n").filter(Boolean).slice(0, 2), SAMPLE.lines);
});

test("over plain http elsewhere than this machine, the page offers only the other ways", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice", { alerts: false });
  const page = (await alice.page("/alerts?via=page")).body;
  assert.match(page, /href="\/alerts\?place=ntfy"[\s\S]*href="\/alerts\?place=discord"/);
  assert.doesNotMatch(page, /data-turn-on|\/sw\.js|via=page/);
  assert.equal((await request(server, "/sw.js")).status, 404);
  assert.equal((await request(server, `/i/${alice.token}/manifest.webmanifest`)).status, 404);
});
