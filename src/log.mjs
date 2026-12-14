import fs from "node:fs";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const THRESHOLD = LEVELS[process.env.LOG_LEVEL || "info"] ?? LEVELS.info;
// The dashboard's status comes from these, so no level hides them.
const LIFECYCLE = new Set(["start", "check", "check-failed", "sleep", "stop"]);

export function createLogger(file) {
  const write = (level, event, data) => {
    if (LEVELS[level] < THRESHOLD && !LIFECYCLE.has(event)) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...data });
    console.log(line);
    if (file) fs.appendFileSync(file, line + "\n");
  };

  return {
    debug: (event, data) => write("debug", event, data),
    info: (event, data) => write("info", event, data),
    warn: (event, data) => write("warn", event, data),
    error: (event, data) => write("error", event, data),
  };
}