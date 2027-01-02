// Start-up shared by the command-line entry points: flags, config, and shop.
import { parseArgs } from "node:util";
import { loadConfig } from "./config.mjs";
import { createNotifier, notifyTargets } from "./notify.mjs";

function exit(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

/**
 * The flags `options` names; an unknown flag, a stray argument, or a missing
 * value exits. `--help` prints `usage` and exits.
 */
export function cliArgs(options, usage) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage.trim());
    process.exit(0);
  }
  let values;
  try {
    values = parseArgs({ args, options: { ...options, help: { type: "boolean", short: "h" } }, strict: true }).values;
  } catch (err) {
    exit(`${err.message}\nRun with --help for usage.`);
  }
  return values;
}

export function loadConfigOrExit(file) {
  try {
    return loadConfig(file);
  } catch (err) {
    exit(err.message);
  }
}

/** A notifier for the config's targets; a malformed target variable exits. */
export function notifierOrExit(cfg) {
  try {
    return createNotifier(notifyTargets(cfg));
  } catch (err) {
    exit(err.message);
  }
}

/**
 * The configured shop with id `id`, or the first one when none is named;
 * `provider` narrows both. The same id may be configured on two providers, so
 * an id that matches more than one shop needs the provider.
 */
export function pickShop(cfg, id, provider) {
  const shops = cfg.shops.filter((s) => (!provider || s.provider === provider) && (id === undefined || s.shop === id));
  if (!shops.length)
    exit(
      `unknown shop "${id ?? ""}"${provider ? ` on ${provider}` : ""} (configured: ${cfg.shops.map((s) => `${s.provider}:${s.shop}`).join(", ")})`,
    );
  if (id !== undefined && shops.length > 1)
    exit(`shop "${id}" is configured on ${shops.map((s) => s.provider).join(" and ")}; pass --provider`);
  return shops[0];
}
