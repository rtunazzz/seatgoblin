import test from "node:test";
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_PLAINTEXT, encrypt, loadPushKeys, pushEndpoint, pushRequest, subscription, vapid } from "../src/webpush.mjs";
import { COLORS, embed, pushMessage } from "../src/notify.mjs";
import { browserSubscription, decrypt, vapidClaims } from "./helpers/push.mjs";

const b64 = (text) => Buffer.from(text, "base64url");

test("encryption matches RFC 8291's example byte for byte", () => {
  // RFC 8291, section 5 and appendix A.
  const body = encrypt(
    b64("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24"),
    {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
    { salt: b64("DGv6ra1nlYgDCS1FRnbzlw"), senderKey: b64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw") },
  );
  assert.equal(
    body.toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
  // And the RFC's receiver decrypts it, as a browser would.
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(b64("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"));
  assert.equal(decrypt(body, { ecdh, secret: b64("BTBZMqHH6r4Tts7J_aSIgg") }).toString(), "When I grow up, I want to be a watermelon");
});

test("each message has a fresh salt and sender key, and only its browser can read it", () => {
  const sub = browserSubscription();
  const [a, b] = [encrypt("hello", sub), encrypt("hello", sub)];
  assert.notDeepEqual(a.subarray(0, 86), b.subarray(0, 86));
  assert.equal(decrypt(a, sub).toString(), "hello");
  assert.throws(() => decrypt(a, browserSubscription()));
});

test("only the real push services' https endpoints are taken", () => {
  for (const ok of [
    "https://web.push.apple.com/QGuQyavXutnMH4lPz-rdzbgqLzQ0qHm6uR7Gf8NfrA",
    "https://fcm.googleapis.com/fcm/send/abc:APA91b",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAAA",
    "https://wns2-par02p.notify.windows.com/w/?token=BQYAAAB",
    // Apple asks servers to allow *.push.apple.com; Chrome Beta, Dev and Canary use Google's staging host.
    "https://api.push.apple.com/3/device/abc",
    "https://jmt17.google.com/fcm/send/abc:APA91b",
  ])
    assert.equal(pushEndpoint(ok), ok, ok);
  for (const bad of [
    "http://fcm.googleapis.com/fcm/send/x",
    "https://fcm.googleapis.com:8443/fcm/send/x",
    "https://user:pass@fcm.googleapis.com/fcm/send/x",
    "https://fcm.googleapis.com.evil.example/fcm/send/x",
    "https://evil.example/fcm.googleapis.com/x",
    "https://notify.windows.com/w/",
    "https://a.b.notify.windows.com/w/",
    "https://a.web.push.apple.com/x",
    "https://push.apple.com/x",
    "https://jmt17.google.com.evil.example/x",
    "https://google.com/fcm/send/x",
    "https://169.254.169.254/latest",
    "https://127.0.0.1/",
    "https://localhost/",
    "https://web.push.apple.com/x#y",
    `https://fcm.googleapis.com/${"x".repeat(2048)}`,
    "file:///etc/passwd",
    "",
    42,
    null,
  ])
    assert.equal(pushEndpoint(bad), null, String(bad));
});

test("a subscription's keys must be a P-256 point and a 16-byte secret", () => {
  const sub = browserSubscription();
  assert.deepEqual(subscription(sub), { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth });
  const point = b64(sub.p256dh);
  const offCurve = Buffer.from(point);
  offCurve[64] ^= 1;
  for (const change of [
    { p256dh: point.subarray(0, 64).toString("base64url") },
    { p256dh: Buffer.concat([Buffer.from([3]), point.subarray(1, 33)]).toString("base64url") },
    { p256dh: offCurve.toString("base64url") },
    { p256dh: "not base64!" },
    { auth: b64(sub.auth).subarray(0, 15).toString("base64url") },
    { auth: undefined },
    { endpoint: "https://evil.example/push" },
  ])
    assert.equal(subscription({ ...sub, ...change }), null, JSON.stringify(change));
});

test("the key pair is made once, 0600, and read back the same", (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-push-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = loadPushKeys(dir);
  const file = path.join(dir, "push-key.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.match(first.publicKey, /^B[\w-]{86}$/);
  fs.chmodSync(file, 0o644);
  const again = loadPushKeys(dir);
  assert.equal(again.publicKey, first.publicKey);
  assert.equal(again.id, first.id);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "put back to 0600");
  const jwk = JSON.parse(fs.readFileSync(file, "utf8"));
  const other = JSON.parse(fs.readFileSync((fs.rmSync(file), loadPushKeys(dir), file), "utf8"));
  for (const broken of ["{", "", "null", "{}", '{"kty":"EC"}', JSON.stringify({ ...jwk, d: other.d })]) {
    fs.writeFileSync(file, broken);
    assert.throws(
      () => loadPushKeys(dir),
      /push-key\.json is damaged\. Restore it from a backup, or delete it/,
      `refused: ${broken.slice(0, 20)}`,
    );
    assert.equal(fs.readFileSync(file, "utf8"), broken, "a broken file is never replaced: devices depend on it");
  }
  assert.deepEqual(fs.readdirSync(dir), ["push-key.json"], "no temporary file is left");
});

test("a VAPID token is reused per push service while it has more than an hour left", (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-push-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keys = loadPushKeys(dir);
  const now = Date.now();
  const apple = (at) => vapid("https://web.push.apple.com/a", keys, "https://alerts.example.com", at);
  const first = apple(now);
  assert.equal(apple(now + 10 * 3600_000), first, "the same token ten hours on");
  assert.notEqual(apple(now + 11.5 * 3600_000), first, "a new one with less than an hour left");
  assert.notEqual(
    vapid("https://fcm.googleapis.com/x", keys, "https://alerts.example.com", now),
    first,
    "each service has its own audience",
  );
  assert.equal(vapidClaims(first).claims.exp, Math.floor(now / 1000) + 12 * 3600);
});

test("a request is signed for its push service, carries a TTL and urgency, and decrypts to the message", (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "seatgoblin-push-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keys = loadPushKeys(dir);
  const sub = browserSubscription("https://web.push.apple.com/abc");
  const now = Date.now();
  const built = pushRequest(sub, { title: "Hi" }, { keys, subject: "https://alerts.example.com", ttl: 1800, urgency: "high" });
  assert.equal(built.url, "https://web.push.apple.com/abc");
  const { headers, body } = built.init;
  assert.deepEqual([headers["Content-Encoding"], headers.TTL, headers.Urgency], ["aes128gcm", "1800", "high"]);
  const { header, claims, key } = vapidClaims(headers.Authorization);
  assert.deepEqual(header, { typ: "JWT", alg: "ES256" });
  assert.equal(claims.aud, "https://web.push.apple.com");
  assert.equal(claims.sub, "https://alerts.example.com", "the server's own address, never an email");
  assert.ok(claims.exp > now / 1000 && claims.exp <= now / 1000 + 24 * 3600, "at most a day ahead");
  assert.equal(key, keys.publicKey);
  assert.deepEqual(JSON.parse(decrypt(body, sub)), { title: "Hi" });
  assert.equal(
    pushRequest({ ...sub, endpoint: "https://evil.example/x" }, {}, { keys, subject: "x", ttl: 1 }),
    null,
    "checked again when sent",
  );
  assert.throws(() => vapid("not a url", keys, "x"));
});

test("a long alert is shortened to fit one push message, keeping its link", () => {
  const long = embed({
    title: "T".repeat(500),
    url: "https://example.com/t",
    description: Array.from({ length: 400 }, (_, i) => `Line ${i} **bold** [link](https://x.example/${i}) ${"ž".repeat(20)}`).join("\n"),
    color: COLORS.slot,
    fields: [{ name: "F", value: "v".repeat(1000) }],
  });
  const message = pushMessage(long, { label: "Book", url: "https://example.com/book" }, MAX_PLAINTEXT);
  assert.ok(Buffer.byteLength(JSON.stringify(message)) <= MAX_PLAINTEXT);
  assert.equal(message.url, "https://example.com/book", "the button's link first");
  assert.ok(message.title.length <= 200);
  assert.match(message.body, /^Line 0 bold link/, "plain text, as ntfy shows it");
  const sub = browserSubscription();
  assert.ok(encrypt(JSON.stringify(message), sub).length <= 4096, "within the 4096 bytes a push service takes");
  assert.equal(pushMessage(embed({ title: "x", url: "javascript:alert(1)" }), null, MAX_PLAINTEXT).url, undefined, "only a web link");
});
