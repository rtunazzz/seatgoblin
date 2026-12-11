import fs from "node:fs";
import path from "node:path";
import { PROVIDERS, FEATURES, detectProvider } from "./providers.mjs";
import { MAX_TARGET_DATES, MAX_SHOP_CHECKS, WEEKDAYS, isCalendarDate, daysBetween, expandTargets } from "./targets.mjs";
import { localParts } from "./time.mjs";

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
  filter: { waitlist: true, meal: null, maxPrice: null, minNoticeHours: 0 },
};

function partyList(value, where) {
  const raw = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? (() => {
          const { min = 1, max = 2 } = value;
          if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) {
            fail(`${where}: partySize range must be { min, max } with min <= max`);
          }
          return Array.from({ length: max - min + 1 }, (_, i) => min + i);
        })()
      : [value];
  const list = [...new Set(raw.map(Number))];
  if (!list.length) fail(`${where}: partySize must name at least one size`);
  for (const n of list) {
    if (!Number.isInteger(n) || n < 1 || n > 20) fail(`${where}.partySize must be an integer from 1 to 20`);
  }
  return list.sort((a, b) => a - b);
}

function normalizeFilter(raw, global, provider, where) {
  const merged = { ...DEFAULTS.filter, ...(global.filter || {}), ...(raw || {}) };
  const features = FEATURES[provider] || {};

  let meal = merged.meal;
  if (meal !== null && meal !== undefined) {
    meal = (Array.isArray(meal) ? meal : [meal]).map((m) => String(m).toLowerCase());
    if (!meal.length || meal.some((m) => !m)) fail(`${where}.filter.meal must name a service, e.g. "dinner"`);
    if (!features.meal) fail(`${where}.filter.meal: ${provider} does not expose a meal service`);
  } else {
    meal = null;
  }

  let maxPrice = merged.maxPrice;
  if (maxPrice !== null && maxPrice !== undefined) {
    if (typeof maxPrice !== "number" || !Number.isFinite(maxPrice) || maxPrice <= 0) {
      fail(`${where}.filter.maxPrice must be a positive number`);
    }
    if (!features.price) fail(`${where}.filter.maxPrice: ${provider} does not expose a price`);
  } else {
    maxPrice = null;
  }

  if (typeof merged.waitlist !== "boolean") fail(`${where}.filter.waitlist must be true or false`);
  const hours = merged.minNoticeHours ?? 0;
  if (!Number.isInteger(hours) || hours < 0) fail(`${where}.filter.minNoticeHours must be a whole number`);

  return { waitlist: merged.waitlist, meal, maxPrice, minNoticeHours: hours };
}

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

const SHAPES_KEYS = ["date", "from", "to", "days"];
const WINDOW_KEYS = ["after", "before"];
const SHAPES = { date: ["date"], range: ["from", "to"], rolling: ["days"] };

function calendarDate(value, at) {
  if (!isCalendarDate(value)) fail(`${at} "${value}" must be a real date, YYYY-MM-DD`);
}

