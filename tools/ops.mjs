import { execute, hasOperation, optionsFor, repeats } from "../src/operations.mjs";
import { EXIT, OperationError, failure, invalid, success } from "../src/operations-contract.mjs";
import { OPS } from "../src/commands.mjs";

function parse(argv) {
  const candidate = argv.length >= 2 ? `${argv[0]}.${argv[1]}` : null;
  if (!hasOperation(candidate)) {
    throw invalid("expected providers list, venues search, venues get, or availability search (see --help)");
  }
  const grammar = optionsFor(candidate);
  // The provider may be named anywhere on the line; it decides which options repeat.
  const namedAt = argv.indexOf("--provider");
  const provider = namedAt < 0 ? argv.find((token) => token.startsWith("--provider="))?.slice(11) : argv[namedAt + 1];
  const options = {};
  for (let i = 2; i < argv.length; i++) {
    const token = argv[i];
    const match = /^--([a-z][a-z0-9-]*)(?:=(.*))?$/.exec(token);
    if (!match) throw invalid(`invalid argument for ${candidate}`);
    const [, name, inline] = match;
    if (!Object.hasOwn(grammar, name)) throw invalid(`unknown option --${name} for ${candidate}`);
    // A "string[]" option may repeat and reaches the provider as an array; any other option is given once.
    const repeated = Object.hasOwn(options, name);
    if (repeated && !repeats(candidate, provider, name)) throw invalid(`--${name} was provided more than once`);
    const value = inline === undefined ? argv[++i] : inline;
    if (value === undefined || value.startsWith("--") || !value.length) throw invalid(`--${name} requires a value`);
    options[name] = repeats(candidate, provider, name) ? [...(options[name] ?? []), value] : value;
  }
  return { operation: candidate, options };
}

const USAGE = `usage: ${OPS} <command> [--option value ...]

Read-only provider queries; prints one JSON object. Reference: https://rtunazzz.github.io/seatgoblin/cli/

  providers list
  venues search        --provider <name> [--query TEXT] ...
  venues get           --url URL | --provider <name> --id ID | --slug SLUG
  availability search  <venue selector> --date YYYY-MM-DD --party N [--after HH:MM] [--before HH:MM]

"providers list" shows the options each provider accepts.`;

const argv = process.argv.slice(2);
if (argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

let operation = null;
try {
  const parsed = parse(argv);
  operation = parsed.operation;
  const data = await execute(operation, parsed.options);
  process.stdout.write(`${JSON.stringify(success(operation, data))}\n`);
} catch (err) {
  const result = failure(operation, err);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = err instanceof OperationError ? err.exit : EXIT.INTERNAL;
  if (!(err instanceof OperationError)) process.stderr.write("internal error\n");
}
