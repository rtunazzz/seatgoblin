import fs from "node:fs";
import { writeFileAtomic } from "./auth.mjs";
import { PROVIDERS } from "./providers.mjs";
import { MAX_PARTY } from "./targets.mjs";
import { fmtClock, isCalendarDate, localParts, validTimezone } from "./time.mjs";

// A slot's seconds count from the start of its date. Hot Pepper writes a late
// arrival on the business day's clock, so a date runs to 29:59.
const LAST_SECOND = 29 * 3600 + 59 * 60;

const MODES = new Set(["instant", "waitlist"]);
// An `unknown` entry of a state file from before claims.mjs.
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

// `provider:shop|date|seconds|party[|mode][|epoch]`, the only key grammar.
function parseSlotKey(key) {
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
  // The checkout ledger of a state from before claims.mjs; openState converts it.
  for (const name of ["attempted", "unknown"]) {
    if (raw[name] !== undefined && !Array.isArray(raw[name])) invalid(file, `${name} must be an array`);
  }
  (raw.attempted ?? []).forEach((key, i) => {
    if (!parseSlotKey(key)) invalid(file, `attempted[${i}] is not a supported slot key`);
  });
  for (const [i, record] of (raw.unknown ?? []).entries()) validateUnknown(record, file, i);
  if (!Array.isArray(raw.seen)) invalid(file, "seen must be an array");
  if (!Array.isArray(raw.pending)) invalid(file, "pending must be an array");
  raw.seen.forEach((key, i) => {
    if (typeof key !== "string" || !key) invalid(file, `seen[${i}] must be a non-empty string`);
    if (!parseSlotKey(key)) invalid(file, `seen[${i}] is not a supported slot key`);
  });
  for (const [i, record] of raw.pending.entries()) validatePending(record, file, i);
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
  return parsed.shop === `${identity.provider}:${identity.shop}` &&
    parsed.date === identity.date &&
    parsed.seconds === identity.seconds &&
    parsed.mode === identity.mode &&
    (parsed.epoch === null || identity.epoch === undefined || parsed.epoch === identity.epoch);
}

// A pending alert is the attempt at a seating whatever its epoch: the epoch is
// not part of an attempt's identity.
function sameAttempt(record, slot) {
  return record.provider === slot.shop.provider &&
    record.shop === slot.shop.shop &&
    record.date === slot.date &&
    record.seconds === slot.seconds &&
    (record.mode || null) === (slot.mode || null);
}

function attemptIdentity(record) {
  return JSON.stringify([record.provider, record.shop, record.date, record.seconds, record.mode || null]);
}

// A state from before checkout claims kept attempted seatings and unknown
// payments inline. An attempted seating joins `seen`, so it never books again.
// Unknown payments move one at a time into the single claim; the rest stay in
// the state until the operator has reconciled the claim before them.
function unknownClaim(record) {
  return {
    provider: record.provider,
    shop: record.shop,
    date: record.date,
    time: fmtClock(record.seconds),
    epoch: record.epoch,
    timezone: record.timezone,
    pay: true,
    pid: null,
    startedAt: record.createdAt,
    status: "unknown",
  };
}

function logMigration(unknown, claim, log) {
  const [record, ...deferred] = unknown;
  log.warn("state-migrated", {
    claim: claim.file, provider: record.provider, shop: record.shop, date: record.date, time: fmtClock(record.seconds),
  });
  for (const record of deferred) {
    log.warn("state-migration-deferred", {
      provider: record.provider, shop: record.shop, date: record.date, time: fmtClock(record.seconds),
      note: "kept in state; reconcile the active claim first",
    });
  }
}

function migrateLedger(raw, claim, log) {
  for (const key of raw.attempted ?? []) raw.seen.push(key);
  const unknown = (raw.unknown ?? [])
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  raw.unknown = unknown;
  if (!unknown.length) {
    delete raw.unknown;
    return true;
  }
  // A claim from an earlier start still owns the queue. In particular, do not
  // rewrite its seating or log a fresh migration on every restart.
  if (claim.read()) return false;
  const pending = [...unknown];
  const taken = claim.take(unknownClaim(pending[0]));
  if (!taken) return false; // Another starter won the claim between read and take.
  unknown.shift();
  if (!unknown.length) delete raw.unknown;
  logMigration(pending, claim, log);
  return true;
}

