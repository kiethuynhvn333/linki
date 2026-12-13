// QR encoder, SVG and PNG. Pure Node, no Worker.
// The decoder below is written separately from src/qr.js (its own tables from
// ISO/IEC 18004), and is strict: any Reed–Solomon syndrome that is not zero fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { encodeQr, renderQrSvg, renderQrPng } from '../src/qr.js';

const FIXTURES = JSON.parse(readFileSync(new URL('./fixtures/qr-vectors.json', import.meta.url), 'utf8'));

// ---------- independent strict decoder ----------

// Alignment centres, ISO/IEC 18004 Annex E.
const ALIGN = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
  7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
  11: [6, 30, 54], 12: [6, 32, 58],
};
// Level Q blocks, ISO/IEC 18004 Table 9: [count, total codewords, data codewords].
const BLOCKS_Q = {
  1: [[1, 26, 13]], 2: [[1, 44, 22]], 3: [[2, 35, 17]], 4: [[2, 50, 24]],
  5: [[2, 33, 15], [2, 34, 16]], 6: [[4, 43, 19]], 7: [[2, 32, 14], [4, 33, 15]],
  8: [[4, 40, 18], [2, 41, 19]], 9: [[4, 36, 16], [4, 37, 17]], 10: [[6, 43, 19], [2, 44, 20]],
  11: [[4, 50, 22], [4, 51, 23]], 12: [[4, 46, 20], [6, 47, 21]],
};
// Mask conditions in ISO form: i is the row, j the column.
const ISO_MASKS = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0,
];

const EXP = new Array(512);
const LOG = new Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function formatCodeword(data) {
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function decodeMatrix(m) {
  const size = m.length;
  const version = (size - 17) / 4;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 12, `bad size ${size}`);
  const bit = (x, y) => (m[y][x] ? 1 : 0);

  // Format information, both copies, most significant bit first.
  let f1 = 0;
  for (const [x, y] of [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]].reverse()) {
    f1 = (f1 << 1) | bit(x, y);
  }
  let f2 = 0;
  const copy2 = [];
  for (let i = 0; i < 8; i++) copy2.push([size - 1 - i, 8]);
  for (let i = 8; i < 15; i++) copy2.push([8, size - 15 + i]);
  for (const [x, y] of copy2.reverse()) f2 = (f2 << 1) | bit(x, y);
  assert.equal(f1, f2, 'format copies differ');
  const data = [...Array(32).keys()].find((d) => formatCodeword(d) === f1);
  assert.notEqual(data, undefined, 'format information is not a valid BCH codeword');
  assert.equal(data >> 3, 0b11, 'error correction level is not Q');
  const mask = data & 7;
  assert.equal(bit(8, size - 8), 1, 'dark module missing');

  // Function modules.
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const mark = (x0, y0, w, h) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) fn[y][x] = true;
  };
  mark(0, 0, 9, 9);
  mark(size - 8, 0, 8, 9);
  mark(0, size - 8, 9, 8);
  mark(6, 0, 1, size);
  mark(0, 6, size, 1);
  for (const cy of ALIGN[version]) {
    for (const cx of ALIGN[version]) {
      if ((cx < 9 && cy < 9) || (cx > size - 10 && cy < 9) || (cx < 9 && cy > size - 10)) continue;
      mark(cx - 2, cy - 2, 5, 5);
    }
  }
  if (version >= 7) {
    mark(size - 11, 0, 3, 6);
    mark(0, size - 11, 6, 3);
  }

  // Read in the zigzag order, unmasking as we go.
  const bits = [];
  let upward = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let k = 0; k < size; k++) {
      const y = upward ? size - 1 - k : k;
      for (const x of [right, right - 1]) {
        if (fn[y][x]) continue;
        bits.push(bit(x, y) ^ (ISO_MASKS[mask](y, x) ? 1 : 0));
      }
    }
    upward = !upward;
  }
  const codewords = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  }

  // De-interleave and check every block's syndromes.
  const blocks = BLOCKS_Q[version].flatMap(([count, total, dat]) =>
    Array.from({ length: count }, () => ({ total, dat, bytes: [] }))
  );
  const totalCw = blocks.reduce((s, b) => s + b.total, 0);
  assert.equal(codewords.length, totalCw, 'codeword count');
  let k = 0;
  const maxData = Math.max(...blocks.map((b) => b.dat));
  for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.dat) b.bytes.push(codewords[k++]);
  const eccLen = blocks[0].total - blocks[0].dat;
  for (let i = 0; i < eccLen; i++) for (const b of blocks) b.bytes.push(codewords[k++]);
  for (const [n, b] of blocks.entries()) {
    for (let s = 0; s < eccLen; s++) {
      let acc = 0;
      for (const c of b.bytes) acc = mul(acc, EXP[s]) ^ c;
      assert.equal(acc, 0, `block ${n}: syndrome ${s} is not zero`);
    }
  }

  // Byte mode only.
  const dataBits = [];
  for (const b of blocks) {
    for (const c of b.bytes.slice(0, b.dat)) for (let i = 7; i >= 0; i--) dataBits.push((c >> i) & 1);
  }
  const read = (pos, len) => dataBits.slice(pos, pos + len).reduce((a, b) => (a << 1) | b, 0);
  assert.equal(read(0, 4), 0b0100, 'not byte mode');
  const countLen = version < 10 ? 8 : 16;
  const len = read(4, countLen);
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = read(4 + countLen + i * 8, 8);
  assert.equal(read(4 + countLen + len * 8, 4), 0, 'terminator');
  return { version, mask, text: new TextDecoder().decode(bytes) };
}

