// Save a signed-in session for a provider. HTTP only: providers that expose a
// login endpoint take credentials; cookie-walled providers take a pasted
// Cookie header. The watcher never opens a browser to log in.
import fs from "node:fs";
import { cliArgs, loadConfigOrExit } from "../src/cli.mjs";
import { PROVIDERS } from "../src/providers.mjs";
import { LOGIN } from "../src/commands.mjs";
import { clearSession, loadSession as readSession, parseCookieHeader, saveSession } from "../src/auth.mjs";

const names = (kind) =>
  Object.keys(PROVIDERS)
    .filter((name) => PROVIDERS[name].signIn === kind)
    .join(", ");

const USAGE = `
usage: ${LOGIN} --provider <name> [--config config.json] [options]

Saves a signed-in session to <config dir>/<provider>.session.json (mode 0600).
No browser: credential providers log in over HTTP, cookie providers take a
Cookie header you copy from a signed-in browser tab.

  --provider <name>      ${names("credentials")} (credentials) or ${names("cookies")} (cookies)
  --config <file>        put the session next to this config (default: current directory)
  --email, --password    credentials; or set <PROVIDER>_EMAIL / <PROVIDER>_PASSWORD
  --cookies "<a=b; c=d>" the Cookie request header, for cookie providers
  --cookie-file <file>   read that header from a file instead
  --signup               create an account (with --first, --last, --birthday)
  --confirm <token>      finish a signup with the emailed confirmation token
  --logout               delete the saved session
  -h, --help             show this help`;

const args = cliArgs(
  {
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
  },
  USAGE,
);

const providerName = args.provider;
if (!providerName) {
  console.error(`Error: --provider is required\n${USAGE}`);
  process.exit(1);
}

const api = PROVIDERS[providerName];
if (!api) {
  console.error(`Error: unknown provider "${providerName}"; one of: ${Object.keys(PROVIDERS).join(", ")}`);
  process.exit(1);
}

const dir = args.config ? loadConfigOrExit(args.config).dir : process.cwd();

if (args.logout) {
  clearSession(dir, providerName);
  console.log(`${providerName}: session removed`);
  process.exit(0);
}

if (!api.signIn) {
  console.error(
    `Error: ${api.label} has no sign-in; watching it needs no session. Sign-in providers: ${names("credentials")}, ${names("cookies")}`,
  );
  process.exit(1);
}

async function main() {
  const booking = api.booking;
  if (api.signIn === "credentials") {
    if (args.confirm !== undefined) {
      if (!booking.confirmSignup) {
        console.error(`Error: ${api.label} has no signup confirmation`);
        process.exit(1);
      }
      const pending = readSession(dir, providerName) || { cookies: {}, csrf: null };
      const session = await booking.confirmSignup(args.confirm, pending);
      saveSession(dir, providerName, session);
      console.log(`${providerName}: email confirmed and session saved`);
      return;
    }

    const prefix = api.envPrefix || providerName.toUpperCase();
    const email = args.email || process.env[`${prefix}_EMAIL`];
    const password = args.password || process.env[`${prefix}_PASSWORD`];
    if (!email || !password) {
      console.error(`Error: missing credentials; set ${prefix}_EMAIL and ${prefix}_PASSWORD, or pass --email and --password`);
      process.exit(1);
    }

    if (args.signup) {
      if (!booking.signup) {
        console.error(`Error: ${api.label} has no HTTP signup`);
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
    const file = saveSession(dir, providerName, session);
    console.log(`${providerName}: signed in as ${email}`);
    console.log(`session: ${file} (0600)`);
    return;
  }

  const raw = args.cookies || (args["cookie-file"] ? fs.readFileSync(args["cookie-file"], "utf8").trim() : null);
  if (!raw) {
    console.error(`Error: ${api.label} takes cookies: ${LOGIN} --provider ${providerName} --cookies "name=value; name2=value2"`);
    console.error("Sign in on the site, open the browser's network tab, and copy the Cookie request header of any page request.");
    process.exit(1);
  }
  const cookies = parseCookieHeader(raw);
  if (!Object.keys(cookies).length) {
    console.error('Error: no cookies found in that value; it should look like "name=value; name2=value2"');
    process.exit(1);
  }
  const file = saveSession(dir, providerName, { cookies });
  console.log(`${providerName}: ${Object.keys(cookies).length} cookies saved to ${file}`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
