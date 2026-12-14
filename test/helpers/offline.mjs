// The test safety net: nothing a suite starts may reach a live provider, on
// any runtime the suite is started with.
//
// Bun runs a preload given as a file, through --import and through
// BUN_OPTIONS=--preload, and silently skips a data: URL and NODE_OPTIONS. A
// suite whose preload was skipped would start a real watcher against real
// providers, so each suite that starts children proves the preload ran before
// the first child starts: the probe below is started through the same
// invocation a suite uses (the flags, the env, and the directory its children
// start in) and does two things that only an installed preload can survive.
// The fetch names a host nothing resolves, and the socket goes to 127.0.0.2,
// which is loopback but has nothing listening: without the preload the
// resolver fails the first and the kernel refuses the second. With the
// preload, the fetch is answered by a loopback hub or refused by the suite's
// own transport, and the socket is refused with the preload's own message.
// No hostname of a provider appears in the proof.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { preloadFile } from "./preload.mjs";

export const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]);
export const REFUSED = /^offline: refused /;

/**
 * Keep a process offline. Every socket to another host is refused, through
 * net.Socket, which every other client connects through: http, https, tls,
 * and net. And when no transport has replaced `fetch`, every `fetch` goes to
 * `FAKE_ORIGIN` on loopback, keeping its path, or is refused when no origin
 * is named. A transport that replaces `fetch` with its fixtures is left
 * alone: it answers its provider's requests itself and refuses the rest, so
 * this only adds the socket refusal beneath it. That makes the order a suite
 * composes them in, and whether the transport is imported (and hoisted) or
 * concatenated, immaterial. The declarations are in a block, because a suite
 * concatenates its own source beside this into one module.
 */
export const OFFLINE = String.raw`
import net from "node:net";

{
  const origin = process.env.FAKE_ORIGIN;
  const LOOPBACK = new Set(${JSON.stringify([...LOOPBACK])});
  const refused = (where) => new Error("offline: refused " + where);

  // The first argument is the connection's options, or the normalized
  // [options, listener] that the runtime's own clients pass. The refusal is
  // thrown, where a destroyed socket would emit an error nobody listens for yet.
  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const [first, second] = args;
    const options = Array.isArray(first) ? first[0] : first;
    const host = options && typeof options === "object" ? options.host : typeof second === "string" ? second : undefined;
    if (!LOOPBACK.has(host || "localhost")) throw refused(host);
    return realConnect.apply(this, args);
  };

  // Bun's own fetch, as a process starts with it. A transport that replaced
  // it keeps every request itself.
  const nativeFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  if (typeof nativeFetch?.value === "function" && String(nativeFetch.value).includes("[native code]")) {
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
// The fetch names a host nothing resolves, which a preload that rewrites
// every request turns into the hub; the socket goes to 127.0.0.2, which is
// loopback but has nothing listening. Without the preload the resolver fails
// the first and the kernel refuses the second, and neither check passes.
/** What a fetch and a socket come back with, as JSON on stdout. */
export const PROBE = String.raw`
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
    // Where the probe runs, as the child sees it: the guard reads it to
    // prove the directory it meant was the one probed.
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
        requests.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString() });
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
            server.closeAllConnections?.();
            server.close(done);
          }),
      }),
    );
  });
}

/**
 * Start the probe the way a suite starts its children and fail unless its
 * preload ran. `start` builds the child a suite would spawn for the probe
 * script `file`, with the variables the probe needs, and returns what its own
 * launcher returns for that (flags, environment and directory included);
 * `read` takes that result to `{ code, stdout, stderr }`.
 *
 * The fetch leg must come back as `fetched`: "hub" when OFFLINE's own
 * wrapper rewrites the fetch to the hub, or the pattern the suite's
 * transport answers or refuses the probe's request with (without it, the
 * resolver fails the probe's host). The socket leg must be refused by the
 * preload, never by the kernel. With `cwd`, the probe must also report
 * running in that directory: a preload is proven in the directory a suite's
 * children start in, not wherever its proof happens to start one.
 */
export async function provePreload(hub, start, where, { read = (child) => child, fetched = "hub", cwd = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-proof-"));
  const file = path.join(dir, "offline-probe.mjs");
  fs.writeFileSync(file, PROBE);
  let proof;
  try {
    proof = await read(await start(file, { FAKE_ORIGIN: hub.origin }));
  } catch (err) {
    // The suite's own launcher rejects a failed child; the proof reads it.
    proof = { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: `${err.stderr ?? err.message ?? err}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(proof.code, 0, `${where}: the offline probe did not run\n${proof.stderr}`);
  let held;
  try {
    held = JSON.parse(proof.stdout);
  } catch {
    assert.fail(`${where}: the offline probe printed no result\n${proof.stdout}\n${proof.stderr}`);
  }
  const left = `${where}: a fetch would leave the machine (the preload did not run)`;
  if (typeof fetched === "string") assert.equal(held.fetch, fetched, left);
  else assert.match(held.fetch, fetched, left);
  assert.match(held.socket, REFUSED, `${where}: a socket would leave the machine (the preload did not run)`);
  if (cwd) assert.equal(held.cwd, fs.realpathSync(cwd), `${where}: the probe did not run in ${cwd}`);
  return held;
}

/** Read a started child as the proof reads one: its exit code and output. */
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
 * A probe reached the way an installer reaches a bin: the script is linked
 * under a name in `dir` and carries the bins' shebang, so starting the link
 * runs it on Bun, which reads a preload only from BUN_OPTIONS.
 */
export function linkedProbe(file, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "probe-script.mjs");
  fs.writeFileSync(script, `#!/usr/bin/env -S bun --no-env-file\n${fs.readFileSync(file, "utf8")}`, { mode: 0o755 });
  const link = path.join(dir, "probe-bin");
  fs.rmSync(link, { force: true });
  fs.symlinkSync("probe-script.mjs", link);
  return link;
}

/**
 * The guards of one suite, each before its first child: the runtime, then
 * the preload through every way the suite starts a child. `cases` are
 * [where, start, options] (see provePreload). Throws when any fails.
 *
 * Call it at the top level of the suite, before any test is declared: Bun
 * runs a suite's tests after a `test.before` hook throws, where a module
 * that fails to load declares none, so nothing starts a child.
 */
export async function guardSuite(cases) {
  assertBun();
  const hub = await serveHub();
  try {
    for (const [where, start, options] of cases) await provePreload(hub, start, where, options);
  } finally {
    await hub.close();
  }
}

/**
 * A preload file for a suite whose transport is one or more helpers under
 * `test/helpers`: those, imported by path so each resolves its own fixtures,
 * then OFFLINE's source. The imports are hoisted, so each transport installs
 * before OFFLINE, which then leaves the fetch it replaced alone and refuses
 * every socket to another host.
 */
export function withOffline(...files) {
  return preloadFile([...files.map((file) => `import ${JSON.stringify(file)};`), OFFLINE].join("\n"));
}

/** The runtime the suites require: the one the bins and the watcher run on. */
export function assertBun() {
  assert.ok(
    process.versions.bun,
    `unsupported test runtime ${process.version}: these suites preload their fakes with --import and BUN_OPTIONS as Bun runs them, and another runtime skips the preload silently, so a child could reach a live provider; run them with: bun test`,
  );
}
