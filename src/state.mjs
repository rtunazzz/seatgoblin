import fs from "node:fs";
import { writeFileAtomic } from "./auth.mjs";
import { PROVIDERS } from "./providers.mjs";
import { MAX_PARTY } from "./targets.mjs";
import { isCalendarDate, localParts, validTimezone } from "./time.mjs";

const MODES = new Set(["instant", "waitlist"]);
const STATE_VERSION = 1;
const UNKNOWN_FIELDS = ["provider", "shop", "date", "seconds", "mode", "epoch", "party", "timezone", "createdAt"];
const PENDING_FIELDS = ["keys", "provider", "shop", "name", "date", "seconds", "mode", "epoch", "parties", "timezone", "url", "unknown"];
const OBSERVATION_FIELDS = ["key", "status", "absentSince", "reopenPending"];
const OBSERVATION_STATUSES = new Set(["available", "missing", "gone"]);
// A slot is gone after a second authoritative absence at least this long after the first.
const GONE_AFTER_MS = 60_000;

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

// Current keys are `provider:shop|date|seconds|party[|mode][|epoch]`.
// Legacy keys may omit the provider, party, mode, and epoch. Fields a legacy
// key does carry remain part of the seating identity.
function parseSlotKey(key) {
  if (typeof key !== "string") return null;
  const fields = key.split("|");
  if (fields.length < 3 || fields.length > 6) return null;
  const [shop, date, secondsText, fourth, fifth, sixth] = fields;
  if (!shop || !isCalendarDate(date)) return null;
  const colon = shop.indexOf(":");
  if (colon === 0 || colon === shop.length - 1 ||
      (colon > 0 && !Object.hasOwn(PROVIDERS, shop.slice(0, colon)))) return null;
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

/** `shop|date|party`: what one answer speaks for; `*` is a party-less baseline. */
function scopeOfParsed(parsed) {
  return `${parsed.shop}|${parsed.date}|${parsed.party ?? "*"}`;
}

const bareShop = (parsed) => !parsed.shop.includes(":");
const bareShopId = (parsed) => parsed.shop.slice(parsed.shop.indexOf(":") + 1);

// A baseline may predate provider, party, and epoch qualification. A bare key
// is provider-agnostic only within the exact same bare shop id.
function sameObservation(key, currentKey) {
  const parsed = parseSlotKey(key);
  const current = parseSlotKey(currentKey);
  return parsed !== null && current !== null &&
    (parsed.shop === current.shop || (bareShop(parsed) && parsed.shop === bareShopId(current))) &&
    parsed.date === current.date &&
    parsed.seconds === current.seconds &&
    parsed.mode === current.mode &&
    (parsed.epoch === null || parsed.epoch === current.epoch) &&
    (parsed.party === null || parsed.party === current.party);
}

function sameIdentity(a, b) {
  return sameObservation(a, b) || sameObservation(b, a);
}

function validateObservation(record, file, i) {
  const where = `observations[${i}]`;
  if (!record || typeof record !== "object" || Array.isArray(record)) invalid(file, `${where} must be an object`);
  for (const field of Object.keys(record)) {
    if (!OBSERVATION_FIELDS.includes(field)) invalid(file, `${where}.${field} is not a supported field`);
  }
  if (!parseSlotKey(record.key)) invalid(file, `${where}.key is not a supported slot key`);
  if (!OBSERVATION_STATUSES.has(record.status)) invalid(file, `${where}.status is unknown`);
  const absent = record.status !== "available";
  if (absent ? !Number.isSafeInteger(record.absentSince) || record.absentSince < 0 : record.absentSince !== null) {
    invalid(file, `${where}.absentSince does not match its status`);
  }
  if (typeof record.reopenPending !== "boolean") invalid(file, `${where}.reopenPending must be a boolean`);
}

function validate(raw, file) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid(file, "the root must be an object");
  if (raw.version !== undefined && raw.version !== STATE_VERSION) invalid(file, `version must be ${STATE_VERSION}`);
  for (const name of ["seen", "attempted", "pending", "unknown"]) {
    if (raw[name] !== undefined && !Array.isArray(raw[name])) invalid(file, `${name} must be an array`);
  }
  for (const name of ["seen", "attempted"]) {
    for (const [i, key] of (raw[name] ?? []).entries()) {
      if (typeof key !== "string" || !key) invalid(file, `${name}[${i}] must be a non-empty string`);
      if (!parseSlotKey(key)) invalid(file, `${name}[${i}] is not a supported slot key`);
    }
  }
  for (const [i, record] of (raw.pending ?? []).entries()) validatePending(record, file, i);
  for (const [i, record] of (raw.unknown ?? []).entries()) validateUnknown(record, file, i);
  // A state written before slot observations existed simply has none yet.
  if (raw.observations !== undefined) {
    if (!Array.isArray(raw.observations)) invalid(file, "observations must be an array");
    const keys = new Set();
    for (const [i, record] of raw.observations.entries()) {
      validateObservation(record, file, i);
      if (keys.has(record.key)) invalid(file, `observations[${i}] duplicates an observation`);
      keys.add(record.key);
    }
  }
  if (raw.updatedAt !== undefined && typeof raw.updatedAt !== "string") invalid(file, "updatedAt must be a string");
  if (raw.values !== undefined) validateValues(raw, file);
}

