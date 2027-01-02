import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../src/config.mjs";
import { projectDashboard, readDashboard, renderDashboard } from "../src/dashboard-view.mjs";
import { slotKey } from "../src/gate.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATE = "2099-12-20";
const SECONDS = 19 * 3600;
const SHOP = { provider: "tablecheck", shop: "demo" };
const ID = "tablecheck:demo";
const KEY = slotKey(SHOP, DATE, SECONDS, null, 2);
const TS = "2099-12-01T12:00:00.000Z";
const UNTIL = "2099-12-01T12:01:00.000Z";

const CONFIG = {
  timezone: "Asia/Tokyo",
  partySize: 2,
  shops: [{ ...SHOP, name: "Demo <&>", targets: [{ date: DATE, after: "18:00", before: "20:00" }], booking: { enabled: true, pay: true } }],
};
const ALERT = {
  keys: [KEY],
  provider: "tablecheck",
  shop: "demo",
  name: "Demo",
  date: DATE,
  seconds: SECONDS,
  mode: null,
  epoch: 4100000000,
  parties: [2],
  timezone: "Asia/Tokyo",
  url: "https://example.com/demo",
};
const CLAIM = { provider: "tablecheck", shop: "demo", date: DATE, time: "19:00", pay: true, status: "unknown", pid: 4242 };
const STATE = {
  seen: [KEY],
  observations: [{ key: KEY, status: "available", absentSince: null, reopenPending: false }],
  values: {},
  updatedAt: TS,
};
const event = (name, fields = {}) => ({ ts: TS, level: "info", event: name, ...fields });

function project({ events = [], state = { value: null }, alerts = { value: [] }, claim = { value: null }, now = Date.parse(TS) } = {}) {
  return projectDashboard({ config: validateConfig(CONFIG, "."), events, state, alerts, claim, now });
}

test("the status is the last lifecycle event in the log", () => {
  const status = (...events) => project({ events }).status.label;
  assert.equal(status(), "No watcher events in the log");
  assert.equal(status(event("start")), "Started");
  assert.equal(status(event("start"), event("check")), "Checked");
  assert.equal(status(event("start"), event("check"), event("sleep", { until: UNTIL })), `Sleeping, next check at ${UNTIL}`);
  assert.equal(status(event("check-failed")), "Failing");
  assert.equal(status(event("check-failed"), event("sleep", { until: UNTIL })), `Failing, next check at ${UNTIL}`);
  assert.equal(status(event("check-failed"), event("sleep", { until: UNTIL }), event("check")), "Checked");
  assert.equal(status(event("sleep", { until: UNTIL }), event("stop", { reason: "SIGTERM" })), "Stopped (SIGTERM)");
  assert.equal(status(event("check"), event("fatal")), "Crashed");
  assert.equal(status(event("stop", { reason: "booked" })), "Stopped (booked)");
  assert.equal(
    status(event("stop", { reason: "once" }), event("notified"), event("booked")),
    "Stopped (once)",
    "other events are not lifecycle",
  );
});

test("a sleep more than five minutes past its until reads as overdue", () => {
  const sleeping = (offset) => project({ events: [event("sleep", { until: UNTIL })], now: Date.parse(UNTIL) + offset }).status.label;
  assert.equal(sleeping(5 * 60_000), `Sleeping, next check at ${UNTIL}`);
  assert.equal(sleeping(5 * 60_000 + 1), `Overdue: next check was due at ${UNTIL}`);
});

test("checkout mode comes from the last start or sleep event, never the config", () => {
  const none = project({ events: [event("check")] });
  assert.equal(none.checkout, null);
  assert.match(renderDashboard(none), /No start or sleep event/);

  const model = project({
    events: [
      event("start", { dryRun: false, checkout: { [ID]: "pay" } }),
      event("sleep", { until: UNTIL, dryRun: true, checkout: { [ID]: "off" } }),
      event("check"),
    ],
  });
  assert.deepEqual(model.checkout, [{ shop: "Demo <&>", mode: "off" }], "the config's pay flag is ignored");
  const html = renderDashboard(model);
  assert.match(html, /Demo &lt;&amp;&gt;: off/);
  assert.match(html, /dry run/);
});

test("slots are listed as the watcher recorded them, without re-filtering", () => {
  const outside = slotKey(SHOP, "2000-01-01", 3 * 3600, "waitlist", 9);
  const model = project({
    state: {
      value: {
        ...STATE,
        observations: [
          ...STATE.observations,
          { key: outside, status: "available", absentSince: null, reopenPending: false },
          { key: slotKey(SHOP, DATE, 20 * 3600, null, 2), status: "gone", absentSince: 1, reopenPending: false },
        ],
      },
    },
  });
  assert.deepEqual(
    model.slots.map((slot) => [slot.date, slot.time, slot.party, slot.mode, slot.seen]),
    [
      [DATE, "19:00", 2, null, true],
      ["2000-01-01", "03:00", 9, "waitlist", false],
    ],
  );
  assert.match(renderDashboard(model), /<th>Seen<\/th>/);
  assert.match(renderDashboard(project({ state: { error: "bad" } })), /state\.json is unreadable\./);
});

