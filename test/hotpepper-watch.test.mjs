import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { preloadFile } from "./helpers/preload.mjs";
import { guardSuite, OFFLINE, readChild } from "./helpers/offline.mjs";

const WATCH = fileURLToPath(new URL("../src/watch.mjs", import.meta.url));
const root = path.resolve(path.dirname(WATCH), "..");
// The fake replaces fetch; OFFLINE, after it in the preload, refuses every
// socket to another host and leaves the fake's fetch in place.
const FAKES = String.raw`
const origin = process.env.FAKE_HOTPEPPER_ORIGIN;
if (!origin) throw new Error("FAKE_HOTPEPPER_ORIGIN is not set; refusing to reach a live provider");
let now = Date.parse(process.env.FAKE_NOW);
Date.now = () => now;
const timer = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  now += ms;
  return timer(fn, 0, ...args);
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (url.origin === origin) return realFetch(input, options);
  if (url.origin !== "https://www.hotpepper.jp") throw new Error("refusing unexpected request to " + url.origin);
  return realFetch(origin + url.pathname + url.search, options);
};
`;
const PRELOAD = preloadFile(FAKES + "\n" + OFFLINE);

const NONE = `<div class="reserveSearchResultNone"><p class="seatListNotFoundTitle">なし</p></div>`;
const card = (href) => `<li><span class="seatTypeName">カウンター</span><a href="${href}">予約する</a></li>`;
const day = (number) => `<td><p class="cellNumber">${number}</p><p class="cellMarkDim">◎</p></td>`;
const CALENDAR = `<p class="calendarTitleDay">2026年 12月</p><table><tr>${[20, 21, 22].map(day).join("")}</tr></table>`;

async function startHub(t, stock) {
  const requests = [];
  const posts = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://local");
    if (req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        posts.push(JSON.parse(body));
        res.writeHead(204).end();
      });
      return;
    }
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    res.setHeader("content-type", "text/html");
    if (url.pathname === "/CSP/psi060/ajaxCalendar") return res.end(CALENDAR);
    if (url.pathname === "/CSP/imrCourseCalendar/ajaxCourseFullDateStock") return res.end(stock(Object.fromEntries(url.searchParams)));
    // shopImage reads the public shop page; it has no image in this fixture.
    if (/^\/strJ\d{9}\/$/.test(url.pathname)) return res.end("<html><body>fake shop</body></html>");
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  );
  return { origin: `http://127.0.0.1:${server.address().port}`, requests, posts };
}

function config(t, shop) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sg-hotpepper-watch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ timezone: "Asia/Tokyo", partySize: 2, shops: [shop] }));
  return file;
}

