// The package as an installer gets it: packed with Bun, installed from the
// tarball into a scratch consumer, then its bins run from the working
// directory. Nothing reaches a provider: Bun's registry is a local server that
// must stay unanswered, and in each directory a bin starts in, Bun first has
// to prove that the offline preload holds both ways a request can leave.
// Without that proof no bin starts.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { slotKey } from "../src/gate.mjs";
import { epochAt } from "../src/time.mjs";
import { assertBun, guardSuite, OFFLINE, readChild, serveHub } from "./helpers/offline.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const bun = process.execPath;
const DATE = "2099-12-20";
const SECONDS = 68400;
const EPOCH = epochAt(DATE, "19:00", "Asia/Tokyo") / 1000;
const SLOT = slotKey({ provider: "tablecheck", shop: "fake-shop" }, DATE, SECONDS, null, 2);
const NEVER_SHIPPED =
  /(^|\/)(test|assets|\.github|\.site|node_modules)\/|\.env|\.session\.json$|\.log$|(^|\/)(config|state)\.json$|\.tgz$|\.lock$|(^|\/)(CLAUDE|AGENTS)\.md$/;

function files(dir, prefix = "") {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = prefix + entry.name;
    return entry.isDirectory() ? files(path.join(dir, entry.name), `${name}/`) : [name];
  });
}

// A child with captured output. `exited` resolves once its stdio is closed.
function launch(command, args, { cwd, env }) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  return { child, exited: readChild(child) };
}

// The probe reached the way an installer reaches a bin: linked under a name in
// `dir` and carrying the bins' shebang, so Bun reads a preload only from BUN_OPTIONS.
function linkedProbe(file, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "probe-script.mjs");
  fs.writeFileSync(script, `#!/usr/bin/env -S bun --no-env-file\n${fs.readFileSync(file, "utf8")}`, { mode: 0o755 });
  const link = path.join(dir, "probe-bin");
  fs.rmSync(link, { force: true });
  fs.symlinkSync("probe-script.mjs", link);
  return link;
}

async function until(read) {
  for (let i = 0; i < 200; i++) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return read();
}

test("the package is a bin-only CLI with no required dependency", () => {
  assert.equal(manifest.private, undefined);
  for (const key of ["main", "exports", "dependencies", "optionalDependencies"]) assert.equal(manifest[key], undefined, key);
  // Installing runs nothing, so the offline install below cannot miss code.
  for (const hook of ["preinstall", "install", "postinstall", "prepare", "prepack", "postpack"]) {
    assert.equal(manifest.scripts?.[hook], undefined, hook);
  }
  assert.deepEqual(Object.keys(manifest.peerDependencies), ["playwright"], "Playwright is the one peer, and it is optional");
  assert.deepEqual(Object.keys(manifest.bin), ["seatgoblin", "seatgoblin-cli"]);
  assert.equal(manifest.peerDependenciesMeta.playwright.optional, true);
  for (const [name, file] of Object.entries(manifest.bin)) {
    const full = path.join(root, file);
    assert.equal(
      fs.readFileSync(full, "utf8").split("\n")[0],
      "#!/usr/bin/env -S bun --no-env-file",
      `${name} runs on Bun and reads no .env`,
    );
    assert.notEqual(fs.statSync(full).mode & 0o111, 0, `${name} is executable`);
  }
});

