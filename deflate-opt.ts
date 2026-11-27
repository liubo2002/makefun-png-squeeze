// deflate-opt.ts — an optimal-parse DEFLATE encoder, written for this entry.
//
// zlib (what Node ships) picks its matches greedily with lazy evaluation and
// one fixed set of Huffman tables per block. That leaves bytes on the table:
// on these screenshots an optimal parse in the manner of zopfli writes a
// few percent fewer bytes than zlib level 9. This encoder closes that gap:
//
//   1. LZ77 matches are found with hash chains (3-byte hash, bounded walk).
//   2. The parse is chosen by dynamic programming over the whole block:
//      every position takes the cheapest next step — a literal or a match of
//      any length the longest match allows — priced with the Huffman code
//      lengths the block will actually use.
//   3. The parse runs twice by default: once priced with the fixed Huffman
//      lengths, then again priced with the dynamic tables built from the
//      first parse's frequencies, so the costs match the code that is
//      written. (More passes do not help: the parse oscillates and the
//      size grows again after the second.)
//   4. One dynamic-Huffman block per image (or fixed-size blocks with the
//      blockSize option), with length-limited codes: Huffman tree, and if
//      the tree runs too deep the frequencies are halved and the tree
//      rebuilt, which always terminates at a valid code.
//
// The output is a plain zlib stream (0x78 0xDA header, Adler-32 trailer),
// byte for byte the same format zlib writes, so any PNG reader takes it.
// Everything is a pure function of the input bytes: fixed work per input,
// no clock, no randomness, no environment input, so two runs agree exactly.
// Only Node's built-in modules are used.

// ---------------------------------------------------------------------------
// DEFLATE tables: length and distance codes.
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSym(len) {
  let s = 28;
  while (s > 0 && LEN_BASE[s] > len) s--;
  return s;
}
function distSym(dist) {
  let s = 29;
  while (s > 0 && DIST_BASE[s] > dist) s--;
  return s;
}

// Fixed Huffman code lengths (RFC 9110), used to price the first parse.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// Lengths that end a length-symbol range (plus 258): the only landing
// positions a long match needs besides short exact lengths.
const RANGE_END = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const end = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
  RANGE_END[end] = 1;
}

// ---------------------------------------------------------------------------
// Adler-32 (zlib's trailer checksum).
// ---------------------------------------------------------------------------
function adler32(buf) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length; ) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) {
      a += buf[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// Huffman code lengths from symbol frequencies, capped at maxBits.
// Builds a Huffman tree with a binary heap. If the tree runs deeper than
// maxBits (skewed frequencies do that: one byte may hold half the stream
// while hundreds of rare ones trail off), the frequencies are halved
// (floored at 1) and the tree rebuilt: halving compresses the dynamic
// range, which shallows the tree while keeping the frequent symbols'
// advantage, and it always terminates (all frequencies 1 gives a balanced
// tree). The result is a valid prefix code with every used symbol's
// length between 1 and maxBits.
// ---------------------------------------------------------------------------
export function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const symbols = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) symbols.push(s);
  if (symbols.length === 0) return lengths;
  if (symbols.length === 1) {
    lengths[symbols[0]] = 1;
    return lengths;
  }
  let f = freq.slice();
  for (;;) {
    const depths = huffmanDepths(f, symbols);
    let maxDepth = 0;
    for (const s of symbols) if (depths[s] > maxDepth) maxDepth = depths[s];
    if (maxDepth <= maxBits) {
      for (const s of symbols) lengths[s] = depths[s];
      return lengths;
    }
    f = f.map((x) => (x > 0 ? Math.max(1, x >> 1) : 0));
  }
}

// Huffman tree depths for the symbols with nonzero frequency in f.
// (Binary heap; ties break by insertion order, which keeps the result
// deterministic: the same frequencies always build the same tree.)
function huffmanDepths(freq, symbols) {
  const depths = new Array(freq.length).fill(0);
  const heap = [];
  const heapPush = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (const s of symbols) heapPush({ f: freq[s], s, left: null, right: null });
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    heapPush({ f: a.f + b.f, s: -1, left: a, right: b });
  }
  const walk = (node, depth) => {
    if (node.s >= 0) {
      depths[node.s] = depth;
      return;
    }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(heap[0], 0);
  return depths;
}

