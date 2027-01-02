// Web Push from hosted mode to a friend's own browsers, with built-in crypto
// only: VAPID (RFC 8292) names this server to the push service, and the
// message is encrypted for the browser alone (RFC 8291, aes128gcm, RFC 8188).
// A subscription arrives from a browser, so its endpoint is checked against
// the real push services both when it is saved and when it is sent to.
import {
  createECDH,
  createHash,
  createPrivateKey,
  createPublicKey,
  createCipheriv,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// The push services of Apple, Google, Mozilla and Microsoft: every browser
// that supports it delivers through one of them. Apple asks servers to allow
// any *.push.apple.com; Chrome's Beta, Dev and Canary use Google's staging
// host (Chromium's kPushMessagingStagingGcmEndpoint).
const PUSH_HOSTS = ["fcm.googleapis.com", "jmt17.google.com", "updates.push.services.mozilla.com"];
const SUBDOMAINS = /^[a-z0-9-]{1,63}\.(?:push\.apple\.com|notify\.windows\.com)$/;
const MAX_ENDPOINT = 2048;

// A record is at most 4096 bytes: 86 of header, the delimiter and 16 of tag leave this for the message.
export const MAX_PLAINTEXT = 4096 - 86 - 1 - 16;

const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const unb64 = (text) =>
  typeof text === "string" && /^[A-Za-z0-9_-]+={0,2}$/.test(text) ? Buffer.from(text, "base64url") : Buffer.alloc(0);

/** A push service endpoint, or null: https on the default port, no credentials, one of the known hosts. */
export function pushEndpoint(value) {
  if (typeof value !== "string" || value.length > MAX_ENDPOINT || !URL.canParse(value)) return null;
  const url = new URL(value);
  const ok =
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.hash &&
    (PUSH_HOSTS.includes(url.hostname) || SUBDOMAINS.test(url.hostname));
  return ok ? url.href : null;
}

/** Whether `p256dh` is an uncompressed P-256 point the browser can decrypt with. */
function validPoint(key) {
  if (key.length !== 65 || key[0] !== 4) return false;
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    ecdh.computeSecret(key);
    return true;
  } catch {
    return false;
  }
}

/** A browser's subscription as stored, or null when any part of it is off. */
export function subscription({ endpoint, p256dh, auth } = {}) {
  const href = pushEndpoint(endpoint);
  const point = unb64(p256dh);
  const secret = unb64(auth);
  if (!href || secret.length !== 16 || !validPoint(point)) return null;
  return { endpoint: href, p256dh: b64(point), auth: b64(secret) };
}

/**
 * This server's VAPID key pair, made once in `data`/push-key.json (0600) and
 * read from there afterwards. `id` names the pair, so a device subscribed
 * under another one is known to be unreachable. A damaged file is never
 * replaced: the error says what to do instead.
 */
export function loadPushKeys(data) {
  const file = path.join(data, "push-key.json");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    // Written whole under another name, then linked into place, which fails if another start won the race.
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(
      temp,
      JSON.stringify(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" })) + "\n",
      { mode: 0o600 },
    );
    try {
      fs.linkSync(temp, file);
    } catch (raced) {
      if (raced.code !== "EEXIST") throw raced;
    } finally {
      fs.rmSync(temp, { force: true });
    }
    text = fs.readFileSync(file, "utf8");
  }
  fs.chmodSync(file, 0o600);
  try {
    return pushKeys(JSON.parse(text));
  } catch {
    throw new Error(
      `${file} is damaged. Restore it from a backup, or delete it to make a new one: every friend then has to turn notifications on again.`,
    );
  }
}

/** A key pair from its private JWK; throws unless it is a whole P-256 key whose public half matches. */
export function pushKeys(jwk) {
  const privateKey = createPrivateKey({ key: jwk, format: "jwk" });
  const own = createPublicKey(privateKey).export({ format: "jwk" });
  if (own.crv !== "P-256" || own.x !== jwk.x || own.y !== jwk.y) throw new Error("not this key's public half");
  const publicKey = b64(Buffer.concat([Buffer.from([4]), unb64(jwk.x), unb64(jwk.y)]));
  // Each push service's VAPID token, reused while it has an hour left: Apple asks for no more than one new one an hour.
  return { privateKey, publicKey, id: createHash("sha256").update(publicKey).digest("base64url").slice(0, 12), tokens: new Map() };
}

/**
 * `plaintext` encrypted for one browser as an aes128gcm body (RFC 8291):
 * a fresh salt and sender key each time, unless a test gives them.
 */
export function encrypt(plaintext, { p256dh, auth }, { salt = randomBytes(16), senderKey } = {}) {
  const ua = unb64(p256dh);
  const ecdh = createECDH("prime256v1");
  if (senderKey) ecdh.setPrivateKey(senderKey);
  else ecdh.generateKeys();
  const sender = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(ua);
  const hkdf = (ikm, s, info, length) => Buffer.from(hkdfSync("sha256", ikm, s, info, length));
  const ikm = hkdf(shared, unb64(auth), Buffer.concat([Buffer.from("WebPush: info\0"), ua, sender]), 32);
  const key = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = sender.length;
  return Buffer.concat([header, sender, body]);
}

const TOKEN_LIFE = 12 * 3600;

/** The VAPID Authorization header for `endpoint`'s push service: a token valid 12 hours, made afresh once less than one is left. */
export function vapid(endpoint, keys, subject, now = Date.now()) {
  const aud = new URL(endpoint).origin;
  const seconds = Math.floor(now / 1000);
  const kept = keys.tokens?.get(`${aud} ${subject}`);
  if (kept && kept.exp - seconds > 3600) return kept.header;
  const part = (value) => b64(JSON.stringify(value));
  const claims = { aud, exp: seconds + TOKEN_LIFE, sub: subject };
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part(claims)}`;
  const signature = sign("sha256", Buffer.from(unsigned), { key: keys.privateKey, dsaEncoding: "ieee-p1363" });
  const header = `vapid t=${unsigned}.${b64(signature)}, k=${keys.publicKey}`;
  keys.tokens?.set(`${aud} ${subject}`, { exp: claims.exp, header });
  return header;
}

/**
 * The request that delivers `message` (an object, sent as JSON) to `device`,
 * or null when its endpoint is not a push service's. `ttl` is how many
 * seconds the service may hold it for a device that is off.
 */
export function pushRequest(device, message, { keys, subject, ttl, urgency = "normal" }) {
  const endpoint = pushEndpoint(device.endpoint);
  if (!endpoint) return null;
  const plaintext = Buffer.from(JSON.stringify(message));
  if (plaintext.length > MAX_PLAINTEXT) throw new Error("push message too large");
  return {
    url: endpoint,
    init: {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "aes128gcm",
        TTL: String(ttl),
        Urgency: urgency,
        Authorization: vapid(endpoint, keys, subject),
      },
      body: encrypt(plaintext, device),
    },
  };
}
