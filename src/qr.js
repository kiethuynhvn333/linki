// QR codes for short links. Byte mode, versions 1 to 12, error correction
// level Q (about 25%). Version 12 holds a 120-character name on the long
// staging hostname. Written for Linki, no libraries. The structure follows
// ISO/IEC 18004 and Project Nayuki's MIT-licensed generator.
// The matrix has no quiet zone. The renderers add 4 white modules on every side.

const MIN_VERSION = 1;
const MAX_VERSION = 12;
const QUIET = 4;
const DARK = '#111111';
const LIGHT = '#FFFFFF';

// Index 0 is unused so the arrays read by version number.
// Error-correction codewords per block and number of blocks, level Q only.
const ECC_PER_BLOCK_Q = [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26];
const BLOCKS_Q = [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10];
const FORMAT_BITS_Q = 3; // the two error-level bits in the format information

// ---------- public API ----------

// modules: size × size booleans, true = dark, no quiet zone.
export function encodeQr(text, { ecc = 'Q' } = {}) {
  if (ecc !== 'Q') throw new Error('Only error correction level Q is supported.');
  const data = new TextEncoder().encode(String(text));
  const version = pickVersion(data.length);
  const codewords = addEccAndInterleave(dataCodewords(data, version), version);

  const size = version * 4 + 17;
  const modules = grid(size, false);
  const reserved = grid(size, false);
  drawFunctionPatterns(modules, reserved, version);
  drawCodewords(modules, reserved, codewords);

  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row) => row.slice());
    applyMask(candidate, reserved, mask);
    drawFormatBits(candidate, mask);
    const score = penaltyScore(candidate);
    // Ties go to the lowest mask index.
    if (!best || score < best.score) best = { mask, score, modules: candidate };
  }
  return { version, mask: best.mask, size, modules: best.modules };
}

// SVG document. viewBox is in module units and includes the quiet zone.
export function renderQrSvg(text, options = {}) {
  const { size, modules } = encodeQr(text, options);
  const n = size + QUIET * 2;
  let d = '';
  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (!modules[y][x]) {
        x++;
        continue;
      }
      let w = 1;
      while (x + w < size && modules[y][x + w]) w++;
      d += `M${x + QUIET} ${y + QUIET}h${w}v1h-${w}z`;
      x += w;
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}">` +
    `<rect width="${n}" height="${n}" fill="${LIGHT}"/>` +
    `<path fill="${DARK}" shape-rendering="crispEdges" d="${d}"/></svg>`
  );
}

// 1-bit grayscale PNG with the quiet zone. Each module is a whole number of
// pixels, and the image is at least minPx wide.
export async function renderQrPng(text, { ecc = 'Q', minPx = 1024 } = {}) {
  const { size, modules } = encodeQr(text, { ecc });
  const cells = size + QUIET * 2;
  const scale = Math.max(1, Math.ceil(minPx / cells));
  const width = cells * scale;
  const rowBytes = Math.ceil(width / 8);
  const stride = rowBytes + 1; // filter byte, then packed pixels
  const raw = new Uint8Array(stride * width);

  // Build one scanline per module row, then repeat it scale times.
  // Bit 1 is white, bit 0 is black. Padding bits at the end stay white.
  const line = new Uint8Array(stride);
  for (let cy = 0; cy < cells; cy++) {
    line.fill(0xff);
    line[0] = 0; // filter type None
    for (let cx = 0; cx < cells; cx++) {
      const x = cx - QUIET;
      const y = cy - QUIET;
      const dark = x >= 0 && y >= 0 && x < size && y < size && modules[y][x];
      if (!dark) continue;
      for (let px = cx * scale; px < (cx + 1) * scale; px++) {
        line[1 + (px >> 3)] &= ~(0x80 >> (px & 7));
      }
    }
    for (let r = 0; r < scale; r++) raw.set(line, (cy * scale + r) * stride);
  }

  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, width);
  ihdr[8] = 1; // bit depth
  ihdr[9] = 0; // grayscale
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // no interlace
  const idat = await zlibDeflate(raw);
  return concatBytes([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

// ---------- data ----------

function numRawDataModules(version) {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function numDataCodewords(version) {
  return Math.floor(numRawDataModules(version) / 8) - ECC_PER_BLOCK_Q[version] * BLOCKS_Q[version];
}

function countBits(version) {
  return version < 10 ? 8 : 16;
}

function pickVersion(length) {
  for (let v = MIN_VERSION; v <= MAX_VERSION; v++) {
    if (4 + countBits(v) + length * 8 <= numDataCodewords(v) * 8) return v;
  }
  throw new Error(`QR payload of ${length} bytes does not fit version ${MAX_VERSION} at level Q.`);
}

function dataCodewords(data, version) {
  const bits = [];
  const push = (value, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4); // byte mode
  push(data.length, countBits(version));
  for (const b of data) push(b, 8);
  const capacity = numDataCodewords(version) * 8;
  push(0, Math.min(4, capacity - bits.length)); // terminator
  push(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) push(pad, 8);
  const out = new Uint8Array(bits.length / 8);
  for (let i = 0; i < bits.length; i++) out[i >>> 3] |= bits[i] << (7 - (i & 7));
  return out;
}

function addEccAndInterleave(data, version) {
  const numBlocks = BLOCKS_Q[version];
  const eccLen = ECC_PER_BLOCK_Q[version];
  const rawCodewords = Math.floor(numRawDataModules(version) / 8);
  const numShort = numBlocks - (rawCodewords % numBlocks);
  const shortLen = Math.floor(rawCodewords / numBlocks);
  const divisor = rsDivisor(eccLen);

  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const len = shortLen - eccLen + (i < numShort ? 0 : 1);
    const dat = Array.from(data.slice(k, k + len));
    k += len;
    blocks.push({ dat, ecc: rsRemainder(dat, divisor) });
  }
  const out = [];
  for (let i = 0; i < shortLen - eccLen + 1; i++) {
    for (const b of blocks) if (i < b.dat.length) out.push(b.dat[i]);
  }
  for (let i = 0; i < eccLen; i++) {
    for (const b of blocks) out.push(b.ecc[i]);
  }
  return out;
}

// Reed–Solomon over GF(256) with the polynomial 0x11D.
function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function rsDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 2);
  }
  return result;
}

