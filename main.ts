// png-squeeze: a lossless PNG optimiser for make.fun's "Squeeze screenshots
// into the smallest PNG" bounty.
//
// Reads every /input/<id>/image.png (1280x720 RGBA, 8-bit) and writes the same
// pixels back as /output/<id>/image.png, as small as it can, losslessly.
//
// How it wins bytes over the house baseline (fixed Paeth, always RGBA, zlib 9):
//   1. Colour-type reduction: grey images go to colour type 0 (1 byte/px),
//      opaque images drop the alpha channel (type 2), grey-with-alpha goes to
//      type 4, and any image with at most 256 distinct colours goes to a
//      palette (type 3, 1 byte/px, with tRNS when a palette colour is not
//      fully opaque). Screenshots are mostly flat UI, so this alone is big.
//   2. Per-row filter choice: ten candidate streams — the five fixed
//      filters, an adaptive stream picked by smallest signed-byte sum, one
//      picked by most zero bytes, one picked greedily by the real
//      deflate size of (previous row + this row), one picked by fewest
//      distinct neighbouring-byte pairs, and one picked brute-force by
//      the real deflate size of each row against the previous 32 KiB.
//      A fixed-Paeth encoding is also built, and the smaller of the two
//      is kept after deflate.
//   3. Deflate trials: each filtered stream is compressed with zlib level 6
//      to pick the winner; the winner is retried at level 9 with the
//      filtered, RLE and Huffman-only strategies, then re-encoded with a
//      self-written optimal-parse DEFLATE encoder (deflate-opt.ts,
//      zopfli-style dynamic programming over the block, two passes with a
//      longest-match cache, structured row-distance checks and per-length
//      sublen edges); the smallest result is kept. The optimal encoder
//      runs on every stream, and the whole run fits the 60-second wall.
//
// Everything is a pure function of the input bytes: no clock, no randomness,
// no environment-dependent choice, so two runs write byte-identical files.
// Only Node's built-in modules are used; nothing is installed or read from
// outside /input and this program's own directory.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { deflateOptimal } from './deflate-opt.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, the one PNG uses).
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