// Canonical Huffman codes from lengths (MSB-first codes, as DEFLATE writes).
function codesFromLengths(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Array(lengths.length).fill(0);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) {
      codes[s] = nextCode[l];
      nextCode[l]++;
    }
  }
  return codes;
}

// ---------------------------------------------------------------------------
// Bit writer: DEFLATE writes bits LSB-first inside the stream, while each
// Huffman code is emitted most-significant bit first.
// ---------------------------------------------------------------------------
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  writeBits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeBit(bit) {
    this.writeBits(bit, 1);
  }
  writeCode(code, len) {
    for (let i = len - 1; i >= 0; i--) this.writeBit((code >> i) & 1);
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  finish() {
    this.align();
    return Buffer.from(this.bytes);
  }
}

// ---------------------------------------------------------------------------
// LZ77 match finding with hash chains.
// ---------------------------------------------------------------------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

function hash3(b0, b1, b2) {
  return (((b0 << 10) ^ (b1 << 5) ^ b2) & HASH_MASK) >>> 0;
}

// ---------------------------------------------------------------------------
// Optimal parse of one block. litCost/lenCost/distCost price a literal, a
// match of a given length, and a match at a given distance, in bits.
// Returns the op list: { len, dist } per step (len 1, dist 0 = literal),
// plus the literal/length and distance frequencies the parse uses.
// ---------------------------------------------------------------------------
// Longest-match cache (zopfli's LMC): the matches found by the chain
// walk and the structured check depend only on the data, not on the
// price tables, so iteration 2+ can reuse iteration 1's segments
// instead of walking again. The cache stores, per position, up to
// MAXSEG segments (from, to, dist). Positions with more segments keep
// only the first MAXSEG (the shortest lengths); that is rare and costs
// little.
const MAXSEG = 16;

