// A preload source as a file for --import: Bun silently skips a data: URL
// there, which would leave a child unfaked and online.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-preload-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
let count = 0;

export function preloadFile(source) {
  const file = path.join(dir, `preload-${count++}.mjs`);
  fs.writeFileSync(file, source);
  return file;
}
