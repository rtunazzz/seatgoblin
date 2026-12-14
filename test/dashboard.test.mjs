import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../src/config.mjs";
import { openCheckoutClaim } from "../src/claims.mjs";
import { parseWatcherLog, projectDashboard, readDashboard, renderDashboard } from "../src/dashboard-view.mjs";
import { slotKey } from "../src/gate.mjs";
import { epochAt } from "../src/time.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = Date.parse("2099-12-01T12:00:00Z");
const DATE = "2099-12-20";
const SECONDS = 19 * 3600;
const SHOP = { provider: "tablecheck", shop: "demo" };
const KEY = slotKey(SHOP, DATE, SECONDS, null, 2);
const EPOCH = epochAt(DATE, "19:00", "Asia/Tokyo") / 1000;
const iso = (offset = 0) => new Date(NOW + offset).toISOString();

function config(name = "Demo") {
  return validateConfig({
    timezone: "Asia/Tokyo",
    partySize: 2,
    poll: { seconds: 15 },
    shops: [{
      ...SHOP,
      name,
      targets: [{ date: DATE, after: "18:00", before: "20:00" }],
      filter: { waitlist: false },
      booking: { enabled: true, pay: false },
    }],
  }, ".");
}

const ALERT = {
  keys: [KEY], provider: "tablecheck", shop: "demo", name: "Demo", date: DATE,
  seconds: SECONDS, mode: null, epoch: EPOCH, parties: [2], timezone: "Asia/Tokyo",
  url: "https://example.com/review-canary",
};
const UNKNOWN_CLAIM = { provider: "tablecheck", shop: "demo", date: DATE, time: "19:00", pay: true, status: "unknown" };

function state(overrides = {}) {
  return {
    seen: [KEY],
    observations: [{ key: KEY, status: "available", absentSince: null, reopenPending: false }],
    values: {},
    updatedAt: "2000-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function event(event, offset = 0, fields = {}) {
  return { ts: iso(offset), event, ...fields };
}

test("dashboard projection applies saved-key filters and seen, attempted and pending labels", () => {
  const outside = slotKey(SHOP, DATE, 21 * 3600, null, 2);
  const waitlist = slotKey(SHOP, DATE, SECONDS, "waitlist", 2);
  const unseen = slotKey(SHOP, DATE, 18 * 3600, null, 2);
  const model = projectDashboard({
    config: config(),
    state: state({
      observations: [
        { key: KEY, status: "available", absentSince: null, reopenPending: false },
        { key: unseen, status: "available", absentSince: null, reopenPending: false },
        { key: outside, status: "available", absentSince: null, reopenPending: false },
        { key: waitlist, status: "available", absentSince: null, reopenPending: false },
        { key: outside, status: "gone", absentSince: NOW, reopenPending: false },
      ],
    }),
    alerts: [ALERT],
    claim: UNKNOWN_CLAIM,
    events: [event("booking-attempt", 0, { shop: "demo", date: DATE, epoch: EPOCH })],
    now: NOW,
  });
  assert.deepEqual(model.slots.map((slot) => [slot.time, slot.seen, slot.attempted, slot.pending]), [
    ["18:00", false, false, false],
    ["19:00", true, true, true],
  ]);
  assert.equal(model.pending.length, 1);
  assert.equal(model.pending[0].unknown, true, "the claim on its seating may have paid");
  const resolved = projectDashboard({ config: config(), state: state(), alerts: [ALERT], now: NOW });
  assert.equal(resolved.pending[0].unknown, false, "without the claim it is an ordinary alert");
  assert.equal(model.shops[0].booking, "Enabled; hold only");
  const html = renderDashboard(model);
  assert.match(html, /Seen · Attempted · Pending alert/);
  assert.doesNotMatch(html, /21:00|waitlist<\/td>/);
});

test("watcher health uses transitions and checks, never state updatedAt", () => {
  const healthyEvents = [
    event("start", -3000, { dryRun: false }),
    event("shop-failing", -2000, { shop: "demo", error: "secret error" }),
    event("shop-recovered", -1000, { shop: "demo" }),
    event("check", 0, { dates: 1, failed: 0 }),
  ];
  const current = projectDashboard({ config: config(), state: state(), events: healthyEvents, now: NOW });
  assert.equal(current.watcher.label, "Recent check recorded");
  assert.equal(current.shops[0].health.label, "Recovered (last reported)");
  assert.equal(current.stateUpdatedAt, "2000-01-01T00:00:00.000Z");

  const stale = projectDashboard({ config: config(), state: state(), events: [event("check", -600_000)], now: NOW });
  assert.equal(stale.watcher.label, "Unknown");
  assert.match(stale.watcher.detail, /stale/);

  const dry = projectDashboard({
    config: config(), state: state(), now: NOW,
    events: [event("check", -1000), event("start", 0, { dryRun: true })],
  });
  assert.equal(dry.watcher.label, "Unknown");
  assert.match(dry.watcher.detail, /Dry run started; no new check/);

  const dryChecked = projectDashboard({
    config: config(), state: state(), now: NOW,
    events: [event("start", -1000, { dryRun: true }), event("check", 0)],
  });
  assert.equal(dryChecked.watcher.label, "Recent dry-run check");
  assert.match(renderDashboard(dryChecked), /Dry runs do not save observations or deliver alerts/);
});

test("claim projection distinguishes liveness and terminal states without process details", () => {
  const claim = { provider: "tablecheck", shop: "demo", date: DATE, time: "19:00", pid: 424242, startedAt: iso(), status: "started", pay: true };
  const running = projectDashboard({ config: config(), claim, claimRunning: true, now: NOW });
  assert.match(running.claim.label, /running/);
  assert.match(running.claim.guidance, /Wait for the running checkout/);
  const booked = projectDashboard({ config: config(), claim: { ...claim, status: "booked" }, now: NOW });
  assert.match(booked.claim.label, /Booked/);
  const malformed = projectDashboard({ config: config(), claim: {}, now: NOW });
  assert.equal(malformed.claim.label, "Unreadable claim; treat checkout as paused");
  const html = renderDashboard(running);
  assert.doesNotMatch(html, /424242|pid/);
  assert.match(html, /claims\/checkout\.json/);
  assert.doesNotMatch(html, /<form|type="button"|clear-claim/i);
});

function scratchDir(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-dashboard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    timezone: "Asia/Tokyo", partySize: 2, poll: { seconds: 15 },
    shops: [{ ...SHOP, name: "Demo", targets: [{ date: DATE, after: "18:00", before: "20:00" }] }],
  }));
  return dir;
}

