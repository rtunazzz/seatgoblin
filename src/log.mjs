import fs from "node:fs";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const THRESHOLD = LEVELS[process.env.LOG_LEVEL || "info"] ?? LEVELS.info;

// `always` names events no level hides. A line the file can't take (a full
// disk) is still on stdout, and ends nothing: the first such failure in a run
// of them is said on stderr.
export function createLogger(file, { always = [] } = {}) {
  const kept = new Set(always);
  let failing = false;
  const write = (level, event, data) => {
    if (LEVELS[level] < THRESHOLD && !kept.has(event)) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...data });
    console.log(line);
    if (!file) return;
    try {
      fs.appendFileSync(file, line + "\n");
      failing = false;
    } catch (err) {
      if (!failing)
        console.error(
          JSON.stringify({ ts: new Date().toISOString(), level: "error", event: "log-not-written", error: err.code ?? err.message }),
        );
      failing = true;
    }
  };

  return {
    debug: (event, data) => write("debug", event, data),
    info: (event, data) => write("info", event, data),
    warn: (event, data) => write("warn", event, data),
    error: (event, data) => write("error", event, data),
  };
}
