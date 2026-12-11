import { PROVIDERS, detectProvider } from "./providers.mjs";
import * as resy from "./resy.mjs";
import * as pocketconcierge from "./pocketconcierge.mjs";
import {
  OperationError,
  invalid,
  missing,
  notFound,
  providerFailure,
  unsupported,
  unsupportedOption,
  validClock,
  validDate,
} from "./operations-contract.mjs";

const READ_OPERATIONS = ["venues.search", "venues.get", "availability.search"];

function venueIdentity(args) {
  try {
    if (args.id !== undefined) {
      if (!/^\d+$/.test(args.id)) throw invalid("--id must be a numeric Resy venue id");
      return resy.parseShop({ shop: args.id });
    }
    if (args.slug !== undefined) {
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(args.slug)) throw invalid("--slug must be a Resy venue slug");
      return resy.parseShop({ shop: `https://resy.com/venues/${args.slug}` });
    }
    return resy.parseShop({ shop: args.url });
  } catch (err) {
    if (err instanceof OperationError) throw err;
    throw invalid("invalid Resy venue selector");
  }
}

function availabilityTarget(args) {
  if (!validDate(args.date)) throw invalid("--date must be a real date in YYYY-MM-DD form");
  if (!/^\d+$/.test(args.party)) throw invalid("--party must be an integer from 1 to 20");
  const party = Number(args.party);
  if (party < 1 || party > 20) throw invalid("--party must be an integer from 1 to 20");
  for (const key of ["after", "before"]) {
    if (args[key] !== undefined && !validClock(args[key])) throw invalid(`--${key} must be HH:MM`);
  }
  if (args.after && args.before && args.after >= args.before) throw invalid("--after must be earlier than --before");
  return { date: args.date, after: args.after, before: args.before };
}

const adapters = {
  resy: {
    "venues.search": {
      options: { query: "string" },
      required: ["query"],
      limitations: [resy.SEARCH_LIMITATION],
      run(args) {
        if (!args.query.trim()) throw invalid("--query must not be empty");
        return resy.searchVenues(args.query.trim());
      },
    },
    "venues.get": {
      options: { id: "string", slug: "string", url: "string" },
      oneOf: ["id", "slug", "url"],
      limitations: [resy.SLUG_LOOKUP_LIMITATION],
      async run(args) {
        const venue = await resy.getVenue(venueIdentity(args));
        if (!venue) throw notFound();
        return { venue };
      },
    },
    "availability.search": {
      options: { id: "string", slug: "string", url: "string", date: "string", party: "string", after: "string", before: "string" },
      required: ["date", "party"],
      oneOf: ["id", "slug", "url"],
      run(args) {
        const shop = { ...venueIdentity(args), partySize: Number(args.party) };
        const target = availabilityTarget(args);
        return resy.availabilityDetails(shop, target);
      },
    },
  },
  pocketconcierge: pocketconcierge.operations,
};

export function hasOperation(operation) {
  return operation === "providers.list" || READ_OPERATIONS.includes(operation);
}

export function optionsFor(operation) {
  if (operation === "providers.list") return {};
  const options = { provider: "string" };
  for (const provider of Object.values(adapters)) {
    Object.assign(options, provider[operation]?.options || {});
  }
  return options;
}

function capabilities(provider) {
  return Object.fromEntries(
    READ_OPERATIONS.map((operation) => {
      const capability = adapters[provider]?.[operation];
      return [
        operation,
        capability
          ? {
              supported: true,
              options: Object.keys(capability.options),
              ...(capability.limitations ? { limitations: capability.limitations } : {}),
            }
          : { supported: false },
      ];
    }),
  );
}

function providerFor(operation, args) {
  if (args.provider && !Object.hasOwn(PROVIDERS, args.provider)) throw invalid("unknown provider");
  const detected = args.url === undefined ? null : detectProvider(args.url);
  if (args.provider && detected && args.provider !== detected) {
    throw invalid("--provider conflicts with the venue URL");
  }
  if (operation === "venues.search" && !args.provider) throw missing("--provider is required for venue search");
  const provider = args.provider || detected;
  if (!provider) throw missing("--provider is required unless --url identifies a known provider");
  return provider;
}

export async function execute(operation, args) {
  if (operation === "providers.list") {
    return {
      providers: Object.keys(PROVIDERS).map((provider) => ({ provider, capabilities: capabilities(provider) })),
    };
  }

  const provider = providerFor(operation, args);
  const capability = adapters[provider]?.[operation];
  if (!capability) throw unsupported(provider, operation);
  for (const option of Object.keys(args)) {
    if (option !== "provider" && !Object.hasOwn(capability.options, option)) throw unsupportedOption(provider, `--${option}`);
  }
  for (const option of capability.required || []) {
    if (args[option] === undefined) throw missing(`--${option} is required`);
  }
  if (capability.oneOf) {
    const selected = capability.oneOf.filter((option) => args[option] !== undefined);
    if (!selected.length) throw missing(`exactly one of ${capability.oneOf.map((option) => `--${option}`).join(", ")} is required`);
    if (selected.length > 1) throw invalid("venue selectors are mutually exclusive");
  }

  try {
    return { provider, ...(await capability.run(args)) };
  } catch (err) {
    if (err instanceof OperationError) throw err;
    throw providerFailure();
  }
}
