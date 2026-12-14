import { parseArgs } from "node:util";
import { validateConfig } from "../src/config.mjs";
import { PROVIDERS, detectProvider, providerUrl } from "../src/providers.mjs";
import { execute } from "../src/operations.mjs";
import { invalid, providerSchema, reportFailure, success } from "../src/operations-contract.mjs";
import { validTimezone } from "../src/time.mjs";
import { SETUP } from "../src/commands.mjs";

const USAGE = `usage: ${SETUP} <url> (--date YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD | --days N) [options]

Build one validated shops[] entry from a provider URL. Prints JSON.
Offline unless --probe is given.

  --date <date>       watch one exact date
  --from <date>       first date of an inclusive range (requires --to)
  --to <date>         last date of an inclusive range (requires --from)
  --days <n>          rolling window of N days
  --party <n>         party size (default: 1)
  --after <HH:MM>     include slots at or after this local time
  --before <HH:MM>    exclude slots at or after this local time
  --name <name>       display name (default: provider id, or probe name)
  --timezone <zone>   venue IANA timezone; never guessed from a URL
  --course <id>       Hot Pepper (required) or Pocket Concierge (optional) course
  --times <HH:MM>     Hot Pepper arrival time; repeat to select several
  --access-key <key>  Guestplan widget access key
  --venue-id <id>     Guestplan numeric venue id (not present in its widget URL)
  --probe             enrich name/url/timezone through anonymous venues get
  -h, --help          show this help

Nesnězeno has no dates: omit all target flags. Errors use the ops exit codes.`;

function parse(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        date: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        days: { type: "string" },
        party: { type: "string" },
        after: { type: "string" },
        before: { type: "string" },
        name: { type: "string" },
        timezone: { type: "string" },
        course: { type: "string" },
        times: { type: "string", multiple: true },
        "access-key": { type: "string" },
        "venue-id": { type: "string" },
        probe: { type: "boolean" },
      },
    });
  } catch (err) {
    throw invalid(err.message);
  }
  if (parsed.positionals.length !== 1) throw invalid("expected exactly one provider URL");
  return { ...parsed.values, url: parsed.positionals[0] };
}

function validate(raw, error = (err) => invalid(err.message)) {
  try {
    return validateConfig({ shops: [raw] }, process.cwd()).shops[0];
  } catch (err) {
    throw error(err);
  }
}

function identifies(provider, raw) {
  try {
    PROVIDERS[provider].parseShop(raw);
    return true;
  } catch {
    return false;
  }
}

// Provider responses are projected to three bounded fields, never copied into
// the result wholesale. An absent field leaves the offline value in place.
function probedText(value, field, maxLength) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > maxLength) throw providerSchema();
  if (field === "timezone" && !validTimezone(value)) throw providerSchema();
  return value;
}

async function draft(args) {
  const { provider, url } = providerUrl(args.url);
  const raw = { provider, shop: args["venue-id"] ?? url };
  for (const key of ["name", "timezone", "course", "times"]) {
    if (args[key] !== undefined) raw[key] = args[key];
  }
  if (args["access-key"] !== undefined) raw.accessKey = args["access-key"];
  if (args.party !== undefined) raw.partySize = Number(args.party);
  // --venue-id stands in for a URL that does not name the venue, as Guestplan's widget URL does not.
  if (args["venue-id"] !== undefined && identifies(provider, { ...raw, shop: url })) {
    throw invalid(`--venue-id is not a ${provider} setup option: the URL names the venue`);
  }

  const hasTarget = ["date", "from", "to", "days", "after", "before"].some((key) => args[key] !== undefined);
  if (hasTarget) {
    const target = {};
    for (const key of ["date", "from", "to", "after", "before"]) {
      if (args[key] !== undefined) target[key] = args[key];
    }
    if (args.days !== undefined) target.days = Number(args.days);
    raw.targets = [target];
  } else if (PROVIDERS[provider].dateless) {
    raw.targets = [];
  }

  const shop = validate(raw);
  // A provider's parseShop keeps only the fields it reads, so one it dropped is an option it does not take.
  for (const [option, key] of [["course", "course"], ["times", "times"], ["access-key", "accessKey"]]) {
    if (args[option] !== undefined && shop[key] === undefined) throw invalid(`--${option} is not a ${provider} setup option`);
  }

  let probe;
  let limitations = [];
  if (args.probe) {
    const answer = await execute("venues.get", { provider, url: raw.shop });
    const venue = answer.venue;
    if (!venue || typeof venue !== "object" || Array.isArray(venue)) throw providerSchema();
    const values = {
      name: probedText(venue.name, "name", 200),
      url: probedText(venue.url, "url", 2048),
      timezone: probedText(venue.timezone, "timezone", 100),
    };
    if (values.url) {
      if (detectProvider(values.url) !== provider) throw providerSchema();
      raw.shop = values.url;
    }
    if (values.name && args.name === undefined) raw.name = values.name;
    if (values.timezone && args.timezone === undefined) raw.timezone = values.timezone;
    validate(raw, providerSchema);
    probe = {
      enriched: Object.keys(values).filter((key) => values[key] !== null),
      missing: Object.keys(values).filter((key) => values[key] === null),
    };
    limitations = answer.limitations || [];
  }

  // The draft carries only what the command or the probe supplied, so a
  // config's global partySize, locale and timezone still apply to it.
  const needs = [];
  if (!PROVIDERS[provider].timezone && raw.timezone === undefined) {
    needs.push({
      field: "timezone",
      message: "Set the venue's IANA timezone, or a global timezone in config; otherwise watch uses its configured fallback.",
    });
  }

  return {
    draft: raw,
    needs,
    limitations,
    ...(probe && { probe }),
  };
}

const argv = process.argv.slice(2);
if (argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

try {
  const args = parse(argv);
  const data = await draft(args);
  process.stdout.write(`${JSON.stringify(success("setup", data))}\n`);
} catch (err) {
  reportFailure("setup", err);
}
