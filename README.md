# makefun-png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/liubo2002/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/liubo2002/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG optimiser: it reads every screenshot in `/input/<id>/image.png` (1280×720 RGBA) and writes the same pixels back as small as it can, losslessly, in `/output/<id>/image.png`.

How it wins bytes over the house baseline (fixed Paeth, always RGBA, zlib 9):

1. **Colour-type reduction** — grey images go to colour type 0, opaque images drop alpha (type 2), grey-with-alpha goes to type 4, and any image with at most 256 distinct colours goes to a palette (type 3, with tRNS when a palette colour is not fully opaque).
2. **Eight filter candidates per image** — the five fixed filters, an adaptive stream picked by smallest signed-byte sum, one picked by most zero bytes, and one picked greedily by the real deflate size of (previous row + this row). Every candidate is deflated and the smallest file wins; no filter is trusted on its heuristic score alone.
3. **Deflate trials, then an optimal-parse encoder** — each candidate is compressed with zlib level 9 (memLevel 9); the winner is retried with the filtered, RLE and Huffman-only strategies, then re-encoded with a self-written optimal-parse DEFLATE encoder (`deflate-opt.ts`, zopfli-style dynamic programming over the block, two passes, hash-chain match finding). The optimal encoder runs on streams up to 3 MB, so the whole run fits the 60-second wall (about 34 s on the practice set).

## Run it

```sh
node main.ts
```

Reads `$MAKEFUN_INPUT_DIR` (default `/input`), writes `$MAKEFUN_OUTPUT_DIR` (default `/output`). Only Node's built-in modules are used; nothing is installed. Two runs write byte-identical files: no clock, no randomness, no environment-dependent choice.

Local practice-set score (grade-local, 2026-11-27): **710,949** of 1,000,000 — house baseline is 667 per instance on average, this entry averages 711.

---

<sub>Entered on [make.fun](https://make.fun/?ref=3dypg9cb&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
