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

const accept = (req, res) => res.writeHead(req.method === "POST" ? 200 : 404).end("{}");

/**
 * A running server over `data`, with a hub that answers by `answer` (every
 * alert accepted, no provider known). It is ready once it prints its address:
 * no timer is waited on, as another suite may have frozen them.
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
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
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

/** Invite `name` and open their link: their session cookie, CSRF value and token. */
async function friend(server, data, name) {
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
  assert.match(page.body, /Get alerts on my phone/, "a first visit changes nothing");
  const csrf = page.body.match(/name="csrf" value="([^"]+)"/)[1];
  const ntfy = await request(server, "/alerts/ntfy", { method: "POST", cookie: session, form: { csrf } });
  assert.deepEqual([ntfy.status, ntfy.headers.location], [303, "/?done=ntfy#alerts"]);
  const dir = readUsers(data).find((entry) => entry.user.name === name).dir;
  return { token, cookie: session, csrf, dir, page: () => request(server, "/", { cookie: session }) };
}

const post = (server, who, route, fields = {}) => request(server, route, { method: "POST", cookie: who.cookie, form: { csrf: who.csrf, ...fields } });
const restaurant = { url: "https://www.tablecheck.com/en/shops/sushi-ya/reserve", name: "Sushi <Ya>", party: "2", days: "14", weekdays: "fri", after: "18:00", before: "21:00" };
const area = { latitude: "50.0755", longitude: "14.4378", radius: "3", price: "120", name: "Near home" };
const errorOf = (body) => body.match(/<p class="error" role="alert">([^<]*)</)?.[1];

