// Session files for signed-in providers. One JSON file per provider under the
// config directory, written 0600 like state.json. Nothing here knows what a
// session contains; each provider owns its shape.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Replace `file` in one rename, so a reader never sees half of it. */
export function writeFileAtomic(file, data, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export function sessionFile(dir, provider) {
  return path.join(dir, `${provider}.session.json`);
}

export function loadSession(dir, provider) {
  try {
    const raw = JSON.parse(fs.readFileSync(sessionFile(dir, provider), "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

export function saveSession(dir, provider, data) {
  const file = sessionFile(dir, provider);
  writeFileAtomic(file, JSON.stringify({ ...data, savedAt: new Date().toISOString() }, null, 2) + "\n");
  return file;
}

export function clearSession(dir, provider) {
  fs.rmSync(sessionFile(dir, provider), { force: true });
}

function setCookie(jar, raw) {
  const pair = raw.trim();
  const eq = pair.indexOf("=");
  if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
}

/** Merge Set-Cookie headers into a plain `{ name: value }` jar. */
export function absorbCookies(res, jar) {
  for (const header of res.headers.getSetCookie()) setCookie(jar, header.split(";")[0]);
  return jar;
}

/** A pasted `Cookie:` header value as a jar. */
export function parseCookieHeader(value) {
  const jar = {};
  for (const pair of String(value).split(";")) setCookie(jar, pair);
  return jar;
}

export function cookieHeader(jar) {
  return Object.entries(jar ?? {})
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}