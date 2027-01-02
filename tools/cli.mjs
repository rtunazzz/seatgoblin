#!/usr/bin/env -S bun --no-env-file
// seatgoblin-cli: the one-shot commands behind one bin. A subcommand runs its
// module as if it had been started directly, with the remaining arguments.
import { fileURLToPath } from "node:url";

const COMMANDS = {
  book: ["../src/book.mjs", "one checkout attempt for one slot"],
  login: ["./login.mjs", "save a signed-in provider session"],
  ops: ["./ops.mjs", "read-only provider queries as JSON"],
  discover: ["./discover.mjs", "probe a TableCheck shop's times, courses, and questions"],
  dashboard: ["../src/dashboard.mjs", "serve the read-only local operations dashboard"],
  setup: ["./setup.mjs", "turn a provider URL into a validated draft shop"],
  host: ["../src/host.mjs", "serve friends' own alert-only watch lists"],
};

const USAGE = `usage: seatgoblin-cli <command> [options]

${Object.entries(COMMANDS)
  .map(([name, [, about]]) => `  ${name.padEnd(9)} ${about}`)
  .join("\n")}

Run seatgoblin-cli <command> --help for its options. The watcher is seatgoblin.`;

const [name, ...rest] = process.argv.slice(2);
if (!name || name === "help" || name === "-h" || name === "--help") {
  (name ? console.log : console.error)(USAGE);
  process.exit(name ? 0 : 1);
}
if (!Object.hasOwn(COMMANDS, name)) {
  console.error(`Error: unknown command "${name}"\n${USAGE}`);
  process.exit(1);
}

const file = fileURLToPath(new URL(COMMANDS[name][0], import.meta.url));
process.argv = [process.argv[0], file, ...rest];
await import(file);
