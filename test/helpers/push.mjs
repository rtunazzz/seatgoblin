// A browser's side of Web Push, for tests: a subscription's keys, and
// decrypting an aes128gcm body (RFC 8188, RFC 8291) as the browser would,
// written apart from src/webpush.mjs from the RFCs.
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from "node:crypto";

/** A browser's subscription to `endpoint`: what it sends the server, and the private key it keeps. */
export function browserSubscription(endpoint = `https://fcm.googleapis.com/fcm/send/${Math.random().toString(36).slice(2)}`) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = Buffer.from(Array.from({ length: 16 }, (_, i) => (i * 37 + 11) & 255));
  return { endpoint, p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url"), ecdh, secret: auth };
}

const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

/** The plaintext of `body` for `sub`, or a thrown error when it does not decrypt. */
export function decrypt(body, sub) {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  const sender = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  if (rs < 18 || record.length > rs) throw new Error("one record only");
  const shared = sub.ecdh.computeSecret(sender);
  // RFC 8291 3.3 and 3.4, HKDF written out as HMACs.
  const prkKey = hmac(sub.secret, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), sub.ecdh.getPublicKey(), sender, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(record.subarray(-16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (padded[end] !== 2) throw new Error("not the last record's delimiter");
  return padded.subarray(0, end);
}

/** The claims of a VAPID header, once its signature checks out against the key it names. */
export function vapidClaims(header) {
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header ?? "");
  if (!match) throw new Error("not a vapid header");
  const [, head, claims, signature, key] = match;
  const point = Buffer.from(key, "base64url");
  const publicKey = createPublicKey({
    key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") },
    format: "jwk",
  });
  const ok = verify(
    "sha256",
    Buffer.from(`${head}.${claims}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
  if (!ok) throw new Error("bad signature");
  return { header: JSON.parse(Buffer.from(head, "base64url")), claims: JSON.parse(Buffer.from(claims, "base64url")), key };
}