// Offer observations: `<prefix>|baseline` is the silent-scan marker,
// `<prefix>|channels` the vendor channel list, and every other key a stock count.
function validateValues(raw, file) {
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

// Seating identity ignores party size.
function keyMatches(key, identity) {
  const parsed = parseSlotKey(key);
  return (parsed.shop === `${identity.provider}:${identity.shop}` ||
      (bareShop(parsed) && parsed.shop === identity.shop)) &&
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
  const seen = new Set(raw.seen);
  const attempted = new Set(raw.attempted);
  const unknown = raw.unknown ?? [];
  const pending = raw.pending ?? [];
  const values = { ...raw.values };
  // Slot observations by the scope one availability answer speaks for, so each
  // job touches only its own seatings. Party-less baselines use a wildcard
  // scope until a current positive adopts their more specific identity.
  const scopes = new Map();
  const byKey = new Map();
  const observe = (record) => {
    const parsed = parseSlotKey(record.key);
    const scope = scopeOfParsed(parsed);
    if (!scopes.has(scope)) scopes.set(scope, new Map());
    const entry = { record, parsed };
    scopes.get(scope).set(record.key, entry);
    byKey.set(record.key, entry);
    return entry;
  };
  const forget = (entry) => {
    byKey.delete(entry.record.key);
    const scope = scopes.get(scopeOfParsed(entry.parsed));
    scope.delete(entry.record.key);
    if (!scope.size) scopes.delete(scopeOfParsed(entry.parsed));
  };
  const candidates = (key) => {
    const parsed = parseSlotKey(key);
    const shops = [parsed.shop];
    if (!bareShop(parsed)) shops.push(bareShopId(parsed));
    const parties = [parsed.party ?? "*"];
    if (parsed.party !== null) parties.push("*");
    const found = new Set();
    for (const shop of shops) for (const party of parties) {
      for (const entry of scopes.get(`${shop}|${parsed.date}|${party}`)?.values() ?? []) found.add(entry);
    }
    return found;
  };
  const adopt = (entry, key) => {
    forget(entry);
    entry.record.key = key;
    return observe(entry.record);
  };
  for (const record of raw.observations ?? []) observe({ ...record });
  // Every seen key is an acknowledged opening, including current epoch-less
  // keys. Seed no timestamp the old ledger did not know, and keep one bounded
  // observation when several legacy grammars name the same seating.
  for (const key of seen) {
    let matches = [...candidates(key)].filter((entry) => sameIdentity(entry.record.key, key));
    if (bareShop(parseSlotKey(key))) {
      matches = [...byKey.values()].filter((entry) => sameIdentity(entry.record.key, key));
    }
    const existing = byKey.get(key) ?? matches[0];
    if (!existing) observe({ key, status: "available", absentSince: null, reopenPending: false });
    else if (existing.record.key !== key && sameObservation(existing.record.key, key) &&
        (bareShop(existing.parsed) || existing.parsed.party === null || existing.parsed.epoch === null)) {
      adopt(existing, key);
    }
  }
  const announced = (key) => seen.has(key) || [...seen].some((seenKey) => sameObservation(seenKey, key));
  const pruneObservations = (today) => {
    for (const entry of [...byKey.values()]) if (entry.parsed.date < today) forget(entry);
  };
  const pruneValues = (today, prefix = "") => {
    for (const key of Object.keys(values)) {
      if (!key.startsWith(prefix)) continue;
      const date = key.split("|")[1];
      if (/^\d{4}-\d{2}-\d{2}$/.test(date || "") && date < today) delete values[key];
    }
  };
  const snapshot = () => ({
    version: STATE_VERSION,
    seen: [...seen].sort(),
    attempted: [...attempted].sort(),
    observations: [...byKey.values()].map((entry) => entry.record)
      .sort((a, b) => a.key.localeCompare(b.key)),
    unknown,
    pending,
    values,
  });
  // What the file holds before migration, so an unchanged current state is not
  // rewritten but a legacy snapshot is upgraded on its first save.
  let saved = text === undefined ? null : JSON.stringify({
    ...(raw.version !== undefined && { version: raw.version }),
    seen: [...(raw.seen ?? [])].sort(),
    attempted: [...(raw.attempted ?? [])].sort(),
    observations: [...(raw.observations ?? [])].sort((a, b) => a.key.localeCompare(b.key)),
    unknown,
    pending,
    values,
  });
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
    /**
     * Record a positive for one slot key and say whether it deserves an alert:
     * "new" when it was never announced, "reopen" when an announced slot came
     * back after being gone and that has not been presented yet, otherwise null.
     */
    observePositive(key) {
      let entry = byKey.get(key);
      if (!entry) {
        entry = [...candidates(key)].find((candidate) => sameObservation(candidate.record.key, key));
        if (entry) entry = adopt(entry, key);
      }
      if (!entry) entry = observe({ key, status: "available", absentSince: null, reopenPending: false });
      const { record } = entry;
      const wasAnnounced = announced(key);
      // A slot never delivered is simply new when it returns.
      if (record.status === "gone" && wasAnnounced) record.reopenPending = true;
      record.status = "available";
      record.absentSince = null;
      return record.reopenPending ? "reopen" : wasAnnounced ? null : "new";
    },
    /**
     * An authoritative empty answer for one provider, shop, date and party:
     * every observed slot in that scope that is not `present` and that
     * `covered(parsedKey)` says the answer spoke for is absent at `now`.
     */
    observeAbsences({ provider, shop, date, party }, present, covered, now) {
      const entries = new Set();
      for (const scopeShop of [`${provider}:${shop}`, shop]) {
        for (const scopeParty of [party, "*"]) {
          for (const entry of scopes.get(`${scopeShop}|${date}|${scopeParty}`)?.values() ?? []) entries.add(entry);
        }
      }
      for (const { record, parsed } of entries) {
        if (parsed.shop !== `${provider}:${shop}` && !(bareShop(parsed) && parsed.shop === shop)) continue;
        if (parsed.party !== party && parsed.party !== null) continue;
        if (present.has(record.key) || !covered(parsed)) continue;
        if (record.status === "available") {
          record.status = "missing";
          record.absentSince = now;
        } else if (record.status === "missing" && now - record.absentSince >= GONE_AFTER_MS) {
          record.status = "gone";
        }
      }
    },
    /** A delivered alert presented this key's reopening; ordinary delivery is `add`. */
    acknowledgeReopening(key) {
      const entry = byKey.get(key);
      if (entry) entry.record.reopenPending = false;
    },
    /** Drop observations dated before `today`; nothing else, so a checkpoint never prunes a pending alert. */
    pruneObservations,
    bookingBlocked(identity) {
      // An announced seating blocks checkout too, without counting as attempted.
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
        reopenedKeys: [],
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
     * Drop keys and slot observations dated before `today`, and unknown payments once their own
     * shop-local date is past. `today` must be the earliest current date among
     * the configured shops, so a key is kept while any shop is still on it.
     * Offer values are not slot keys: each scan expires them in its own shop
     * timezone.
     */
    prune(today, now = Date.now()) {
      for (const keys of [seen, attempted]) {
        for (const key of keys) if (parseSlotKey(key).date < today) keys.delete(key);
      }
      pruneObservations(today);
      removeWhere(pending, (record) => parseSlotKey(record.keys[0]).date < today);
      removeWhere(unknown, (record) => record.date < localParts(now, record.timezone).date);
    },
    /** Write the state when it differs from what is on disk; a clean state is not rewritten. */
    save() {
      const data = snapshot();
      const body = JSON.stringify(data);
      if (body === saved) return;
      writeFileAtomic(file, JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2) + "\n");
      saved = body;
    },
  };
}
