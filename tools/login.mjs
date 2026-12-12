// Save a signed-in session for a provider. HTTP only: providers that expose a
// login endpoint take credentials; cookie-walled providers take a pasted
// Cookie header. The watcher never opens a browser to log in.
import fs from "node:fs";
import { cliArgs, loadConfigOrExit } from "../src/cli.mjs";
import { PROVIDERS } from "../src/providers.mjs";
import { clearSession, loadSession as readSession, parseCookieHeader, saveSession } from "../src/auth.mjs";

const args = cliArgs({
  provider: { type: "string" },
  config: { type: "string" },
  logout: { type: "boolean", default: false },
  confirm: { type: "string" },
  signup: { type: "boolean", default: false },
  email: { type: "string" },
  password: { type: "string" },
  first: { type: "string", default: "Seat" },
  last: { type: "string", default: "Goblin" },
  birthday: { type: "string", default: "1990-01-01" },
  cookies: { type: "string" },
  "cookie-file": { type: "string" },
});

const providerName = args.provider;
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

const dir = args.config ? loadConfigOrExit(args.config).dir : process.cwd();

if (args.logout) {
  clearSession(dir, providerName);
  console.log(`${providerName}: session removed`);
  process.exit(0);
}

async function main() {
  const booking = api.booking;
  if (providerName === "tablecheck") {
    console.error("tablecheck needs no session (the checkout holds its own cookies)");
    process.exit(1);
  }

  const ENV_PREFIX = { pocketconcierge: "PC", resy: "RESY" };

  if (booking?.login) {
    if (args.confirm !== undefined) {
      if (!booking.confirmSignup) {
        console.error(`${providerName} has no signup confirmation`);
        process.exit(1);
      }
      const pending = readSession(dir, providerName) || { cookies: {}, csrf: null };
      const session = await booking.confirmSignup(args.confirm, pending);
      booking.saveLogin(dir, session);
      console.log(`${providerName}: email confirmed and session saved`);
      return;
    }

    const prefix = ENV_PREFIX[providerName] || providerName.toUpperCase();
    const email = args.email || process.env[`${prefix}_EMAIL`] || process.env[`${providerName.toUpperCase()}_EMAIL`];
    const password =
      args.password || process.env[`${prefix}_PASSWORD`] || process.env[`${providerName.toUpperCase()}_PASSWORD`];
    if (!email || !password) {
      console.error(`missing credentials: set ${prefix}_EMAIL and ${prefix}_PASSWORD`);
      process.exit(1);
    }

    if (args.signup) {
      if (!booking.signup) {
        console.error(`${providerName} has no HTTP signup`);
        process.exit(1);
      }
      const session = await booking.signup({
        email,
        password,
        firstName: args.first,
        lastName: args.last,
        birthday: args.birthday,
      });
      saveSession(dir, providerName, { ...session, pending: true });
      console.log(`${providerName}: account created for ${email}; open the confirmation email, then pass --confirm <token>`);
      return;
    }

    const session = await booking.login({ email, password });
    const file = booking.saveLogin(dir, session);
    console.log(`${providerName}: signed in as ${email}`);
    console.log(`session: ${file} (0600)`);
    return;
  }

  const raw = args.cookies || (args["cookie-file"] ? fs.readFileSync(args["cookie-file"], "utf8").trim() : null);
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
  const file = saveSession(dir, providerName, { cookies });
  console.log(`${providerName}: ${Object.keys(cookies).length} cookies saved to ${file}`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});