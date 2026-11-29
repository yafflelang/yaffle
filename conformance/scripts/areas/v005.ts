/** Cases for conformance/cases/v005: all new Yaffle 0.0.5 language and IR features. */
import { area, crc32, leb128, parse, parseOnly, perr, ser, serr, w, type Case } from "../lib.ts";

const cases: Case[] = [];
const add = (...c: Case[]) => cases.push(...c);

// PreEncode: writable @size with uleb128 length.
const bigPayload = "abcd".repeat(65); // 130 bytes -> uleb128(130) = 82 01
add(
  parse("preEncode field small", "PreEncodeField", w().raw(leb128(2)).raw("cafe").u8(9), {
    len: "2",
    data: "cafe",
    tail: 9
  }),
  parse(
    "preEncode field multi-byte uleb128",
    "PreEncodeField",
    w().raw(leb128(130)).raw(bigPayload).u8(7),
    { len: "130", data: bigPayload, tail: 7 }
  ),
  ser(
    "preEncode field multi-byte uleb128 on write",
    "PreEncodeField",
    { data: bigPayload, tail: 7 },
    w().raw(leb128(130)).raw(bigPayload).u8(7)
  ),
  parse(
    "preEncode block multi-byte uleb128",
    "PreEncodeBlock",
    w()
      .raw(leb128(2 + 128))
      .raw(leb128(300))
      .raw("cc".repeat(128))
      .u8(5),
    { len: "130", a: "300", rest: "cc".repeat(128), tail: 5 }
  ),
  ser(
    "preEncode block multi-byte uleb128 on write",
    "PreEncodeBlock",
    { a: "300", rest: "cc".repeat(128), tail: 5 },
    w().raw(leb128(130)).raw(leb128(300)).raw("cc".repeat(128)).u8(5)
  )
);

// uleb128 sizes of content in a later block
add(
  parse("preEncode a later block", "PreEncodeSplitIf", "01 02 07 aabb", {
    n: 1,
    len: "2",
    mid: 7,
    data: "aabb"
  }),
  parse("preEncode a later block not taken", "PreEncodeSplitIf", "00 07", { n: 0, mid: 7 }),
  ser(
    "preEncode a later block on write",
    "PreEncodeSplitIf",
    { n: 1, mid: 7, data: bigPayload },
    w().u8(1).raw(leb128(130)).u8(7).raw(bigPayload)
  ),
  parse("preEncode a nested block", "PreEncodeNestedIf", "01 02 01 aabb", {
    n: 1,
    len: "2",
    k: 1,
    data: "aabb"
  }),
  ser(
    "preEncode a nested block on write",
    "PreEncodeNestedIf",
    { n: 1, k: 1, data: bigPayload },
    w().u8(1).raw(leb128(130)).u8(1).raw(bigPayload)
  )
);

// [while] + peek<T>(byteOffset?).
add(
  parse("while peek stops before sentinel", "WhilePeek", "010a 020b 00 ff", {
    items: [
      { tag: 1, val: 10 },
      { tag: 2, val: 11 }
    ],
    endTag: 0,
    tail: 255
  }),
  parse("while peek empty", "WhilePeek", "00 42", { items: [], endTag: 0, tail: 0x42 }),
  ser(
    "while peek on write",
    "WhilePeek",
    { items: [{ tag: 5, val: 6 }], endTag: 0, tail: 1 },
    "0506 00 01"
  ),
  serr(
    "while condition failed on write",
    "WhileWrite",
    {
      limit: 1,
      items: [
        { tag: 1, val: 5 },
        { tag: 2, val: 6 }
      ],
      tail: 1
    },
    "CHECK",
    ["items", 1]
  ),
  parse("while peek with byteOffset", "WhilePeekOffset", "01aa 02bb 0100", {
    rows: [
      { tag: 1, val: 0xaa },
      { tag: 2, val: 0xbb }
    ],
    endTag: 1,
    endZero: 0
  })
);

