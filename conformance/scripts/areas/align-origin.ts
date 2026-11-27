/**
 * Cases for conformance/cases/align-origin: `@align`/`@alignEnd` with `from: file | base`.
 * Positions are worked out in the comments (absolute, from the file start, unless said otherwise).
 */
import { area, parse, perr, ser, type Case } from "../lib.ts";

const cases: Case[] = [];
const add = (...c: Case[]) => cases.push(...c);

// Origin: pre 0..2; Inner (@base) at 3: x at 3; y aligned from the base: 3 + 4 = 7;
// z aligned from the file: 8 (from the base it would be 3 + 8 = 11).
add(
  parse("from: file inside a @base", "Origin", "010203 11 000000 22 33", {
    pre: "010203",
    inner: { x: 0x11, y: 0x22, z: 0x33 }
  }),
  ser(
    "from: file inside a @base on write",
    "Origin",
    { pre: "aabbcc", inner: { x: 1, y: 2, z: 3 } },
    "aabbcc 01 000000 02 03"
  ),
  // z needs no padding at 8 (aligned from the file), but its byte is missing
  perr("from: file padding past the end", "Origin", "010203 11 000000 22", "EOF", ["inner", "z"])
);
add(
  parse("from: base written out", "ExplicitBase", "010203 11 000000 22", {
    pre: "010203",
    inner: { x: 0x11, y: 0x22 }
  }),
  ser(
    "from: base on write",
    "ExplicitBase",
    { pre: "000000", inner: { x: 1, y: 2 } },
    "000000 01 000000 02"
  )
);

// UsesEndFile: pre 0..2; EndFile at 3, a at 3, the end (4) aligned to 8 from the file; post at 8.
add(
  parse("alignEnd from the file", "UsesEndFile", "010203 aa 00000000 bb", {
    pre: "010203",
    e: { a: 0xaa },
    post: 0xbb
  }),
  ser(
    "alignEnd from the file on write",
    "UsesEndFile",
    { pre: "000000", e: { a: 1 }, post: 2 },
    "000000 01 00000000 02"
  )
);

// InStream: pre at 0, raw at 1..8. In the stream, a at 0, b at 4 (aligned from the stream's
// start, not the file's: that would be stream offset 3), c at 5..7.
add(
  parse("from: file is the start of a stream", "InStream", "ff aa000000bb010203", {
    pre: 0xff,
    raw: "aa000000bb010203",
    s: { a: 0xaa, b: 0xbb, c: "010203" }
  }),
  ser(
    "from: file in a stream on write",
    "InStream",
    { pre: 1, s: { a: 2, b: 3, c: "040506" } },
    "01 02000000 03 040506"
  )
);

// LayoutOrigin: pre 0..2; Blk (@base) at 3: n at 3, ofs at 4; data aligned to 8 from the file:
// 8, which is 5 from the base (ofs = 5).
add(
  parse("layout item aligned from the file", "LayoutOrigin", "010203 02 05 000000 dddd", {
    pre: "010203",
    blk: { n: 2, ofs: 5, data: "dddd" }
  }),
  ser(
    "layout item aligned from the file on write",
    "LayoutOrigin",
    { pre: "000000", blk: { data: "0102" } },
    "000000 02 05 000000 0102"
  )
);

export default area(
  "align-origin",
  "Alignment origin: `from: file` inside a @base, a struct-level `@alignEnd(…, from: file)`, a stream as the file, and layout items.",
  cases
);