test("a claim file that exists but cannot be used reads as unreadable, not absent", (t) => {
  const dir = scratchDir(t);
  fs.mkdirSync(path.join(dir, "claims"));
  const file = path.join(dir, "claims/checkout.json");
  const absent = readDashboard(path.join(dir, "config.json"), NOW);
  assert.equal(absent.claim, null);
  assert.match(renderDashboard(absent), /No checkout claim exists/);

  // The file's existence is the claim: exclusive creation fails on each of these.
  for (const [name, arrange] of [
    ["JSON null", () => fs.writeFileSync(file, "null\n")],
    ["JSON false", () => fs.writeFileSync(file, "false\n")],
    ["JSON zero", () => fs.writeFileSync(file, "0\n")],
    ["empty string", () => fs.writeFileSync(file, '""\n')],
    ["dangling symlink", () => { fs.rmSync(file, { force: true }); fs.symlinkSync(path.join(dir, "claims/missing.json"), file); }],
  ]) {
    arrange();
    const model = readDashboard(path.join(dir, "config.json"), NOW);
    assert.equal(model.claim.label, "Unreadable claim; treat checkout as paused", name);
    assert.doesNotMatch(renderDashboard(model), /No checkout claim exists/, name);
    assert.equal(openCheckoutClaim(path.join(dir, "state.json")).take({}), false, name);
  }

  // A non-directory claims path has no usable claim entry either, but its
  // directory-shape fault must not be presented as proven absence.
  fs.rmSync(path.join(dir, "claims"), { recursive: true, force: true });
  fs.writeFileSync(path.join(dir, "claims"), "not a directory");
  const blocked = readDashboard(path.join(dir, "config.json"), NOW);
  assert.equal(blocked.claim.label, "Unreadable claim; treat checkout as paused");
  assert.doesNotMatch(renderDashboard(blocked), /No checkout claim exists/);
  assert.throws(() => openCheckoutClaim(path.join(dir, "state.json")).take({}));
});