// Arbitrary char[until delim] and u8[until pred].
add(
  parse("char until custom delimiter", "UntilDelim", w().text("hi\n").u8(7), {
    line: "hi",
    after: 7
  }),
  ser(
    "char until custom delimiter on write",
    "UntilDelim",
    { line: "ok", after: 1 },
    w().text("ok\n").u8(1)
  ),
  parse(
    "char16be until custom delimiter",
    "UntilUtf16Delim",
    w().u16(0x0041, "be").u16(0x000a, "be").u8(5),
    { item: "A", after: 5 }
  ),
  ser(
    "char16be until custom delimiter on write",
    "UntilUtf16Delim",
    { item: "B", after: 9 },
    w().u16(0x0042, "be").u16(0x000a, "be").u8(9)
  ),
  parse("u8 until predicate inclusive", "UntilBytePred", "81 82 05 ff", {
    chunk: "818205",
    after: 0xff
  }),
  ser(
    "u8 until predicate inclusive on write",
    "UntilBytePred",
    { chunk: "8001", after: 2 },
    "800102"
  )
);

// Self-zeroing bytesof(this) / encode(this).
const crcSingleBytes = (hdr: number, tail: number) => {
  const zeroed = w().u16(hdr).u32(0).u16(tail).out;
  return w().u16(hdr).u32(crc32(zeroed)).u16(tail);
};
const chainedBytes = (mid: number) => {
  const z1 = w().u32(0).u8(mid).u32(0).out;
  const c1 = crc32(z1);
  const z2 = w().u32(c1).u8(mid).u32(0).out;
  const c2 = crc32(z2);
  return { c1, c2, bytes: w().u32(c1).u8(mid).u32(c2) };
};
const ch = chainedBytes(0x55);
const encCrcVal = crc32(w().u16(0x1234).u32(0).out);
add(
  parse("self-zeroing crc32(bytesof(this))", "SelfCrc", crcSingleBytes(0x1122, 0x3344), {
    hdr: 0x1122,
    crc: crc32(w().u16(0x1122).u32(0).u16(0x3344).out),
    tail: 0x3344
  }),
  ser("self-zeroing crc32 on write", "SelfCrc", { hdr: 1, tail: 2 }, crcSingleBytes(1, 2)),
  perr("self-zeroing crc32 mismatch", "SelfCrc", w().u16(1).u32(0xdeadbeef).u16(2), "CHECK", [
    "crc"
  ]),
  parse("two chained self-zeroing checksums", "SelfCrcChained", ch.bytes, {
    inner: ch.c1,
    mid: 0x55,
    outer: ch.c2
  }),
  ser("two chained self-zeroing checksums on write", "SelfCrcChained", { mid: 0x55 }, ch.bytes),
  parse("self-zeroing encode(this)", "SelfEncode", w().u16(0x1234).u32(encCrcVal), {
    hdr: 0x1234,
    crc: encCrcVal
  })
);

// Expression slicing + generalized sizeof/bytesof/encode.
const partCrc = crc32([0x22, 0x33]);
add(
  parse(
    "slicing and generalized sizeof/bytesof/encode",
    "ExprSlice",
    w()
      .raw("11223344")
      .u16(10)
      .u16(20)
      .u16(30)
      .raw("2233")
      .u16(10)
      .u16(20)
      .u32(2)
      .u32(partCrc)
      .u16(1)
      .u16(2)
      .u8(4),
    {
      raw: "11223344",
      vals: [10, 20, 30],
      sub: "2233",
      firstTwo: [10, 20],
      partLen: 2,
      partCrc,
      p: { x: 1, y: 2 },
      pEncLen: 4
    }
  ),
  ser(
    "slicing and generalized measures on write",
    "ExprSlice",
    { raw: "11223344", vals: [10, 20, 30], p: { x: 1, y: 2 } },
    w()
      .raw("11223344")
      .u16(10)
      .u16(20)
      .u16(30)
      .raw("2233")
      .u16(10)
      .u16(20)
      .u32(2)
      .u32(partCrc)
      .u16(1)
      .u16(2)
      .u8(4)
  )
);

