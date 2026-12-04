// Bloom filters for the bundled domain lists. Shared by the Worker
// (src/safety.js), the builder (scripts/build-safety-lists.mjs) and the
// offline checker (scripts/safety-check.mjs), so all three hash the same way.
//
// File layout: "LKSL", a uint32 (little-endian) header length, a JSON header,
// zero padding to a multiple of 8, then each filter's bit array. The header
// names each filter's category, its size in bits (m), probes (k), entries (n)
// and where its bytes start. The bit arrays are read in place: no parsing.

const MAGIC = 'LKSL';

// MurmurHash3, x86 32-bit. Domains are ASCII after normalising.
export function murmur3(text, seed) {
  let h = seed >>> 0;
  const len = text.length;
  const blocks = len & ~3;
  for (let i = 0; i < blocks; i += 4) {
    let k =
      (text.charCodeAt(i) & 0xff) |
      ((text.charCodeAt(i + 1) & 0xff) << 8) |
      ((text.charCodeAt(i + 2) & 0xff) << 16) |
      ((text.charCodeAt(i + 3) & 0xff) << 24);
    k = Math.imul(k, 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, 0x1b873593);
    h ^= k;
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  let k = 0;
  switch (len & 3) {
    case 3:
      k ^= (text.charCodeAt(blocks + 2) & 0xff) << 16;
    // falls through
    case 2:
      k ^= (text.charCodeAt(blocks + 1) & 0xff) << 8;
    // falls through
    case 1:
      k ^= text.charCodeAt(blocks) & 0xff;
      k = Math.imul(k, 0xcc9e2d51);
      k = (k << 15) | (k >>> 17);
      k = Math.imul(k, 0x1b873593);
      h ^= k;
  }
  h ^= len;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// Double hashing (Kirsch and Mitzenmacher): probe i is h1 + i * h2 mod m.
function probes(text, m, k, visit) {
  const h1 = murmur3(text, 0x9747b28c);
  const h2 = (murmur3(text, 0x5bd1e995) | 1) >>> 0;
  for (let i = 0; i < k; i++) {
    if (!visit((h1 + i * h2) % m)) return false;
  }
  return true;
}

// Bits and probes for n entries at false-positive rate p.
export function sizeFor(n, p) {
  const m = Math.ceil((-n * Math.log(p)) / (Math.LN2 * Math.LN2));
  const k = Math.max(1, Math.round((m / n) * Math.LN2));
  return { m: Math.ceil(m / 8) * 8, k };
}

export function buildFilter(entries, p) {
  const { m, k } = sizeFor(entries.length, p);
  const bits = new Uint8Array(m / 8);
  for (const entry of entries) {
    probes(entry, m, k, (bit) => {
      bits[bit >>> 3] |= 1 << (bit & 7);
      return true;
    });
  }
  return { m, k, n: entries.length, bits };
}

export function encodeFilters(filters, meta = {}) {
  // The bit arrays start after the header, and the header holds their
  // offsets, so lay out until the header length stops changing.
  let start = 8;
  for (;;) {
    let offset = start;
    const header = {
      ...meta,
      filters: filters.map((f) => {
        const entry = { category: f.category, m: f.m, k: f.k, n: f.n, offset };
        offset += f.bits.length;
        return entry;
      }),
    };
    const json = new TextEncoder().encode(JSON.stringify(header));
    const need = Math.ceil((8 + json.length) / 8) * 8;
    if (need !== start) {
      start = need;
      continue;
    }
    const out = new Uint8Array(offset);
    out.set(new TextEncoder().encode(MAGIC), 0);
    new DataView(out.buffer).setUint32(4, json.length, true);
    out.set(json, 8);
    filters.forEach((f, i) => out.set(f.bits, header.filters[i].offset));
    return out;
  }
}

// Reads the header once. Returns { meta, has(category, domain), categories }.
export function openFilters(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== MAGIC) throw new Error('not a Linki safety list');
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + length)));
  const filters = meta.filters.map((f) => ({ ...f, bits: bytes.subarray(f.offset, f.offset + f.m / 8) }));
  return {
    meta,
    categories: filters.map((f) => f.category),
    // The first filter whose category contains the domain, or null.
    lookup(domain) {
      for (const f of filters) {
        if (probes(domain, f.m, f.k, (bit) => (f.bits[bit >>> 3] & (1 << (bit & 7))) !== 0)) return f.category;
      }
      return null;
    },
  };
}