function optimalParse(data, litCost, lenCostByLen, distCostByDist, chainLimit, perKCap, rowStride, structRows, cache) {
  const N = data.length;
  const cost = new Float64Array(N + 1).fill(Infinity);
  const chLen = new Int32Array(N + 1);
  const chDist = new Int32Array(N + 1);
  cost[0] = 0;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(N).fill(-1);
  // Run lengths: same[i] = how many identical bytes start at i.
  const same = new Uint32Array(N + 1);
  for (let i = N - 1; i >= 0; i--) {
    same[i] = data[i] === data[i + 1] ? same[i + 1] + 1 : 1;
  }
  // Cheapest possible match edge (for the mincost shortcut in the edge
  // loop): the cheapest length cost plus the cheapest distance cost.
  let minLenCost = Infinity;
  for (let L = 3; L <= 258; L++) if (lenCostByLen[L] < minLenCost) minLenCost = lenCostByLen[L];
  let minDistCost = Infinity;
  for (let d = 1; d <= 32768; d++) if (distCostByDist[d] < minDistCost) minDistCost = distCostByDist[d];
  // The length ends above perKCap that still get an edge: every
  // length-symbol range end. Precomputed once per parse: the range ends
  // are fixed, so the list above the cap is the same for every segment.
  const longK = [];
  for (let r = 0; r < 29; r++) {
    const rangeEnd = r === 28 ? 258 : LEN_BASE[r] + (1 << LEN_EXTRA[r]) - 1;
    if (rangeEnd > perKCap) longK.push(rangeEnd);
  }
  // Segments of the sublen function, reused per position: for lengths
  // L in [segFrom[k], segTo[k]] the distance of the match that first
  // reached length L is segDist[k] (zopfli's sublen, kept as segments
  // because it changes only when a longer match is found).
  const segFrom = new Int32Array(64);
  const segTo = new Int32Array(64);
  const segDist = new Int32Array(64);
  // One edge per length-symbol range intersecting [from, to], at the
  // longest length in that intersection: the price is flat inside a
  // range, so the longest is best, and the segment end is covered when
  // it falls inside a range.
  const addSegEdges = (i, ci, from, to, dist) => {
    for (let s = 0; s < 29; s++) {
      const base = LEN_BASE[s];
      if (base > to) break;
      const rangeEnd = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
      if (rangeEnd < from) continue;
      const L = Math.min(to, rangeEnd);
      if (L < from || i + L > N) continue;
      const c = ci + lenCostByLen[L] + distCostByDist[dist];
      if (c < cost[i + L]) {
        cost[i + L] = c;
        chLen[i + L] = L;
        chDist[i + L] = dist;
      }
    }
  };
  // One edge per length symbol's range, at its longest length: within a
  // range the price is flat, so the longest is best. (Defined once per
  // parse, not once per position: it was a per-position closure before
  // and showed up in the profile.)
  const addEdges = (i, ci, len, dist) => {
    for (let s = 0; s < 29; s++) {
      const base = LEN_BASE[s];
      if (base > len) break;
      const rangeEnd = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
      const L = Math.min(len, rangeEnd);
      if (i + L > N) continue;
      const c = ci + lenCostByLen[L] + distCostByDist[dist];
      if (c < cost[i + L]) {
        cost[i + L] = c;
        chLen[i + L] = L;
        chDist[i + L] = dist;
      }
    }
  };
  for (let i = 0; i < N; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    // Matches first, against chains holding only positions before i;
    // only then is i itself inserted, so a match can never point at
    // its own position (distance 0, which the format cannot express).
    const lit = ci + litCost[data[i]];
    if (lit < cost[i + 1]) {
      cost[i + 1] = lit;
      chLen[i + 1] = 1;
      chDist[i + 1] = 0;
    }
    // Long-run shortcut (zopfli's ZOPFLI_SHORTCUT_LONG_REPETITIONS):
    // deep inside a run of identical bytes, a 258-byte match at
    // distance 1 is the cheapest way to cover bytes, so take that jump
    // without walking the chain. The chain is still updated below, so
    // later positions can match against this one.
    if (same[i] > 516 && i > 258 && i + 516 < N && same[i - 258] > 258) {
      const c = ci + lenCostByLen[258] + distCostByDist[1];
      if (c < cost[i + 258]) {
        cost[i + 258] = c;
        chLen[i + 258] = 258;
        chDist[i + 258] = 1;
      }
    } else if (i + MIN_MATCH <= N) {
      // The segments (and the cheapest full-length match) either come
      // from the longest-match cache (iteration 2+: the matches depend
      // only on the data, so iteration 1's walk is reused and the
      // expensive walk is skipped) or from a fresh walk + structured
      // check (iteration 1, which also fills the cache).
      let bestLen = 0;
      let nSeg = 0;
      let cheapLen = 0;
      let cheapDist = 0;
      let cheapCost = Infinity;
      const limit = Math.min(MAX_MATCH, N - i);
      if (cache && cache.filled) {
        nSeg = cache.nSeg[i];
        for (let s = 0; s < nSeg; s++) {
          const o = i * MAXSEG + s;
          segFrom[s] = cache.from[o];
          segTo[s] = cache.to[o];
          segDist[s] = cache.dist[o];
        }
        for (let s = 0; s < nSeg; s++) {
          const len = segTo[s];
          if (len >= MIN_MATCH) {
            const c = lenCostByLen[len] + distCostByDist[segDist[s]];
            if (c < cheapCost) {
              cheapCost = c;
              cheapLen = len;
              cheapDist = segDist[s];
            }
          }
        }
      } else {
      // Walk the hash chain: track the sublen segments (for every length
      // reached, the distance of the match that first reached it) and the
      // cheapest full-length match (a short match close by often beats a
      // long match far away). No early break on a long match: a later
      // candidate may reach further, and only the max length stops the
      // walk. Runs of identical bytes are skipped in one step.
      if (i + 2 < N) {
        const h = hash3(data[i], data[i + 1], data[i + 2]);
        let cur = head[h];
        let probes = 0;
        const sameI = same[i];
        while (cur >= 0 && probes < chainLimit) {
          const dist = i - cur;
          if (dist > 32768) break;
          if (bestLen === 0 || data[cur + bestLen] === data[i + bestLen]) {
            let len = 0;
            // Skip the run of identical bytes in one step, but only when
            // the first bytes actually match: the guard above checks the
            // byte at bestLen, not at 0, so a hash collision could pass
            // it with different first bytes.
            if (data[cur] === data[i]) {
              const run = sameI < same[cur] ? sameI : same[cur];
              if (run >= 3) len = run < limit ? run : limit;
            }
            if (len < limit) {
              // Extend four bytes at a time: screenshots hold long runs of
              // identical bytes, and a 32-bit compare covers four of them.
              const limit4 = limit - 3;
              while (len < limit4 && data.readUInt32LE(cur + len) === data.readUInt32LE(i + len)) len += 4;
              while (len < limit && data[cur + len] === data[i + len]) len++;
            }
            if (len > bestLen) {
              if (nSeg < 64) {
                segFrom[nSeg] = bestLen + 1;
                segTo[nSeg] = len;
                segDist[nSeg] = dist;
                nSeg++;
              }
              bestLen = len;
              if (len === limit) break;
            }
            if (len >= MIN_MATCH) {
              const c = lenCostByLen[len] + distCostByDist[dist];
              if (c < cheapCost) {
                cheapCost = c;
                cheapLen = len;
                cheapDist = dist;
              }
            }
          }
          cur = prev[cur];
          probes++;
        }
      }
      // Structured distances (after the chain walk): in a filtered
      // screenshot the same column in a previous row is a very likely
      // match (distance = rowStride, 2*rowStride, ...). Only EXTEND
      // bestLen: the chain already priced the short lengths at nearer
      // distances, so a structured match claims only the lengths beyond
      // what the chain reached. This finds whole repeated rows that a
      // short chain walk would never reach, at the cost of a few direct
      // extensions per position instead of a long walk.
      if (rowStride > 0 && bestLen < limit) {
        const maxK = Math.min(structRows, Math.floor(32768 / rowStride));
        const sameI = same[i];
        for (let k = 1; k <= maxK; k++) {
          const d = k * rowStride;
          if (d > i) break;
          const cur = i - d;
          if (bestLen > 0 && data[cur + bestLen] !== data[i + bestLen]) continue;
          let len = 0;
          if (data[cur] === data[i]) {
            const run = sameI < same[cur] ? sameI : same[cur];
            if (run >= 3) len = run < limit ? run : limit;
          }
          if (len < limit) {
            const limit4 = limit - 3;
            while (len < limit4 && data.readUInt32LE(cur + len) === data.readUInt32LE(i + len)) len += 4;
            while (len < limit && data[cur + len] === data[i + len]) len++;
          }
          if (len > bestLen) {
            if (nSeg < 64) {
              segFrom[nSeg] = bestLen + 1;
              segTo[nSeg] = len;
              segDist[nSeg] = d;
              nSeg++;
            }
            bestLen = len;
            if (len === limit) break;
          }
          if (len >= MIN_MATCH) {
            const c = lenCostByLen[len] + distCostByDist[d];
            if (c < cheapCost) {
              cheapCost = c;
              cheapLen = len;
              cheapDist = d;
            }
          }
        }
      }
      // Store the segments in the cache for the next iteration (capped
      // at MAXSEG; extra segments are the longest, rarest ones).
      if (cache) {
        const m = nSeg < MAXSEG ? nSeg : MAXSEG;
        cache.nSeg[i] = m;
        for (let s = 0; s < m; s++) {
          const o = i * MAXSEG + s;
          cache.from[o] = segFrom[s];
          cache.to[o] = segTo[s];
          cache.dist[o] = segDist[s];
        }
      }
      } // end of walk mode (cache mode loads segments above instead)
      // Zopfli-faithful edges: one edge for EVERY length k the matches
      // reach, priced with the distance that first reached k. Stopping a
      // match at an exact position (a row or pattern boundary) matters:
      // keeping only the longest length per symbol range forces overshoot
      // and loses bytes. But a full per-k loop is 256 relaxations a
      // position, which dominates the runtime on long streams, and long
      // matches are almost always taken to a range end or the segment
      // end anyway. So: every k up to perKCap (where exact landings
      // matter most), plus every range end and segment end above that.
      // The loop below iterates only over the k values that get an edge.
      const minMatchCost = minLenCost + minDistCost;
      for (let s = 0; s < nSeg; s++) {
        const from = segFrom[s] < 3 ? 3 : segFrom[s]; // DEFLATE matches are at least 3; lengths 1-2 are literals
        const to = segTo[s];
        const dc = distCostByDist[segDist[s]];
        const dist = segDist[s];
        // Short lengths: every k up to perKCap. This loop is the hot
        // path, so it iterates only over the k values that get an edge —
        // the old code looped over every k up to `to` and skipped most
        // of them with a continue, which cost as much as the edge itself.
        const shortEnd = to < perKCap ? to : perKCap;
        for (let k = from; k <= shortEnd; k++) {
          const t = i + k;
          if (t > N) break;
          if (cost[t] <= ci + minMatchCost) continue;
          const c = ci + lenCostByLen[k] + dc;
          if (c < cost[t]) {
            cost[t] = c;
            chLen[t] = k;
            chDist[t] = dist;
          }
        }
        // Long lengths: only range ends and the segment end.
        if (to > perKCap) {
          for (let j = 0; j < longK.length; j++) {
            const k = longK[j];
            if (k > to) break;
            const t = i + k;
            if (t > N) break;
            if (cost[t] <= ci + minMatchCost) continue;
            const c = ci + lenCostByLen[k] + dc;
            if (c < cost[t]) {
              cost[t] = c;
              chLen[t] = k;
              chDist[t] = dist;
            }
          }
          if (!RANGE_END[to]) {
            const t = i + to;
            if (t <= N && cost[t] > ci + minMatchCost) {
              const c = ci + lenCostByLen[to] + dc;
              if (c < cost[t]) {
                cost[t] = c;
                chLen[t] = to;
                chDist[t] = dist;
              }
            }
          }
        }
      }
      if (cheapLen >= MIN_MATCH) addEdges(i, ci, cheapLen, cheapDist);
    }
    // Insert this position into the hash chain for later positions to
    // match against. Only in walk mode: cache mode never walks, so it
    // needs no chains.
    if ((!cache || !cache.filled) && i + 2 < N) {
      const h = hash3(data[i], data[i + 1], data[i + 2]);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  // Backtrack into ops.
  const ops = [];
  const litFreq = new Array(288).fill(0);
  const distFreq = new Array(30).fill(0);
  let i = N;
  while (i > 0) {
    const L = chLen[i];
    const D = chDist[i];
    if (L === 1) {
      ops.push({ len: 1, dist: 0, byte: data[i - 1] });
      litFreq[data[i - 1]]++;
    } else {
      ops.push({ len: L, dist: D });
      litFreq[257 + lenSym(L)]++;
      distFreq[distSym(D)]++;
    }
    i -= L;
  }
  ops.reverse();
  litFreq[256]++; // end-of-block symbol
  return { ops, litFreq, distFreq };
}

// ---------------------------------------------------------------------------
// Emit one dynamic-Huffman block for the parsed ops.
// ---------------------------------------------------------------------------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitBlock(writer, isLast, ops, litLen, litCode, distLen, distCode) {
  writer.writeBit(isLast ? 1 : 0);
  writer.writeBits(2, 2); // dynamic Huffman block
  const HLIT = 286;
  const HDIST = 30;
  writer.writeBits(HLIT - 257, 5);
  writer.writeBits(HDIST - 1, 5);
  // Code lengths of the literal/length and distance codes, RLE'd.
  const allLens = [...litLen.slice(0, HLIT), ...distLen.slice(0, HDIST)];
  const rle = [];
  let idx = 0;
  while (idx < allLens.length) {
    const v = allLens[idx];
    if (v === 0) {
      let run = 0;
      while (idx + run < allLens.length && allLens[idx + run] === 0) run++;
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push([18, 7, take - 11]);
        left -= take;
      }
      if (left >= 3) {
        rle.push([17, 3, left - 3]);
        left = 0;
      }
      for (let k = 0; k < left; k++) rle.push([0, 0, 0]);
      idx += run;
    } else {
      rle.push([v, 0, 0]);
      let run = 1;
      while (idx + run < allLens.length && allLens[idx + run] === v) run++;
      let extra = run - 1;
      while (extra >= 3) {
        const take = Math.min(extra, 6);
        rle.push([16, 2, take - 3]);
        extra -= take;
      }
      for (let k = 0; k < extra; k++) rle.push([v, 0, 0]);
      idx += run;
    }
  }
  const clFreq = new Array(19).fill(0);
  for (const [sym] of rle) clFreq[sym]++;
  const clLen = buildLengths(clFreq, 7);
  const clCode = codesFromLengths(clLen);
  // HCLEN: number of code-length codes sent, minus 4; trailing zero-length
  // entries in CL_ORDER may be dropped, but at least 4 are sent.
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  writer.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) writer.writeBits(clLen[CL_ORDER[k]], 3);
  for (const [sym, extraBits, extraVal] of rle) {
    writer.writeCode(clCode[sym], clLen[sym]);
    if (extraBits > 0) writer.writeBits(extraVal, extraBits);
  }
  // Data symbols.
  for (const op of ops) {
    if (op.len === 1) {
      writer.writeCode(litCode[op.byte], litLen[op.byte]);
    } else {
      const s = lenSym(op.len);
      writer.writeCode(litCode[257 + s], litLen[257 + s]);
      if (LEN_EXTRA[s] > 0) writer.writeBits(op.len - LEN_BASE[s], LEN_EXTRA[s]);
      const d = distSym(op.dist);
      writer.writeCode(distCode[d], distLen[d]);
      if (DIST_EXTRA[d] > 0) writer.writeBits(op.dist - DIST_BASE[d], DIST_EXTRA[d]);
    }
  }
  writer.writeCode(litCode[256], litLen[256]);
}