// Generalized measures on the read side, of a value whose type takes a field.
const blkCrc = crc32([0xaa, 0xbb]);
const measured = w().u8(2).raw("aabb ccdd eeff").u8(7).u32(blkCrc);
const measuredJson = {
  n: 2,
  blks: [{ d: "aabb" }, { d: "ccdd" }],
  tail: "eeff",
  flag: 7,
  crc: blkCrc
};
add(
  parse("generalized measures on the read side", "ExprMeasureRead", measured, measuredJson),
  parse(
    "generalized measures on the read side, condition false",
    "ExprMeasureRead",
    w()
      .u8(1)
      .raw("aa 11 22")
      .u32(crc32([0xaa])),
    { n: 1, blks: [{ d: "aa" }, { d: "11" }], tail: "22", crc: crc32([0xaa]) }
  ),
  perr(
    "generalized measure in a failing @verify",
    "ExprMeasureRead",
    w().u8(2).raw("aabb ccdd eeff").u8(7).u32(0),
    "CHECK",
    ["crc"]
  )
);

// Fixed-tail reservation on [].
add(
  parse("rest bytes reserve tail", "ReserveTailBytes", w().u8(1).raw("aabbcc").u32(0x12345678), {
    hdr: 1,
    body: "aabbcc",
    trailer: 0x12345678
  }),
  parse("rest bytes reserve tail empty body", "ReserveTailBytes", w().u8(1).u32(99), {
    hdr: 1,
    body: "",
    trailer: 99
  }),
  perr("rest bytes reserve tail too short", "ReserveTailBytes", "01 aabb", "EOF", ["body"]),
  parse("rest array reserve tail", "ReserveTailArray", w().u8(9).u16(1).u16(2).u16(300).u8(7), {
    hdr: 9,
    items: [1, 2],
    a: 300,
    b: 7
  })
);

// Trailer placement (at $end - K).
add(
  parse("trailer simple", "TrailerSimple", w().u8(1).u16(0x4142).u16(5), {
    hdr: 1,
    footer: { sig: 0x4142, flags: 5 }
  }),
  ser(
    "trailer simple on write",
    "TrailerSimple",
    { hdr: 1, footer: { sig: 2, flags: 3 } },
    w().u8(1).u16(2).u16(3)
  ),
  parse("trailer aligned", "TrailerAligned", w().u8(1).zeros(3).u16(0x4142).u16(5), {
    hdr: 1,
    footer: { sig: 0x4142, flags: 5 }
  }),
  ser(
    "trailer aligned on write",
    "TrailerAligned",
    { hdr: 1, footer: { sig: 2, flags: 3 } },
    w().u8(1).zeros(3).u16(2).u16(3)
  )
);

// Dynamic-width integers uint(n) / int(n).
add(
  parse("dynInt zero width", "DynInts", "00", {
    w: 0,
    uval: "0",
    sval: "0",
    uvalBe: "0",
    svalBe: "0"
  }),
  parse(
    "dynInt 3-byte signed and unsigned",
    "DynInts",
    w().u8(3).raw("ffffff").raw("ffffff").raw("000001").raw("fffffe"),
    {
      w: 3,
      uval: String(0xffffff),
      sval: "-1",
      uvalBe: "1",
      svalBe: "-2"
    }
  ),
  ser(
    "dynInt 3-byte on write",
    "DynInts",
    { w: 3, uval: "16777215", sval: "-1", uvalBe: "1", svalBe: "-2" },
    w().u8(3).raw("ffffff").raw("ffffff").raw("000001").raw("fffffe")
  ),
  perr("dynInt width > 8 rejected", "DynInts", "09", "RANGE", ["uval"]),
  serr(
    "dynInt value out of range",
    "DynInts",
    { w: 1, uval: "256", sval: "0", uvalBe: "0", svalBe: "0" },
    "RANGE",
    ["uval"]
  )
);