test("a friend's invite, page and edits: the files on disk are valid hosted configs", { timeout: 30_000 }, async (t) => {
  const data = scratch(t);
  const server = await serve(t, data);
  const alice = await friend(server, data, "Alice");

  const empty = await alice.page();
  assert.equal(empty.headers["cache-control"], "no-store");
  assert.equal(empty.headers["x-content-type-options"], "nosniff");
  assert.equal(empty.headers["referrer-policy"], "same-origin");
  const csp = empty.headers["content-security-policy"];
  assert.match(csp, /^default-src 'none'; style-src 'nonce-[^']+'; script-src 'nonce-[^']+'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'$/);
  const nonce = csp.match(/'nonce-([^']+)'/)[1];
  assert.equal([...empty.body.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag).join(), `<script nonce="${nonce}">`, "one script, nonce'd");
  assert.match(empty.body, /Hi Alice/);
  // A fresh ntfy topic of her own, its app link and a QR code of its web link.
  const topic = empty.body.match(/<p class="topic">(seatgoblin-[a-z2-7]{24})<\/p>/)[1];
  assert.match(empty.body, new RegExp(`href="ntfy://ntfy\\.sh/${topic}"`));
  assert.match(empty.body, new RegExp(`href="https://ntfy\\.sh/${topic}"`));
  assert.match(empty.body, /<svg class="qr"/);
  // The form limits are the server's own.
  assert.match(empty.body, /id="party" [^>]*max="20"/);
  assert.match(empty.body, /id="days" [^>]*max="60"/);
  assert.match(empty.body, /id="radius" [^>]*max="25"/);
  assert.match(empty.body, /Copy it from the address bar on TableCheck, Tabelog, Pocket Concierge, Resy, Dish Cult, RestaurantWeek, Zenchef\./);
  assert.equal(fs.statSync(path.join(data, "host.log")).mode & 0o777, 0o600);

  let res = await post(server, alice, "/restaurants/add", restaurant);
  assert.deepEqual([res.status, res.headers.location], [303, "/?done=restaurant#restaurants"]);
  res = await post(server, alice, "/offers/add", { ...area, latitude: "50,0755", longitude: "14,4378" });
  assert.deepEqual([res.status, res.headers.location], [303, "/?done=offer#offers"]);

  const listed = (await request(server, "/?done=offer", { cookie: alice.cookie })).body;
  assert.match(listed, /Added\. You&#39;ll get an alert when an offer shows up nearby\./);
  assert.match(listed, /Sushi &lt;Ya&gt;/);
  assert.match(listed, /TableCheck · 2 people · next 14 days · Fri · 18:00–21:00/);
  assert.match(listed, /Within 3 km of 50\.0755, 14\.4378 · up to 120 Kč/);

  const file = path.join(alice.dir, "config.json");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(raw), ["shops"]);
  const cfg = validateHosted(raw, alice.dir);
  assert.deepEqual(cfg.shops.map((shop) => [shop.provider, shop.shop, shop.booking.enabled]), [["tablecheck", "sushi-ya", false], ["nesnezeno", "50.0755,14.4378", false]]);
  const user = path.join(alice.dir, "user.json");
  assert.equal(fs.statSync(user).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(user, "utf8"), new RegExp(alice.token), "only the token's hash is kept");

  // A refusal keeps what she typed, says why next to the form, and lands on it.
  res = await post(server, alice, "/restaurants/add", { ...restaurant, url: "https://www.tablecheck.com/en/shops/sushi-ya/reserve" });
  assert.equal(res.status, 400);
  assert.equal(errorOf(res.body), "You&#39;re already watching that restaurant.");
  assert.match(res.body, /value="Sushi &lt;Ya&gt;"/);
  assert.match(res.body, /<form method="post" action="\/restaurants\/add#add-restaurant">/);
  assert.deepEqual([...res.body.matchAll(/<input id="(\w+)"[^>]* autofocus>/g)].map((m) => m[1]), ["url"]);
  for (const [fields, message, expected] of [
    [{ url: "https://www.example.com/sushi" }, /^That link isn&#39;t from a booking site this page knows/],
    [{ url: "http://www.tablecheck.com/en/shops/plain-http" }, /^Paste the whole link from the address bar, starting with https:\/\//],
    [{ url: "https://widget.guestplan.com/?ak=abc123" }, /^This page can&#39;t watch Guestplan links/],
    [{ url: "https://www.hotpepper.jp/strJ001234567/" }, /^This page can&#39;t watch Hot Pepper links/],
    [{ url: "https://bookings.zenchef.com/results?rid=366142", name: "" }, /^Give this restaurant a name/, "name"],
    [{ days: "61" }, /^Days ahead must be a whole number from 1 to 60\./, "days"],
    [{ after: "21:00", before: "18:00" }, /^The earliest time must be before the latest time\./, "after"],
  ]) {
    const field = expected ?? "url";
    res = await post(server, alice, "/restaurants/add", { ...restaurant, ...fields });
    assert.equal(res.status, 400, JSON.stringify(fields));
    assert.match(errorOf(res.body), message);
    assert.deepEqual([...res.body.matchAll(/<input id="([\w-]+)"[^>]* autofocus>/g)].map((m) => m[1]), [field], "the friend lands on what to fix");
  }
  res = await post(server, alice, "/offers/add", { ...area, radius: "26" });
  assert.equal(errorOf(res.body), "Distance must be more than 0 and at most 25 km.");
  assert.deepEqual([...res.body.matchAll(/<input id="(\w+)"[^>]* autofocus>/g)].map((m) => m[1]), ["radius"]);

  // The hosted limits hold for a post the page would not offer: no 11th
  // restaurant, and no list over 400 checks per cycle.
  const limits = await friend(server, data, "Limits");
  for (let i = 0; i < 6; i++) {
    assert.equal((await post(server, limits, "/restaurants/add", { ...restaurant, url: `https://www.tablecheck.com/en/shops/long-${i}`, days: "60", weekdays: "" })).status, 303);
  }
  res = await post(server, limits, "/restaurants/add", { ...restaurant, url: "https://www.tablecheck.com/en/shops/long-6", days: "60", weekdays: "" });
  assert.equal(res.status, 400);
  assert.match(errorOf(res.body), /^That&#39;s more than one list can check every few minutes/);
  for (let i = 6; i < 10; i++) {
    assert.equal((await post(server, limits, "/restaurants/add", { ...restaurant, url: `https://www.tablecheck.com/en/shops/short-${i}`, days: "1", weekdays: "" })).status, 303);
  }
  res = await post(server, limits, "/restaurants/add", { ...restaurant, url: "https://www.tablecheck.com/en/shops/eleventh", days: "1", weekdays: "" });
  assert.equal(errorOf(res.body), "You can watch at most 10 restaurants. Remove one first.");
  assert.equal(JSON.parse(fs.readFileSync(path.join(limits.dir, "config.json"), "utf8")).shops.length, 10);

  // An unnamed restaurant with a readable link is named by it.
  res = await post(server, alice, "/restaurants/add", { ...restaurant, url: "https://www.tablecheck.com/en/shops/le-petit-bistro/reserve", name: "" });
  assert.equal(res.status, 303, errorOf(res.body));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).shops.at(-1).name, "Le Petit Bistro");

  // Remove takes the entry's own id; a stale one removes nothing.
  const ids = () => alice.page().then((page) => [...page.body.matchAll(/name="id" value="([^"]+)"/g)].map((m) => m[1]));
  assert.equal((await post(server, alice, "/remove", { id: `${(await ids())[0]}x` })).status, 303);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).shops.length, 3);
  await post(server, alice, "/remove", { id: (await ids())[0] });
  await post(server, alice, "/remove", { id: (await ids())[1] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).shops.map((shop) => shop.provider), ["tablecheck"]);
  await post(server, alice, "/remove", { id: (await ids())[0] });
  assert.equal(fs.existsSync(file), false, "an empty watch list leaves no config");

  const list = await cli(["list", "--dir", data]);
  assert.match(list.stdout, /^Alice\talerts: ntfy\t0 restaurants, 0 areas\tinvited /m);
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

  const bobPage = (await bob.page()).body;
  assert.match(bobPage, /Hi Bob/);
  for (const secret of ["Sushi &lt;Ya&gt;", "sushi-ya", "webhook-secret-token", aliceId, alice.csrf]) assert.ok(!bobPage.includes(secret), `Bob's page shows ${secret}`);
  const aliceId0 = (await alice.page()).body.match(/name="id" value="([^"]+)"/)[1];
  // Bob's requests name only Bob's data, whatever they carry.
  for (const [route, fields] of [["/remove", { id: aliceId0 }], ["/restaurants/add", { ...restaurant, user: aliceId, dir: alice.dir }]]) {
    await post(server, bob, route, fields);
  }
  assert.deepEqual(aliceFiles(), before);
  assert.equal(readUsers(data).find((entry) => entry.user.name === "Bob").user.discord, undefined);
  for (const route of [`/users/${aliceId}/config.json`, `/${aliceId}`, "/config.json", "/../users"]) {
    assert.equal((await request(server, route, { cookie: bob.cookie })).status, 404, route);
  }

  // Alice's CSRF value is no good with Bob's session, nor is none, nor another site's Origin.
  assert.equal((await request(server, "/alerts/ntfy", { method: "POST", cookie: bob.cookie, form: { csrf: alice.csrf } })).status, 403);
  assert.equal((await request(server, "/alerts/ntfy", { method: "POST", cookie: alice.cookie, form: {} })).status, 403);
  assert.equal((await request(server, "/alerts/ntfy", { method: "POST", cookie: alice.cookie, form: { csrf: alice.csrf }, headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal((await request(server, "/alerts/ntfy", { method: "POST", cookie: alice.cookie, form: { csrf: alice.csrf }, headers: { Origin: "null" } })).status, 403);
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
  const id = (await alice.page()).body.match(/name="id" value="([^"]+)"/)[1];
  for (const [route, fields] of [
    ["/alerts/discord", { webhook: WEBHOOK }],
    ["/restaurants/add", { ...restaurant, url: "https://www.tablecheck.com/en/shops/held-place" }],
    ["/remove", { id }],
  ]) {
    const files = () => ["user.json", "config.json"].map((name) => JSON.parse(fs.readFileSync(path.join(alice.dir, name), "utf8")));
    let release;
    const hold = new Promise((resolve) => (release = resolve));
    // The old link's post is in flight, headers sent, body not yet, while the link is replaced.
    const held = request(server, route, { method: "POST", cookie: alice.cookie, form: { csrf: alice.csrf, ...fields }, hold });
    // A later request answered means the held one's headers, sent first, are in.
    await request(server, "/nowhere");
    const again = await cli(["invite", "--dir", data, "--name", "Alice", "--url", PUBLIC]);
    const [user, config] = files();
    release();
    const res = await held;
    assert.equal(res.status, 404, route);
    assert.deepEqual(files(), [user, config], `${route}: the old link changed nothing`);
    const token = again.stdout.trim().split("/i/")[1];
    const page = await request(server, "/", { cookie: `seatgoblin=${token}` });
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
  assert.match(prompt.body, /You're signed in as Bob/);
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
  assert.match(dead.body, /You're still signed in as Bob/);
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
  assert.match(prompt.body, /You're signed in as Bob/);
  const signedIn = await request(server, `/i/${alice.token}?continue`, { headers: followUp });
  assert.match(signedIn.headers["set-cookie"][0], /^seatgoblin=/);

  // A browser that still calls its own refresh cross-site gets a link, never another refresh.
  const again = await request(server, `/i/${alice.token}?continue`, { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(again.headers["set-cookie"], undefined);
  assert.doesNotMatch(again.body, /http-equiv="refresh"/);
  assert.match(again.body, new RegExp(`<a href="/i/${alice.token}\\?continue">`));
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
  const bobTopic = (await bob.page()).body.match(/<p class="topic">([^<]+)</)[1];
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
  const page = (await alice.page()).body;
  assert.match(page, /webhook ending in <code>…oken<\/code>/);
  assert.ok(!page.includes("webhook-secret-token"), "a pasted webhook is never shown back in full");

  const sent = server.hub.requests.length;
  assert.deepEqual([(await post(server, alice, "/alerts/test")).headers.location], ["/?done=test#alerts"]);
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