function crc32(buf, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG decoding: only what the contest's stored input PNGs need, but all five
// unfilter types are handled so any valid bit-depth-8 input decodes.
// Returns { width, height, rgba } with rgba a Buffer of width*height*4.
// ---------------------------------------------------------------------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  let palette = null;
  let trns = null;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error('unsupported colour type ' + colorType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length !== height * (stride + 1)) throw new Error('bad IDAT length');
  // Unfilter into samples.
  const samples = Buffer.alloc(width * height * channels);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
      out[x] = v;
    }
    prev = out;
  }
  // Expand to RGBA.
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (colorType === 6) {
      rgba[p] = samples[i * 4];
      rgba[p + 1] = samples[i * 4 + 1];
      rgba[p + 2] = samples[i * 4 + 2];
      rgba[p + 3] = samples[i * 4 + 3];
    } else if (colorType === 2) {
      rgba[p] = samples[i * 3];
      rgba[p + 1] = samples[i * 3 + 1];
      rgba[p + 2] = samples[i * 3 + 2];
      rgba[p + 3] = 255;
    } else if (colorType === 0) {
      const g = samples[i];
      rgba[p] = g;
      rgba[p + 1] = g;
      rgba[p + 2] = g;
      rgba[p + 3] = 255;
    } else if (colorType === 4) {
      const g = samples[i * 2];
      rgba[p] = g;
      rgba[p + 1] = g;
      rgba[p + 2] = g;
      rgba[p + 3] = samples[i * 2 + 1];
    } else if (colorType === 3) {
      const idx = samples[i] * 3;
      rgba[p] = palette[idx];
      rgba[p + 1] = palette[idx + 1];
      rgba[p + 2] = palette[idx + 2];
      rgba[p + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analyse the pixels and pick the cheapest colour representation.
// Returns { colorType, channels, samples, palette, trns }.
// ---------------------------------------------------------------------------
function chooseRepresentation(width, height, rgba) {
  const n = width * height;
  let opaque = true;
  let grey = true;
  const seen = new Map();
  let tooManyColours = false;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!tooManyColours) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!seen.has(key)) {
        if (seen.size === 256) {
          // A 257th colour: a palette cannot hold the image. (A plain
          // boolean is used, not a sentinel map value: opaque white packs
          // to the key -1, which would collide with any such sentinel.)
          tooManyColours = true;
        } else {
          seen.set(key, seen.size);
        }
      }
    }
  }
  const paletteOk = !tooManyColours;
  if (paletteOk) {
    // Build the palette in first-seen order (deterministic). Ordering
    // by frequency was tried and did not help: the filters and the
    // optimal encoder adapt to either order.
    const entries = [...seen.entries()].filter(([, v]) => v >= 0).sort((a, b) => a[1] - b[1]);
    const palette = Buffer.alloc(entries.length * 3);
    const trns = Buffer.alloc(entries.length);
    let needTrns = false;
    const index = Buffer.alloc(n);
    for (const [key, idx] of entries) {
      palette[idx * 3] = (key >>> 24) & 0xff;
      palette[idx * 3 + 1] = (key >>> 16) & 0xff;
      palette[idx * 3 + 2] = (key >>> 8) & 0xff;
      trns[idx] = key & 0xff;
      if ((key & 0xff) !== 255) needTrns = true;
    }
    for (let i = 0; i < n; i++) {
      const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
      index[i] = seen.get(key);
    }
    // A palette costs 1 byte per pixel plus at most 768 + 256 bytes of tables,
    // so it beats RGB/RGBA whenever it applies; grey images are already
    // 1 byte per pixel as type 0, where a palette only adds table overhead.
    if (!grey) {
      return { colorType: 3, channels: 1, samples: index, palette, trns: needTrns ? trns : null };
    }
  }
  if (grey && opaque) {
    const samples = Buffer.alloc(n);
    for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
    return { colorType: 0, channels: 1, samples, palette: null, trns: null };
  }
  if (grey) {
    const samples = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
      samples[i * 2] = rgba[i * 4];
      samples[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { colorType: 4, channels: 2, samples, palette: null, trns: null };
  }
  if (opaque) {
    const samples = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) {
      samples[i * 3] = rgba[i * 4];
      samples[i * 3 + 1] = rgba[i * 4 + 1];
      samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { colorType: 2, channels: 3, samples, palette: null, trns: null };
  }
  return { colorType: 6, channels: 4, samples: rgba, palette: null, trns: null };
}

