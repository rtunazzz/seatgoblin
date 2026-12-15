import fs from "node:fs";
import path from "node:path";
import { openCheckoutClaim } from "../../src/claims.mjs";
import { openAlerts } from "../../src/alerts.mjs";
import { openState } from "../../src/state.mjs";

// Every field a saved state carries; a file missing one is not a current state.
export const EMPTY_STATE = { seen: [], values: {}, updatedAt: "2026-12-10T00:00:00.000Z" };

/** Write `dir/state.json` as a current state; `fields` replaces the ones a test sets. */
export function writeState(dir, fields) {
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ ...EMPTY_STATE, ...fields }));
}

/** The pending alerts directory of the config whose state file is `dir/state.json`. */
export const alertsDir = (dir) => path.join(dir, "claims", "alerts");

/** Write each record as the pending alert file of its seating. */
export function writeAlerts(dir, records) {
  fs.mkdirSync(alertsDir(dir), { recursive: true });
  for (const record of records) {
    const seating = [record.provider, record.shop, record.date, record.seconds, record.mode ?? ""].join("|");
    fs.writeFileSync(path.join(alertsDir(dir), `${encodeURIComponent(seating)}.json`), JSON.stringify(record));
  }
}

/** Open the state at `file` with its config's checkout claim, as the watcher does. */
export const openTestState = (file, log) => openState(file, openCheckoutClaim(file), log);

/** Open the pending alerts of the state at `file` with its config's checkout claim, as the watcher does. */
export const openTestAlerts = (file) => openAlerts(file, openCheckoutClaim(file));