export function earliestShopDate(shops, now = Date.now()) {
  let earliest = null;
  for (const shop of shops) {
    let today = localParts(now, shop.timezone).date;
    const expand = PROVIDERS[shop.provider]?.targets;
    if (expand) {
      const targets = expand(shop, now);
      // Hot Pepper may still be watching yesterday's late arrivals. A future-only
      // selector never moves the cutoff forward: old records still expire today.
      if (targets[0]?.date < today) today = targets[0].date;
    }
    if (!earliest || today < earliest) earliest = today;
  }
  return earliest;
}

/** `claim` and `log` convert a state from before checkout claims (see `migrateLedger`); `log` also reports a skipped merge. */
export function openState(file, claim, log) {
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
  const old = raw.attempted !== undefined || raw.unknown !== undefined;
  const migrated = old && migrateLedger(raw, claim, log);
  const seen = new Set(raw.seen);
  // A pending alert of a checkout another live process is running belongs to
  // that process: this one neither loads nor delivers it, and keeps the
  // owner's copy when it saves.
  const sameClaim = (record, held) => held.provider === record.provider &&
    held.shop === record.shop && held.date === record.date && held.time === fmtClock(record.seconds);
  const theirs = (record) => {
    const held = claim?.read();
    return Boolean(held && held.pid !== process.pid && sameClaim(record, held) &&
      (claim.running(held) || claim.ownerRunning(held)));
  };
  const pending = (raw.pending ?? []).filter((record) => !theirs(record));
  // The date this process last pruned before, so a merge does not bring old keys back.
  let prunedBefore = "";
  // Another watcher on this config saves its own `seen`; union it so neither
  // save loses the other's announcements or attempts. Pending alerts stay with
  // the process whose attempt they are; a stale writer carries, but does not own,
  // every undelivered alert so an orphaned one survives until it is adopted.
  // Observations are last-writer-wins.
  // What another process saved, or null when it does not exist. A runtime
  // parse, validation, or read failure is fatal: overwriting that file could
  // discard an unknown payment or an alert that is still awaiting delivery.
  const readDisk = () => {
    let diskText;
    try {
      diskText = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw new Error(`state: cannot read ${file}: ${err.message}`);
    }
    let disk;
    try {
      disk = JSON.parse(diskText);
    } catch (err) {
      invalid(file, `invalid JSON (${err.message})`);
    }
    validate(disk, file);
    return disk;
  };
  const holds = (onDisk, ours) => {
    const have = new Set(onDisk.map((item) => JSON.stringify(item)));
    return ours.every((item) => have.has(JSON.stringify(item)));
  };
  const mergeSeen = (disk = readDisk()) => {
    for (const key of disk?.seen ?? []) if (parseSlotKey(key).date >= prunedBefore) seen.add(key);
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
  const snapshot = (kept = [], unknown) => ({
    seen: [...seen].sort(),
    observations: [...scopes.values()].flatMap((entries) => [...entries.values()].map((entry) => entry.record))
      .sort((a, b) => a.key.localeCompare(b.key)),
    pending: [...pending, ...kept],
    values,
    ...(unknown?.length ? { unknown } : {}),
  });
  // What the file holds, so an unchanged state is not rewritten every cycle.
  // Only the migrator writes its shifted queue; a racing opener must not put
  // the queue it read before that migration back onto disk.
  let saved = text === undefined || old ? null : JSON.stringify(snapshot([], raw.unknown));
  const matches = (keys, identity) => {
    for (const key of keys) if (keyMatches(key, identity)) return true;
    return false;
  };
  // Alerts this process successfully delivered must not return through a merge.
  const clearedAttempts = new Set();
  const write = (migration = false) => {
    const disk = readDisk();
    mergeSeen(disk);
    const data = snapshot((disk?.pending ?? []).filter((record) => {
      // A prune expires the disk copy too; carrying it would resurrect the
      // alert on the next restart. Valid records at or after the cutoff merge
      // exactly as announced keys do.
      if (record.date < prunedBefore) return false;
      if (theirs(record)) return true;
      // A writer that started before another process's alert has no local copy
      // to deliver. Carry that alert without owning it, until a run delivers it
      // or resolves its outcome; this includes an orphaned hold-only alert.
      if (clearedAttempts.has(attemptIdentity(record))) return false;
      return !pending.some((local) => attemptIdentity(local) === attemptIdentity(record));
    }), migration ? raw.unknown : disk?.unknown);
    const body = JSON.stringify(data);
    // Observations and values are last-writer-wins, but a key or pending alert
    // another process's write dropped must go back even if ours did not change.
    // Extra disk alerts must go too: this process delivered or pruned them.
    if (body === saved && disk && holds(disk.seen, data.seen) && holds(disk.pending, data.pending) &&
        holds(data.pending, disk.pending) && JSON.stringify(disk.unknown ?? []) === JSON.stringify(data.unknown ?? [])) return;
    writeFileAtomic(file, JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2) + "\n");
    saved = body;
  };
  const api = {
    seen,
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
      const record = scopes.get(scopeOf(key))?.get(key)?.record ??
        observe({ key, status: "available", absentSince: null, reopenPending: false });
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
    /** Adopt only the stopped checkout's durable alert, never a sibling's. */
    adoptPending(held) {
      const disk = readDisk();
      let adopted = false;
      for (const record of disk?.pending ?? []) {
        if (record.date >= prunedBefore && !clearedAttempts.has(attemptIdentity(record)) &&
            sameClaim(record, held) && !pending.some((local) => attemptIdentity(local) === attemptIdentity(record))) {
          pending.push(record);
          adopted = true;
        }
      }
      return adopted;
    },
    clearPending(slot) {
      removeWhere(pending, (record) => {
        const remove = sameAttempt(record, slot) || record.keys.some((key) => slot.keys.includes(key));
        if (remove) clearedAttempts.add(attemptIdentity(record));
        return remove;
      });
    },
    /** A resolved attempt stops warning on its pending alert. */
    resolveUnknown(slot) {
      for (const record of pending) {
        if (sameAttempt(record, slot)) record.unknown = false;
      }
    },
    /** Drop keys and observations dated before `today`. */
    prune(today) {
      prunedBefore = today;
      for (const key of seen) if (parseSlotKey(key).date < today) seen.delete(key);
      pruneObservations(today);
      removeWhere(pending, (record) => parseSlotKey(record.keys[0]).date < today);
    },
    /**
     * After taking a fresh claim, give any queued legacy unknown precedence.
     * "ready" allows checkout; "migrated" and "blocked" both refuse it.
     */
    afterTake() {
      // This ledger is opened only for the queue check, after claim.take. Do
      // not reload or replace the watcher's alert/delivery state here.
      const ledger = readDisk();
      if (!ledger) throw new Error(`state: cannot read ${file} after taking the checkout claim`);
      const unknown = (ledger.unknown ?? [])
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      if (!unknown.length) return "ready";
      const pending = [...unknown];
      if (!claim.convert(unknownClaim(pending[0]))) return "blocked";
      unknown.shift();
      if (unknown.length) ledger.unknown = unknown;
      else delete ledger.unknown;
      logMigration(pending, claim, log);
      writeFileAtomic(file, JSON.stringify({ ...ledger, updatedAt: new Date().toISOString() }, null, 2) + "\n");
      return "migrated";
    },
    /** Add every key another process saved to `seen`; `save` does this first. */
    mergeSeen,
    /** Write ordinary state with the unknown queue currently on disk. */
    save() {
      write(false);
    },
  };
  // A losing migrator leaves the winner's queue write alone. Its attempted keys
  // are already in memory and join the next ordinary save if one is needed.
  if (migrated) write(true);
  return api;
}