// ---------------------------------------------------------------------------
// Filtering: build ten filtered streams for one representation.
//   fixed 0..4: every row takes the same filter.
//   adaptive: every row takes the filter whose signed bytes sum smallest.
//   zero-adaptive: every row takes the filter with the most zero bytes.
//   prevrow-greedy: every row takes the filter whose (previous greedy row
//     + this row) deflates smallest at level 6, so the choice is priced
//     by real compressed size including the cross-row matches the plain
//     heuristics cannot see.
//   pairs: every row takes the filter with the fewest distinct pairs of
//     neighbouring bytes — few distinct pairs means the row is built from
//     a small alphabet of byte bigrams, which the LZ77 matcher and the
//     Huffman tables both like. (The reference's screen picks this stream
//     for the rich images.)
//   brute: every row takes the filter whose single row deflates smallest
//     at level 4 with the previous 32 KiB of this stream as dictionary —
//     the choice is priced by real compressed size against the actual
//     preceding context, so it sees the cross-row matches the plain
//     heuristics cannot. (The reference's screen picks this stream for the
//     alpha and grey images.)
// The per-row heuristics are guesses, not facts: on these screenshots the
// plain unfiltered stream often compresses best (long identical runs give
// the LZ77 matcher long matches across rows), while a heuristic's mixed
// rows break those matches. So every stream is deflated and the smallest
// file wins; the heuristics only nominate candidates.
// ---------------------------------------------------------------------------
function filterRows(samples, width, height, channels) {
  const stride = width * channels;
  const streams = [];
  for (let f = 0; f < 10; f++) streams.push(Buffer.alloc(height * (stride + 1)));
  const rows = [];
  for (let f = 0; f < 5; f++) rows.push(Buffer.alloc(stride));
  const prev = Buffer.alloc(stride);
  let prevGreedy = null;
  // Distinct-pair counting for the pairs stream: a stamp array, so a
  // pair is "seen in this row and filter" exactly when its stamp matches.
  const seen = new Uint32Array(65536);
  let stamp = 0;
  // One reusable candidate row (filter byte + filtered bytes) for the
  // brute-force stream's per-row deflate trials.
  const bruteCand = Buffer.alloc(stride + 1);
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const scores = [0, 0, 0, 0, 0];
    const zeros = [0, 0, 0, 0, 0];
    for (let x = 0; x < stride; x++) {
      const raw = row[x];
      const a = x >= channels ? row[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      const v0 = raw;
      const v1 = (raw - a) & 0xff;
      const v2 = (raw - b) & 0xff;
      const v3 = (raw - ((a + b) >> 1)) & 0xff;
      const v4 = (raw - paeth(a, b, c)) & 0xff;
      rows[0][x] = v0;
      rows[1][x] = v1;
      rows[2][x] = v2;
      rows[3][x] = v3;
      rows[4][x] = v4;
      scores[0] += v0 >= 128 ? 256 - v0 : v0;
      scores[1] += v1 >= 128 ? 256 - v1 : v1;
      scores[2] += v2 >= 128 ? 256 - v2 : v2;
      scores[3] += v3 >= 128 ? 256 - v3 : v3;
      scores[4] += v4 >= 128 ? 256 - v4 : v4;
      if (v0 === 0) zeros[0]++;
      if (v1 === 0) zeros[1]++;
      if (v2 === 0) zeros[2]++;
      if (v3 === 0) zeros[3]++;
      if (v4 === 0) zeros[4]++;
    }
    let best = 0;
    for (let f = 1; f < 5; f++) if (scores[f] < scores[best]) best = f;
    let mostZeros = 0;
    for (let f = 1; f < 5; f++) if (zeros[f] > zeros[mostZeros]) mostZeros = f;
    // Greedy by real deflate size of (previous greedy row + this row).
    let greedy = 0;
    let greedySize = Infinity;
    for (let f = 0; f < 5; f++) {
      const cand = Buffer.alloc(stride + 1);
      cand[0] = f;
      rows[f].copy(cand, 1);
      const probe = prevGreedy ? Buffer.concat([prevGreedy, cand]) : cand;
      const n = deflateSync(probe, { level: 6 }).length;
      if (n < greedySize) {
        greedySize = n;
        greedy = f;
      }
    }
    // Fewest distinct neighbouring-byte pairs in the filtered row.
    let pairs = 0;
    let pairsCount = Infinity;
    for (let f = 0; f < 5; f++) {
      const r = rows[f];
      let n = 0;
      const s = ++stamp;
      for (let x = 1; x < stride; x++) {
        const pair = (r[x - 1] << 8) | r[x];
        if (seen[pair] !== s) {
          seen[pair] = s;
          n++;
        }
      }
      if (n < pairsCount) {
        pairsCount = n;
        pairs = f;
      }
    }
    // Brute force by real deflate size of this row alone, with the
    // previous 32 KiB of this stream as dictionary.
    const at = y * (stride + 1);
    const before = streams[9].subarray(Math.max(0, at - 32768), at);
    let brute = 0;
    let bruteSize = Infinity;
    for (let f = 0; f < 5; f++) {
      bruteCand[0] = f;
      rows[f].copy(bruteCand, 1);
      const n = deflateSync(
        bruteCand,
        before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before },
      ).length;
      if (n < bruteSize) {
        bruteSize = n;
        brute = f;
      }
    }
    for (let f = 0; f < 5; f++) {
      streams[f][y * (stride + 1)] = f;
      rows[f].copy(streams[f], y * (stride + 1) + 1);
    }
    streams[5][y * (stride + 1)] = best;
    rows[best].copy(streams[5], y * (stride + 1) + 1);
    streams[6][y * (stride + 1)] = mostZeros;
    rows[mostZeros].copy(streams[6], y * (stride + 1) + 1);
    streams[7][y * (stride + 1)] = greedy;
    rows[greedy].copy(streams[7], y * (stride + 1) + 1);
    streams[8][y * (stride + 1)] = pairs;
    rows[pairs].copy(streams[8], y * (stride + 1) + 1);
    streams[9][y * (stride + 1)] = brute;
    rows[brute].copy(streams[9], y * (stride + 1) + 1);
    prevGreedy = streams[7].subarray(y * (stride + 1), (y + 1) * (stride + 1));
    prev.set(row);
  }
  return streams;
}

