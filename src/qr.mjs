// QR codes (ISO/IEC 18004) for the hosted page: byte mode, error correction
// level M, versions 1 to 10, which hold up to 213 bytes. test/qr.test.mjs
// holds reference matrices from an independent encoder for known inputs.
import { escapeHTML } from "./html.mjs";

// Per version: error correction codewords per block, then the blocks of each
// group as [count, data codewords], for level M.
const BLOCKS = [
  null,
  [10, [1, 16]],
  [16, [1, 28]],
  [26, [1, 44]],
  [18, [2, 32]],
  [24, [2, 43]],
  [16, [4, 27]],
  [18, [4, 31]],
  [22, [2, 38], [2, 39]],
  [22, [3, 36], [2, 37]],
  [26, [4, 43], [1, 44]],
];
// Alignment pattern centres per version.
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const MAX_VERSION = BLOCKS.length - 1;

// GF(256) over x^8 + x^4 + x^3 + x^2 + 1.
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++, x = (x << 1) ^ (x & 0x80 ? 0x11d : 0)) {
  EXP[i] = x;
  LOG[x] = i;
}
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

/** The Reed-Solomon remainder of `data` for `degree` check codewords. */
function errorCorrection(data, degree) {
  // The generator (x - α^0)…(x - α^(degree-1)), highest power first.
  let gen = [1];
  for (let i = 0; i < degree; i++) {
    const next = [...gen, 0];
    for (let j = 0; j < gen.length; j++) next[j + 1] ^= mul(gen[j], EXP[i]);
    gen = next;
  }
  const rem = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < degree; i++) rem[i] ^= mul(gen[i + 1], factor);
  }
  return rem;
}

const dataCapacity = (version) => BLOCKS[version].slice(1).reduce((n, [count, size]) => n + count * size, 0);
const countBits = (version) => (version < 10 ? 8 : 16);

/** The data and error correction codewords of `bytes`, interleaved, for `version`. */
function codewords(bytes, version) {
  const capacity = dataCapacity(version) * 8;
  const bits = [];
  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, countBits(version));
  for (const byte of bytes) put(byte, 8);
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((n, bit) => (n << 1) | bit, 0));
  const [degree, ...groups] = BLOCKS[version];
  const blocks = [];
  let at = 0;
  for (const [count, size] of groups) {
    for (let i = 0; i < count; i++, at += size) blocks.push(data.slice(at, at + size));
  }
  const checks = blocks.map((block) => errorCorrection(block, degree));
  const out = [];
  for (let i = 0; i < Math.max(...blocks.map((b) => b.length)); i++) for (const block of blocks) if (i < block.length) out.push(block[i]);
  for (let i = 0; i < degree; i++) for (const check of checks) out.push(check[i]);
  return out;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

// A BCH code: `value` followed by its remainder by `poly` of `bits` bits.
function bch(value, poly, bits) {
  let rem = value;
  for (let i = 0; i < bits; i++) rem = (rem << 1) ^ ((rem >>> (bits - 1)) * poly);
  return (value << bits) | rem;
}

/** The modules of one symbol at `version` with `mask`: `grid[row][col]` is true for dark. */
function build(words, version, mask) {
  const size = 17 + version * 4;
  const grid = Array.from({ length: size }, () => new Array(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, dark) => {
    grid[r][c] = dark;
    fixed[r][c] = true;
  };

  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // Finders with their light separators.
  for (const [top, left] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ]) {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        if (top + r < 0 || top + r >= size || left + c < 0 || left + c >= size) continue;
        const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        set(top + r, left + c, ring !== 2 && ring !== 4);
      }
    }
  }
  const centres = ALIGN[version];
  for (const r of centres) {
    for (const c of centres) {
      // The three corners a finder already holds.
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }

  // Format information: level M (00) and the mask, both copies, and the dark module.
  const format = bch(mask, 0x537, 10) ^ 0x5412;
  const bit = (value, i) => ((value >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(i, 8, bit(format, i));
  set(7, 8, bit(format, 6));
  set(8, 8, bit(format, 7));
  set(8, 7, bit(format, 8));
  for (let i = 9; i < 15; i++) set(8, 14 - i, bit(format, i));
  for (let i = 0; i < 8; i++) set(8, size - 1 - i, bit(format, i));
  for (let i = 8; i < 15; i++) set(size - 15 + i, 8, bit(format, i));
  set(size - 8, 8, true);
  if (version >= 7) {
    const info = bch(version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(b, a, bit(info, i));
      set(a, b, bit(info, i));
    }
  }

  // Data in two-column strips from the bottom right, alternating up and down;
  // the vertical timing column is skipped. Remainder modules stay light.
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (fixed[r][c]) continue;
        const dark = i < words.length * 8 && bit(words[i >> 3], 7 - (i & 7));
        grid[r][c] = dark !== MASKS[mask](r, c);
        i++;
      }
    }
  }
  return grid;
}

// The four penalty rules of the standard; the mask with the lowest total wins.
function penalty(grid) {
  const size = grid.length;
  let score = 0;
  const lines = [...grid, ...grid.map((_, c) => grid.map((row) => row[c]))];
  for (const line of lines) {
    for (let start = 0; start < size;) {
      let end = start;
      while (end < size && line[end] === line[start]) end++;
      if (end - start >= 5) score += end - start - 2;
      start = end;
    }
    const text = line.map((dark) => (dark ? "1" : "0")).join("");
    for (const pattern of ["10111010000", "00001011101"]) {
      for (let at = text.indexOf(pattern); at !== -1; at = text.indexOf(pattern, at + 1)) score += 40;
    }
  }
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c]) dark++;
      if (
        r < size - 1 &&
        c < size - 1 &&
        grid[r][c] === grid[r][c + 1] &&
        grid[r][c] === grid[r + 1][c] &&
        grid[r][c] === grid[r + 1][c + 1]
      )
        score += 3;
    }
  }
  return score + 10 * Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5);
}

/**
 * The QR matrix of `text` (UTF-8), in the smallest version that holds it:
 * `matrix[row][col]` is true for a dark module. `mask` forces a mask pattern
 * (0-7); by default the one the penalty rules prefer.
 */
export function qrMatrix(text, { mask } = {}) {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  while (version <= MAX_VERSION && 4 + countBits(version) + bytes.length * 8 > dataCapacity(version) * 8) version++;
  if (version > MAX_VERSION) throw new Error(`QR: ${bytes.length} bytes is more than a version ${MAX_VERSION} code holds`);
  const words = codewords(bytes, version);
  if (mask !== undefined) return build(words, version, mask);
  const candidates = MASKS.map((_, m) => build(words, version, m));
  const scores = candidates.map(penalty);
  return candidates[scores.indexOf(Math.min(...scores))];
}

/** `text` as an inline SVG QR code with its four-module quiet zone; `label` is its accessible name. */
export function qrSvg(text, label) {
  const matrix = qrMatrix(text);
  const side = matrix.length + 8;
  let path = "";
  matrix.forEach((row, r) => {
    for (let c = 0; c < row.length;) {
      if (!row[c]) {
        c++;
        continue;
      }
      let end = c;
      while (end < row.length && row[end]) end++;
      path += `M${c + 4} ${r + 4}h${end - c}v1h${c - end}z`;
      c = end;
    }
  });
  return `<svg class="qr" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" role="img" aria-label="${escapeHTML(label)}" shape-rendering="crispEdges"><rect width="${side}" height="${side}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
