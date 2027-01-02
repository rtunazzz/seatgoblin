import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { guardSuite, readChild, withOffline } from "./helpers/offline.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 09:00 in Asia/Tokyo, before the instant of every slot of each group of fixtures.
const NOW = { january: Date.parse("2027-01-10T00:00:00.000Z"), december: Date.parse("2026-12-10T00:00:00.000Z") };

// The preload of every child: the frozen clock and the transport the CLI suite
// use, with OFFLINE refusing every socket to another host. All in one file,
// because a child is given one --import.
const PRELOAD = withOffline(path.join(root, "test/helpers/clock.mjs"), path.join(root, "test/helpers/pocketconcierge-fetch.mjs"));

// How the watcher is started: from the checkout, on a clean env. With `script`,
// that runs in place of the watcher and without a config, as the proof needs.
function startWatcher(script, configFile, env) {
  const args = ["--import", PRELOAD, script, ...(configFile ? ["--config", configFile, "--once", "--dry-run"] : [])];
  return spawn(process.execPath, args, {
    cwd: root,
    env: { PATH: process.env.PATH, DISCORD_WEBHOOK_URL: "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// The real watcher for one Pocket Concierge venue and date: a single dry run
// under the frozen clock, on the request fixtures the CLI suite uses.
async function watch(date, { partySize = 2, now = NOW.january } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-pc-watch-"));
  const configFile = path.join(dir, "config.json");
  const logFile = path.join(dir, "calls.json");
  fs.writeFileSync(logFile, "[]\n");
  fs.writeFileSync(
    configFile,
    JSON.stringify({ shops: [{ provider: "pocketconcierge", shop: "245375", partySize, targets: [{ date }] }] }),
  );
  try {
    const child = await new Promise((resolve, reject) => {
      const started = startWatcher(path.join(root, "src/watch.mjs"), configFile, {
        SEATGOBLIN_TEST_NOW: String(now),
        SEATGOBLIN_TEST_POCKETCONCIERGE_LOG: logFile,
      });
      let stdout = "";
      let stderr = "";
      started.stdout.on("data", (chunk) => (stdout += chunk));
      started.stderr.on("data", (chunk) => (stderr += chunk));
      started.on("error", reject);
      started.on("close", (code) => resolve({ code, stdout, stderr }));
    }).catch((err) => err);
    assert.equal(child.stderr, "");
    const lines = child.stdout.trim().split("\n").map(JSON.parse);
    return { code: child.code ?? 0, stdout: child.stdout, lines, calls: JSON.parse(fs.readFileSync(logFile, "utf8")) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const events = (result, name) => result.lines.filter((line) => line.event === name);

// Before any watcher starts: the preload holds in it, or no test here runs.
// This transport refuses what it does not know by answering 404, so the
// fetch leg is the probe answered with that status, which without the
// transport fails in the resolver; the socket leg is OFFLINE's own refusal.
await guardSuite([
  [
    "the watcher's --import",
    (file, env) => readChild(startWatcher(file, null, env)),
    { fetched: /^answered with status 404, not by the hub$/, cwd: root },
  ],
]);

test("the watcher reads a long fraction inside its own second and day", async () => {
  // The fixture holds 12:30:00.9999 and 12:30:00.9999999999999999, then
  // 23:59:59.9999 and 23:59:59.9999999999999999, all on 2027-01-18. The long
  // ones would end at 00:00 on the 19th.
  const result = await watch("2027-01-18");
  assert.equal(result.code, 0, result.stdout);
  assert.equal(events(result, "check")[0].failed, 0);
  const slots = events(result, "slot");
  assert.deepEqual([...new Set(slots.map((slot) => slot.time))], ["12:30", "23:59"]);
  assert.ok(
    slots.every((slot) => slot.date === "2027-01-18"),
    JSON.stringify(slots),
  );
  assert.equal(events(result, "fatal").length, 0);
  // One public availability request, the same one the CLI makes.
  assert.deepEqual(
    result.calls.map((call) => [call.operation, call.mutation, call.language, call.variables.date]),
    [["Slots", false, "ja", "2027-01-18"]],
  );
});

test("every party size of a date shares one availability request", async () => {
  const result = await watch("2027-01-18", { partySize: [2, 3, 4] });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(events(result, "check")[0].failed, 0);
  assert.deepEqual(
    result.calls.map((call) => [call.operation, call.variables.date]),
    [["Slots", "2027-01-18"]],
  );
});

test("the watcher fails the poll on a malformed seatingType instead of describing the seat with it", async () => {
  for (const [date, partySize] of [
    ["2027-01-21", 2],
    ["2027-01-22", 2],
    ["2027-01-23", 2],
    ["2027-01-24", 2],
    // The malformed session is outside this party size.
    ["2027-01-25", 2],
  ]) {
    const result = await watch(date, { partySize });
    assert.equal(result.code, 1, date);
    const [check] = events(result, "check");
    assert.deepEqual([check.open, check.failed], [0, 1], date);
    assert.deepEqual(events(result, "slot"), [], date);
    assert.match(events(result, "fatal")[0].error, /provider returned an invalid response/);
    assert.doesNotMatch(result.stdout, /\[object Object\]|private|canary/);
  }

  // Null and absent are the shapes the query returns.
  const shapes = await watch("2027-01-26");
  assert.equal(shapes.code, 0, shapes.stdout);
  assert.deepEqual(
    events(shapes, "slot").map((slot) => slot.time),
    ["17:00", "18:00"],
  );
});

test("the watcher fails the poll on a session that starts on another local date than the target", async () => {
  // 23:30 on the 29th in Tokyo, answered for a request on the 30th. The watcher
  // used to report it as a 23:30 slot on the 30th. The other two dates are
  // written on the requested date and fall on another one in Tokyo.
  for (const [date, what] of [
    ["2026-12-30", "the evening before"],
    ["2026-12-18", "a day earlier in Tokyo"],
    ["2026-12-19", "a day later in Tokyo"],
    // The evening before beside a valid session, in a session outside the party size.
    ["2026-12-31", "beside a valid session"],
  ]) {
    const result = await watch(date, { now: NOW.december });
    assert.equal(result.code, 1, `${what}: ${result.stdout}`);
    const [check] = events(result, "check");
    assert.deepEqual([check.open, check.failed], [0, 1], what);
    // No slot is reported under the requested date.
    assert.deepEqual(events(result, "slot"), [], what);
    // The message of PROVIDER_RESPONSE_INVALID, the error the shared parser throws.
    assert.match(
      events(result, "fatal")[0].error,
      /^Error: all availability requests failed: OperationError: provider returned an invalid response$/,
    );
    assert.deepEqual(
      result.calls.map((call) => [call.operation, call.mutation, call.variables.date]),
      [["Slots", false, date]],
      what,
    );
  }

  // 16:00Z on the 27th is 01:00 on the 28th in Tokyo, and is reported under the 28th.
  const control = await watch("2026-12-28", { now: NOW.december });
  assert.equal(control.code, 0, control.stdout);
  assert.deepEqual(
    events(control, "slot").map((slot) => [slot.date, slot.time]),
    [
      ["2026-12-28", "01:00"],
      ["2026-12-28", "12:30"],
    ],
  );
  // An empty answer and the instant and waitlist sessions of the requested date
  // are unchanged.
  const empty = await watch("2026-12-21", { now: NOW.december });
  assert.equal(empty.code, 0, empty.stdout);
  assert.deepEqual([events(empty, "check")[0].open, events(empty, "slot").length], [0, 0]);
  const mixed = await watch("2026-12-20", { now: NOW.december });
  assert.equal(mixed.code, 0, mixed.stdout);
  assert.deepEqual(
    events(mixed, "slot").map((slot) => [slot.date, slot.time]),
    [
      ["2026-12-20", "11:30"],
      ["2026-12-20", "17:00"],
    ],
  );
});
