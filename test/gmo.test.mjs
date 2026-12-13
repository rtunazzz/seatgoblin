import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { buildTokenRequest, gmoCard, gmoSeal } from "../src/gmo.mjs";

test("captured GMO seal is reproduced exactly", () => {
  const keyParam =
    "RLCFEJfYaAIiXVDtMmCPHoLUQA5P2H7ucwgpYSaxGCb8Jkib4xwLERMRy/wUmkCjhVvnjJx8ITHzjOAPzvzyzGGjx2WWbjkX2271tOpQRrFlQ74v6G76D96LKaNIVk71LBEOzWeR660oM0sijIab19AspWPtvyhiwIt/C2HDBbth4tI7Kn/Pquna4P1BB8Wo12jLW2cz9O/NnHXGsma6UVW1HzbXIre+qw7nsnul6xalcmrnNjd3vYNp+M2pEs4FBPq6O1wV13h2yq4ol7PK56/QKwfBkNOVd5tKdc2Pf8En60UbfrDp7LfDHwssMorx1l3Ww5kcSlA+GVDoKeyo1A==";
  const encrypted = "2p44fs3WCzkCtxt9g1JdAHikIrxftBOY3k78sA3yu9QgZ/o4ESECAVh3t04fqYEK";
  const seal = gmoSeal("9200008019306", keyParam, encrypted, "CreditCardEncryption.gmoResponseHandler");
  assert.equal(seal, "30f6b8beba6255f238b15a8c6150c8a04d06f983");
});

test("the token request carries the AES-encrypted card string under a seal of its parts", () => {
  const iv = Buffer.alloc(16, 1);
  const salt = Buffer.alloc(16, 2);
  const card = { cardno: "4111111111111111", expire: "203012", securitycode: "123", holdername: "MOCK CARD", tokennumber: "" };
  const request = buildTokenRequest({ card, publicKey: "9200008019306", iv, salt });

  assert.equal(request.seal, gmoSeal("9200008019306", request.keyParam, request.encrypted, "SeatGoblin.gmoResponseHandler"));
  assert.equal(request.url.startsWith("https://token.mul-pay.jp/ext/api/getToken?"), true);
  assert.equal(request.encrypted.length, 64);

  const key = crypto.pbkdf2Sync("SecretPassphrase", salt, 100, 16, "sha1");
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(request.encrypted, "base64")),
    decipher.final(),
  ]).toString();
  assert.equal(plaintext, "4111111111111111|203012|123|MOCK CARD|");
});

test("gmoCard pads a single-digit month", () => {
  assert.deepEqual(gmoCard({ number: "4111 1111 1111 1111", month: "9", year: "2030", cvc: "123", name: "X" }), {
    cardno: "4111111111111111",
    expire: "203009",
    securitycode: "123",
    holdername: "X",
    tokennumber: "",
  });
});