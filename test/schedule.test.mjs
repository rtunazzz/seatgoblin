import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { nextPollDelay } from "../src/schedule.mjs";

const target = { date: "2026-12-20" };
const tabelog = { provider: "tabelog", shop: "https://tabelog.com/en/tokyo/A1301/A130101/13277198/", targets: [target] };
// 09:05 and 12:00 in Tokyo: inside the default burst window, and outside it.
const inBurst = Date.parse("2026-12-10T00:05:00Z");
const midDay = Date.parse("2026-12-10T03:00:00Z");

function config(t, shops, poll) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-schedule-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shops, poll }));
  return loadConfig(path.join(dir, "config.json"));
}

function delays(cfg, now) {
  return Array.from({ length: 300 }, () => nextPollDelay(cfg, now));
}

test("the burst window polls TableCheck at the burst interval, jitter included", (t) => {
  const cfg = config(t, [{ shop: "one", targets: [target] }], { jitter: 0.5 });
  const [min, max] = [Math.min(...delays(cfg, inBurst)), Math.max(...delays(cfg, inBurst))];
  assert.ok(min >= 30_000 && min < 60_000 && max > 60_000 && max <= 90_000, `${min}..${max}`);
});

test("outside the day window the watcher sleeps until the next opening", (t) => {
  const cfg = config(t, [{ shop: "one", targets: [target] }]);
  // 07:30 in Tokyo is half an hour before the default 08:00 opening.
  assert.equal(nextPollDelay(cfg, Date.parse("2026-12-09T22:30:00Z")), 30 * 60_000);
});

test("a Tabelog shop waits out the floor before the window opens", (t) => {
  const cfg = config(t, [tabelog]);
  // 07:59:30 in Tokyo: the opening is 30 s away, shorter than the floor.
  assert.equal(nextPollDelay(cfg, Date.parse("2026-12-09T22:59:30Z")), 120_000);
  // Half an hour away it is longer than the floor, so the opening is kept.
  assert.equal(nextPollDelay(cfg, Date.parse("2026-12-09T22:30:00Z")), 30 * 60_000);
});

test("a Tabelog shop holds the default 60 s burst at the 120 s floor", (t) => {
  const cfg = config(t, [tabelog]);
  assert.equal(cfg.poll.burst.seconds, 60);
  assert.deepEqual([...new Set(delays(cfg, inBurst))], [120_000]);
});

test("jitter cannot pull a Tabelog poll under the floor", (t) => {
  const cfg = config(t, [tabelog], { jitter: 1 });
  for (const now of [inBurst, midDay]) {
    assert.ok(delays(cfg, now).every((delay) => delay >= 120_000), String(now));
  }
  assert.ok(delays(cfg, midDay).some((delay) => delay > 120_000));
});
