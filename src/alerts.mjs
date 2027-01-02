// Pending alerts: one file per seating in `claims/alerts/` beside the config's
// checkout claim, written before a checkout runs and deleted once delivered,
// so no whole-file rewrite can lose one. They never touch `state.json`.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "./auth.mjs";
import { canonicalStateFile } from "./claims.mjs";
import { sameSeating, seatingOf } from "./gate.mjs";
import { PROVIDERS } from "./providers.mjs";
import { fmtClock } from "./time.mjs";

/** The config's pending alerts directory, beside its checkout claim. */
export function alertsDir(stateFile) {
  return path.join(path.dirname(canonicalStateFile(stateFile)), "claims", "alerts");
}

export function alertFile(dir, record) {
  const seating = [record.provider, record.shop, record.date, record.seconds, record.mode ?? ""].join("|");
  return path.join(dir, `${encodeURIComponent(seating)}.json`);
}

export function writeAlert(dir, record) {
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(alertFile(dir, record), JSON.stringify(record, null, 2) + "\n");
}

// A delivering watcher renames an alert to `<file>.<owner>` first, so only one
// watcher posts it; the owner is its pid and a token of its own, since two
// watchers may share a process. A lease older than any delivery (a batch of
// posts per target, each three tries of 15 s plus capped rate-limit waits)
// belongs to a watcher that died, or that never handed it back.
const LEASED = /^(.+\.json)(?:\.(\d+(?:-[0-9a-f]+)?))?$/;
const LEASE_MS = 15 * 60_000;

/**
 * Every pending alert with its file. Only this module writes them, atomically,
 * so they are parsed, not validated. An alert another watcher is delivering
 * is left out; one leased longer than `LEASE_MS` ago is pending again. With
 * `readOnly` nothing is renamed and every alert is listed.
 */
function alertEntries(dir, readOnly = false, relisted = false) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw new Error(`state: cannot read ${dir}: ${err.message}`);
  }
  const entries = [];
  for (const name of names.sort()) {
    const [, base, pid] = LEASED.exec(name) ?? [];
    if (!base) continue;
    let file = path.join(dir, name);
    if (pid && !readOnly) {
      try {
        if (Date.now() - fs.statSync(file).mtimeMs < LEASE_MS) continue;
        fs.renameSync(file, path.join(dir, base));
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw err;
      }
      file = path.join(dir, base);
    }
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      // Another watcher took or delivered it since the listing. A reader
      // that renames nothing lists once more, since a lease taken meanwhile is
      // still pending; an entry gone again (a dangling link) is skipped.
      if (err.code === "ENOENT" && readOnly && !relisted) return alertEntries(dir, true, true);
      if (err.code === "ENOENT") continue;
      throw new Error(`state: cannot read ${file}: ${err.message}`);
    }
    try {
      entries.push({ file, record: JSON.parse(text) });
    } catch (err) {
      throw new Error(`state: ${file}: invalid JSON (${err.message}); repair or restore the file before restarting`);
    }
  }
  return entries;
}

/** Every pending alert of the config whose state file is `stateFile`, changing nothing; an unreadable one throws. */
export function readAlerts(stateFile) {
  return alertEntries(alertsDir(stateFile), true).map((entry) => entry.record);
}

// A claim records its seating's clock time and no mode, so it is matched at
// that resolution rather than as a seating.
function claimSeating(held, record) {
  return (
    held?.provider === record.provider && held.shop === record.shop && held.date === record.date && held.time === fmtClock(record.seconds)
  );
}

/**
 * Whether the checkout claim `held` makes the alert `record` a payment of
 * unknown outcome: it is the claim's seating, the checkout could pay, and it
 * neither booked nor stopped before paying.
 */
export function claimUnknown(held, record) {
  return claimSeating(held, record) && held.pay === true && held.status !== "booked" && held.status !== "held";
}

/**
 * The pending alerts of the config whose state file is `stateFile`. `claim`
 * is its checkout claim: it says which alerts are another watcher's and which
 * are unknown payments.
 */
export function openAlerts(stateFile, claim) {
  const dir = alertsDir(stateFile);
  const owner = `${process.pid}-${randomBytes(4).toString("hex")}`;
  // A pending alert of a checkout another live watcher is running belongs to
  // that watcher: this one neither delivers nor clears it.
  const alerts = (held = claim.read()) => {
    const theirs = claim.running(held) && !claim.owns(held);
    return alertEntries(dir).filter(({ record }) => !(theirs && claimSeating(held, record)));
  };
  // An alert file's name carries no epoch, so both instants of a clock time a
  // DST change repeats share one file; the record names the instant tried, and
  // only a slot at that instant is its seating.
  const ofSlot = (record, slot) => sameSeating(record, seatingOf(slot), "exact");
  const defer = (slot) => {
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
    };
    writeAlert(dir, record);
    return { file: alertFile(dir, record), record };
  };
  return {
    /**
     * One read of the claim and the pending alerts, for one delivery: `slots`
     * are the alerts to merge into it (all but those of another watcher's
     * running checkout) and `lease` takes only files of that read. The same
     * read serves the merge and the leases, so a slot never leases an alert
     * the merge did not join to it.
     */
    pending() {
      const held = claim.read();
      const entries = alerts(held);
      return {
        slots: entries.map(({ record }) => ({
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
          unknown: claimUnknown(held, record),
          url: record.url,
        })),
        /** Write the slot's alert before its checkout runs, as one this delivery may lease; delivery deletes it. */
        defer(slot) {
          entries.push(defer(slot));
        },
        /**
         * Take the alerts of the slot's own seating for this watcher to
         * deliver: the leased files, or null when it is a checkout alert
         * another watcher has taken or delivered. Delivery unlinks them; a
         * failed one hands them back.
         */
        lease(slot) {
          const leased = [];
          for (const { file: alert, record } of entries) {
            if (!ofSlot(record, slot)) continue;
            try {
              // The lease's age is its mtime, set before the rename so no reader
              // ever sees a fresh lease as stale.
              const now = new Date();
              fs.utimesSync(alert, now, now);
              fs.renameSync(alert, `${alert}.${owner}`);
              leased.push(`${alert}.${owner}`);
            } catch (err) {
              if (err.code !== "ENOENT") throw err;
            }
          }
          return leased.length || !slot.attempted ? leased : null;
        },
      };
    },
    /** Delete leased alerts once delivered, or make them pending again. */
    settle(leased, delivered) {
      for (const file of leased) {
        if (delivered) {
          fs.rmSync(file, { force: true });
          continue;
        }
        try {
          fs.renameSync(file, file.slice(0, file.lastIndexOf(".")));
        } catch (err) {
          // An expired lease another watcher already made pending again.
          if (err.code !== "ENOENT") throw err;
        }
      }
    },
    clear(slot) {
      for (const { file: alert, record } of alerts()) if (ofSlot(record, slot)) fs.rmSync(alert, { force: true });
    },
    /** Drop alerts dated before `today`. */
    prune(today) {
      for (const { file: alert, record } of alertEntries(dir)) if (record.date < today) fs.rmSync(alert, { force: true });
    },
  };
}