// One target is an exact date, an inclusive range, or a rolling window. A
// window and, for the last two, a weekday list narrow it. Unknown keys are an
// error: a mistyped "befor" would otherwise widen a window in silence.
function normalizeTarget(raw, at) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${at} must be an object`);

  const given = SHAPES_KEYS.filter((key) => raw[key] !== undefined);
  const kind = Object.keys(SHAPES).find((name) => [...given].sort().join() === [...SHAPES[name]].sort().join());
  if (!kind) fail(`${at}: needs "date", "from" with "to", or "days" (got ${given.join(", ") || "none"})`);

  const allowed = [...SHAPES[kind], ...WINDOW_KEYS, ...(kind === "date" ? [] : ["weekdays"])];
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknown.length) {
    const key = unknown[0];
    fail(
      key === "weekdays"
        ? `${at}: "weekdays" narrows a range or a rolling window, not one date`
        : `${at}: unknown key "${key}"`,
    );
  }

  const target = {};
  if (kind === "date") {
    calendarDate(raw.date, `${at}.date`);
    target.date = raw.date;
  } else if (kind === "range") {
    calendarDate(raw.from, `${at}.from`);
    calendarDate(raw.to, `${at}.to`);
    if (raw.from > raw.to) fail(`${at}: from must not be later than to`);
    if (daysBetween(raw.from, raw.to) + 1 > MAX_TARGET_DATES) fail(`${at}: a range may span at most ${MAX_TARGET_DATES} days`);
    target.from = raw.from;
    target.to = raw.to;
  } else {
    if (!Number.isInteger(raw.days) || raw.days < 1 || raw.days > MAX_TARGET_DATES) {
      fail(`${at}.days must be a whole number from 1 to ${MAX_TARGET_DATES}`);
    }
    target.days = raw.days;
  }

  if (raw.weekdays !== undefined) {
    if (!Array.isArray(raw.weekdays) || !raw.weekdays.length) fail(`${at}.weekdays must be a non-empty array`);
    const names = raw.weekdays.map((day) => String(day).toLowerCase());
    const unknownDay = names.find((day) => !WEEKDAYS.includes(day));
    if (unknownDay) fail(`${at}.weekdays: unknown weekday "${unknownDay}" (${WEEKDAYS.join(", ")})`);
    target.weekdays = WEEKDAYS.filter((day) => names.includes(day));
  }

  for (const key of WINDOW_KEYS) {
    if (raw[key] === undefined) continue;
    const [hour, minute] = String(raw[key]).split(":").map(Number);
    if (!/^\d{2}:\d{2}$/.test(raw[key]) || hour > 23 || minute > 59) {
      fail(`${at}.${key} "${raw[key]}" must be HH:MM from 00:00 to 23:59`);
    }
    target[key] = raw[key];
  }
  if (target.before && target.after && target.after >= target.before) fail(`${at}: after must be earlier than before`);
  return target;
}

// A dateless provider has no dates to watch: its targets are omitted or empty,
// and anything else is a config error rather than a target nobody asks for.
function normalizeTargets(targets, where, dateless) {
  if (dateless) {
    if (targets === undefined || (Array.isArray(targets) && targets.length === 0)) return [];
    fail(`${where}: dateless providers use targets: [] (offers have no target dates)`);
  }
  if (!Array.isArray(targets) || targets.length === 0) fail(`${where}: targets must be a non-empty array`);

  const seen = new Set();
  return targets.map((raw, i) => {
    const target = normalizeTarget(raw, `${where}[${i}]`);
    // Two exact entries for one day are a mistake; an exact date inside a range
    // is the exception that wins.
    if (target.date) {
      if (seen.has(target.date)) fail(`${where}: duplicate target date ${target.date}`);
      seen.add(target.date);
    }
    return target;
  });
}

/**
 * A shop's dates, once expanded, make one check per date and party size. The
 * watcher repeats this at every check: a rolling window's dates are only known
 * then, and a clock that steps back can bring passed ones back.
 */
export function checkBudget(where, targets, partySizes) {
  const checks = targets.length * partySizes.length;
  if (checks > MAX_SHOP_CHECKS) {
    fail(`${where}: targets make ${checks} checks per cycle (${targets.length} dates × ${partySizes.length} party sizes); at most ${MAX_SHOP_CHECKS}`);
  }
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

  // A platform confined to one timezone knows its shops' clock better than the
  // global zone, which is the fallback for platforms without one of their own.
  const timezone = raw.timezone || api.timezone || global.timezone || DEFAULTS.timezone;
  validateTimezone(timezone, where);

  const partySizes = partyList(raw.partySize ?? global.partySize, where);
  const filter = normalizeFilter(raw.filter, global, provider, where);
  if (api.dateless && filter.minNoticeHours) fail(`${where}.filter.minNoticeHours: ${provider} has no bookable slot time`);

  const targets = normalizeTargets(raw.targets, where, api.dateless);
  // A shop never asks for more than on the day it is loaded: dates only pass.
  checkBudget(where, expandTargets(targets, localParts(Date.now(), timezone).date), partySizes);
  const booking = { ...global.booking, ...(raw.booking || {}) };
  if (booking.enabled && !PROVIDERS[provider].booking) {
    fail(`${where}.booking.enabled is not available for ${provider} yet (monitor-only)`);
  }

  return {
    provider,
    ...identity,
    dir: global.dir,
    name: raw.name || identity.shop,
    locale: raw.locale || identity.locale || global.locale,
    timezone,
    partySize: partySizes[0],
    partySizes,
    filter,
    targets,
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
    timezone: raw.timezone,
    partySize: raw.partySize ?? DEFAULTS.partySize,
    booking: { ...DEFAULTS.booking, ...(raw.booking || {}) },
    filter: raw.filter || {},
    poll: {
      ...DEFAULTS.poll,
      ...(raw.poll || {}),
      burst: raw.poll?.burst === null ? null : { ...DEFAULTS.poll.burst, ...(raw.poll?.burst || {}) },
    },
    notify: { ...DEFAULTS.notify, ...(raw.notify || {}) },
    stopAt: raw.stopAt,
    dir: path.dirname(full),
  };

  if (global.timezone) validateTimezone(global.timezone, "timezone");
  partyList(global.partySize, "partySize");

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
  const minPoll = (s) => FEATURES[s.provider].minPollSeconds || 0;
  const slowest = shops.reduce((a, s) => (minPoll(s) > minPoll(a) ? s : a));
  const floor = minPoll(slowest);
  if (global.poll.seconds < floor) {
    fail(`poll.seconds must be at least ${floor} when a ${slowest.provider} shop is configured`);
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
    if (shops.some((s) => s.provider === "nesnezeno") && global.poll.burst.seconds < 60) {
      fail("poll.burst.seconds must be at least 60 when a Nesnězeno area is configured");
    }
  }
  if (global.stopAt && Number.isNaN(Date.parse(global.stopAt))) fail("stopAt must be an ISO timestamp with an offset");

  // A config of one default-timezone platform polls on that platform's clock too.
  const platformZones = [...new Set(shops.map((s) => PROVIDERS[s.provider].timezone))];
  const timezone = global.timezone || (platformZones.length === 1 && platformZones[0]) || DEFAULTS.timezone;

  return {
    dir: global.dir,
    timezone,
    poll: { ...global.poll, floor },
    notify: global.notify,
    stopAt: global.stopAt,
    shops,
  };
}