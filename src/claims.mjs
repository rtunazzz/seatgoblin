// The checkout claim. One file per config directory that only one process can
// create, so every watcher and manual `book --pay` run on that config checks
// out one at a time. Unlike a lock it is never released by a death: a crash
// mid-checkout leaves the claim behind, which is the fail-closed answer. Only a
// definite nothing-was-paid exit deletes it; anything else waits for a human.
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./auth.mjs";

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

// Linux's start tick distinguishes a child from a later process reusing its pid.
// A zombie is dead even though kill(pid, 0) still accepts it.
function kernelStart(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    return fields[0] === "Z" ? null : fields[19] || null;
  } catch {
    // Without procfs the caller can still use kill(pid, 0), without a start tick.
    return undefined;
  }
}

function processMatches(pid, started) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const actual = kernelStart(pid);
  if (actual === null) return false;
  if (actual !== undefined) return started === undefined || actual === started;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // The process exists but is not ours to signal. Keep it fail-closed.
    return err.code === "EPERM";
  }
}

// 3 and 4 are definitely unpaid and release the claim; 0 keeps it as `booked`,
// `held` for a real hold, or `prepared` for a read-only prepare; anything else,
// a signal (null) included, keeps it as `unknown`.
function settleStatus(code, pay, held) {
  if (code === 3 || code === 4) return null;
  if (code === 0) return pay ? "booked" : held ? "held" : "prepared";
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
      const ownerStart = kernelStart(body.pid);
      if (ownerStart) body.ownerStart = ownerStart;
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
    /** Turn this process's new, unstarted claim into a recovered unknown payment. */
    convert(record) {
      const held = this.read();
      // Conversion happens before a child can annotate the claim, so every
      // field must still be exactly the one this process created.
      if (!owned || JSON.stringify(held) !== JSON.stringify(owned)) return false;
      const body = { ...held, ...record, pid: null, startedAt: record.startedAt, status: "unknown" };
      delete body.ownerStart;
      const text = JSON.stringify(body, null, 2) + "\n";
      owned = null;
      writeFileAtomic(file, text);
      // A deletion or replacement during the write refuses checkout too. Never
      // release here: an uncertain claim must not become a free checkout window.
      return JSON.stringify(this.read()) === JSON.stringify(body);
    },
    /** Record the spawned checkout under this process's claim, without replacing another owner's. */
    attach(childPid) {
      const held = this.read();
      if (!ours(held) || !Number.isSafeInteger(childPid) || childPid <= 0) return false;
      const childStart = kernelStart(childPid);
      if (childStart === null) return false;
      writeFileAtomic(file, JSON.stringify({ ...held, childPid, ...(childStart !== undefined ? { childStart } : {}) }, null, 2) + "\n");
      return true;
    },
    /** Settle the claim this process took by its checkout's exit code; any other claim is left alone. */
    settle(code, pay, heldByProvider = !pay) {
      const held = this.read();
      if (!ours(held)) return;
      owned = null;
      const status = settleStatus(code, pay, heldByProvider);
      if (!status) return fs.rmSync(file, { force: true });
      writeFileAtomic(file, JSON.stringify({ ...held, status, exitCode: code }, null, 2) + "\n");
    },
    /** Drop the claim this process took before any checkout started. */
    release() {
      if (ours(this.read())) fs.rmSync(file, { force: true });
      owned = null;
    },
    /** True when the exact claiming watcher is alive, including after a status change. */
    ownerRunning(held, now = Date.now()) {
      if (!Number.isSafeInteger(held?.pid) || held.pid <= 0) return false;
      if (held.ownerStart !== undefined) return processMatches(held.pid, held.ownerStart);
      // Legacy claims have no kernel identity. Bound pid-only liveness so a
      // reused watcher pid cannot keep their alert owned forever.
      if (!(now - Date.parse(held.startedAt) < MAX_CHECKOUT_MS)) return false;
      return processMatches(held.pid);
    },
    /** True when the claim's child, or the watcher that can settle it, is still running. */
    running(held, now = Date.now()) {
      if (held?.status !== "started" || !Number.isSafeInteger(held.pid) || held.pid <= 0) return false;
      // The watcher may be SIGKILLed without its child. An exact child identity
      // stays live regardless of the parent's death or the wall-clock timeout.
      if (held.childStart !== undefined && processMatches(held.childPid, held.childStart)) return true;
      // Without a kernel start tick, bound child liveness just like a legacy
      // watcher: a reused child pid must not report running indefinitely.
      if (!(now - Date.parse(held.startedAt) < MAX_CHECKOUT_MS)) return false;
      if (held.childStart === undefined && processMatches(held.childPid)) return true;
      // A dead child with a live parent is about to be settled by that parent.
      // Without child evidence this is also the legacy claim's running check.
      return this.ownerRunning(held, now);
    },
  };
}
