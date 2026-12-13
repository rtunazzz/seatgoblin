import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { absorbCookies, cookieHeader, loadSession, parseCookieHeader, saveSession, sessionFile, clearSession } from "../src/auth.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "sg-auth-"));

test("session round-trips through a 0600 file", () => {
  const dir = tmp();
  saveSession(dir, "demo", { token: "abc", cookies: { a: "1" } });
  const file = sessionFile(dir, "demo");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const loaded = loadSession(dir, "demo");
  assert.equal(loaded.token, "abc");
  assert.deepEqual(loaded.cookies, { a: "1" });
  assert.match(loaded.savedAt, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  clearSession(dir, "demo");
  assert.equal(loadSession(dir, "demo"), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a missing or broken session file reads as null", () => {
  const dir = tmp();
  assert.equal(loadSession(dir, "missing"), null);
  fs.writeFileSync(sessionFile(dir, "broken"), "{not json");
  assert.equal(loadSession(dir, "broken"), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("cookies are merged from Set-Cookie headers", () => {
  const res = {
    headers: {
      getSetCookie: () => ["_session=abc; Path=/; HttpOnly", "ak_bmsc=def; Expires=Wed", "empty="],
    },
  };
  const jar = absorbCookies(res, {});
  assert.deepEqual(jar, { _session: "abc", ak_bmsc: "def", empty: "" });
  assert.equal(cookieHeader(jar), "_session=abc; ak_bmsc=def; empty=");
  assert.equal(cookieHeader(null), "");
});

test("a later Set-Cookie replaces an earlier value and attributes are ignored", () => {
  const response = (...lines) => ({ headers: { getSetCookie: () => lines } });
  const jar = absorbCookies(response("session=1; Path=/; Secure; HttpOnly", " __cf_bm = abc "), {});
  absorbCookies(response("session=2; Expires=Wed, 09 Dec 2026 03:03:28 GMT"), jar);
  assert.deepEqual(jar, { session: "2", __cf_bm: "abc" });
});

test("a pasted Cookie header parses into a jar", () => {
  assert.deepEqual(parseCookieHeader(" a=1; b=x=y ;; =skip; c="), { a: "1", b: "x=y", c: "" });
});
