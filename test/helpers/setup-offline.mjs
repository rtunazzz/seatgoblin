import fs from "node:fs";

const logFile = process.env.SEATGOBLIN_TEST_SETUP_FETCH_LOG;
if (logFile) fs.writeFileSync(logFile, "[]\n");

// The default setup path must never reach a provider. A probe failure uses the
// same transport classification as the real operations CLI.
globalThis.fetch = async (input) => {
  if (logFile) {
    const calls = JSON.parse(fs.readFileSync(logFile, "utf8"));
    calls.push(String(input));
    fs.writeFileSync(logFile, JSON.stringify(calls));
  }
  throw Object.assign(new TypeError("private setup network detail"), { code: "ECONNREFUSED" });
};
