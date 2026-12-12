// Start-up shared by the command-line entry points: flags, config, and shop.
import { parseArgs } from "node:util";
import { loadConfig } from "./config.mjs";

function exit(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

/**
 * The flags `options` names; an unknown flag, a stray argument, or a missing
 * value exits. `--help` prints `usage` and exits.
 */
export function cliArgs(options, usage) {
  let values;
  try {
    values = parseArgs({ options: { ...options, help: { type: "boolean", short: "h" } }, strict: true }).values;
  } catch (err) {
    exit(`${err.message}\nRun with --help for usage.`);
  }
  if (values.help) {
    console.log(usage.trim());
    process.exit(0);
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

/** The configured shop with id `id`, or the first one when none is named. */
export function pickShop(cfg, id = cfg.shops[0].shop) {
  const shop = cfg.shops.find((s) => s.shop === id);
  if (!shop) exit(`unknown shop "${id}" (configured: ${cfg.shops.map((s) => s.shop).join(", ")})`);
  return shop;
}