function rsRemainder(data, divisor) {
  const result = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift();
    result.push(0);
    for (let i = 0; i < divisor.length; i++) result[i] ^= gfMul(divisor[i], factor);
  }
  return result;
}

// ---------- matrix ----------

function grid(size, value) {
  return Array.from({ length: size }, () => new Array(size).fill(value));
}

function alignmentPositions(version) {
  if (version === 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const result = [6];
  for (let pos = version * 4 + 10; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
  return result;
}

function drawFunctionPatterns(m, reserved, version) {
  const size = m.length;
  const set = (x, y, dark) => {
    m[y][x] = dark;
    reserved[y][x] = true;
  };
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // Finders with their separators.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, dist !== 2 && dist !== 4);
      }
    }
  }
  const align = alignmentPositions(version);
  const last = align.length - 1;
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(align[i] + dx, align[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  // Reserve the format areas now. drawFormatBits fills them after masking.
  for (let i = 0; i < 9; i++) {
    reserved[8][i] = true;
    reserved[i][8] = true;
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }
  set(8, size - 8, true); // the dark module
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }
}

function drawFormatBits(m, mask) {
  const size = m.length;
  const data = (FORMAT_BITS_Q << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) m[i][8] = bit(i);
  m[7][8] = bit(6);
  m[8][8] = bit(7);
  m[8][7] = bit(8);
  for (let i = 9; i < 15; i++) m[8][14 - i] = bit(i);
  for (let i = 0; i < 8; i++) m[8][size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i++) m[size - 15 + i][8] = bit(i);
  m[size - 8][8] = true;
}

// Codewords go up and down two-column strips from the right, skipping column 6.
function drawCodewords(m, reserved, codewords) {
  const size = m.length;
  let i = 0;
  const total = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (reserved[y][x]) continue;
        if (i < total) m[y][x] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
        i++; // remainder bits stay light
      }
    }
  }
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(m, reserved, mask) {
  const fn = MASKS[mask];
  for (let y = 0; y < m.length; y++) {
    for (let x = 0; x < m.length; x++) {
      if (!reserved[y][x] && fn(x, y)) m[y][x] = !m[y][x];
    }
  }
}

// ISO/IEC 18004 penalty rules N1 to N4. Outside the symbol counts as light,
// as it is in the quiet zone.
function penaltyScore(m) {
  const size = m.length;
  let score = 0;
  const lines = [];
  for (let i = 0; i < size; i++) {
    lines.push(m[i]);
    lines.push(m.map((row) => row[i]));
  }
  for (const line of lines) {
    // N1: five or more in a row of one colour.
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) {
        run++;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    // N3: 1:1:3:1:1 finder-like pattern with 4 light modules on one side.
    const padded = [0, 0, 0, 0, ...line.map((v) => (v ? 1 : 0)), 0, 0, 0, 0].join('');
    for (let i = 0; i + 11 <= padded.length; i++) {
      const w = padded.slice(i, i + 11);
      if (w === '00001011101') score += 40;
      if (w === '10111010000') score += 40;
    }
  }
  // N2: 2×2 blocks of one colour.
  let dark = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (m[y][x]) dark++;
      if (x < size - 1 && y < size - 1) {
        const c = m[y][x];
        if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) score += 3;
      }
    }
  }
  // N4: 10 points for each 5% the dark share is away from 50%.
  const total = size * size;
  score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  return score;
}

// ---------- PNG ----------

async function zlibDeflate(bytes) {
  // 'deflate' is the zlib format (RFC 1950), which PNG IDAT requires.
  const stream = new CompressionStream('deflate');
  const writer = stream.writable.getWriter();
  // Read while writing, so a large input cannot stall on backpressure.
  const written = Promise.all([writer.write(bytes), writer.close()]);
  const out = new Uint8Array(await new Response(stream.readable).arrayBuffer());
  await written;
  return out;
}

let crcTable = null;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of bytes) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