// ---------------------------------------------------------------------------
// Whole-stream entry point: optimal-parse deflate of a Buffer, returned as
// a complete zlib stream. opts: chainLimit (hash-chain walk bound, default
// 128), blockSize (bytes per dynamic block, 0 = whole input in one
// block, default 0), and iterations (optimal parses per block, default 2).
// Splitting into blocks lets the Huffman tables follow local statistics;
// one block keeps matches spanning the whole image.
// ---------------------------------------------------------------------------
export function deflateOptimal(data, opts = {}) {
  const chainLimit = opts.chainLimit ?? 128;
  const blockSize = opts.blockSize ?? 0;
  // iterations: how many optimal parses run per block (default 2). The
  // first parse prices with the fixed Huffman lengths; each later parse
  // re-prices with tables built from the previous parse's frequencies,
  // which is how the parse converges on the dynamic tables it will
  // actually be emitted with (zopfli iterates the same way). One pass
  // parses once with fixed costs and emits with tables matched to that
  // parse; extra passes cost a full DP run each, so this is the main
  // quality/time knob.
  // Price tables for a pass: literal costs, length costs by length, and
  // distance costs by distance, all in bits.
  const priceTables = (litLen, distLen) => {
    const litCost = new Float64Array(256);
    for (let b = 0; b < 256; b++) litCost[b] = litLen[b];
    const lenCostByLen = new Float64Array(259);
    for (let L = 3; L <= 258; L++) {
      const s = lenSym(L);
      lenCostByLen[L] = litLen[257 + s] + LEN_EXTRA[s];
    }
    const distCostByDist = new Float64Array(32769);
    for (let d = 1; d <= 32768; d++) {
      const s = distSym(d);
      distCostByDist[d] = distLen[s] + DIST_EXTRA[s];
    }
    return { litCost, lenCostByLen, distCostByDist };
  };
  const blocks = [];
  for (let start = 0; start < data.length; start += blockSize || data.length) {
    blocks.push(data.subarray(start, blockSize ? Math.min(data.length, start + blockSize) : data.length));
  }
  const iterations = opts.iterations ?? 2;
  // Longest-match cache, shared across blocks (reset per block): the
  // segments depend only on the data, so iteration 2+ of a block reuses
  // iteration 1's segments instead of walking again. Only created when
  // there is a second iteration to reuse it.
  const maxBlockLen = blocks.reduce((m, b) => Math.max(m, b.length), 0);
  const cache = iterations > 1 ? {
    nSeg: new Uint8Array(maxBlockLen),
    from: new Uint16Array(maxBlockLen * MAXSEG),
    to: new Uint16Array(maxBlockLen * MAXSEG),
    dist: new Uint16Array(maxBlockLen * MAXSEG),
    filled: false,
  } : null;
  // perKCap: exact per-k landing edges are kept only for lengths up to
  // this cap (plus every range end and segment end above it). Short
  // matches are where exact landings matter; long matches almost always
  // land on a range end. A lower cap is much faster; the score cost is
  // small. Default 64.
  const perKCap = opts.perKCap ?? 64;
  // perKCap2: the per-k cap for iterations after the first. Iteration 2
  // reuses the cached segments (no walk), so its cost is the edge loop;
  // a lower cap there is much faster and costs little, because the
  // first iteration already placed the exact landings.
  const perKCap2 = opts.perKCap2 ?? perKCap;
  // rowStride: bytes per filtered row (width*bpp + 1), 0 = disabled.
  // Structured distances (multiples of rowStride) are checked directly
  // after the chain walk, to find repeated rows a short chain misses.
  // structRows caps how many rows back to check (default 64).
  const rowStride = opts.rowStride ?? 0;
  const structRows = opts.structRows ?? 64;
  // Per block: iterate the parse, but MEASURE the emitted bytes after
  // every iteration and keep the best. The DP prices with the previous
  // parse's tables, so a later parse can be worse than an earlier one
  // when the tables move (the parse oscillates); keeping the last parse
  // throws away the best one. This is what zopfli does: it measures the
  // true block size (tables included) each iteration and keeps the best.
  const bestBlocks = blocks.map((block, bi) => {
    const isLast = bi === blocks.length - 1;
    const fixed = priceTables(FIXED_LIT_LEN, FIXED_DIST_LEN);
    if (cache) cache.filled = false;
    let parse = optimalParse(block, fixed.litCost, fixed.lenCostByLen, fixed.distCostByDist, chainLimit, perKCap, rowStride, structRows, cache);
    if (cache) cache.filled = true;
    let best = null;
    for (let it = 0; it < iterations; it++) {
      const litFreq = parse.litFreq;
      const distFreq = parse.distFreq;
      if (distFreq.every((f) => f === 0)) distFreq[0] = 1;
      const litLen = buildLengths(litFreq, 15);
      const distLen = buildLengths(distFreq, 15);
      const litCode = codesFromLengths(litLen);
      const distCode = codesFromLengths(distLen);
      const w = new BitWriter();
      emitBlock(w, isLast, parse.ops, litLen, litCode, distLen, distCode);
      const bytes = w.finish();
      if (best === null || bytes.length < best.bytes.length) {
        best = { bytes, ops: parse.ops, litLen, litCode, distLen, distCode };
      }
      if (it + 1 < iterations) {
        const dyn = priceTables(litLen, distLen);
        parse = optimalParse(block, dyn.litCost, dyn.lenCostByLen, dyn.distCostByDist, chainLimit, perKCap2, rowStride, structRows, cache);
      }
    }
    return best;
  });
  const writer = new BitWriter();
  bestBlocks.forEach((best, bi) => {
    const isLast = bi === bestBlocks.length - 1;
    emitBlock(writer, isLast, best.ops, best.litLen, best.litCode, best.distLen, best.distCode);
  });
  const deflateData = writer.finish();
  // Zlib wrapper: 0x78 0xDA header, Adler-32 trailer.
  const out = Buffer.alloc(2 + deflateData.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  deflateData.copy(out, 2);
  out.writeUInt32BE(adler32(data), 2 + deflateData.length);
  return out;
}
