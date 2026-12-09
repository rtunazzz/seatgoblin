// Save a signed-in session for a provider. HTTP only: providers that expose a
// login endpoint take credentials; cookie-walled providers take a pasted
// Cookie header. The watcher never opens a browser to log in.
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { PROVIDERS } from "../src/providers.mjs";
import { clearSession, loadSession as readSession, saveSession } from "../src/auth.mjs";

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
};
const has = (name) => args.includes(`--${name}`);

const providerName = arg("provider");
if (!providerName) {
  console.error("usage: node tools/login.mjs --provider <name> [--config config.json] [--logout]");
  console.error("providers with a login endpoint: pocketconcierge, resy");
  console.error("cookie providers: tabelog, hotpepper (use --cookies \"a=b; c=d\")");
  process.exit(1);
}

const api = PROVIDERS[providerName];
if (!api) {
  console.error(`unknown provider "${providerName}" (${Object.keys(PROVIDERS).join(", ")})`);
  process.exit(1);
}

let dir = process.cwd();
const configPath = arg("config");
if (configPath) {
  try {
    dir = loadConfig(configPath).dir;
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

if (has("logout")) {
  clearSession(dir, providerName);
  console.log(`${providerName}: session removed`);
  process.exit(0);
}

function parseCookieHeader(value) {
  const jar = {};
  for (const part of String(value || "").split(";")) {
    const pair = part.trim();
    const eq = pair.indexOf("=");
    if (eq > 0) jar[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return jar;
}

async function main() {
  const booking = api.booking;
  if (providerName === "tablecheck") {
    console.error("tablecheck needs no session (the checkout holds its own cookies)");
    process.exit(1);
  }

  const ENV_PREFIX = { pocketconcierge: "PC", resy: "RESY" };

  if (booking?.login) {
    if (has("confirm")) {
      if (!booking.confirmSignup) {
        console.error(`${providerName} has no signup confirmation`);
        process.exit(1);
      }
      const pending = readSession(dir, providerName) || { cookies: {}, csrf: null };
      const session = await booking.confirmSignup(arg("confirm"), pending);
      booking.saveLogin(dir, session);
      console.log(`${providerName}: email confirmed and session saved`);
      return;
    }

    const prefix = ENV_PREFIX[providerName] || providerName.toUpperCase();
    const email = arg("email") || process.env[`${prefix}_EMAIL`] || process.env[`${providerName.toUpperCase()}_EMAIL`];
    const password =
      arg("password") || process.env[`${prefix}_PASSWORD`] || process.env[`${providerName.toUpperCase()}_PASSWORD`];
    if (!email || !password) {
      console.error(`missing credentials: set ${prefix}_EMAIL and ${prefix}_PASSWORD`);
      process.exit(1);
    }

    if (has("signup")) {
      if (!booking.signup) {
        console.error(`${providerName} has no HTTP signup`);
        process.exit(1);
      }
      const { session } = await booking.signup({
        email,
        password,
        firstName: arg("first") || "Seat",
        lastName: arg("last") || "Goblin",
        birthday: arg("birthday") || "1990-01-01",
      });
      saveSession(dir, providerName, { ...session, pending: true });
      console.log(`${providerName}: account created for ${email}; open the confirmation email, then pass --confirm <token>`);
      return;
    }

    const session = await booking.login({ email, password });
    booking.saveLogin(dir, session);
    console.log(`${providerName}: signed in as ${email}`);
    console.log(`session: ${path.join(dir, `${providerName}.session.json`)} (0600)`);
    return;
  }

  const raw =
    arg("cookies") ||
    (arg("cookie-file") ? (await import("node:fs")).readFileSync(arg("cookie-file"), "utf8").trim() : null);
  if (!raw) {
    console.error(`usage: node tools/login.mjs --provider ${providerName} --cookies "name=value; name2=value2"`);
    console.error("Copy the Cookie request header from a signed-in browser tab on the provider's site.");
    process.exit(1);
  }
  const cookies = parseCookieHeader(raw);
  if (!Object.keys(cookies).length) {
    console.error("no cookies parsed from the value");
    process.exit(1);
  }
  saveSession(dir, providerName, { cookies });
  console.log(`${providerName}: ${Object.keys(cookies).length} cookies saved to ${path.join(dir, `${providerName}.session.json`)}`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});