test("the claim is shown verbatim and pending alerts with the claim's unknown payment", () => {
  const text = JSON.stringify(CLAIM, null, 2);
  const model = project({ claim: { value: text }, alerts: { value: [ALERT] } });
  assert.deepEqual(model.pending, [{ shop: "Demo <&>", date: DATE, time: "19:00", parties: [2], unknown: true }]);
  const html = renderDashboard(model);
  assert.ok(html.includes(`<pre>${text.replaceAll('"', "&quot;")}</pre>`));
  assert.match(html, /19:00 · party 2 · <strong>payment outcome unknown<\/strong>/);

  const settled = project({ claim: { value: JSON.stringify({ ...CLAIM, status: "booked" }) }, alerts: { value: [ALERT] } });
  assert.equal(settled.pending[0].unknown, false);
  const garbled = project({ claim: { value: "{garbled" }, alerts: { value: [ALERT] } });
  assert.match(renderDashboard(garbled), /<pre>\{garbled<\/pre>/);
  assert.match(renderDashboard(project({ alerts: { error: "bad" } })), /claims\/alerts\/ is unreadable\./);
});

function scratchDir(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-dashboard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(CONFIG));
  return dir;
}

test("files on disk: an absent claim is none, a dangling claim link is unreadable", (t) => {
  const dir = scratchDir(t);
  const config = path.join(dir, "config.json");
  const absent = readDashboard(config, "watcher.log");
  assert.equal(absent.claim.value, null);
  assert.equal(absent.status.label, "No watcher events in the log");
  fs.mkdirSync(path.join(dir, "claims"));
  fs.symlinkSync(path.join(dir, "claims/missing.json"), path.join(dir, "claims/checkout.json"));
  assert.ok(readDashboard(config, "watcher.log").claim.error);
});

function launchDashboard(dir, args = []) {
  const child = spawn(
    process.execPath,
    ["--no-env-file", path.join(root, "tools/cli.mjs"), "dashboard", "--config", path.join(dir, "config.json"), "--port", "0", ...args],
    {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: dir },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return { child, output: () => ({ stdout, stderr }) };
}

async function boundURL(handle) {
  for (let i = 0; i < 200; i++) {
    const match = handle.output().stdout.match(/^http:\/\/127\.0\.0\.1:(\d+)\/$/m);
    if (match) return match[0];
    if (handle.child.exitCode !== null) assert.fail(handle.output().stderr);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`dashboard did not print a bound URL: ${JSON.stringify(handle.output())}`);
}

function request(origin, { method = "GET", host, route = "/" } = {}) {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: route, method, headers: { Host: host || url.host } },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const snapshot = (dir) =>
  fs
    .readdirSync(dir, { recursive: true })
    .sort()
    .map((file) => {
      const stat = fs.lstatSync(path.join(dir, file));
      return [file, stat.mtimeMs, stat.isFile() ? fs.readFileSync(path.join(dir, file), "utf8") : null];
    });

test("the dashboard CLI reads --log, serves loopback GET only and changes nothing", { timeout: 30_000 }, async (t) => {
  const dir = scratchDir(t);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(STATE));
  fs.mkdirSync(path.join(dir, "claims/alerts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "claims/alerts/demo.json"), JSON.stringify(ALERT));
  fs.writeFileSync(path.join(dir, "claims/checkout.json"), JSON.stringify(CLAIM));
  fs.writeFileSync(path.join(dir, "watcher.log"), JSON.stringify(event("stop", { reason: "SIGTERM" })) + "\n");
  fs.writeFileSync(
    path.join(dir, "other.log"),
    [
      JSON.stringify(event("start", { dryRun: false, checkout: { [ID]: "hold" } })),
      JSON.stringify(
        event("notified", {
          kind: "slot",
          provider: "tablecheck",
          shop: "demo",
          date: DATE,
          time: "19:00",
          url: "https://hook.example/canary",
        }),
      ),
      "{cut line",
      JSON.stringify(event("sleep", { until: UNTIL, dryRun: false, checkout: { [ID]: "hold" } })),
    ].join("\n") + "\n",
  );

  const handle = launchDashboard(dir, ["--log", "other.log"]);
  t.after(() => handle.child.kill("SIGKILL"));
  const origin = await boundURL(handle);
  const before = snapshot(dir);

  const page = await request(origin);
  assert.equal(page.status, 200);
  assert.equal(page.headers["cache-control"], "no-store");
  assert.match(page.headers["content-security-policy"], /^default-src 'none';/);
  assert.match(page.body, new RegExp(`Sleeping, next check at ${UNTIL}`));
  assert.doesNotMatch(page.body, /Stopped/, "watcher.log is not the log named");
  assert.match(page.body, /Demo &lt;&amp;&gt;: hold only/);
  assert.match(page.body, /notified \(slot\) · Demo &lt;&amp;&gt; · 2099-12-20 · 19:00/);
  assert.match(page.body, /&quot;pid&quot;:4242/);
  assert.match(page.body, /payment outcome unknown/);
  assert.doesNotMatch(page.body, /canary|<script/);

  assert.equal((await request(origin, { host: `localhost:${new URL(origin).port}` })).status, 200);
  assert.equal((await request(origin, { host: "attacker.example" })).status, 400);
  const post = await request(origin, { method: "POST" });
  assert.deepEqual([post.status, post.headers.allow], [405, "GET"]);
  assert.equal((await request(origin, { route: "/favicon.ico" })).status, 404);
  assert.deepEqual(snapshot(dir), before);
});

test("dashboard help and invalid ports do not need a running server", async () => {
  const run = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--no-env-file", path.join(root, "tools/cli.mjs"), "dashboard", ...args], {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  const help = await run(["--help"]);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /--log <file>/);
  for (const port of ["65536", "1.5", "abc"]) {
    const invalid = await run(["--port", port]);
    assert.equal(invalid.code, 1, port);
    assert.match(invalid.stderr, /--port must be an integer/);
  }
});
