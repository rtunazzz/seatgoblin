// GMO Payment Gateway (mul-pay) card tokenization.
// The browser SDK encrypts the card with AES, wraps the key with a fixed RSA
// public key, and seals the request with SHA-1. No secret is involved, so the
// same request can be built with Node's crypto module.
import crypto from "node:crypto";
import { USER_AGENT } from "./tablecheck.mjs";

// Public key embedded in https://static.mul-pay.jp/ext/js/token.js (Multipayment.config.Pubkey).
const GMO_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAzJ6Ps4kEHAoUxWoTQM2YzvCnJrCpYo3kUKV6G8Pbl7NU1eAkF+rGKhGQVOqULbOa7bS+67txfK+p+WhYIVpxoCzkL9rFKKSb1qeW+phosmN3sXYo0IUa658adLvvpPzpwAqqTu+WNiANZrlstuCC2/dRBwGVl9i8W1pxJZbz2j2lPD7G/jxnqWgfDw+d/EXUAKazS/G6Dk+WoZkmTqkIzsJij5QX4xqmXbdyfsj6BXfmBS1RLAsngJ8bxtshRY9uQ6faSCuTaEF5l38Qh9HhXBoFB+MsOKQ4biUwgW/WaFc5KZ75VDFadrJtUn+5XOlY+iXIQhgdp/zewoZda0rGnQIDAQAB";

const PEM = `-----BEGIN PUBLIC KEY-----\n${GMO_PUBLIC_KEY.match(/.{1,64}/g).join("\n")}\n-----END PUBLIC KEY-----`;

export const TOKEN_ENDPOINT = "https://token.mul-pay.jp/ext/api/getToken";
export const DEFAULT_CALLBACK = "SeatGoblin.gmoResponseHandler";

/** Card shape: { number, month, year, cvc, name }. */
export function gmoCard(card) {
  return {
    cardno: String(card.number).replace(/[\s-]/g, ""),
    expire: `${card.year}${String(card.month).padStart(2, "0")}`,
    securitycode: String(card.cvc),
    holdername: card.name || "",
    tokennumber: "",
  };
}

/** Build the signed token URL. Exposed for tests. */
export function buildTokenRequest({
  card,
  publicKey,
  callback = DEFAULT_CALLBACK,
  iv = crypto.randomBytes(16),
  salt = crypto.randomBytes(16),
}) {
  const plaintext = [card.cardno, card.expire, card.securitycode, card.holdername, card.tokennumber || ""].join("|");
  const aesKey = crypto.pbkdf2Sync("SecretPassphrase", salt, 100, 16, "sha1");
  const cipher = crypto.createCipheriv("aes-128-cbc", aesKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]).toString("base64");

  const keySource = `iv=${iv.toString("hex")}&salt=${salt.toString("hex")}`;
  const keyParam = crypto
    .publicEncrypt({ key: PEM, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(keySource))
    .toString("base64");

  const seal = crypto.createHash("sha1").update(`${publicKey}|${keyParam}|${encrypted}|${callback}`).digest("hex");
  const query = new URLSearchParams({
    key: keyParam,
    callback,
    publicKey,
    encrypted,
    seal,
    version: "5",
  });
  return { url: `${TOKEN_ENDPOINT}?${query}`, encrypted, keyParam, seal, iv, salt };
}

/** SHA-1 seal used by GMO; kept separate so tests can verify a captured request. */
export function gmoSeal(publicKey, keyParam, encrypted, callback) {
  return crypto.createHash("sha1").update(`${publicKey}|${keyParam}|${encrypted}|${callback}`).digest("hex");
}

function parseJsonp(body) {
  const match = body.match(/^\s*[^(\s]+\((.*)\)\s*;?\s*$/s);
  if (!match) throw new Error("unexpected GMO response");
  return JSON.parse(match[1]);
}

/**
 * Tokenize a card. Returns the parsed GMO payload:
 * { resultCode, tokenObject: { token, maskedCardNo, ... } }.
 * `resultCode` is "000" on success.
 */
export async function tokenizeCard({ card, publicKey, timeoutMs = 20000, fetchImpl = fetch }) {
  const { url } = buildTokenRequest({ card, publicKey });
  const res = await fetchImpl(url, {
    headers: { "User-Agent": USER_AGENT, Referer: "https://www.tablecheck.com/" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`GMO tokenization HTTP ${res.status}`);
  return parseJsonp(await res.text());
}