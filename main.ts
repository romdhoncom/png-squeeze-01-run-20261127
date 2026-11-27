// Squeeze screenshots into the smallest PNG (png-squeeze-01-run-20261127).
//
// One program answers all 8 instances of a set in a single run. Each instance
// is a 1280x720 RGBA screenshot held as a stored PNG; the program writes the
// same image back losslessly in as few bytes as it can.
//
// How it works, per instance:
//   1. Decode the stored PNG to RGBA.
//   2. Analyse the image: whether every pixel is opaque, whether every pixel
//      is grey, and whether it uses at most 256 distinct colours.
//   3. Consider every lossless form the PNG format allows here: a palette
//      (colour type 3, entries ordered by count or by luminance, transparent
//      entries first so tRNS stays short), grey (type 0), grey+alpha (type 4),
//      RGB (type 2) or RGBA (type 6), with a single transparent colour keyed
//      by tRNS when the image has exactly one fully transparent value and
//      every other pixel is opaque.
//   4. For each form, try every filter strategy: each row unfiltered or under
//      one fixed filter, each row under the minimum-sum heuristic, each row
//      under the fewest-distinct-byte-pairs heuristic, and each row under
//      brute force (every filter compressed by zlib after the 32 KiB written
//      before it, the smallest kept). Screen every (form, filter) by zlib at
//      level 9 and keep the smallest.
//   5. Compress the winning filtered data twice and keep the smaller stream:
//      zlib at level 9, and a purpose-built optimal-parsing deflate (hash
//      chains, dynamic-programming parse with a bit-cost model refined over
//      two passes, length-limited Huffman codes, dynamic or fixed blocks).
//   6. Write the PNG: IHDR, PLTE, tRNS, IDAT, IEND only, bit depth 8.
//
// The work budget is by data size, never by the clock, so two runs write
// identical bytes: the optimal parser runs two passes on filtered data up to
// 1 MiB and one pass above that, with a fixed hash-chain limit throughout.
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, the one PNG uses) and Adler-32 (the one zlib uses).
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG reading: the stored input (colour type 6) and writing: the answer.
// ---------------------------------------------------------------------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// The RGBA pixels a PNG holds. The input is a stored colour-type-6 PNG, but
// the unfiltering here handles every filter type, so any conforming PNG of
// colour type 6 decodes.
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('not a PNG');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 0;
  const idat = [];
  while (at < bytes.length) {
    const len = bytes.readUInt32BE(at);
    const type = bytes.toString('ascii', at + 4, at + 8);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colourType = data[9];
      if (data[8] !== 8 || colourType !== 6) throw new Error('input must be 8-bit RGBA');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  return { width, height, rgba };
}

const asciiBytes = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

// A PNG file of `chunks`, each [type, data]: signature, then each chunk with
// its length and CRC.
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(asciiBytes(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// The PNG of an image in `form` whose IDAT holds the zlib stream `idat`.
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// PNG row filters.
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let v;
    if (type === 1) v = cur[i] - a;
    else if (type === 2) v = cur[i] - b;
    else if (type === 3) v = cur[i] - ((a + b) >> 1);
    else v = cur[i] - paeth(a, b, c);
    out[i] = v & 255;
  }
}

// The sum of a filtered row's bytes read as signed values, absolute: the
// minimum-sum heuristic's cost (PNG specification section 12.8).
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct pairs of neighbouring bytes a filtered row holds: the
// fewest-distinct-pairs heuristic's cost.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The raw data of an image of `samples` (height rows of width x bpp samples),
// each row behind its filter byte, by `choice`: a filter type (0 to 4) for
// every row, or 'minsum', 'pairs' or 'brute' (each row the filter whose
// filtered bytes cost least under that rule; brute force compresses each
// trial row by zlib after the 32 KiB written before it).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const bruteRow = new Uint8Array(stride + 1);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else {
        bruteRow[0] = t;
        bruteRow.set(trial[t], 1);
        cost = deflateSync(bruteRow, before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Image analysis and the lossless forms.
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  const colours = many ? null : [...counts.entries()].map(([word, count]) => {
    const b = new Uint8Array(Uint32Array.of(word).buffer);
    return { r: b[0], g: b[1], b: b[2], a: b[3], word, count };
  });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: the transparent ones
// first (by alpha), then by `order` ('count' or 'luminance').
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The forms an image can be written in, each with the filter choices it is
// screened with. A palette holds the image in a third of the bytes of RGB
// or less, so when one applies its RGB or RGBA form is not tried; a grey
// image's palette form is tried too, since it can still win.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// The bytes a form's PLTE and tRNS chunks take in its file.
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length)
  + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------------------