test("log allowlisting, HTML escaping and secret canaries hold in rendered bytes", () => {
  const canaries = [
    "https://discord.example/webhook-canary",
    "session-canary",
    "review-canary",
    "4111111111111111",
    "stack-canary",
    "/absolute/path-canary",
  ];
  const parsed = parseWatcherLog(JSON.stringify({
    ts: iso(), event: "shop-failing", shop: "demo", rounds: 3,
    error: canaries[0], reason: canaries[1], stack: canaries[4], path: canaries[5],
    token: "token-canary", url: canaries[0], message: "message-canary",
  }) + "\n" + JSON.stringify(event("check", 1, { dates: 1, error: canaries[0] })) + "\n");
  assert.deepEqual(parsed.events[0], { ts: iso(), event: "shop-failing", shop: "demo", rounds: 3 });
  const name = '<img src=x onerror="alert(1)"> Demo & Co';
  const model = projectDashboard({
    config: config(name), state: state(), claim: {
      status: "unknown", path: canaries[5], stack: canaries[4], card: canaries[3], session: canaries[1],
    }, events: parsed.events, now: NOW,
  });
  const html = renderDashboard(model);
  assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; Demo &amp; Co"));
  assert.ok(!html.includes(name));
  for (const canary of canaries) assert.equal(html.includes(canary), false, canary);
  assert.equal(html.includes("token-canary"), false);
  assert.equal(html.includes("message-canary"), false);
  assert.equal(html.includes("secret error"), false);
});

test("missing state, claim and log stay empty or unknown without inventing health", () => {
  const model = projectDashboard({ config: config(), now: NOW });
  assert.equal(model.stateMissing, true);
  assert.equal(model.stateError, false);
  assert.equal(model.watcher.label, "Unknown");
  assert.equal(model.claim, null);
  assert.deepEqual(model.slots, []);
  assert.deepEqual(model.pending, []);
  const html = renderDashboard(model);
  assert.match(html, /state\.json does not exist yet/);
  assert.match(html, /No checkout claim exists/);
  assert.match(html, /No watcher check was found/);
});

test("unreadable state or log renders unavailable placeholders, never empty assertions", () => {
  const stateBroken = renderDashboard(projectDashboard({ config: config(), stateError: true, events: [event("check", 0)], now: NOW }));
  assert.match(stateBroken, /state\.json is unreadable or invalid/);
  assert.match(stateBroken, /Unavailable: state\.json could not be read\.<\/p>/);
  assert.doesNotMatch(stateBroken, /No currently watched/);
  // Pending alerts are files of their own, read apart from the state.
  assert.match(stateBroken, /No pending alerts are saved/);
  const alertsBroken = renderDashboard(projectDashboard({ config: config(), state: state(), alertsError: true, events: [event("check", 0)], now: NOW }));
  assert.match(alertsBroken, /Unavailable: claims\/alerts\/ could not be read\.<\/p>/);
  assert.doesNotMatch(alertsBroken, /No pending alerts are saved/);
  // The log is still readable, so its lists stay authoritative.
  assert.match(stateBroken, /No delivered alerts were found/);
  assert.match(stateBroken, /No booking events were found/);

  const logBroken = renderDashboard(projectDashboard({ config: config(), state: state(), alerts: [ALERT], logError: true, events: [event("check", 0)], now: NOW }));
  assert.match(logBroken, /<strong>Unknown<\/strong>/);
  assert.match(logBroken, /watcher\.log could not be read\./);
  assert.match(logBroken, /Unavailable: watcher\.log could not be read\.<\/p>/);
  assert.doesNotMatch(logBroken, /No delivered alerts were found|No booking events were found|No watcher check was found|Recent check recorded/);
  // State is still readable, so its slots and pending alerts are still shown.
  assert.match(logBroken, /Pending alert/);

  const both = renderDashboard(projectDashboard({ config: config(), stateError: true, alertsError: true, logError: true, now: NOW }));
  assert.equal(both.match(/Unavailable: /g).length, 4);
  assert.doesNotMatch(both, /No currently watched|No pending alerts are saved|No delivered alerts were found|No booking events were found/);
});

test("dangling state and log symlinks are unavailable, not absent", (t) => {
  const dir = scratchDir(t);
  fs.symlinkSync("missing-state.json", path.join(dir, "state.json"));
  fs.symlinkSync("missing-watcher.log", path.join(dir, "watcher.log"));
  const model = readDashboard(path.join(dir, "config.json"), NOW);
  assert.equal(model.stateError, true);
  assert.equal(model.stateMissing, false);
  assert.equal(model.slots, null);
  assert.deepEqual(model.pending, [], "no alert directory is no pending alert");
  assert.equal(model.alerts, null);
  assert.equal(model.bookings, null);
  const html = renderDashboard(model);
  assert.equal(html.match(/Unavailable: /g).length, 3);
  assert.doesNotMatch(html, /state\.json does not exist yet|No currently watched|No delivered alerts were found|No booking events were found/);
});

