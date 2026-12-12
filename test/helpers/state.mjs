import fs from "node:fs";
import path from "node:path";

// Every field a saved state carries; a file missing one is not a current state.
export const EMPTY_STATE = { seen: [], attempted: [], unknown: [], pending: [], values: {}, updatedAt: "2026-12-10T00:00:00.000Z" };

/** Write `dir/state.json` as a current state; `fields` replaces the ones a test sets. */
export function writeState(dir, fields) {
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ ...EMPTY_STATE, ...fields }));
}