// How the watcher is started. With `script`, it runs in place of the watcher
// and without a config, as the proof needs.
function startWatcher(config, hub, now, { script = WATCH, env = {} } = {}) {
  return spawn(process.execPath, ["--import", PRELOAD, script, ...(script === WATCH ? ["--config", config, "--once"] : [])], {
    env: {
      PATH: process.env.PATH,
      // The fake's hub.
      FAKE_HOTPEPPER_ORIGIN: hub.origin,
      FAKE_ORIGIN: hub.origin,
      FAKE_NOW: now,
      DISCORD_WEBHOOK_URL: `${hub.origin}/webhook`,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function watch(file, hub, now) {
  const child = startWatcher(file, hub, now);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

// Before any watcher starts: the preload holds in it, or no test here runs.
// The fake replaces fetch and refuses what it does not know, so the fetch leg
// is that refusal (without the fake, the resolver fails the probe's host);
// the socket leg is OFFLINE's own refusal.
{
  const hub = { origin: "http://127.0.0.1:9" };
  await guardSuite([
    [
      "the watcher's --import",
      (file, env) => readChild(startWatcher(null, hub, "2026-12-20T03:00:00Z", { script: file, env })),
      { fetched: /^refusing unexpected request to http:\/\/probe\.invalid:/, cwd: root },
    ],
  ]);
}

test("the real watcher alerts a previous business date's 28:30 after midnight, then stops requesting it", async (t) => {
  const shop = "J001231778";
  const hub = await startHub(t, ({ RDT, RTM }) =>
    RDT === "20261221" && RTM === "2830" ? card(`/str${shop}/yoyaku/reserve/20261221_2830_rpn2_cnod04_rsi1/`) : NONE,
  );
  const file = config(t, { provider: "hotpepper", shop, course: "d04", times: ["28:30"], targets: [{ days: 1 }] });

  // 00:01 on December 22 in Tokyo: December 21's 28:30 opens at 04:30.
  const first = await watch(file, hub, "2026-12-21T15:01:00Z");
  assert.equal(first.code, 0, first.output);
  assert.deepEqual(
    hub.posts.map((post) => post.embeds[0].title),
    ["Late Shop — Mon, Dec 21 · 28:30 · party of 2"].map((title) => title.replace("Late Shop", shop)),
  );
  assert.ok(hub.posts[0].embeds[0].description.includes(`<t:${Date.parse("2026-12-21T19:30:00Z") / 1000}:R>`));
  assert.equal(
    hub.requests.filter(
      (request) =>
        request.path === "/CSP/imrCourseCalendar/ajaxCourseFullDateStock" &&
        request.query.RDT === "20261221" &&
        request.query.RTM === "2830",
    ).length,
    1,
  );

  // A restart that same night does not prune and re-alert the previous date.
  const repeat = await watch(file, hub, "2026-12-21T15:02:00Z");
  assert.equal(repeat.code, 0, repeat.output);
  assert.equal(hub.posts.at(-1).embeds[0].title, "No matching slots right now");
  assert.equal(
    hub.requests.filter(
      (request) =>
        request.path === "/CSP/imrCourseCalendar/ajaxCourseFullDateStock" &&
        request.query.RDT === "20261221" &&
        request.query.RTM === "2830",
    ).length,
    2,
  );

  // At 04:31 only the current business date remains; yesterday is not asked again.
  const before = hub.requests.length;
  const second = await watch(file, hub, "2026-12-21T19:31:00Z");
  assert.equal(second.code, 0, second.output);
  assert.equal(hub.posts.at(-1).embeds[0].title, "No matching slots right now");
  const later = hub.requests.slice(before);
  assert.equal(
    later.some((request) => request.query.RDT === "20261221"),
    false,
  );
  assert.equal(later.filter((request) => request.path === "/CSP/imrCourseCalendar/ajaxCourseFullDateStock").length, 1);
});

test("the real watcher emits no reserve token or action URL and never requests one", async (t) => {
  const shop = "J000000002";
  const links = [
    `/str${shop}/yoyaku/reserve/review/private-action-canary`,
    `/str${shop}/yoyaku/reserve/complete/private-complete-canary`,
    `/str${shop}/yoyaku/reserve/private-path-token-canary/`,
    `/str${shop}/yoyaku/reserve/20261220_1800_rpn2_cnod04_rsi1/?token=private-query-token-canary`,
  ];
  const hub = await startHub(t, () => links.map(card).join(""));
  const file = config(t, { provider: "hotpepper", shop, course: "d04", times: ["18:00"], targets: [{ date: "2026-12-20" }] });

  const result = await watch(file, hub, "2026-12-20T03:00:00Z");
  assert.equal(result.code, 0, result.output);
  const alert = hub.posts[0].embeds[0];
  assert.equal(alert.url, `https://www.hotpepper.jp/str${shop}/`);
  const output = JSON.stringify(hub.posts);
  assert.doesNotMatch(output, /private-|\/yoyaku\/reserve\//);
  assert.equal(
    hub.requests.some((request) => request.path.includes("/yoyaku/reserve/")),
    false,
  );
});