// Switch range cases & union `is Variant`.
add(
  parse("switch range low match", "SwitchRange", w().u8(1).u16(42), { tag: 1, shortVal: 42 }),
  parse("switch range high match", "SwitchRange", w().u8(4).u16(99), { tag: 4, shortVal: 99 }),
  parse("switch range single case match", "SwitchRange", w().u8(7).u16(77), {
    tag: 7,
    shortVal: 77
  }),
  parse("switch range default", "SwitchRange", w().u8(5).u32(1000), { tag: 5, bigVal: 1000 }),
  parse("union isVariant true", "UnionIs", "01 2a 01", {
    u: { type: "VSmall", value: { tag: 1, v: 42 } },
    small: true
  }),
  parse("union isVariant false", "UnionIs", "02 0500 00", {
    u: { type: "VBig", value: { tag: 2, v: 5 } },
    small: false
  })
);

// @fixed & ?= optional derivation.
add(
  parse("fixed count requires exact match", "FixedCount", "02 aabb", { n: 2, data: "aabb" }),
  ser("fixed count given matching", "FixedCount", { n: 2, data: "aabb" }, "02 aabb"),
  serr("fixed count omitted rejected", "FixedCount", { data: "aabb" }, "INPUT", ["n"]),
  serr("fixed count mismatch rejected", "FixedCount", { n: 3, data: "aabb" }, "DERIVE", ["data"]),
  parse("optional offset read", "OptOffset", "09 02 aabb", { hdr: 9, ofs: 2, data: "aabb" }),
  ser(
    "optional offset omitted derives packed",
    "OptOffset",
    { hdr: 9, data: "aabb" },
    "09 02 aabb"
  ),
  ser(
    "optional offset given places at given offset",
    "OptOffset",
    { hdr: 9, ofs: 4, data: "aabb" },
    "09 04 0000 aabb"
  )
);

// fn + let.
add(
  parse("fn and let", "FnAndLet", w().u8(2).u8(1).raw("0102030405").u16(6), {
    a: 2,
    b: 1,
    items: "0102030405",
    out: 6
  }),
  ser(
    "fn and let on write",
    "FnAndLet",
    { a: 2, b: 1, items: "0102030405" },
    w().u8(2).u8(1).raw("0102030405").u16(6)
  )
);

// isSorted / contains / findIndex / flatten.
add(
  parse("collections builtins found", "Collections", "03 010509 01 01 02 010a 020b", {
    n: 3,
    nums: "010509",
    has5: true,
    idx5: 1,
    m: 2,
    recs: [
      { k: 1, v: 10 },
      { k: 2, v: 11 }
    ]
  }),
  parse("collections builtins missing", "Collections", "02 0109 00 ff 00", {
    n: 2,
    nums: "0109",
    has5: false,
    idx5: -1,
    m: 0,
    recs: []
  }),
  perr("isSorted fails unsorted nums", "Collections", "02 0901 00 ff 00", "CHECK", ["nums"]),
  parse("flatten bytes", "FlattenBytes", "02 0201 aabb cc 03 aabbcc", {
    c: 2,
    lens: "0201",
    chunks: [{ d: "aabb" }, { d: "cc" }],
    tot: 3,
    flat: "aabbcc"
  }),
  ser(
    "flatten bytes on write",
    "FlattenBytes",
    { chunks: [{ d: "aabb" }, { d: "cc" }] },
    "02 0201 aabb cc 03 aabbcc"
  ),
  parse(
    "flatten arrays",
    "FlattenArrays",
    w().u8(2).u8(1).u16(10).u8(2).u16(20).u16(30).u8(3).u16(10).u16(20).u16(30),
    {
      r: 2,
      rows: [
        { k: 1, vals: [10] },
        { k: 2, vals: [20, 30] }
      ],
      tot: 3,
      all: [10, 20, 30]
    }
  )
);

