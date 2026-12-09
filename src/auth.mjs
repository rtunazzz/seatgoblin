// Session files for signed-in providers. One JSON file per provider under the
// config directory, written 0600 like state.json. Nothing here knows what a
// session contains; each provider owns its shape.
import fs from "node:fs";
import path from "node:path";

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
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...data, savedAt: new Date().toISOString() }, null, 2) + "\n", {
    mode: 0o600,
  });
  fs.renameSync(tmp, file);
  return file;
}

export function clearSession(dir, provider) {
  fs.rmSync(sessionFile(dir, provider), { force: true });
}

/** Merge Set-Cookie headers into a plain `{ name: value }` jar. */
export function absorbCookies(res, jar) {
  for (const header of res.headers.getSetCookie?.() || []) {
    const pair = header.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq > 0) jar[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return jar;
}

export function cookieHeader(jar) {
  return Object.entries(jar || {})
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}