// The optimal-parsing deflate: hash chains, a dynamic-programming parse
// under a bit-cost model refined over two passes, length-limited Huffman
// codes, and dynamic or fixed blocks, whichever is smaller.
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSym(len) {
  let s = 0;
  while (s < 28 && LEN_BASE[s + 1] <= len) s++;
  return s;
}

function distSym(d) {
  let s = 0;
  while (s < 29 && DIST_BASE[s + 1] <= d) s++;
  return s;
}

// Huffman code lengths from symbol frequencies, by a binary heap; when the
// tree would run deeper than `maxLen`, every used frequency is raised by a
// growing constant (which flattens the distribution and shortens the tree)
// until it fits. The result is always a valid prefix code.
function heapLengths(freqs) {
  const n = freqs.length;
  const lengths = new Array(n).fill(0);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return { lengths, maxd: 0 };
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return { lengths, maxd: 1 };
  }
  const heap = [];
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].w <= heap[i].w) break;
      const t = heap[p];
      heap[p] = heap[i];
      heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].w < heap[m].w) m = l;
        if (r < heap.length && heap[r].w < heap[m].w) m = r;
        if (m === i) break;
        const t = heap[m];
        heap[m] = heap[i];
        heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) push({ w: freqs[s], sym: s });
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    push({ w: a.w + b.w, sym: -1, l: a, r: b });
  }
  let maxd = 0;
  const walk = (node, d) => {
    if (node.sym >= 0) {
      lengths[node.sym] = d;
      if (d > maxd) maxd = d;
      return;
    }
    walk(node.l, d + 1);
    walk(node.r, d + 1);
  };
  walk(heap[0], 0);
  return { lengths, maxd };
}

function huffmanLengths(freqs, maxLen = 15) {
  let boost = 0;
  const maxF = Math.max(...freqs, 1);
  for (;;) {
    const adj = freqs.map((f) => (f > 0 ? f + boost : 0));
    const { lengths, maxd } = heapLengths(adj);
    if (maxd <= maxLen) return lengths;
    boost = boost === 0 ? 1 : boost * 2;
    if (boost > maxF * 4 + 1024) return lengths;
  }
}

// Canonical Huffman codes from code lengths.
function codesFromLengths(lengths) {
  const n = lengths.length;
  const blCount = new Array(16).fill(0);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Array(16).fill(0);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return codes;
}

function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
  return r;
}

// A bit writer: fields go in least-significant-bit first, Huffman codes
// most-significant-bit first (writeRev), as DEFLATE packs them.
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }

  write(code, len) {
    this.acc |= (code & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }

  writeRev(code, len) {
    this.write(revBits(code, len), len);
  }

  result() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

function hash3(d, i) {
  return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK;
}

// Symbol frequencies of a token sequence (literals and length/distance
// symbols), with the end-of-block symbol counted once.
function tokenFreqs(tokens) {
  const lit = new Array(288).fill(0);
  const dist = new Array(32).fill(0);
  for (const t of tokens) {
    if (t.lit !== undefined) lit[t.lit]++;
    else {
      lit[257 + lenSym(t.len)]++;
      dist[distSym(t.dist)]++;
    }
  }
  lit[256] = 1;
  if (dist.every((f) => f === 0)) dist[0] = 1;
  return { lit, dist };
}

// The bit cost of every literal byte, match length and match distance under
// the given Huffman lengths.
function costModel(litLen, distLen) {
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b] || 8;
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const s = lenSym(L);
    lenCost[L] = (litLen[257 + s] || 8) + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = distSym(d);
    distCost[d] = (distLen[s] || 5) + DIST_EXTRA[s];
  }
  return { litCost, lenCost, distCost };
}

function fixedCostModel() {
  const litLen = new Array(288).fill(8);
  for (let i = 144; i < 256; i++) litLen[i] = 9;
  for (let i = 256; i < 280; i++) litLen[i] = 7;
  const distLen = new Array(32).fill(5);
  return costModel(litLen, distLen);
}

