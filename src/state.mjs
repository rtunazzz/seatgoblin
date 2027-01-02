import fs from "node:fs";
import { alertFile, alertsDir, writeAlert } from "./alerts.mjs";
import { writeFileAtomic } from "./auth.mjs";
import { sameSeating } from "./gate.mjs";
import { PROVIDERS } from "./providers.mjs";
import { MAX_PARTY } from "./targets.mjs";
import { fmtClock, isCalendarDate, localParts, validTimezone } from "./time.mjs";

// A slot's seconds count from the start of its date. Hot Pepper writes a late
// arrival on the business day's clock, so a date runs to 29:59.
const LAST_SECOND = 29 * 3600 + 59 * 60;

const MODES = new Set(["instant", "waitlist"]);
// An `unknown` entry of a state file from before claims.mjs.
const UNKNOWN_FIELDS = ["provider", "shop", "date", "seconds", "mode", "epoch", "party", "timezone", "createdAt"];
// A pending alert in the `pending` array of an older state.
const PENDING_FIELDS = ["keys", "provider", "shop", "name", "date", "seconds", "mode", "epoch", "parties", "timezone", "url", "unknown"];
const OBSERVATION_FIELDS = ["key", "status", "absentSince", "reopenPending"];
const OBSERVATION_STATUSES = new Set(["available", "missing", "gone"]);
// A slot is gone after a second authoritative absence at least this long after the first.
export const GONE_AFTER_MS = 60_000;

function invalid(file, message) {
  throw new Error(`state: ${file}: ${message}; repair or restore the file before restarting`);
}

function integerField(value, min, max) {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  return parsed >= min && parsed <= max ? parsed : null;
}

// `provider:shop|date|seconds|party[|mode][|epoch]`, the only key grammar.
export function parseSlotKey(key) {
  if (typeof key !== "string") return null;
  const fields = key.split("|");
  if (fields.length < 4 || fields.length > 6) return null;
  const [shop, date, secondsText, partyText, ...rest] = fields;
  const colon = shop.indexOf(":");
  if (colon < 1 || colon === shop.length - 1 || !Object.hasOwn(PROVIDERS, shop.slice(0, colon))) return null;
  if (!isCalendarDate(date)) return null;
  const seconds = integerField(secondsText, 0, LAST_SECOND);
  const party = integerField(partyText, 1, MAX_PARTY);
  if (seconds === null || party === null) return null;
  const mode = MODES.has(rest[0]) ? rest.shift() : null;
  if (rest.length > 1) return null;
  const epoch = rest.length ? integerField(rest[0], 0, Number.MAX_SAFE_INTEGER) : null;
  if (rest.length && epoch === null) return null;
  return { shop, date, seconds, party, mode, epoch };
}