// ---------- helpers ----------

function withQuietZone(modules) {
  const n = modules.length + 8;
  return Array.from({ length: n }, (_, y) =>
    Array.from({ length: n }, (_, x) => {
      const row = modules[y - 4];
      return Boolean(row && row[x - 4]);
    })
  );
}

function svgToGrid(svg) {
  const n = Number(svg.match(/viewBox="0 0 (\d+) \1"/)[1]);
  const g = Array.from({ length: n }, () => new Array(n).fill(false));
  const d = svg.match(/<path[^>]* d="([^"]*)"/)[1];
  for (const [, x, y, w] of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    for (let i = 0; i < Number(w); i++) g[Number(y)][Number(x) + i] = true;
  }
  assert.equal(d.replace(/M(\d+) (\d+)h(\d+)v1h-\3z/g, ''), '', 'unexpected path commands');
  return g;
}

function parsePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  const idat = [];
  let ihdr = null;
  while (pos < bytes.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(...bytes.slice(pos + 4, pos + 8));
    const data = bytes.slice(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset);
      ihdr = { width: v.getUint32(0), height: v.getUint32(4), depth: data[8], colour: data[9], interlace: data[12] };
    }
    if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  return { ihdr, raw: inflateSync(Buffer.concat(idat)) };
}

// ---------- vectors ----------

const VECTORS = [
  'https://linki.ing/q/abc123',
  'https://linki.ing/q/khuyen-mai-tet',
  'https://linki.ing/q/abc',
  `https://linki.ing/q/${'a'.repeat(40)}`,
  `https://linki.ing/q/${'a'.repeat(120)}`,
  'https://linki.test/q/abc123',
  `https://example.com/${'x'.repeat(80)}`, // 100 bytes
];

test('every vector decodes back to its text, with clean Reed–Solomon blocks', () => {
  assert.equal(VECTORS[6].length, 100);
  for (const text of VECTORS) {
    const qr = encodeQr(text);
    assert.equal(qr.size, 21 + 4 * (qr.version - 1));
    assert.equal(qr.modules.length, qr.size);
    const decoded = decodeMatrix(qr.modules);
    assert.equal(decoded.text, text);
    assert.equal(decoded.mask, qr.mask);
    assert.equal(decoded.version, qr.version);
  }
  assert.ok(encodeQr(VECTORS[6]).version > 4, 'the 100-byte URL needs a higher version');
});

test('sizes match the expected versions at level Q', () => {
  assert.equal(encodeQr('https://linki.ing/q/abc123').size, 29);
  assert.equal(encodeQr('https://linki.ing/q/khuyen-mai-tet').size, 33);
  assert.equal(encodeQr(`https://linki.ing/q/${'a'.repeat(40)}`).size, 37);
  const long = encodeQr(`https://linki.ing/q/${'a'.repeat(120)}`);
  assert.ok(long.version <= 12, `a 120-character name fits, got version ${long.version}`);
  assert.equal(decodeMatrix(long.modules).text, `https://linki.ing/q/${'a'.repeat(120)}`);
});

test('matrices match the python-qrcode fixtures exactly, and segno on version and size', () => {
  assert.ok(FIXTURES.vectors.length >= 6);
  for (const v of FIXTURES.vectors) {
    const qr = encodeQr(v.text);
    assert.equal(qr.version, v.version, v.text);
    assert.equal(qr.size, v.size, v.text);
    assert.equal(qr.version, v.segno_version, v.text);
    assert.equal(qr.size, v.segno_size, v.text);
    assert.equal(qr.mask, v.mask, v.text);
    const rows = qr.modules.map((r) => r.map((b) => (b ? '1' : '0')).join(''));
    assert.deepEqual(rows, v.modules, v.text);
    // The fixture itself must pass the strict decoder.
    assert.equal(decodeMatrix(v.modules.map((r) => [...r].map((c) => c === '1'))).text, v.text);
  }
});