// The cheapest token sequence for `data` under the cost model: a shortest
// path over the data, where each step is a literal or a match found through
// the hash chains (the longest match, the best of the next two distinct
// distances, and the top of the previous length bucket for the longest).
// A match of length 16 or more found after eight chain entries ends the
// chain walk: deeper candidates rarely beat it.
function optimalParse(data, cm, chainLimit = 32) {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const from = new Int32Array(n + 1);
  const mlen = new Int16Array(n + 1);
  const mdist = new Int32Array(n + 1);
  cost[0] = 0;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const litCost = cm.litCost;
  const lenCost = cm.lenCost;
  const distCost = cm.distCost;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (!isFinite(ci)) continue;
    if (i + 2 < n) {
      const h = hash3(data, i);
      prev[i] = head[h];
      head[h] = i;
    }
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      from[i + 1] = i;
      mlen[i + 1] = 1;
      mdist[i + 1] = 0;
    }
    if (i + 2 < n) {
      const maxLen = n - i < 258 ? n - i : 258;
      let cand = prev[i];
      let chain = 0;
      let bestLen = 0;
      let bestDist = 0;
      let alt1Len = 0;
      let alt1Dist = 0;
      let alt2Len = 0;
      let alt2Dist = 0;
      while (cand >= 0 && chain < chainLimit) {
        const dist = i - cand;
        if (dist > 32768) break;
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l >= 3) {
          if (l > bestLen) {
            alt2Len = alt1Len;
            alt2Dist = alt1Dist;
            alt1Len = bestLen;
            alt1Dist = bestDist;
            bestLen = l;
            bestDist = dist;
          } else if (dist !== bestDist) {
            if (l > alt1Len) {
              alt2Len = alt1Len;
              alt2Dist = alt1Dist;
              alt1Len = l;
              alt1Dist = dist;
            } else if (l > alt2Len) {
              alt2Len = l;
              alt2Dist = dist;
            }
          }
          // A match of length 16 or more found after eight chain entries ends
          // the walk: deeper candidates almost never beat it, and the walk
          // is where most of the parsing time goes.
          if (l >= maxLen) break;
          if (l >= 16 && chain >= 8) break;
        }
        cand = prev[cand];
        chain++;
      }
      if (bestLen >= 3) {
        const c = ci + lenCost[bestLen] + distCost[bestDist];
        if (c < cost[i + bestLen]) {
          cost[i + bestLen] = c;
          from[i + bestLen] = i;
          mlen[i + bestLen] = bestLen;
          mdist[i + bestLen] = bestDist;
        }
        const s = lenSym(bestLen);
        if (s > 0) {
          const L2 = LEN_BASE[s] - 1;
          if (L2 >= 3 && L2 < bestLen) {
            const c2 = ci + lenCost[L2] + distCost[bestDist];
            if (c2 < cost[i + L2]) {
              cost[i + L2] = c2;
              from[i + L2] = i;
              mlen[i + L2] = L2;
              mdist[i + L2] = bestDist;
            }
          }
        }
        for (let a = 0; a < 2; a++) {
          const L = a === 0 ? alt1Len : alt2Len;
          const D = a === 0 ? alt1Dist : alt2Dist;
          if (L >= 3 && D !== bestDist) {
            const c3 = ci + lenCost[L] + distCost[D];
            if (c3 < cost[i + L]) {
              cost[i + L] = c3;
              from[i + L] = i;
              mlen[i + L] = L;
              mdist[i + L] = D;
            }
          }
        }
      }
    }
  }
  const tokens = [];
  let j = n;
  while (j > 0) {
    const i = from[j];
    if (mlen[j] === 1) tokens.push({ lit: data[i] });
    else tokens.push({ len: mlen[j], dist: mdist[j] });
    j = i;
  }
  tokens.reverse();
  return tokens;
}

