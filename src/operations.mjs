import { PROVIDERS, detectProvider } from "./providers.mjs";
import { OperationError, invalid, missing, providerFailure, unsupported, unsupportedOption } from "./operations-contract.mjs";

const READ_OPERATIONS = ["venues.search", "venues.get", "availability.search"];

export function hasOperation(operation) {
  return operation === "providers.list" || READ_OPERATIONS.includes(operation);
}

export function optionsFor(operation) {
  if (operation === "providers.list") return {};
  const options = { provider: "string" };
  for (const provider of Object.values(PROVIDERS)) {
    Object.assign(options, provider.operations?.[operation]?.options);
  }
  return options;
}

/** Whether `option` repeats in `operation` for `provider`, when it is named on the command line. Without a name it does where any provider types it "string[]". */
export function repeats(operation, provider, option) {
  const own = provider && Object.hasOwn(PROVIDERS, provider) && PROVIDERS[provider].operations?.[operation]?.options[option];
  return (own ?? optionsFor(operation)[option]) === "string[]";
}

function capabilities(provider) {
  return Object.fromEntries(
    READ_OPERATIONS.map((operation) => {
      const capability = PROVIDERS[provider].operations?.[operation];
      return [
        operation,
        capability
          ? {
              supported: true,
              options: Object.keys(capability.options),
              ...(capability.limitations && { limitations: capability.limitations }),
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
  const capability = PROVIDERS[provider].operations?.[operation];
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
