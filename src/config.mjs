import fs from "node:fs";
import path from "node:path";
import { PROVIDERS, detectProvider } from "./providers.mjs";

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

function validateTimezone(tz, where) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz }).format(new Date());
  } catch {
    fail(`${where}: unknown timezone "${tz}"`);
  }
}

function validateTargets(targets, where) {
  if (!Array.isArray(targets) || targets.length === 0) fail(`${where}: targets must be a non-empty array`);

  const seen = new Set();
  for (const t of targets) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t.date || "")) fail(`${where}: target date "${t.date}" must be YYYY-MM-DD`);
    if (seen.has(t.date)) fail(`${where}: duplicate target date ${t.date}`);
    seen.add(t.date);
    for (const key of ["before", "after"]) {
      if (t[key] !== undefined && !/^\d{2}:\d{2}$/.test(t[key])) fail(`${where}: ${t.date} ${key} must be HH:MM`);
    }
    if (t.before && t.after && t.after >= t.before) fail(`${where}: ${t.date} after must be earlier than before`);
  }
  return targets;
}

function normalizeShop(raw, global, index) {
  const where = `shops[${index}]`;
  const detected = detectProvider(raw.shop);
  if (raw.provider && detected && raw.provider !== detected) {
    fail(`${where}.provider "${raw.provider}" does not match the ${detected} shop URL`);
  }
  if (!raw.provider && !detected && /^https?:\/\//i.test(String(raw.shop))) {
    fail(`${where}.shop is a URL but not a known platform (set provider to one of: ${Object.keys(PROVIDERS).join(", ")})`);
  }
  const provider = raw.provider || detected || "tablecheck";
  const api = PROVIDERS[provider];
  if (!api) fail(`${where}.provider "${provider}" is unknown (${Object.keys(PROVIDERS).join(", ")})`);

  let identity;
  try {
    identity = api.parseShop(raw);
  } catch (err) {
    fail(`${where}: ${err.message}`);
  }

  const timezone = raw.timezone || global.timezone;
  validateTimezone(timezone, where);

  const partySize = raw.partySize ?? global.partySize;
  if (!Number.isInteger(partySize) || partySize < 1 || partySize > 20) {
    fail(`${where}.partySize must be an integer from 1 to 20`);
  }

  const targets = raw.targets;
  const booking = { ...global.booking, ...(raw.booking || {}) };
  if (booking.enabled && !PROVIDERS[provider].booking) {
    fail(`${where}.booking.enabled is not available for ${provider} yet (monitor-only)`);
  }

  return {
    provider,
    ...identity,
    name: raw.name || identity.shop,
    locale: raw.locale || identity.locale || global.locale,
    timezone,
    partySize,
    targets: validateTargets(targets, where),
    booking,
  };
}

export function loadConfig(file) {
  const full = path.resolve(file);
  if (!fs.existsSync(full)) fail(`${full} not found (copy config.example.json)`);

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(full, "utf8"));
  } catch (err) {
    fail(`${full} is not valid JSON (${err.message})`);
  }

  const global = {
    locale: raw.locale || DEFAULTS.locale,
    timezone: raw.timezone || DEFAULTS.timezone,
    partySize: raw.partySize ?? DEFAULTS.partySize,
    booking: { ...DEFAULTS.booking, ...(raw.booking || {}) },
    poll: {
      ...DEFAULTS.poll,
      ...(raw.poll || {}),
      burst: raw.poll?.burst === null ? null : { ...DEFAULTS.poll.burst, ...(raw.poll?.burst || {}) },
    },
    notify: { ...DEFAULTS.notify, ...(raw.notify || {}) },
    stopAt: raw.stopAt,
    dir: path.dirname(full),
  };

  validateTimezone(global.timezone, "timezone");
  if (!Number.isInteger(global.partySize) || global.partySize < 1 || global.partySize > 20) {
    fail("partySize must be an integer from 1 to 20");
  }

  const rawShops = Array.isArray(raw.shops) ? raw.shops : raw.shop ? [raw] : null;
  if (!rawShops || rawShops.length === 0) {
    fail("shops must be a non-empty array (a single top-level shop is also accepted)");
  }

  const shops = rawShops.map((s, i) => normalizeShop(s, global, i));
  const seen = new Set();
  for (const s of shops) {
    const key = `${s.provider}:${s.shop}`;
    if (seen.has(key)) fail(`duplicate shop "${s.shop}" (merge its targets into one entry)`);
    seen.add(key);
  }

  if (global.poll.from >= global.poll.to) fail("poll.from must be earlier than poll.to");
  if (!Number.isInteger(global.poll.seconds) || global.poll.seconds < 15) fail("poll.seconds must be at least 15");
  if (shops.some((s) => s.provider === "tabelog") && global.poll.seconds < 120) {
    fail("poll.seconds must be at least 120 when a Tabelog shop is configured (Tabelog rate limits aggressively)");
  }
  if (global.poll.jitter < 0 || global.poll.jitter > 1) fail("poll.jitter must be between 0 and 1");
  if (global.poll.burst) {
    for (const key of ["from", "to"]) {
      if (!/^\d{2}:\d{2}$/.test(global.poll.burst[key] || "")) fail(`poll.burst.${key} must be HH:MM`);
    }
    if (global.poll.burst.from >= global.poll.burst.to) fail("poll.burst.from must be earlier than poll.burst.to");
    if (!Number.isInteger(global.poll.burst.seconds) || global.poll.burst.seconds < 15) {
      fail("poll.burst.seconds must be at least 15");
    }
  }
  if (global.stopAt && Number.isNaN(Date.parse(global.stopAt))) fail("stopAt must be an ISO timestamp with an offset");

  return {
    dir: global.dir,
    timezone: global.timezone,
    poll: global.poll,
    notify: global.notify,
    stopAt: global.stopAt,
    shops,
  };
}