// at $offset + ofs, arr[0..$index] & $count, @base @ref escalation.
add(
  parse("at $offset + ofs", "RelAt", w().u8(7).u8(2).zeros(2).u16(0x1234), {
    pad: 7,
    ofs: 2,
    target: 0x1234
  }),
  ser(
    "at $offset + ofs on write",
    "RelAt",
    { pad: 7, ofs: 3, target: 0x1234 },
    w().u8(7).u8(3).zeros(3).u16(0x1234)
  ),
  parse("array prefix and $count", "ArrayPrefixAndCount", "010307 02 02 01", {
    vals: [{ v: 1 }, { v: 3 }, { v: 7 }],
    n: 2,
    steps: [{ v: 2 }, { v: 1 }]
  }),
  perr("array prefix violation", "ArrayPrefixAndCount", "020302 00", "CHECK", ["vals", 2, "v"]),
  parse("array prefix mapped with a lambda", "ArrayPrefixSum", "02 01 aabb 02 ccdd", {
    n: 2,
    cols: [
      { w: 1, d: "aabb" },
      { w: 2, d: "ccdd" }
    ]
  }),
  parse("element sizes read so far", "BackPtrs", "03 0001aa 0102bbcc 0400", {
    k: 3,
    cs: [
      { p: 0, n: 1, d: "aa" },
      { p: 1, n: 2, d: "bbcc" },
      { p: 4, n: 0, d: "" }
    ]
  }),
  ser(
    "element sizes written so far",
    "BackPtrs",
    {
      cs: [
        { n: 1, d: "aa" },
        { n: 2, d: "bbcc" },
        { n: 0, d: "" }
      ]
    },
    "03 0001aa 0102bbcc 0400"
  ),
  perr("element sizes read so far disagree", "BackPtrs", "02 0001aa 0202bbcc", "CHECK", [
    "cs",
    1,
    "p"
  ]),
  // the first element's span has a byte of padding a re-encoding would drop
  parseOnly("element size as read, not re-encoded", "PrevSizes", "02 0002aa00 0401bb", {
    k: 2,
    ps: [
      { p: 0, n: 2, d: "aa" },
      { p: 4, n: 1, d: "bb" }
    ]
  }),
  ser(
    "element size as written",
    "PrevSizes",
    {
      ps: [
        { n: 2, d: "aa" },
        { n: 1, d: "bb" }
      ]
    },
    "02 0001aa 0301bb"
  ),
  parse("base ref escalation", "BaseEscalate", "09 aa 02 77", {
    hdr: 9,
    sub: { tag: 0xaa, ptr: { v: 0x77 } },
    target: { $ref: "/sub/ptr" }
  }),
  ser(
    "base ref escalation on write",
    "BaseEscalate",
    { hdr: 9, sub: { tag: 0xaa, ptr: { v: 0x77 } }, target: { v: 0x77 } },
    "09 aa 02 77"
  )
);

// A field placed with `at` passed as a union argument
add(
  parse("trailer as a union argument", "TrailerUnionArg", "01 01 aabb 02", {
    n: 1,
    r: 2,
    o: { type: "UnionArgA", value: { t: 1, x: "aabb" } }
  }),
  parse("placed field as a union argument", "AtUnionArg", "04 01 aabb 02", {
    p: 4,
    r: 2,
    o: { type: "UnionArgA", value: { t: 1, x: "aabb" } }
  }),
  parse("trailer as a length", "TrailerLen", "07 aabb 02", { a: 7, k: 2, v: "aabb" })
);

// an empty `at` array at a given offset past the end: kept, and it takes no room
add(
  parse(
    "empty target past the end",
    "EmptyAtPastEnd",
    "00 10",
    { n: 0, ofs: 16, d: "" },
    { roundtrip: "value" }
  ),
  parse("empty target past the end, json round trip", "EmptyAtPastEnd", "00 10", {
    n: 0,
    ofs: 16,
    d: ""
  }),
  parse(
    "empty nested target past the end",
    "EmptyAtNested",
    "00 10",
    { e: { n: 0, ofs: 16, d: "" } },
    { roundtrip: "value" }
  ),
  parse(
    "empty struct array past the end",
    "EmptyStructsAtPastEnd",
    "00 10",
    { n: 0, ofs: 16, d: [] },
    { roundtrip: "value" }
  )
);

export default area("v005", "Yaffle 0.0.5 features and edge cases.", cases);
