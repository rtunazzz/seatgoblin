// The test safety net: nothing a suite starts may reach a live provider.
//
// Bun runs a preload given as a file, through --import and through
// BUN_OPTIONS=--preload, and silently skips a data: URL. A suite whose preload
// was skipped would start a real watcher against real providers, so each suite
// that starts children calls guardSuite at its top level: Bun runs a suite's
// tests after a `test.before` hook throws, where a module that fails to load
// declares none.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { preloadFile } from "./preload.mjs";

const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"];
const REFUSED = /^offline: refused /;

/**
 * The last part of every child's preload. Every socket to another host is
 * refused, through net.Socket, which http, https, tls and net all connect
 * through. While `fetch` is still Bun's own, every `fetch` goes to
 * `FAKE_ORIGIN` on loopback, keeping its path, or is refused when no origin is
 * named; a transport that replaced `fetch` answers its own requests. The
 * declarations are in a block, because a suite concatenates its own source
 * beside this into one module.
 */
export const OFFLINE = String.raw`
import net from "node:net";

{
  const origin = process.env.FAKE_ORIGIN;
  const LOOPBACK = new Set(${JSON.stringify(LOOPBACK)});
  const refused = (where) => new Error("offline: refused " + where);

  // The first argument is the connection's options, or the normalized
  // [options, listener] that the runtime's own clients pass. The refusal is
  // thrown, where a destroyed socket would emit an error nobody listens for yet.
  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const [first, second] = args;
    const options = Array.isArray(first) ? first[0] : first;
    const host = typeof options === "object" ? options.host : typeof second === "string" ? second : undefined;
    if (!LOOPBACK.has(host || "localhost")) throw refused(host);
    return realConnect.apply(this, args);
  };

  if (String(globalThis.fetch).includes("[native code]")) {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      const target = new URL(String(url));
      if (!origin) throw refused(target.hostname);
      return realFetch(origin + target.pathname + target.search, options);
    };
  }
}
`;

// Both targets are chosen so that only an installed preload can answer them.
// The fetch names a host nothing resolves; the socket goes to 127.0.0.2, which
// is loopback but has nothing listening. Without the preload the resolver
// fails the first and the kernel refuses the second. No provider is named.
const PROBE = String.raw`
import http from "node:http";

const attempt = async (run) => {
  try {
    return await run();
  } catch (err) {
    return err.message;
  }
};

const port = new URL(process.env.FAKE_ORIGIN).port;
process.stdout.write(
  JSON.stringify({
    cwd: process.cwd(),
    fetch: await attempt(async () => {
      const response = await fetch("http://probe.invalid:" + port + "/offline-probe");
      if (response.headers.get("x-offline-probe") !== "hub") throw new Error("answered with status " + response.status + ", not by the hub");
      return "hub";
    }),
    socket: await attempt(
      () =>
        new Promise((resolve, reject) => {
          const request = http.request({ host: "127.0.0.2", port });
          request.on("error", reject);
          request.on("response", (response) => {
            response.resume();
            response.on("end", () => resolve("answered"));
          });
          request.end();
        }),
    ),
  }),
);
`;

/** A loopback server: it answers the probe, and `handler` everything else. */
export function serveHub(handler = (req, res) => void res.writeHead(404).end()) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        requests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          bytes: Buffer.concat(chunks),
          body: Buffer.concat(chunks).toString(),
        });
        if (req.url === "/offline-probe") {
          res.setHeader("x-offline-probe", "hub");
          return res.end();
        }
        handler(req, res);
      });
    });
    server.listen(0, "127.0.0.1", () =>
      resolve({
        origin: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(done);
          }),
      }),
    );
  });
}

/** Read a started child: its exit code and output. */
export function readChild(child) {
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Prove a suite's preload ran, or throw. Each case is `[where, start, { fetched, cwd }]`:
 * `start(file, env)` runs the probe script `file` exactly as the suite starts
 * a child, with `env` added, and resolves to `{ code, stdout, stderr }`. The
 * probe's fetch must come back matching `fetched` (default: answered by the
 * hub; a suite's transport answers or refuses it with its own message), its
 * socket must be refused by OFFLINE, and it must have run in `cwd`.
 */
export async function guardSuite(cases) {
  assertBun();
  const hub = await serveHub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-proof-"));
  const file = path.join(dir, "offline-probe.mjs");
  fs.writeFileSync(file, PROBE);
  try {
    for (const [where, start, { fetched = /^hub$/, cwd }] of cases) {
      const proof = await start(file, { FAKE_ORIGIN: hub.origin });
      assert.equal(proof.code, 0, `${where}: the offline probe did not run\n${proof.stderr}`);
      const held = JSON.parse(proof.stdout);
      assert.match(held.fetch, fetched, `${where}: a fetch would leave the machine (the preload did not run)`);
      assert.match(held.socket, REFUSED, `${where}: a socket would leave the machine (the preload did not run)`);
      assert.equal(held.cwd, fs.realpathSync(cwd), `${where}: the probe did not run in ${cwd}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await hub.close();
  }
}

/**
 * A preload of transport helpers, imported by path so each resolves its own
 * fixtures, then OFFLINE. The imports are hoisted, so each transport installs
 * before OFFLINE, which leaves the fetch it replaced alone.
 */
export function withOffline(...files) {
  return preloadFile([...files.map((file) => `import ${JSON.stringify(file)};`), OFFLINE].join("\n"));
}

/** The runtime the suites require: another one skips the preload silently. */
export function assertBun() {
  assert.ok(
    process.versions.bun,
    `unsupported test runtime ${process.version}: these suites preload their fakes with --import and BUN_OPTIONS as Bun runs them, and another runtime skips the preload silently, so a child could reach a live provider; run them with: bun test`,
  );
}
