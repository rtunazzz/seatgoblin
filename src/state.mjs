import fs from "node:fs";
import { PROVIDERS } from "./providers.mjs";
import { localParts } from "./time.mjs";

const MODES = new Set(["instant", "waitlist"]);
const UNKNOWN_FIELDS = ["provider", "shop", "date", "seconds", "mode", "epoch", "party", "timezone", "createdAt"];
const PENDING_FIELDS = ["keys", "provider", "shop", "name", "date", "seconds", "mode", "epoch", "parties", "timezone", "url", "unknown"];

function invalid(file, message) {
  throw new Error(`state: ${file}: ${message}; repair or restore the file before restarting`);
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function integerField(value, min, max) {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  return parsed >= min && parsed <= max ? parsed : null;
}

function parseSlotKey(key) {
  if (typeof key !== "string") return null;
  const fields = key.split("|");
  if (fields.length < 3 || fields.length > 6) return null;
  const [shop, date, secondsText, fourth, fifth, sixth] = fields;
  if (!shop || !validDate(date)) return null;
  const seconds = integerField(secondsText, 0, 86399);
  if (seconds === null) return null;

  let party = null;
  let mode = null;
  let epoch = null;
  if (fields.length >= 4) {
    if (MODES.has(fourth)) mode = fourth;
    else party = integerField(fourth, 1, 20);
    if (party === null && mode === null) return null;
  }
  if (fields.length >= 5) {
    if (MODES.has(fifth)) {
      if (party === null) return null;
      mode = fifth;
    } else {
      if (party === null || mode !== null) return null;
      epoch = integerField(fifth, 0, Number.MAX_SAFE_INTEGER);
      if (epoch === null) return null;
    }
  }
  if (fields.length === 6) {
    if (party === null || !MODES.has(fifth)) return null;
    epoch = integerField(sixth, 0, Number.MAX_SAFE_INTEGER);
    if (epoch === null) return null;
  }
  return { shop, date, seconds, party, mode, epoch };
}

function validatePending(record, file, i) {
  if (!record || typeof record !== "object" || Array.isArray(record)) invalid(file, `pending[${i}] must be an object`);
  for (const field of Object.keys(record)) {
    if (!PENDING_FIELDS.includes(field)) invalid(file, `pending[${i}].${field} is not a supported field`);
  }
  for (const field of ["provider", "shop", "name", "date", "timezone", "url"]) {
    if (typeof record[field] !== "string" || !record[field]) invalid(file, `pending[${i}].${field} must be a non-empty string`);
  }
  if (!Object.hasOwn(PROVIDERS, record.provider)) invalid(file, `pending[${i}].provider is unknown`);
  if (!validDate(record.date)) invalid(file, `pending[${i}].date must be an actual YYYY-MM-DD date`);
  if (!Number.isInteger(record.seconds) || record.seconds < 0 || record.seconds > 86399) {
    invalid(file, `pending[${i}].seconds must be an integer from 0 to 86399`);
  }
  if (!Number.isSafeInteger(record.epoch) || record.epoch < 0) invalid(file, `pending[${i}].epoch must be a non-negative integer`);
  if (!Array.isArray(record.keys) || !record.keys.length || record.keys.some((key) => !parseSlotKey(key))) {
    invalid(file, `pending[${i}].keys must contain supported slot keys`);
  }
  if (!Array.isArray(record.parties) || !record.parties.length ||
      record.parties.some((party) => !Number.isInteger(party) || party < 1 || party > 20)) {
    invalid(file, `pending[${i}].parties must contain integers from 1 to 20`);
  }
  if (record.mode !== null && !MODES.has(record.mode)) invalid(file, `pending[${i}].mode must be instant, waitlist, or null`);
  if (typeof record.unknown !== "boolean") invalid(file, `pending[${i}].unknown must be a boolean`);
  try {
    const url = new URL(record.url);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || /\/reserve\/(?:review|complete)/i.test(url.pathname)) {
      throw new Error();
    }
    localParts(Date.now(), record.timezone);
  } catch {
    invalid(file, `pending[${i}] has an invalid public URL or timezone`);
  }
}