// One dynamic-Huffman block of `tokens` into the writer. The literal/length
// and distance code lengths are run-length coded with symbols 16, 17 and 18
// over the code-length code (whose own lengths are at most 7 bits).
function emitDynamicBlock(bw, tokens, bfinal) {
  const { lit, dist } = tokenFreqs(tokens);
  const litLen = huffmanLengths(lit);
  const distLen = huffmanLengths(dist);
  let nLit = 288;
  while (nLit > 257 && litLen[nLit - 1] === 0) nLit--;
  let nDist = 32;
  while (nDist > 1 && distLen[nDist - 1] === 0) nDist--;
  const litCodes = codesFromLengths(litLen);
  const distCodes = codesFromLengths(distLen);
  const all = litLen.slice(0, nLit).concat(distLen.slice(0, nDist));
  const clFreq = new Array(19).fill(0);
  const clSeq = [];
  for (let i = 0; i < all.length;) {
    const v = all[i];
    if (v === 0) {
      let run = 0;
      while (i + run < all.length && all[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        clSeq.push([18, take - 11, 7]);
        clFreq[18]++;
        run -= take;
      }
      if (run >= 3) {
        clSeq.push([17, run - 3, 3]);
        clFreq[17]++;
        run = 0;
      }
      while (run > 0) {
        clSeq.push([0, 0, 0]);
        clFreq[0]++;
        run--;
      }
    } else {
      clSeq.push([v, 0, 0]);
      clFreq[v]++;
      i++;
      let run = 0;
      while (i + run < all.length && all[i + run] === v) run++;
      i += run;
      while (run >= 3) {
        const take = Math.min(run, 6);
        clSeq.push([16, take - 3, 2]);
        clFreq[16]++;
        run -= take;
      }
      while (run > 0) {
        clSeq.push([v, 0, 0]);
        clFreq[v]++;
        run--;
      }
    }
  }
  const clLen = huffmanLengths(clFreq, 7);
  const clCodes = codesFromLengths(clLen);
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let nCl = 19;
  while (nCl > 4 && clLen[order[nCl - 1]] === 0) nCl--;
  bw.write(bfinal, 1);
  bw.write(2, 2);
  bw.write(nLit - 257, 5);
  bw.write(nDist - 1, 5);
  bw.write(nCl - 4, 4);
  for (let k = 0; k < nCl; k++) bw.write(clLen[order[k]], 3);
  for (const [s, ex, eb] of clSeq) {
    bw.writeRev(clCodes[s], clLen[s]);
    if (eb) bw.write(ex, eb);
  }
  for (const t of tokens) {
    if (t.lit !== undefined) {
      bw.writeRev(litCodes[t.lit], litLen[t.lit]);
    } else {
      const s = lenSym(t.len);
      bw.writeRev(litCodes[257 + s], litLen[257 + s]);
      bw.write(t.len - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSym(t.dist);
      bw.writeRev(distCodes[ds], distLen[ds]);
      bw.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeRev(litCodes[256], litLen[256]);
}

// One fixed-Huffman block of `tokens` into the writer.
function emitFixedBlock(bw, tokens, bfinal) {
  const litLen = new Array(288).fill(8);
  for (let i = 144; i < 256; i++) litLen[i] = 9;
  for (let i = 256; i < 280; i++) litLen[i] = 7;
  const distLen = new Array(32).fill(5);
  const litCodes = codesFromLengths(litLen);
  const distCodes = codesFromLengths(distLen);
  bw.write(bfinal, 1);
  bw.write(1, 2);
  for (const t of tokens) {
    if (t.lit !== undefined) {
      bw.writeRev(litCodes[t.lit], litLen[t.lit]);
    } else {
      const s = lenSym(t.len);
      bw.writeRev(litCodes[257 + s], litLen[257 + s]);
      bw.write(t.len - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSym(t.dist);
      bw.writeRev(distCodes[ds], distLen[ds]);
      bw.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeRev(litCodes[256], litLen[256]);
}

// The zlib stream (header, raw deflate, Adler-32) of `raw` deflate bytes.
function zlibWrap(raw, data) {
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 255;
  out[out.length - 3] = (ad >>> 16) & 255;
  out[out.length - 2] = (ad >>> 8) & 255;
  out[out.length - 1] = ad & 255;
  return out;
}

// The optimal deflate of `data` as a zlib stream: parse under a fixed-cost
// model, rebuild the bit costs from the parse, parse again, and write the
// tokens as one block, dynamic or fixed, whichever is smaller.
function deflateOptimal(data, iterations) {
  let cm = fixedCostModel();
  let tokens = null;
  for (let it = 0; it < iterations; it++) {
    tokens = optimalParse(data, cm, 32);
    const { lit, dist } = tokenFreqs(tokens);
    cm = costModel(huffmanLengths(lit), huffmanLengths(dist));
  }
  const bwD = new BitWriter();
  emitDynamicBlock(bwD, tokens, 1);
  const dyn = bwD.result();
  const bwF = new BitWriter();
  emitFixedBlock(bwF, tokens, 1);
  const fix = bwF.result();
  const raw = dyn.length <= fix.length ? dyn : fix;
  return zlibWrap(raw, data);
}

// ---------------------------------------------------------------------------
// The run: every instance under /input/<id>/ answers /output/<id>/image.png.
// ---------------------------------------------------------------------------
const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

for (const id of readdirSync(IN).sort()) {
  const { rgba } = decodePng(readFileSync(join(IN, id, 'image.png')));
  // Screen every form and filter by zlib at level 9; keep the smallest.
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, WIDTH, HEIGHT, form.bpp, choice);
      const z9len = deflateSync(data, { level: 9, memLevel: 9 }).length + chunks;
      if (best === null || z9len < best.bytes) {
        best = { bytes: z9len, form, choice, data, chunks };
      }
    }
  }
  // Compress the winner twice and keep the smaller stream: zlib at level 9,
  // and the optimal parser. The parse budget follows the data's size, not
  // the clock: two passes on filtered data up to 1 MiB (where the second
  // pass earns its keep) and one pass above that, so the whole set stays
  // well inside the 60 s wall on a single CPU and two runs agree byte for
  // byte.
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  const iterations = best.data.length <= 1000000 ? 2 : 1;
  const opt = deflateOptimal(best.data, iterations);
  const idat = opt.length < z9.length ? opt : z9;
  const png = pngOfForm(WIDTH, HEIGHT, best.form, idat);
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), png);
}
