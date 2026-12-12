// One watcher per state file: a Linux abstract socket named after the state
// file's canonical path is the lock, and a pid file only says who holds it.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createHash } from "node:crypto";
import { writeFileAtomic } from "./auth.mjs";

// Held for the life of the process; the kernel releases it on exit.
let held = null;

/** The path every link to `file` resolves to, even before the file exists. */
export function canonicalStateFile(file) {
  const absolute = path.resolve(file);
  try {
    return fs.realpathSync(absolute);
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`cannot resolve ${file}: ${err.message}`);
  }

  // realpath cannot follow a dangling link. Follow that link ourselves, then
  // canonicalize its target even when the final state file does not exist yet.
  try {
    const target = fs.readlinkSync(absolute);
    return canonicalStateFile(path.resolve(path.dirname(absolute), target));
  } catch (err) {
    if (err.code !== "EINVAL" && err.code !== "ENOENT") {
      throw new Error(`cannot resolve ${file}: ${err.message}`);
    }
  }

  // Resolve every existing ancestor so directory links and relative links in a
  // missing tail still produce the same identity for every config directory.
  return path.join(canonicalStateFile(path.dirname(absolute)), path.basename(absolute));
}

/** Take the lock for `stateFile`, writing `pidFile`; resolves to the canonical state file. */
export function acquireLock(stateFile, pidFile) {
  if (process.platform !== "linux") {
    return Promise.reject(new Error(`watcher locking requires Linux abstract sockets; ${process.platform} is unsupported`));
  }
  const resolved = canonicalStateFile(stateFile);
  const address = `\0seatgoblin-${createHash("sha256").update(resolved).digest("hex")}`;
  const socket = net.createServer();

  return new Promise((resolve, reject) => {
    socket.on("error", (err) => {
      if (err.code !== "EADDRINUSE") {
        reject(new Error(`cannot acquire watcher lock: ${err.message}`));
        return;
      }
      // The pid is only diagnostic. The kernel socket alone owns the lock.
      let holder = "";
      try {
        holder = fs.readFileSync(pidFile, "utf8").trim();
      } catch {}
      reject(new Error(/^\d+$/.test(holder) ? `already running as pid ${holder}` : `already running for ${resolved}`));
    });
    socket.listen(address, () => {
      held = socket;
      socket.unref();

      // Replace stale information atomically; never unlink another lock.
      try {
        writeFileAtomic(pidFile, String(process.pid));
      } catch (err) {
        socket.close();
        reject(new Error(`cannot write ${pidFile}: ${err.message}`));
        return;
      }
      process.on("exit", () => {
        try {
          if (fs.readFileSync(pidFile, "utf8") === String(process.pid)) fs.unlinkSync(pidFile);
        } catch {}
      });
      resolve(resolved);
    });
  });
}