function validate(raw, file) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid(file, "the root must be an object");
  for (const name of ["seen", "attempted"]) {
    if (raw[name] === undefined) continue;
    if (!Array.isArray(raw[name])) invalid(file, `${name} must be an array`);
    raw[name].forEach((key, i) => {
      if (typeof key !== "string" || !key) invalid(file, `${name}[${i}] must be a non-empty string`);
      if (!parseSlotKey(key)) invalid(file, `${name}[${i}] is not a supported slot key`);
    });
  }
  if (raw.pending !== undefined && !Array.isArray(raw.pending)) invalid(file, "pending must be an array");
  for (const [i, record] of (raw.pending || []).entries()) validatePending(record, file, i);
  if (raw.unknown !== undefined && !Array.isArray(raw.unknown)) invalid(file, "unknown must be an array");
  for (const [i, record] of (raw.unknown || []).entries()) {
    if (!record || typeof record !== "object" || Array.isArray(record)) invalid(file, `unknown[${i}] must be an object`);
    for (const field of Object.keys(record)) {
      if (!UNKNOWN_FIELDS.includes(field)) invalid(file, `unknown[${i}].${field} is not a supported field`);
    }
    for (const field of ["provider", "shop", "date", "timezone", "createdAt"]) {
      if (typeof record[field] !== "string" || !record[field]) invalid(file, `unknown[${i}].${field} must be a non-empty string`);
    }
    if (!Object.hasOwn(PROVIDERS, record.provider)) invalid(file, `unknown[${i}].provider is unknown`);
    if (record.shop.includes("|")) invalid(file, `unknown[${i}].shop must not contain |`);
    if (!validDate(record.date)) invalid(file, `unknown[${i}].date must be an actual YYYY-MM-DD date`);
    if (!Number.isInteger(record.seconds) || record.seconds < 0 || record.seconds > 86399) {
      invalid(file, `unknown[${i}].seconds must be an integer from 0 to 86399`);
    }
    if (!Number.isSafeInteger(record.epoch) || record.epoch < 0) invalid(file, `unknown[${i}].epoch must be a non-negative integer`);
    if (!Number.isInteger(record.party) || record.party < 1 || record.party > 20) {
      invalid(file, `unknown[${i}].party must be an integer from 1 to 20`);
    }
    if (record.mode !== null && !MODES.has(record.mode)) invalid(file, `unknown[${i}].mode must be instant, waitlist, or null`);
    if (Number.isNaN(Date.parse(record.createdAt))) invalid(file, `unknown[${i}].createdAt must be a valid timestamp`);
    try {
      localParts(Date.now(), record.timezone);
    } catch {
      invalid(file, `unknown[${i}].timezone is invalid`);
    }
  }
  if (raw.updatedAt !== undefined && typeof raw.updatedAt !== "string") invalid(file, "updatedAt must be a string");
  validateValues(raw, file);
}

// Offer observations: `<prefix>|baseline` is the silent-scan marker,
// `<prefix>|channels` the vendor channel list, and every other key a stock count.
function validateValues(raw, file) {
  if (raw.values === undefined) return;
  const { values } = raw;
  if (!values || typeof values !== "object" || Array.isArray(values)) invalid(file, "values must be an object");
  for (const [key, value] of Object.entries(values)) {
    const supported = /^[^|]+\|.+/.test(key) && (
      key.endsWith("|baseline") ? value === true
        : key.endsWith("|channels") ? Array.isArray(value) && value.every((id) => typeof id === "string" && id)
          : Number.isSafeInteger(value) && value >= 0
    );
    if (!supported) invalid(file, `values[${JSON.stringify(key)}] is not a supported observation`);
  }
}

// Seating identity ignores party size. A key names its provider's shop
// (`provider:shop|…`), or is a legacy bare `shop|…` key that cannot prove
// which provider wrote it: the same shop id on another provider is then safer
// to suppress than to book again.
function sameSeating(key, identity) {
  const parsed = parseSlotKey(key);
  return parsed !== null &&
    (parsed.shop === `${identity.provider}:${identity.shop}` || parsed.shop === identity.shop) &&
    parsed.date === identity.date &&
    parsed.seconds === identity.seconds &&
    parsed.mode === identity.mode &&
    (parsed.epoch === null || identity.epoch === undefined || parsed.epoch === identity.epoch);
}

function sameAttempt(record, slot) {
  return record.provider === slot.shop.provider &&
    record.shop === slot.shop.shop &&
    record.date === slot.date &&
    record.seconds === slot.seconds &&
    (record.mode || null) === (slot.mode || null);
}

export function earliestShopDate(shops, now = Date.now()) {
  let earliest = null;
  for (const shop of shops) {
    const today = localParts(now, shop.timezone).date;
    if (!earliest || today < earliest) earliest = today;
  }
  return earliest || localParts(now, "UTC").date;
}

