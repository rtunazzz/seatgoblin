#!/usr/bin/env -S bun --no-env-file
import { cliArgs, loadConfigOrExit } from "./cli.mjs";
import { DASHBOARD } from "./commands.mjs";
import { dashboardUnavailable, readDashboard, renderDashboard } from "./dashboard-view.mjs";

const USAGE = `
usage: ${DASHBOARD} [--config config.json] [--log watcher.log] [--port 8787]

Serves a read-only local HTML page of what the watcher recorded: its log,
state, checkout claim and pending alerts. It never books or changes files.

  --config <file>  config JSON (default: config.json in the current directory)
  --log <file>     the watcher's log file name inside the config directory (default: watcher.log)
  --port <n>       loopback port, 0-65535 (default: 8787; 0 chooses a free port)
  -h, --help       show this help

The server binds to 127.0.0.1 and prints its actual URL. Stop it with Ctrl-C.`;

const args = cliArgs({
  config: { type: "string", default: "config.json" },
  log: { type: "string", default: "watcher.log" },
  port: { type: "string", default: "8787" },
}, USAGE);
const port = Number(args.port);
if (!/^(?:0|[1-9]\d*)$/.test(args.port) || !Number.isInteger(port) || port > 65535) {
  console.error("Error: --port must be an integer from 0 to 65535");
  process.exit(1);
}
// Validate before listening, but read again per request so edits and failures are visible.
loadConfigOrExit(args.config);

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function response(status, body, type = "text/plain; charset=utf-8", headers = {}) {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, "Content-Type": type, ...headers } });
}

function loopbackHost(header) {
  if (!header || /[\s\\/@]/.test(header)) return false;
  try {
    const url = new URL(`http://${header}`);
    return !url.username && !url.password && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(request) {
    if (request.method !== "GET") return response(405, "Method not allowed\n", undefined, { Allow: "GET" });
    if (!loopbackHost(request.headers.get("host"))) return response(400, "Loopback Host required\n");
    if (new URL(request.url).pathname !== "/") return response(404, "Not found\n");
    try {
      return response(200, renderDashboard(readDashboard(args.config, args.log)), "text/html; charset=utf-8");
    } catch {
      return response(503, dashboardUnavailable(), "text/html; charset=utf-8");
    }
  },
});

console.log(`http://127.0.0.1:${server.port}/`);
