// The checkout claim. One file per config directory that only one process can
// create, so every watcher and manual `book --pay` run on that config checks
// out one at a time. Unlike a lock it is never released by a death: a crash
// mid-checkout leaves the claim behind, which is the fail-closed answer. Only a
// definite nothing-was-paid exit deletes it; anything else waits for a human.
import fs from "node:fs";
import path from "node:path";

const MAX_CHECKOUT_MS = 20 * 60 * 1000;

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

// 3 and 4 are definitely unpaid and release the claim; 0 keeps it as `booked`
// (or `held` for a hold-only run); anything else, a signal (null) included,
// keeps it as `unknown`.
function settleStatus(code, pay) {
  if (code === 3 || code === 4) return null;
  if (code === 0) return pay ? "booked" : "held";
  return "unknown";
}

/** The checkout claim of the config whose state file is `stateFile`. */
export function openCheckoutClaim(stateFile) {
  const file = path.join(path.dirname(canonicalStateFile(stateFile)), "claims", "checkout.json");
  // The claim this process created, so it never settles one another process took since.
  let owned = null;
  const ours = (held) => owned && held?.pid === owned.pid && held?.startedAt === owned.startedAt;
  return {
    file,
    /** Create the claim; false when one already exists. `record` may override the defaults. */
    take(record) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const body = { pid: process.pid, startedAt: new Date().toISOString(), status: "started", ...record };
      try {
        fs.writeFileSync(file, JSON.stringify(body, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        owned = body;
        return true;
      } catch (err) {
        if (err.code === "EEXIST") return false;
        // Anything else is not proof the claim is free: refuse to check out.
        throw new Error(`cannot claim ${file}: ${err.message}`);
      }
    },
    /**
     * The claim on disk, or null. The content is diagnostic only; the file's
     * existence is the claim, so a truncated or hand-edited one still blocks.
     */
    read() {
      let text;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (err) {
        if (err.code === "ENOENT") return null;
        throw err;
      }
      try {
        return JSON.parse(text);
      } catch {
        return {};
      }
    },
    /** Settle the claim this process took by its checkout's exit code; any other claim is left alone. */
    settle(code, pay) {
      const held = this.read();
      if (!ours(held)) return;
      owned = null;
      const status = settleStatus(code, pay);
      if (!status) return fs.rmSync(file, { force: true });
      fs.writeFileSync(file, JSON.stringify({ ...held, status, exitCode: code }, null, 2) + "\n", { mode: 0o600 });
    },
    /** Drop the claim this process took before any checkout started. */
    release() {
      if (ours(this.read())) fs.rmSync(file, { force: true });
      owned = null;
    },
    /** True when the claim is a checkout still running in a live process. */
    running(held, now = Date.now()) {
      if (held?.status !== "started" || !Number.isSafeInteger(held.pid) || held.pid <= 0) return false;
      // No checkout outlives the 10-minute 3-D Secure wait, so an older claim's pid
      // is a reused one (after a crash or reboot), not the checkout. A pid we may
      // not signal (EPERM) is another user's process, never ours.
      if (!(now - Date.parse(held.startedAt) < MAX_CHECKOUT_MS)) return false;
      try {
        process.kill(held.pid, 0);
        return true;
      } catch {
        return false;
      }
    },
  };
}
