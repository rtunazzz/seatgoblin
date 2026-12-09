import fs from "node:fs";

export function openState(file) {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  const seen = new Set(Array.isArray(raw.seen) ? raw.seen : []);
  return {
    seen,
    has(key) {
      return seen.has(key);
    },
    add(key) {
      seen.add(key);
    },
    /** Drop keys whose date is before `today` so the file cannot grow forever. */
    prune(today) {
      for (const key of seen) {
        const date = key.split("|")[1];
        if (date && date < today) seen.delete(key);
      }
    },
    save() {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ seen: [...seen].sort(), updatedAt: new Date().toISOString() }, null, 2) + "\n");
      fs.renameSync(tmp, file);
    },
  };
}