function launchDashboard(cwd) {
  const child = spawn(process.execPath, ["--no-env-file", path.join(root, "tools/cli.mjs"), "dashboard", "--config", path.join(cwd, "config.json"), "--port", "0"], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: cwd },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, exited, output: () => ({ stdout, stderr }) };
}

async function boundURL(processHandle) {
  for (let i = 0; i < 200; i++) {
    const match = processHandle.output().stdout.match(/^http:\/\/127\.0\.0\.1:(\d+)\/$/m);
    if (match) return match[0];
    if (processHandle.child.exitCode !== null) assert.fail(processHandle.output().stderr);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`dashboard did not print a bound URL: ${JSON.stringify(processHandle.output())}`);
}

function request(origin, { method = "GET", host, route = "/" } = {}) {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: route,
      method,
      headers: { Host: host || url.host },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

function snapshots(dir) {
  return Object.fromEntries(["config.json", "state.json", "claims/checkout.json", "claims/alerts/demo.json", "watcher.log", ".env", "tablecheck.session.json", "booking.log"].map((file) => {
    const full = path.join(dir, file);
    const stat = fs.lstatSync(full);
    return [file, { bytes: stat.isDirectory() ? null : fs.readFileSync(full), mtimeMs: stat.mtimeMs }];
  }));
}

function assertSnapshots(dir, before) {
  for (const [file, prior] of Object.entries(before)) {
    const full = path.join(dir, file);
    const stat = fs.lstatSync(full);
    if (prior.bytes !== null) assert.deepEqual(fs.readFileSync(full), prior.bytes, `${file} bytes changed`);
    assert.equal(stat.isDirectory(), prior.bytes === null, `${file} kind changed`);
    assert.equal(stat.mtimeMs, prior.mtimeMs, `${file} mtime changed`);
  }
}

function assertSecurity(response) {
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.match(response.headers["content-security-policy"], /^default-src 'none';/);
  assert.match(response.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.equal(response.headers["referrer-policy"], "no-referrer");
}

test("real dashboard CLI serves loopback GET only and never changes its inputs", { timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-dashboard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "claims"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    timezone: "Asia/Tokyo", partySize: 2, poll: { seconds: 15 },
    shops: [{ ...SHOP, name: "CLI <Demo>", targets: [{ date: DATE, after: "18:00", before: "20:00" }] }],
  }));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state()));
  fs.mkdirSync(path.join(dir, "claims/alerts"));
  fs.writeFileSync(path.join(dir, "claims/alerts/demo.json"), JSON.stringify(ALERT));
  fs.writeFileSync(path.join(dir, "claims/checkout.json"), JSON.stringify({
    provider: "tablecheck", shop: "demo", date: DATE, time: "19:00", startedAt: iso(-1000), status: "unknown", pid: 999999,
  }));
  const canaries = ["https://discord.example/webhook-canary", "session-canary", "4111111111111111", "stack-canary", dir];
  fs.writeFileSync(path.join(dir, "watcher.log"), [
    JSON.stringify({ ...event("start", -2000, { dryRun: false }), ts: new Date(Date.now() - 2000).toISOString(), path: dir }),
    JSON.stringify({ ...event("check", -1000, { dates: 1, failed: 0 }), ts: new Date(Date.now() - 1000).toISOString(), error: canaries[0], stack: canaries[3] }),
    JSON.stringify({ ...event("notified", -500, { kind: "slot", shop: "demo", date: DATE, time: "19:00" }), ts: new Date(Date.now() - 500).toISOString(), url: canaries[0] }),
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(dir, ".env"), `DISCORD_WEBHOOK_URL=${canaries[0]}\nCARD_NUMBER=${canaries[2]}\nAUTO_BOOK=1\nAUTO_PAY=1\n`);
  fs.writeFileSync(path.join(dir, "tablecheck.session.json"), canaries[1]);
  fs.writeFileSync(path.join(dir, "booking.log"), canaries.join("\n"));

  const processHandle = launchDashboard(dir);
  t.after(() => processHandle.child.kill("SIGKILL"));
  const origin = await boundURL(processHandle);
  assert.ok(Number(new URL(origin).port) > 0);
  const before = snapshots(dir);

  const page = await request(origin);
  assert.equal(page.status, 200);
  assertSecurity(page);
  assert.match(page.headers["content-type"], /^text\/html/);
  const html = page.body.toString("utf8");
  assert.match(html, /Recent check recorded/);
  assert.match(html, /CLI &lt;Demo&gt;/);
  assert.match(html, /Recent delivered alerts/);
  assert.match(html, /Outcome unknown; automatic checkout remains paused/);
  assert.match(html, /<meta http-equiv="refresh" content="30">/);
  assert.ok(!html.includes("<script"));
  for (const canary of canaries) assert.equal(html.includes(canary), false, canary);
  assertSnapshots(dir, before);

  const localhost = await request(origin, { host: `localhost:${new URL(origin).port}` });
  assert.equal(localhost.status, 200);
  const ipv6Host = await request(origin, { host: `[::1]:${new URL(origin).port}` });
  assert.equal(ipv6Host.status, 200);
  const badHost = await request(origin, { host: "attacker.example" });
  assert.equal(badHost.status, 400);
  assertSecurity(badHost);
  for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
    const rejected = await request(origin, { method });
    assert.equal(rejected.status, 405, method);
    assert.equal(rejected.headers.allow, "GET");
    assertSecurity(rejected);
  }
  assert.equal((await request(origin, { route: "/favicon.ico" })).status, 404);
  assertSnapshots(dir, before);

  fs.writeFileSync(path.join(dir, "state.json"), "{malformed");
  fs.writeFileSync(path.join(dir, "claims/checkout.json"), "{also malformed");
  fs.writeFileSync(path.join(dir, "claims/alerts/demo.json"), "{malformed alert");
  fs.writeFileSync(path.join(dir, "watcher.log"), '{"event":"check","error":"secret"}\nnot json\n');
  const malformedBefore = snapshots(dir);
  const malformed = await request(origin);
  assert.equal(malformed.status, 200);
  const malformedHTML = malformed.body.toString("utf8");
  assert.match(malformedHTML, /state\.json is unreadable or invalid/);
  assert.match(malformedHTML, /Unreadable claim/);
  assert.match(malformedHTML, /<strong>Unknown<\/strong>/);
  assert.doesNotMatch(malformedHTML, /secret|not json/);
  // Malformed state: its lists are unavailable, never asserted empty; the log is still readable.
  assert.match(malformedHTML, /Unavailable: state\.json could not be read\./);
  assert.match(malformedHTML, /Unavailable: claims\/alerts\/ could not be read\./);
  assert.doesNotMatch(malformedHTML, /No currently watched|No pending alerts are saved/);
  assert.match(malformedHTML, /No delivered alerts were found in the bounded log tail/);
  assert.match(malformedHTML, /malformed supported log lines were ignored/);
  assertSnapshots(dir, malformedBefore);

  // An unreadable log: its lists are unavailable too, while state stays broken from above.
  fs.rmSync(path.join(dir, "watcher.log"));
  fs.mkdirSync(path.join(dir, "watcher.log"));
  const unreadableBefore = snapshots(dir);
  const unreadable = await request(origin);
  assert.equal(unreadable.status, 200);
  const unreadableHTML = unreadable.body.toString("utf8");
  assert.match(unreadableHTML, /watcher\.log could not be read\./);
  assert.match(unreadableHTML, /Unavailable: watcher\.log could not be read\./);
  assert.doesNotMatch(unreadableHTML, /No delivered alerts were found|No booking events were found|No watcher check was found|malformed supported log lines/);
  assert.equal(unreadableHTML.match(/Unavailable: /g).length, 4);
  assertSnapshots(dir, unreadableBefore);
});

test("dashboard help and invalid ports do not need a running server", async () => {
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-env-file", path.join(root, "tools/cli.mjs"), "dashboard", ...args], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  const help = await run(["--help"]);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /--port <n>/);
  for (const port of ["-1", "65536", "1.5", "abc"]) {
    const invalid = await run([port === "-1" ? `--port=${port}` : "--port", ...(port === "-1" ? [] : [port])]);
    assert.equal(invalid.code, 1, port);
    assert.match(invalid.stderr, /--port must be an integer/);
  }
});
