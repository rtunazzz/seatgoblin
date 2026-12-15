import test from "node:test";
import assert from "node:assert/strict";
import { qrMatrix, qrSvg } from "../src/qr.mjs";
import { fixture } from "./helpers/http.mjs";

const rows = (matrix) => matrix.map((row) => row.map((dark) => (dark ? "1" : "0")).join(""));

test("each symbol matches an independent encoder's module for module", () => {
  // Versions 1, 4, 7 (the first with version information), and 8 and 10,
  // whose blocks come in two groups of different lengths, each at a set mask.
  for (const { text, version, mask, rows: reference } of fixture("qr-reference.json").symbols) {
    assert.equal(reference.length, 17 + 4 * version);
    assert.deepEqual(rows(qrMatrix(text, { mask })), reference, `${text} at mask ${mask}`);
  }
});

test("the smallest version that holds the bytes, and nothing past version 10", () => {
  const side = (n) => qrMatrix("k".repeat(n)).length;
  assert.deepEqual([14, 15, 62, 63, 180, 181, 213].map(side), [21, 25, 33, 37, 53, 57, 57]);
  assert.throws(() => qrMatrix("k".repeat(214)), /214 bytes/);
});

test("the SVG draws each dark module where the matrix has it, inside a four-module quiet zone", () => {
  const text = "https://ntfy.sh/seatgoblin-ABCDEFGHIJKLMNOPQRSTUVWX";
  const matrix = qrMatrix(text);
  const svg = qrSvg(text, `Alice's "link" <b>`);
  const side = matrix.length + 8;
  assert.match(svg, new RegExp(`viewBox="0 0 ${side} ${side}"`));
  assert.match(svg, /aria-label="Alice&#39;s &quot;link&quot; &lt;b&gt;"/);
  // Each run of dark modules is one rectangle of its length, at column x and row y.
  const drawn = Array.from({ length: side }, () => Array(side).fill(false));
  for (const [, x, y, length] of svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    for (let i = 0; i < Number(length); i++) drawn[Number(y)][Number(x) + i] = true;
  }
  const quiet = Array(4).fill(false);
  assert.deepEqual(drawn, [
    ...Array.from({ length: 4 }, () => Array(side).fill(false)),
    ...matrix.map((row) => [...quiet, ...row, ...quiet]),
    ...Array.from({ length: 4 }, () => Array(side).fill(false)),
  ]);
});