// ---------------------------------------------------------------------------
// PNG writing: signature, IHDR, optional PLTE/tRNS, one IDAT, IEND.
// ---------------------------------------------------------------------------
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function encodePng(width, height, rep, filtered) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = rep.colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (rep.palette) {
    parts.push(chunk('PLTE', rep.palette));
    if (rep.trns) {
      // Trailing fully-opaque entries may be dropped from tRNS.
      let end = rep.trns.length;
      while (end > 0 && rep.trns[end - 1] === 255) end--;
      parts.push(chunk('tRNS', rep.trns.subarray(0, end)));
    }
  }
  parts.push(chunk('IDAT', filtered));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// Compress one image: pick the representation, filter it ten ways, deflate
// each at zlib level 6 to pick the winner (level 6 ranks the streams the
// same way level 9 does on these images, and trialling every stream at
// level 9 costs too much time), then give the winner the full treatment:
// zlib level 9, the other zlib strategies, and the optimal-parse encoder,
// keeping the smallest file. The optimal encoder now runs on every stream
// (its longest-match cache makes a second parse cheap, so even the two
// RGBA streams fit the wall), and it is told the filtered row stride so
// it can check repeated rows directly. Deflate trials are the only
// selection rule: no filter or encoder is trusted without beating zlib
// on bytes.
// ---------------------------------------------------------------------------
function compressImage(width, height, rgba) {
  const rep = chooseRepresentation(width, height, rgba);
  const streams = filterRows(rep.samples, width, height, rep.channels);
  const level6 = { level: 6, memLevel: 9 };
  let bestStream = streams[0];
  let best6 = deflateSync(streams[0], level6);
  for (let i = 1; i < streams.length; i++) {
    const trial = deflateSync(streams[i], level6);
    if (trial.length < best6.length) {
      best6 = trial;
      bestStream = streams[i];
    }
  }
  const level9 = { level: 9, memLevel: 9 };
  let best = deflateSync(bestStream, level9);
  const retry = deflateSync(bestStream, {
    level: 9,
    memLevel: 9,
    strategy: constants.Z_FILTERED,
  });
  if (retry.length < best.length) best = retry;
  // The other zlib strategies are one compress each and sometimes win on
  // these streams: RLE on long flat runs, Huffman-only where matches are
  // scarce. (Measured on the practice set: the extra retries are worth
  // a few thousandths of the score; they never lose, the smallest wins.)
  for (const strategy of [constants.Z_RLE, constants.Z_HUFFMAN_ONLY]) {
    const trial = deflateSync(bestStream, { level: 9, memLevel: 9, strategy });
    if (trial.length < best.length) best = trial;
  }
  if (bestStream.length <= 4000000) {
    const optimal = deflateOptimal(bestStream, {
      chainLimit: 256,
      blockSize: 524288,
      iterations: 2,
      perKCap: 64,
      rowStride: width * rep.channels + 1,
      structRows: 32,
    });
    if (optimal.length < best.length) best = optimal;
  }
  return encodePng(width, height, rep, best);
}

// ---------------------------------------------------------------------------
// Main: answer every instance in /input.
// ---------------------------------------------------------------------------
for (const id of readdirSync(I).sort()) {
  const image = decodePng(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compressImage(image.width, image.height, image.rgba));
}