test('every name Linki can store fits, on a long origin too', () => {
  const origins = ['https://linki.ing', 'https://linki.test', 'https://linki-staging.some-account.workers.dev'];
  const codes = [
    'abc',
    'abc123',
    'khuyen-mai-tet',
    'github-kstack-growth-visualization-gemini-vn',
    'a'.repeat(40),
    'a'.repeat(120),
    `a${'-'.repeat(38)}z`,
    `a${'-'.repeat(118)}z`,
    '9'.repeat(120),
  ];
  for (const origin of origins) {
    for (const code of codes) {
      const text = `${origin}/q/${code}`;
      assert.equal(decodeMatrix(encodeQr(text).modules).text, text);
    }
  }
});

test('a payload that does not fit version 12 at Q throws a clear error', () => {
  assert.throws(() => encodeQr(`https://example.com/${'x'.repeat(200)}`), /does not fit version 12/);
  assert.throws(() => encodeQr('x', { ecc: 'L' }), /level Q/);
});

test('SVG has the quiet zone, the colours and the same modules', () => {
  for (const text of VECTORS) {
    const qr = encodeQr(text);
    const svg = renderQrSvg(text);
    const n = qr.size + 8;
    assert.match(svg, /^<svg\b/);
    assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.ok(svg.includes(`viewBox="0 0 ${n} ${n}"`));
    assert.ok(svg.includes(`<rect width="${n}" height="${n}" fill="#FFFFFF"/>`));
    assert.match(svg, /<path fill="#111111" shape-rendering="crispEdges" d="/);
    assert.equal((svg.match(/<path/g) || []).length, 1);
    assert.doesNotMatch(svg, /\b(width|height)="\d+px/);
    assert.deepEqual(svgToGrid(svg), withQuietZone(qr.modules));
  }
  assert.ok(renderQrSvg('https://linki.ing/q/abc123').length < 4000);
});

test('PNG is a 1-bit grayscale square of at least 1024 px with the same modules', async () => {
  for (const text of VECTORS) {
    const qr = encodeQr(text);
    const png = await renderQrPng(text);
    assert.ok(png instanceof Uint8Array);
    assert.deepEqual([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    const { ihdr, raw } = parsePng(png);
    const cells = qr.size + 8;
    const scale = Math.ceil(1024 / cells);
    assert.equal(ihdr.width, ihdr.height);
    assert.equal(ihdr.width, cells * scale);
    assert.ok(ihdr.width >= 1024);
    assert.equal(ihdr.depth, 1);
    assert.equal(ihdr.colour, 0);
    assert.equal(ihdr.interlace, 0);
    const stride = Math.ceil(ihdr.width / 8) + 1;
    assert.equal(raw.length, stride * ihdr.height);
    const expected = withQuietZone(qr.modules);
    for (let cy = 0; cy < cells; cy++) {
      for (let cx = 0; cx < cells; cx++) {
        // Sample the centre pixel of each cell. Bit 0 is black.
        const px = cx * scale + (scale >> 1);
        const py = cy * scale + (scale >> 1);
        assert.equal(raw[py * stride], 0, 'filter byte');
        const bitValue = (raw[py * stride + 1 + (px >> 3)] >> (7 - (px & 7))) & 1;
        assert.equal(bitValue === 0, expected[cy][cx], `cell ${cx},${cy}`);
      }
    }
  }
  assert.ok((await renderQrPng('https://linki.ing/q/abc123')).length < 20000);
});

test('the 29-module code is 1036 px, and minPx is honoured', async () => {
  const { ihdr } = parsePng(await renderQrPng('https://linki.ing/q/abc123'));
  assert.equal(ihdr.width, 1036);
  const small = parsePng(await renderQrPng('https://linki.ing/q/abc123', { minPx: 100 })).ihdr;
  assert.equal(small.width, 37 * 3);
});

test('PNG chunk CRCs are correct', async () => {
  const png = await renderQrPng('https://linki.ing/q/abc123');
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const b of bytes) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const view = new DataView(png.buffer, png.byteOffset);
  const types = [];
  for (let pos = 8; pos < png.length; ) {
    const len = view.getUint32(pos);
    types.push(String.fromCharCode(...png.slice(pos + 4, pos + 8)));
    assert.equal(view.getUint32(pos + 8 + len), crc(png.slice(pos + 4, pos + 8 + len)));
    pos += 12 + len;
  }
  assert.deepEqual(types, ['IHDR', 'IDAT', 'IEND']);
});

test('the strict decoder rejects a matrix with one flipped data module', () => {
  const qr = encodeQr('https://linki.ing/q/abc123');
  // (12, 14) and (25, 27) are data modules in a version 3 symbol.
  for (const [x, y] of [[12, 14], [25, 27]]) {
    const broken = qr.modules.map((r) => r.slice());
    broken[y][x] = !broken[y][x];
    assert.throws(() => decodeMatrix(broken), /syndrome/);
  }
});
