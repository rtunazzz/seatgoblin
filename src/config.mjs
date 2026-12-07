import fs from "node:fs";
import path from "node:path";

const DEFAULTS = {
  locale: "en",
  timezone: "Asia/Tokyo",
  partySize: 1,
  poll: {
    from: "08:00",
    to: "22:00",
    seconds: 120,
    jitter: 0.1,
    burst: { from: "08:55", to: "09:15", seconds: 60 },
  },
  notify: { discordWebhookEnv: "DISCORD_WEBHOOK_URL" },
  booking: { enabled: false, pay: false },
};

const fail = (msg) => {
  throw new Error(`config: ${msg}`);
};

export function loadConfig(file) {
  const full = path.resolve(file);
  if (!fs.existsSync(full)) fail(`${full} not found (copy config.example.json)`);

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(full, "utf8"));
  } catch (err) {
    fail(`${full} is not valid JSON (${err.message})`);
  }

  const cfg = {
    ...DEFAULTS,
    ...raw,
    poll: {
      ...DEFAULTS.poll,
      ...(raw.poll || {}),
      burst: raw.poll?.burst === null ? null : { ...DEFAULTS.poll.burst, ...(raw.poll?.burst || {}) },
    },
    notify: { ...DEFAULTS.notify, ...(raw.notify || {}) },
    booking: { ...DEFAULTS.booking, ...(raw.booking || {}) },
    dir: path.dirname(full),
  };

  if (!cfg.shop || typeof cfg.shop !== "string") fail("shop is required (the TableCheck shop slug)");
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(cfg.shop)) fail(`shop "${cfg.shop}" does not look like a TableCheck slug`);
  if (!Number.isInteger(cfg.partySize) || cfg.partySize < 1) fail("partySize must be a positive integer");
  if (!Array.isArray(cfg.targets) || cfg.targets.length === 0) fail("targets must be a non-empty array");

  const seenDates = new Set();
  for (const t of cfg.targets) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t.date || "")) fail(`target date "${t.date}" must be YYYY-MM-DD`);
    if (seenDates.has(t.date)) fail(`duplicate target date ${t.date}`);
    seenDates.add(t.date);
    for (const key of ["before", "after"]) {
      if (t[key] !== undefined && !/^\d{2}:\d{2}$/.test(t[key])) {
        fail(`target ${t.date}: ${key} must be HH:MM`);
      }
    }
    if (t.before && t.after && t.after >= t.before) fail(`target ${t.date}: after must be earlier than before`);
  }

  if (cfg.poll.from >= cfg.poll.to) fail("poll.from must be earlier than poll.to");
  if (cfg.poll.seconds < 15) fail("poll.seconds must be at least 15");
  if (cfg.poll.jitter < 0 || cfg.poll.jitter > 1) fail("poll.jitter must be between 0 and 1");
  if (cfg.poll.burst) {
    for (const key of ["from", "to"]) {
      if (!/^\d{2}:\d{2}$/.test(cfg.poll.burst[key] || "")) fail(`poll.burst.${key} must be HH:MM`);
    }
    if (cfg.poll.burst.from >= cfg.poll.burst.to) fail("poll.burst.from must be earlier than poll.burst.to");
    if (!Number.isInteger(cfg.poll.burst.seconds) || cfg.poll.burst.seconds < 15) {
      fail("poll.burst.seconds must be at least 15");
    }
  }
  if (cfg.stopAt && Number.isNaN(Date.parse(cfg.stopAt))) fail("stopAt must be an ISO timestamp with an offset");
  if (cfg.partySize > 20) fail("partySize looks too large for TableCheck");

  return cfg;
}