test("the packed package installs offline and its bins keep state in the working directory", { timeout: 300_000 }, async (t) => {
  // Before any child, Git and Bun's own included: another runtime would skip
  // the preload the bins below are given, so it must not get that far.
  assertBun();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-package-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  // Bun reads its own config from HOME, and nothing of the operator's reaches a child.
  const home = path.join(scratch, "home");
  fs.mkdirSync(home);
  const installer = { PATH: process.env.PATH, HOME: home };
  const offline = path.join(scratch, "offline.mjs");
  fs.writeFileSync(offline, OFFLINE);
  const registry = await serveHub();
  t.after(() => registry.close());

  // Packed from a copy of the checkout's files, plus the ignored files a
  // configured checkout holds beside them: none of those may ship.
  const source = path.join(scratch, "source");
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  for (const file of listed.stdout.split("\0").filter(Boolean)) {
    if (!fs.existsSync(path.join(root, file))) continue;
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(source, file));
  }
  const JUNK = [
    ".env",
    "config.json",
    "src/.env",
    "src/pocketconcierge.session.json",
    "src/state.json",
    "src/watcher.log",
    "tools/.env",
    "deploy/.env.local",
  ];
  for (const file of JUNK) fs.writeFileSync(path.join(source, file), "secret");
  const pack = spawnSync(bun, ["pm", "pack", "--destination", scratch], { cwd: source, env: installer, encoding: "utf8" });
  assert.equal(pack.status, 0, pack.stderr);
  const tarball = path.join(scratch, `${manifest.name}-${manifest.version}.tgz`);
  assert.equal(fs.existsSync(tarball), true, pack.stdout);

  const consumer = path.join(scratch, "consumer");
  fs.mkdirSync(consumer);
  fs.writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true }));
  fs.writeFileSync(path.join(consumer, "bunfig.toml"), `[install]\nregistry = "${registry.origin}/"\n`);
  const install = spawnSync(bun, ["add", tarball], { cwd: consumer, env: installer, encoding: "utf8" });
  assert.equal(install.status, 0, install.stderr);
  assert.deepEqual(registry.requests, [], "the install asked a registry");

  const installed = path.join(consumer, "node_modules", "seatgoblin");

  await t.test("the install ships the CLI and nothing else", () => {
    assert.deepEqual(
      fs.readdirSync(path.join(consumer, "node_modules")).sort(),
      [".bin", "seatgoblin"],
      "an optional peer is not installed",
    );
    const shipped = files(installed);
    assert.equal(shipped.filter((file) => NEVER_SHIPPED.test(file)).join("\n"), "", "tests, site, secrets, or state are shipped");
    for (const file of JUNK) assert.equal(fs.existsSync(path.join(installed, file)), false, `${file} is shipped`);
    for (const [name, file] of Object.entries(manifest.bin)) {
      assert.equal(fs.statSync(path.join(consumer, "node_modules", ".bin", name)).mode & 0o111, 0o111, `${name} is not linked`);
      assert.notEqual(fs.statSync(path.join(installed, file)).mode & 0o111, 0, `${file} lost its executable bit`);
    }
    // Every file named outright ships: Leaflet and the icons are read when the host starts.
    for (const file of manifest.files.filter((file) => !file.includes("*")))
      assert.equal(fs.existsSync(path.join(installed, file)), true, `${file} is not shipped`);
  });

  // A bin is started as an installer starts it: the linked file and its
  // shebang, with Bun found on PATH.
  const watch = path.join(consumer, "watch");
  const other = path.join(consumer, "other");
  fs.mkdirSync(watch);
  fs.mkdirSync(other);
  fs.writeFileSync(
    path.join(watch, "config.json"),
    JSON.stringify({ partySize: 2, shops: [{ provider: "tablecheck", shop: "fake-shop", name: "Fake Shop", targets: [{ date: DATE }] }] }),
  );
  // A .env beside the config, as a checkout keeps one for systemd: the bins
  // never read it, so it can neither book, pay, nor name the webhook.
  const hub = await serveHub((req, res) => {
    if (req.method === "POST") return void res.writeHead(204).end();
    if (req.url.includes("/available/timetable")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ data: { slots: { [DATE]: { [EPOCH]: { available: true, seconds: SECONDS } } } } }));
    }
    res.writeHead(404).end();
  });
  t.after(() => hub.close());
  const env = (extra = {}) => ({
    PATH: `${path.dirname(bun)}:${process.env.PATH}`,
    HOME: home,
    FAKE_ORIGIN: hub.origin,
    BUN_OPTIONS: `--preload=${offline}`,
    ...extra,
  });
  fs.writeFileSync(
    path.join(watch, ".env"),
    `AUTO_BOOK=1\nAUTO_PAY=1\nCARD_NUMBER=4111111111111111\nDISCORD_WEBHOOK_URL=${hub.origin}/env-webhook\n`,
  );
  const bin = (name, args) => [path.join(consumer, "node_modules", ".bin", name), args];
  const run = (cwd, name, args = [], extra = {}) => launch(...bin(name, args), { cwd, env: env(extra) }).exited;
  const before = files(installed).map((file) => `${file} ${fs.statSync(path.join(installed, file)).mtimeMs}`);

  // Not a subtest: a failed one would let the bins after it start.
  await guardSuite([
    ...[watch, other].map((cwd) => [
      `BUN_OPTIONS in ${path.basename(cwd)}`,
      (file, extra) => launch(bun, [file], { cwd, env: env(extra) }).exited,
      { cwd },
    ]),
    // The linked bins and their shebang: started as an installer starts them.
    ...[watch, other].map((cwd) => [
      `a bin's shebang in ${path.basename(cwd)}`,
      (file, extra) => launch(linkedProbe(file, path.join(consumer, "probe")), [], { cwd, env: env(extra) }).exited,
      { cwd },
    ]),
  ]);

  await t.test("the watcher finds config.json in the working directory, and nothing in another", async () => {
    const dry = await run(watch, "seatgoblin", ["--once", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr || dry.stdout);
    assert.match(
      fs.readFileSync(path.join(watch, "watcher.log"), "utf8"),
      new RegExp(`"event":"slot".*"date":"${DATE}".*"time":"19:00".*"dryRun":true`),
    );
    assert.equal(fs.existsSync(path.join(watch, "state.json")), false, "a dry run writes no ledger");

    const missing = await run(other, "seatgoblin", ["--once", "--dry-run"]);
    assert.equal(missing.code, 1);
    assert.ok(missing.stderr.includes(`not found (copy ${path.join(installed, "config.example.json")})`), missing.stderr);
    assert.equal(fs.existsSync(path.join(other, "watcher.log")), false);
  });

  await t.test("a writing run keeps its ledger and log in the config directory", async () => {
    const once = await run(watch, "seatgoblin", ["--once"], { DISCORD_WEBHOOK_URL: `${hub.origin}/webhook` });
    assert.equal(once.code, 0, once.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(watch, "state.json"), "utf8")).seen.join(), SLOT);
    const posts = hub.requests.filter((request) => request.method === "POST");
    assert.match(JSON.parse(posts.at(-1).body).embeds[0].title, /^Fake Shop — .* · 19:00 · party of 2$/);

    const explicit = await run(other, "seatgoblin", ["--config", path.join(watch, "config.json"), "--once", "--dry-run"]);
    assert.equal(explicit.code, 0, explicit.stderr);
    assert.equal(fs.existsSync(path.join(other, "watcher.log")), false, "an explicit config keeps its log beside it");
  });

  await t.test("two watchers on one state file stay one checkout", async () => {
    // No checkout is possible here, so this proves the claims exist only when
    // a run can book: the monitor-only config writes none.
    // An earlier run already wrote state.json, so wait for this daemon's own start line:
    // a stop before it has installed its signal handlers would not exit as 143.
    const starts = () => fs.readFileSync(path.join(watch, "watcher.log"), "utf8").split('"event":"start"').length;
    const before = starts();
    const daemon = launch(...bin("seatgoblin", []), { cwd: watch, env: env({ DISCORD_WEBHOOK_URL: `${hub.origin}/webhook` }) });
    t.after(() => daemon.child.kill("SIGKILL"));
    await until(() => starts() > before);

    const second = await run(other, "seatgoblin", ["--config", path.join(watch, "config.json"), "--once"]);
    assert.equal(second.code, 0, second.stderr);

    daemon.child.kill("SIGTERM");
    assert.equal((await daemon.exited).code, 143);
    assert.equal(fs.existsSync(path.join(watch, "seatgoblin.pid")), false, "no lock file is written");
  });

  await t.test("seatgoblin-cli runs each subcommand under its installed name", async () => {
    const help = await run(other, "seatgoblin-cli", ["--help"]);
    assert.equal(help.code, 0, help.stderr);
    for (const name of ["book", "login", "ops", "discover", "dashboard", "host"]) assert.match(help.stdout, new RegExp(`^  ${name} `, "m"));
    const hostHelp = await run(other, "seatgoblin-cli", ["host", "--help"]);
    assert.equal(hostHelp.code, 0, hostHelp.stderr);
    assert.match(hostHelp.stdout, /^usage: seatgoblin-cli host <command>/);
    const dashboardHelp = await run(other, "seatgoblin-cli", ["dashboard", "--help"]);
    assert.equal(dashboardHelp.code, 0, dashboardHelp.stderr);
    assert.match(dashboardHelp.stdout, /^usage: seatgoblin-cli dashboard /);
    assert.match(dashboardHelp.stdout, /--port <n>/);
    const discoverHelp = await run(other, "seatgoblin-cli", ["discover", "--help"]);
    assert.equal(discoverHelp.code, 0, discoverHelp.stderr);
    for (const flag of ["--url", "--save", "--json"]) assert.ok(discoverHelp.stdout.includes(flag), flag);
    const unknown = await run(other, "seatgoblin-cli", ["nope"]);
    assert.equal(unknown.code, 1);
    assert.ok(unknown.stderr.startsWith('Error: unknown command "nope"'), unknown.stderr);

    const ops = await run(other, "seatgoblin-cli", ["ops", "providers", "list"]);
    assert.equal(ops.code, 0, ops.stderr);
    assert.equal(JSON.parse(ops.stdout).ok, true);

    const usage = await run(other, "seatgoblin-cli", ["login"]);
    assert.equal(usage.code, 1);
    assert.ok(usage.stderr.includes("usage: seatgoblin-cli login --provider <name>"), usage.stderr);
    const book = await run(watch, "seatgoblin-cli", ["book", "--help"]);
    assert.ok(book.stdout.startsWith("usage: seatgoblin-cli book --shop <id>"), book.stdout);
    assert.ok(book.stdout.includes("(seatgoblin-cli discover prints them)"), book.stdout);

    const session = path.join(watch, "tabelog.session.json");
    const saved = await run(other, "seatgoblin-cli", [
      "login",
      "--provider",
      "tabelog",
      "--config",
      path.join(watch, "config.json"),
      "--cookies",
      "a=b",
    ]);
    assert.equal(saved.code, 0, saved.stderr);
    assert.equal(fs.statSync(session).mode & 0o777, 0o600);
    assert.equal(
      (await run(other, "seatgoblin-cli", ["login", "--provider", "tabelog", "--config", path.join(watch, "config.json"), "--logout"]))
        .code,
      0,
    );
    assert.equal(fs.existsSync(session), false);

    const missing = await run(watch, "seatgoblin-cli", ["book", "--shop", "nope", "--date", DATE, "--epoch", String(EPOCH)]);
    assert.equal(missing.code, 1);
    assert.ok(missing.stderr.includes('unknown shop "nope"'), missing.stderr);

    const probe = await run(watch, "seatgoblin-cli", ["discover", "--shop", "fake-shop", "--date", DATE, "--party", "2"]);
    assert.equal(probe.code, 0, probe.stderr);
    assert.equal(
      fs.existsSync(path.join(watch, "data", `discover-fake-shop-${DATE}.json`)),
      true,
      "the report lands in the config directory",
    );
  });

  await t.test("installed URL discovery is config-free JSON and writes only with --save", async () => {
    const result = await run(other, "seatgoblin-cli", [
      "discover",
      "--url",
      "https://www.tablecheck.com/en/shops/fake-shop/reserve",
      "--date",
      DATE,
      "--party",
      "2",
      "--json",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    const answer = JSON.parse(result.stdout);
    assert.equal(answer.version, 1);
    assert.equal(answer.ok, true);
    assert.equal(answer.operation, "discover");
    assert.equal(answer.data.shop, "fake-shop");
    assert.equal(answer.data.locale, "en");
    assert.deepEqual(
      answer.data.slots.map((slot) => slot.epoch),
      [EPOCH],
    );
    assert.equal(answer.data.saved, undefined);
    assert.equal(fs.existsSync(path.join(other, "config.json")), false);
    assert.equal(fs.existsSync(path.join(other, "state.json")), false);
    assert.equal(fs.existsSync(path.join(other, "claims")), false);
    assert.equal(fs.existsSync(path.join(other, "data")), false);
  });

  await t.test("installed setup prints a draft without a config or a request", async () => {
    const help = await run(other, "seatgoblin-cli", ["setup", "--help"]);
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout, /^usage: seatgoblin-cli setup <url>/);

    const requests = hub.requests.length;
    const result = await run(other, "seatgoblin-cli", [
      "setup",
      "https://www.tablecheck.com/en/shops/fake-shop/reserve",
      "--date",
      DATE,
      "--party",
      "2",
      "--timezone",
      "Asia/Tokyo",
    ]);
    assert.equal(result.code, 0, result.stderr);
    const answer = JSON.parse(result.stdout);
    assert.equal(answer.ok, true);
    assert.equal(answer.operation, "setup");
    assert.equal(answer.data.draft.provider, "tablecheck");
    assert.equal(answer.data.draft.partySize, 2);
    assert.deepEqual(answer.data.draft.targets, [{ date: DATE }]);
    assert.equal(hub.requests.length, requests, "offline setup asked a provider");
    assert.equal(fs.existsSync(path.join(other, "config.json")), false);
    assert.equal(fs.existsSync(path.join(other, "state.json")), false);
  });

  await t.test("the .env beside the config was never read", () => {
    assert.deepEqual(
      hub.requests.filter((request) => request.url === "/env-webhook"),
      [],
      "a run posted to the .env webhook",
    );
    assert.doesNotMatch(fs.readFileSync(path.join(watch, "watcher.log"), "utf8"), /"event":"booking-/, "a run started a checkout");
  });

  await t.test("no bin wrote into the installed package", () => {
    assert.deepEqual(
      files(installed).map((file) => `${file} ${fs.statSync(path.join(installed, file)).mtimeMs}`),
      before,
    );
  });
});
