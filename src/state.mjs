import fs from "node:fs";
import { writeFileAtomic } from "./auth.mjs";
import { PROVIDERS } from "./providers.mjs";
import { MAX_PARTY } from "./targets.mjs";
import { isCalendarDate, localParts, validTimezone } from "./time.mjs";

const MODES = new Set(["instant", "waitlist"]);
const UNKNOWN_FIELDS = ["provider", "shop", "date", "seconds", "mode", "epoch", "party", "timezone", "createdAt"];
const PENDING_FIELDS = ["keys", "provider", "shop", "name", "date", "seconds", "mode", "epoch", "parties", "timezone", "url", "unknown"];

/** Remove every item of `list` that `drop` matches, in place. */
function removeWhere(list, drop) {
  for (let i = list.length - 1; i >= 0; i--) if (drop(list[i])) list.splice(i, 1);
}

function invalid(file, message) {
  throw new Error(`state: ${file}: ${message}; repair or restore the file before restarting`);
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
  if (!shop || !isCalendarDate(date)) return null;
  const seconds = integerField(secondsText, 0, 86399);
  if (seconds === null) return null;

  let party = null;
  let mode = null;
  let epoch = null;
  if (fields.length >= 4) {
    if (MODES.has(fourth)) mode = fourth;
    else party = integerField(fourth, 1, MAX_PARTY);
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

// A pending alert and an unknown payment each name one seating of one shop.
function validateRecord(record, file, where, fields, strings) {
  if (!record || typeof record !== "object" || Array.isArray(record)) invalid(file, `${where} must be an object`);
  for (const field of Object.keys(record)) {
    if (!fields.includes(field)) invalid(file, `${where}.${field} is not a supported field`);
  }
  for (const field of strings) {
    if (typeof record[field] !== "string" || !record[field]) invalid(file, `${where}.${field} must be a non-empty string`);
  }
  if (!Object.hasOwn(PROVIDERS, record.provider)) invalid(file, `${where}.provider is unknown`);
  if (!isCalendarDate(record.date)) invalid(file, `${where}.date must be an actual YYYY-MM-DD date`);
  if (!Number.isInteger(record.seconds) || record.seconds < 0 || record.seconds > 86399) {
    invalid(file, `${where}.seconds must be an integer from 0 to 86399`);
  }
  if (!Number.isSafeInteger(record.epoch) || record.epoch < 0) invalid(file, `${where}.epoch must be a non-negative integer`);
  if (record.mode !== null && !MODES.has(record.mode)) invalid(file, `${where}.mode must be instant, waitlist, or null`);
  if (!validTimezone(record.timezone)) invalid(file, `${where}.timezone is invalid`);
}

function validatePending(record, file, i) {
  const where = `pending[${i}]`;
  validateRecord(record, file, where, PENDING_FIELDS, ["provider", "shop", "name", "date", "timezone", "url"]);
  if (!Array.isArray(record.keys) || !record.keys.length || record.keys.some((key) => !parseSlotKey(key))) {
    invalid(file, `${where}.keys must contain supported slot keys`);
  }
  if (!Array.isArray(record.parties) || !record.parties.length ||
      record.parties.some((party) => !Number.isInteger(party) || party < 1 || party > MAX_PARTY)) {
    invalid(file, `${where}.parties must contain integers from 1 to ${MAX_PARTY}`);
  }
  if (typeof record.unknown !== "boolean") invalid(file, `${where}.unknown must be a boolean`);
  const url = URL.canParse(record.url) && new URL(record.url);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      /\/reserve\/(?:review|complete)/i.test(url.pathname)) {
    invalid(file, `${where} has an invalid public URL`);
  }
}

function validateUnknown(record, file, i) {
  const where = `unknown[${i}]`;
  validateRecord(record, file, where, UNKNOWN_FIELDS, ["provider", "shop", "date", "timezone", "createdAt"]);
  if (record.shop.includes("|")) invalid(file, `${where}.shop must not contain |`);
  if (!Number.isInteger(record.party) || record.party < 1 || record.party > MAX_PARTY) {
    invalid(file, `${where}.party must be an integer from 1 to ${MAX_PARTY}`);
  }
  if (Number.isNaN(Date.parse(record.createdAt))) invalid(file, `${where}.createdAt must be a valid timestamp`);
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
  for (const [i, record] of (raw.unknown || []).entries()) validateUnknown(record, file, i);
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

// Seating identity ignores party size. A key names its provider's shop as
// `provider:shop|…`; a key without the provider matches nothing.
function keyMatches(key, identity) {
  const parsed = parseSlotKey(key);
  return parsed !== null &&
    parsed.shop === `${identity.provider}:${identity.shop}` &&
    parsed.date === identity.date &&
    parsed.seconds === identity.seconds &&
    parsed.mode === identity.mode &&
    (parsed.epoch === null || identity.epoch === undefined || parsed.epoch === identity.epoch);
}

// A pending alert or unknown payment is the attempt at a seating whatever its
// epoch: the epoch is not part of an attempt's identity.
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
  return earliest;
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
    for (const key of keys) if (keyMatches(key, identity)) return true;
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
      removeWhere(pending, (record) => sameAttempt(record, slot) || record.keys.some((key) => slot.keys.includes(key)));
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
      removeWhere(unknown, (record) => sameAttempt(record, slot));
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
      removeWhere(pending, (record) => parseSlotKey(record.keys[0]).date < today);
      removeWhere(unknown, (record) => record.date < localParts(now, record.timezone).date);
    },
    save() {
      const data = {
        seen: [...seen].sort(),
        attempted: [...attempted].sort(),
        unknown,
        pending,
        values,
        updatedAt: new Date().toISOString(),
      };
      writeFileAtomic(file, JSON.stringify(data, null, 2) + "\n");
    },
  };
}