export function openState(file) {
  let raw = {};
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`state: cannot read ${file}: ${err.message}`);
  }
  if (text !== undefined) {
    try {
      raw = JSON.parse(text);
    } catch (err) {
      invalid(file, `invalid JSON (${err.message})`);
    }
    validate(raw, file);
  }
  const seen = new Set(raw.seen || []);
  const attempted = new Set(raw.attempted || []);
  const unknown = raw.unknown || [];
  const pending = raw.pending || [];
  const values = { ...raw.values };
  const pruneValues = (today, prefix = "") => {
    for (const key of Object.keys(values)) {
      if (!key.startsWith(prefix)) continue;
      const date = key.split("|")[1];
      if (/^\d{4}-\d{2}-\d{2}$/.test(date || "") && date < today) delete values[key];
    }
  };
  const matches = (keys, identity) => {
    for (const key of keys) if (sameSeating(key, identity)) return true;
    return false;
  };
  return {
    seen,
    unknown,
    has(key) {
      return seen.has(key);
    },
    add(key) {
      seen.add(key);
    },
    getValue(key) {
      return values[key];
    },
    setValue(key, value) {
      values[key] = value;
    },
    deleteValue(key) {
      delete values[key];
    },
    valueKeys(prefix = "") {
      return Object.keys(values).filter((key) => key.startsWith(prefix));
    },
    pruneValues,
    /** Drop every observation outside the given `prefix|` scopes; true when any went. */
    retainValues(prefixes) {
      const scopes = prefixes.map((prefix) => `${prefix}|`);
      let changed = false;
      for (const key of Object.keys(values)) {
        if (scopes.some((scope) => key.startsWith(scope))) continue;
        delete values[key];
        changed = true;
      }
      return changed;
    },
    bookingBlocked(identity) {
      // Old seen-only state cannot distinguish announced from attempted, so it
      // blocks booking but does not claim that checkout actually ran.
      return matches(seen, identity) || matches(attempted, identity);
    },
    wasAttempted(identity) {
      return matches(attempted, identity);
    },
    attempt(key) {
      attempted.add(key);
    },
    deferNotification(slot) {
      const record = {
        keys: [...slot.keys],
        provider: slot.shop.provider,
        shop: slot.shop.shop,
        name: slot.shop.name,
        date: slot.date,
        seconds: slot.seconds,
        mode: slot.mode || null,
        epoch: slot.epoch,
        parties: [...slot.parties],
        timezone: slot.shop.timezone,
        // Derive the public booking page; never persist a provider response URL.
        url: PROVIDERS[slot.shop.provider].shopUrl(slot.shop),
        unknown: Boolean(slot.unknown),
      };
      const index = pending.findIndex((item) => item.keys.some((key) => record.keys.includes(key)));
      if (index === -1) pending.push(record);
      else pending[index] = record;
    },
    pendingSlots() {
      return pending.map((record) => ({
        key: record.keys[0],
        keys: [...record.keys],
        shop: {
          provider: record.provider,
          shop: record.shop,
          name: record.name,
          timezone: record.timezone,
          targets: [],
          booking: { enabled: false, pay: false },
        },
        bookingBlocked: true,
        date: record.date,
        seconds: record.seconds,
        mode: record.mode,
        epoch: record.epoch,
        party: record.parties[0],
        parties: [...record.parties],
        attempted: true,
        unknown: record.unknown,
        url: record.url,
      }));
    },
    clearPending(slot) {
      for (let i = pending.length - 1; i >= 0; i--) {
        if (sameAttempt(pending[i], slot) || pending[i].keys.some((key) => slot.keys.includes(key))) pending.splice(i, 1);
      }
    },
    hasUnknown(shop, date) {
      return unknown.some((record) => record.provider === shop.provider && record.shop === shop.shop && record.date === date);
    },
    startUnknown(slot) {
      if (unknown.some((record) => sameAttempt(record, slot))) return;
      unknown.push({
        provider: slot.shop.provider,
        shop: slot.shop.shop,
        date: slot.date,
        seconds: slot.seconds,
        mode: slot.mode || null,
        epoch: slot.epoch,
        party: slot.party,
        timezone: slot.shop.timezone,
        createdAt: new Date().toISOString(),
      });
    },
    resolveUnknown(slot) {
      for (let i = unknown.length - 1; i >= 0; i--) {
        if (sameAttempt(unknown[i], slot)) unknown.splice(i, 1);
      }
      for (const record of pending) {
        if (sameAttempt(record, slot)) record.unknown = false;
      }
    },
    /**
     * Drop keys dated before `today`, and unknown payments once their own
     * shop-local date is past. `today` must be the earliest current date among
     * the configured shops, so a key is kept while any shop is still on it.
     * Observations are not slot keys: each scan expires them in its own shop
     * timezone.
     */
    prune(today, now = Date.now()) {
      for (const keys of [seen, attempted]) {
        for (const key of keys) {
          const parsed = parseSlotKey(key);
          if (parsed && parsed.date < today) keys.delete(key);
        }
      }
      for (let i = pending.length - 1; i >= 0; i--) {
        const parsed = parseSlotKey(pending[i].keys[0]);
        if (parsed && parsed.date < today) pending.splice(i, 1);
      }
      for (let i = unknown.length - 1; i >= 0; i--) {
        const record = unknown[i];
        if (record.date < localParts(now, record.timezone).date) unknown.splice(i, 1);
      }
    },
    save() {
      const tmp = `${file}.tmp`;
      const data = {
        seen: [...seen].sort(),
        attempted: [...attempted].sort(),
        unknown,
        pending,
        values,
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
      fs.renameSync(tmp, file);
    },
  };
}