// A pending alert and an old unknown payment each name one seating of one shop.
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
  if (!Number.isInteger(record.seconds) || record.seconds < 0 || record.seconds > LAST_SECOND) {
    invalid(file, `${where}.seconds must be an integer from 0 to ${LAST_SECOND}`);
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
  if (
    !Array.isArray(record.parties) ||
    !record.parties.length ||
    record.parties.some((party) => !Number.isInteger(party) || party < 1 || party > MAX_PARTY)
  ) {
    invalid(file, `${where}.parties must contain integers from 1 to ${MAX_PARTY}`);
  }
  if (typeof record.unknown !== "boolean") invalid(file, `${where}.unknown must be a boolean`);
  const url = URL.canParse(record.url) && new URL(record.url);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /\/reserve\/(?:review|complete)/i.test(url.pathname)
  ) {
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

/** `provider:shop|date|party`: what one availability answer speaks for. */
function scopeOf(key) {
  const [shop, date, , party] = key.split("|");
  return `${shop}|${date}|${party}`;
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
  // The checkout ledger and pending alerts of an older state; openState converts them.
  for (const name of ["attempted", "unknown", "pending"]) {
    if (raw[name] !== undefined && !Array.isArray(raw[name])) invalid(file, `${name} must be an array`);
  }
  (raw.attempted ?? []).forEach((key, i) => {
    if (!parseSlotKey(key)) invalid(file, `attempted[${i}] is not a supported slot key`);
  });
  for (const [i, record] of (raw.unknown ?? []).entries()) validateUnknown(record, file, i);
  for (const [i, record] of (raw.pending ?? []).entries()) validatePending(record, file, i);
  if (!Array.isArray(raw.seen)) invalid(file, "seen must be an array");
  raw.seen.forEach((key, i) => {
    if (typeof key !== "string" || !key) invalid(file, `seen[${i}] must be a non-empty string`);
    if (!parseSlotKey(key)) invalid(file, `seen[${i}] is not a supported slot key`);
  });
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
  if (typeof raw.updatedAt !== "string") invalid(file, "updatedAt must be a string");
  validateValues(raw, file);
}

// Offer observations: `<prefix>|baseline` is the silent-scan marker,
// `<prefix>|channels` the vendor channel list, and every other key a stock count.
function validateValues(raw, file) {
  const { values } = raw;
  if (!values || typeof values !== "object" || Array.isArray(values)) invalid(file, "values must be an object");
  for (const [key, value] of Object.entries(values)) {
    const supported =
      /^[^|]+\|.+/.test(key) &&
      (key.endsWith("|baseline")
        ? value === true
        : key.endsWith("|channels")
          ? Array.isArray(value) && value.every((id) => typeof id === "string" && id)
          : Number.isSafeInteger(value) && value >= 0);
    if (!supported) invalid(file, `values[${JSON.stringify(key)}] is not a supported observation`);
  }
}

// Seating identity ignores party size; a key or identity without an epoch
// matches either instant of its clock time.
function keyMatches(key, identity) {
  const { shop, ...parsed } = parseSlotKey(key);
  const colon = shop.indexOf(":");
  return sameSeating({ ...parsed, provider: shop.slice(0, colon), shop: shop.slice(colon + 1) }, identity, "known");
}

// An older state kept attempted seatings, unknown payments and pending alerts
// inline. An attempted seating joins `seen`, so it never books again. The
// earliest unknown payment whose date has not passed becomes the checkout
// claim; the claim holds one, so the rest are only logged for a human to check.
// Each pending alert becomes its file; whether it is unknown comes from the claim.
function migrateLedger(raw, dir, claim, log) {
  for (const key of raw.attempted ?? []) raw.seen.push(key);
  const unknown = (raw.unknown ?? [])
    .filter((record) => record.date >= localParts(Date.now(), record.timezone).date)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const [i, record] of unknown.entries()) {
    const where = { provider: record.provider, shop: record.shop, date: record.date, time: fmtClock(record.seconds) };
    const taken =
      i === 0 &&
      claim.take({
        ...where,
        epoch: record.epoch,
        timezone: record.timezone,
        pay: true,
        pid: null,
        startedAt: record.createdAt,
        status: "unknown",
      });
    if (taken) log.warn("state-migrated", { claim: claim.file, ...where });
    else log.warn("state-migration-unclaimed", { ...where, note: "payment outcome unknown; check this booking too" });
  }
  // Party sizes of one seating were separate entries; they share one file now.
  const alerts = new Map();
  for (const { unknown: _, ...record } of raw.pending ?? []) {
    const id = alertFile(dir, record);
    const prior = alerts.get(id);
    alerts.set(
      id,
      !prior
        ? record
        : {
            ...record,
            keys: [...new Set([...prior.keys, ...record.keys])],
            parties: [...new Set([...prior.parties, ...record.parties])].sort((a, b) => a - b),
          },
    );
  }
  for (const record of alerts.values()) writeAlert(dir, record);
}

/** Parse and validate a state snapshot without opening a claim or changing any files. */
export function parseState(text, file) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    invalid(file, `invalid JSON (${err.message})`);
  }
  validate(raw, file);
  return raw;
}

/**
 * `claim` is the config's checkout claim, which converts an older state (see
 * `migrateLedger`, which reports to `log`).
 */
