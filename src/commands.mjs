// Hints and usage lines name commands the way they are reached where this
// package sits: by bin name inside node_modules, by path in a checkout.
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const installed = path.basename(path.dirname(root)) === "node_modules";
const command = (bin, file) => (installed ? bin : `bun ${file}`);

export const CONFIG_EXAMPLE = path.join(root, "config.example.json");
export const WATCH = command("seatgoblin", "src/watch.mjs");
export const BOOK = command("seatgoblin-cli book", "src/book.mjs");
export const LOGIN = command("seatgoblin-cli login", "tools/login.mjs");
export const OPS = command("seatgoblin-cli ops", "tools/ops.mjs");
export const DISCOVER = command("seatgoblin-cli discover", "tools/discover.mjs");
export const DASHBOARD = command("seatgoblin-cli dashboard", "tools/cli.mjs dashboard");
export const HOST = command("seatgoblin-cli host", "tools/cli.mjs host");
export const SETUP = command("seatgoblin-cli setup", "tools/setup.mjs");