export function openState(file, claim, log) {
  let raw = {};
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`state: cannot read ${file}: ${err.message}`);
  }
  if (text !== undefined) raw = parseState(text, file);
  const old = raw.attempted !== undefined || raw.unknown !== undefined || raw.pending !== undefined;
  if (old) migrateLedger(raw, alertsDir(file), claim, log);
  const seen = new Set(raw.seen);
  // The date this process last pruned before, so a merge does not bring old keys back.
  let prunedBefore = "";
  // Another watcher on this config saves its own `seen`; union it so neither
  // save loses the other's announcements or attempts. Observations are
  // last-writer-wins. A state that does not parse throws here as at startup,
  // so a running watcher never overwrites or skips what it cannot read.
  const readDisk = () => {
    let disk;
    try {
      disk = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw new Error(`state: cannot read ${file}: ${err.message}`);
    }
    return parseState(disk, file);
  };
  const holds = (onDisk, ours) => {
    const have = new Set(onDisk);
    return ours.every((item) => have.has(item));
  };
  // Keys `forget` dropped, which the next save must not merge back from disk.
  const forgotten = new Set();
  const mergeSeen = (disk = readDisk()) => {
    for (const key of disk?.seen ?? []) if (parseSlotKey(key).date >= prunedBefore && !forgotten.has(key)) seen.add(key);
  };
  const values = { ...raw.values };
  // Slot observations by the scope one availability answer speaks for, so each
  // job touches only its own seatings, each parsed once.
  const scopes = new Map();
  const observe = (record) => {
    const scope = scopeOf(record.key);
    if (!scopes.has(scope)) scopes.set(scope, new Map());
    scopes.get(scope).set(record.key, { record, parsed: parseSlotKey(record.key) });
    return record;
  };
  for (const record of raw.observations ?? []) observe({ ...record });
  const pruneObservations = (today) => {
    for (const scope of scopes.keys()) if (scope.split("|")[1] < today) scopes.delete(scope);
  };
  const pruneValues = (today, prefix = "") => {
    for (const key of Object.keys(values)) {
      if (!key.startsWith(prefix)) continue;
      const date = key.split("|")[1];
      if (/^\d{4}-\d{2}-\d{2}$/.test(date || "") && date < today) delete values[key];
    }
  };
  const snapshot = () => ({
    seen: [...seen].sort(),
    observations: [...scopes.values()]
      .flatMap((entries) => [...entries.values()].map((entry) => entry.record))
      .sort((a, b) => a.key.localeCompare(b.key)),
    values,
  });
  // What the file holds, so an unchanged state is not rewritten every cycle.
  // An old state is rewritten at once, so a claim a human later clears is not migrated again.
  let saved = text === undefined || old ? null : JSON.stringify(snapshot());
  const matches = (keys, identity) => {
    for (const key of keys) if (keyMatches(key, identity)) return true;
    return false;
  };
  const api = {
    seen,
    has(key) {
      return seen.has(key);
    },
    add(key) {
      forgotten.delete(key);
      seen.add(key);
    },
    /** Drop keys this process added that the next save must remove from the file too. */
    forget(keys) {
      for (const key of keys) {
        seen.delete(key);
        forgotten.add(key);
      }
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
      const record =
        scopes.get(scopeOf(key))?.get(key)?.record ?? observe({ key, status: "available", absentSince: null, reopenPending: false });
      // A slot never delivered is simply new when it returns.
      if (record.status === "gone" && seen.has(key)) record.reopenPending = true;
      record.status = "available";
      record.absentSince = null;
      return record.reopenPending ? "reopen" : seen.has(key) ? null : "new";
    },
    /**
     * An authoritative empty answer for one provider, shop, date and party:
     * every observed slot in that scope that is not `present` and that
     * `covered(parsedKey)` says the answer spoke for is absent at `now`.
     */
    observeAbsences({ provider, shop, date, party }, present, covered, now) {
      for (const { record, parsed } of scopes.get(`${provider}:${shop}|${date}|${party}`)?.values() ?? []) {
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
      const entry = scopes.get(scopeOf(key))?.get(key);
      if (entry) entry.record.reopenPending = false;
    },
    /** Drop observations dated before `today`; nothing else, so a checkpoint never prunes a pending alert. */
    pruneObservations,
    /** An announced seating never books again; a claim covers the attempt itself. */
    announced(identity) {
      return matches(seen, identity);
    },
    /** Drop keys and observations dated before `today`. */
    prune(today) {
      prunedBefore = today;
      for (const key of seen) if (parseSlotKey(key).date < today) seen.delete(key);
      pruneObservations(today);
    },
    /** Add every key another process saved to `seen`; `save` does this first. */
    mergeSeen,
    /** Write the state when it differs from what is on disk; a clean state is not rewritten. */
    save() {
      const disk = readDisk();
      mergeSeen(disk);
      const data = snapshot();
      const body = JSON.stringify(data);
      // Observations and values are last-writer-wins, but a key another
      // process's write dropped must go back even if ours did not change.
      if (body !== saved || !disk || !holds(disk.seen, data.seen)) {
        writeFileAtomic(file, JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2) + "\n");
        saved = body;
      }
      forgotten.clear();
    },
  };
  if (old) api.save();
  return api;
}
