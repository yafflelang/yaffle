/** Cases for conformance/cases/codecs (uses the conformance externs). */
import {
  area,
  parse,
  parseOnly,
  perr,
  rleEncode,
  ser,
  serr,
  w,
  xorBytes,
  type Case
} from "../lib.ts";

const cases: Case[] = [];
const add = (...c: Case[]) => cases.push(...c);
const body = (a: number, b: number) => w().u8(a).u16(b).out;

add(
  parse("xor over the rest of the region", "XorRest", w().raw(xorBytes(body(1, 2), 0x5a)), {
    body: { a: 1, b: 2 }
  }),
  ser(
    "xor on write",
    "XorRest",
    { body: { a: 0xff, b: 0x1234 } },
    w().raw(xorBytes(body(0xff, 0x1234), 0x5a))
  ),
  parseOnly(
    "decoded bytes the struct doesn't read are dropped",
    "XorRest",
    w().raw(xorBytes([...body(1, 2), 9], 0x5a)),
    { body: { a: 1, b: 2 } }
  ),
  parse(
    "codec argument from a field",
    "XorKey",
    w()
      .u8(0x0f)
      .u8(3)
      .raw(xorBytes(body(1, 0x0203), 0x0f)),
    { key: 15, n: 3, body: { a: 1, b: 0x0203 } }
  ),
  ser(
    "codec argument from a field on write",
    "XorKey",
    { key: 0x80, body: { a: 0, b: 0 } },
    w()
      .u8(0x80)
      .u8(3)
      .raw(xorBytes(body(0, 0), 0x80))
  )
);

const rle7 = rleEncode(body(7, 0x0707));
add(
  parse("layered sizes", "Rle", w().u8(3).u8(2).raw(rle7).u8(0xff), {
    expSize: 3,
    compSize: 2,
    body: { a: 7, b: 0x0707 },
    after: 255
  }),
  ser(
    "layered sizes are both derived",
    "Rle",
    { body: { a: 1, b: 2 }, after: 0 },
    w()
      .u8(3)
      .u8(6)
      .raw(rleEncode(body(1, 2)))
      .u8(0)
  ),
  perr(
    "decoded size disagrees with the codec",
    "Rle",
    w().u8(4).u8(2).raw(rle7).u8(0xff),
    "CODEC",
    ["body"]
  ),
  perr("corrupt encoded data", "Rle", w().u8(3).u8(2).raw("0007").u8(0xff), "CODEC", ["body"]),
  perr("on-disk size past the end", "Rle", w().u8(3).u8(9).raw(rle7), "EOF", ["body"]),
  parse(
    "codec reuse keeps non-canonical encodings",
    "Rle",
    w().u8(3).u8(4).raw("01070207").u8(0xff),
    { expSize: 3, compSize: 4, body: { a: 7, b: 0x0707 }, after: 255 },
    { roundtrip: "value" }
  ),
  ser(
    "the same value re-encoded canonically",
    "Rle",
    { body: { a: 7, b: 0x0707 }, after: 255 },
    w().u8(3).u8(2).raw(rle7).u8(0xff)
  ),
  parse("bytes through a codec", "RleBytes", w().u8(2).raw("06aa").u8(1), {
    n: 2,
    data: "aa".repeat(6),
    after: 1
  }),
  ser(
    "bytes through a codec, long runs",
    "RleBytes",
    { data: "00".repeat(300), after: 2 },
    w().u8(4).raw("ff002d00").u8(2)
  ),
  ser("bytes through a codec, empty", "RleBytes", { data: "", after: 3 }, w().u8(0).u8(3))
);

add(
  parse("streaming codec finds its end", "Stream", w().raw("03aa00").u8(0x7f), {
    data: "aaaaaa",
    after: 127
  }),
  ser(
    "streaming codec on write",
    "Stream",
    { data: "0102", after: 1 },
    w().raw("0101010200").u8(1)
  ),
  ser("streaming codec empty", "Stream", { data: "", after: 1 }, "00 01"),
  perr("streaming codec without its terminator", "Stream", "03aa", "CODEC", ["data"]),
  parse("streaming codec with a decoded size", "StreamSized", w().u8(3).raw("03aa00").u8(0x7f), {
    exp: 3,
    data: "aaaaaa",
    after: 127
  }),
  ser(
    "streaming codec decoded size derived",
    "StreamSized",
    { data: "ffff", after: 0 },
    w().u8(2).raw("02ff00").u8(0)
  ),
  perr(
    "streaming codec decoded size disagrees",
    "StreamSized",
    w().u8(4).raw("03aa00").u8(0x7f),
    "CODEC",
    ["data"]
  )
);

add(
  parse(
    "async codec",
    "Async",
    w()
      .u8(3)
      .raw(xorBytes(body(1, 2), 0x11)),
    { n: 3, body: { a: 1, b: 2 } }
  ),
  ser(
    "async codec on write",
    "Async",
    { body: { a: 5, b: 6 } },
    w()
      .u8(3)
      .raw(xorBytes(body(5, 6), 0x11))
  ),
  parse("codec chain", "Chain", w().u8(2).raw(xorBytes(rle7, 0x55)), {
    n: 2,
    body: { a: 7, b: 0x0707 }
  }),
  ser(
    "codec chain on write",
    "Chain",
    { body: { a: 1, b: 0x0101 } },
    w()
      .u8(2)
      .raw(xorBytes(rleEncode(body(1, 0x0101)), 0x55))
  ),
  parse(
    "codec chain with a size at every layer",
    "ChainSizes",
    w()
      .raw("050202")
      .raw(xorBytes(rleEncode([0, 0, 0, 0, 0]), 0xff)),
    { exp: 5, mid: 2, disk: 2, data: "0000000000" }
  ),
  ser(
    "codec chain sizes derived",
    "ChainSizes",
    { data: "0102" },
    w()
      .raw("020404")
      .raw(xorBytes(rleEncode([1, 2]), 0xff))
  ),
  parse("position-dependent ranged codec", "Pos", "baaadece", { data: "aabbccdd" }),
  ser("position-dependent ranged codec on write", "Pos", { data: "00000000" }, "10111213"),
  parse(
    "per-element codec through an alias",
    "Elements",
    w()
      .u8(2)
      .raw(xorBytes(body(1, 2), 0x0f))
      .raw(xorBytes(body(3, 4), 0x0f)),
    {
      n: 2,
      items: [
        { a: 1, b: 2 },
        { a: 3, b: 4 }
      ]
    }
  ),
  parse(
    "struct-level codec",
    "UsesHidden",
    w()
      .raw(xorBytes(w().u16(0x1234).out, 0xaa))
      .u8(1),
    { h: { v: 0x1234 }, after: 1 }
  ),
  ser(
    "struct-level codec on write",
    "UsesHidden",
    { h: { v: 1 }, after: 2 },
    w()
      .raw(xorBytes(w().u16(1).out, 0xaa))
      .u8(2)
  ),
  serr("range error after a codec field", "Rle", { body: { a: 1, b: 2 }, after: 300 }, "RANGE", [
    "after"
  ])
);

add(
  parse("counted array behind a codec", "CountedCodec", "02 5b58", {
    n: 2,
    hs: [{ v: 1 }, { v: 2 }]
  }),
  ser("counted array behind a codec on write", "CountedCodec", { hs: [{ v: 3 }] }, "01 59")
);

// L1: a computed bytesof() of an earlier field, written behind a codec
add(
  parse("computed bytesof() behind a codec", "CrcBehindCodec", "0102 c71799e3", {
    s: { a: 1, b: 2 },
    c: 3066839698
  }),
  ser(
    "computed bytesof() behind a codec on write",
    "CrcBehindCodec",
    { s: { a: 1, b: 2 } },
    "0102 c71799e3"
  )
);

// F3, L4: codec reuse for content without an identity of its own (rle "0161 0261" is a
// non-canonical "aaa", re-encoded as "0361")
const aaa = "0161 0261";
add(
  parse(
    "codec reuse for a string",
    "ReuseText",
    `04 ${aaa} ff`,
    { n: 4, s: "aaa", after: 255 },
    { roundtrip: "value" }
  ),
  ser("a string through a codec re-encoded", "ReuseText", { s: "aaa", after: 255 }, "02 0361 ff"),
  parse(
    "codec reuse for strings in an array",
    "ReuseTexts",
    `${aaa} 02620162 ff`,
    { names: ["aaa", "bbb"], after: 255 },
    { roundtrip: "value" }
  ),
  parse(
    "codec reuse for bytes rebuilt from a from field",
    "ReuseCarrier",
    `04 ${aaa} ff`,
    { n: 4, raw: "616161", s: "aaa", after: 255 },
    { roundtrip: "value" }
  ),
  parse(
    "codec reuse for hidden bytes rebuilt from a from field",
    "ReuseHiddenCarrier",
    "04 01070207 ff",
    { n: 4, b: { a: 7, b: 0x0707 }, after: 255 },
    { roundtrip: "value" }
  ),
  parse(
    "codec reuse for a from field",
    "ReuseFromVia",
    `04 ${aaa} ff`,
    { n: 4, raw: "01610261", s: "aaa", after: 255 },
    { roundtrip: "value" }
  )
);

// Element offsets using the size on disk of an earlier codec region: exactly there, in any order.
add(
  parse("elements at offsets after a codec region", "HeapAfterCodec", "02 0100 aabb 22 11", {
    dirSize: 2,
    offs: "0100",
    dir: "ffee",
    items: [{ v: 0x11 }, { v: 0x22 }]
  }),
  ser(
    "elements at offsets after a codec region, from the input",
    "HeapAfterCodec",
    { offs: "0100", dir: "ffee", items: [{ v: 0x11 }, { v: 0x22 }] },
    "02 0100 aabb 22 11"
  )
);

// a computed uleb128 size of codec content in a later block
add(
  parse("computed uleb128 size of a later block", "PreEncodeCodecIf", "01 02 ff ffee", {
    n: 1,
    len: "2",
    pad: 255,
    data: "aabb"
  }),
  ser(
    "computed uleb128 size of a later block on write",
    "PreEncodeCodecIf",
    { n: 1, pad: 255, data: "aabb" },
    "01 02 ff ffee"
  )
);

// encode() of a field behind a codec, on read: its plain encoding (d decodes to 0201, "21")
add(
  parse("encode of a codec field on read", "EncodeOfCodecField", "02 5754 aabb", {
    n: 2,
    d: "0201",
    t: "aabb"
  }),
  parse("encode of a codec text on read", "EncodeOfCodecText", "02 6764 aabb", {
    n: 2,
    d: "21",
    t: "aabb"
  }),
  parse("value of a codec field read by a length", "ValueOfCodecField", "02 5754 aabb", {
    n: 2,
    d: "0201",
    t: "aabb"
  })
);

// sizeof() of a codec field whose arguments come from its element, through $index or a lambda
{
  const blocks = [
    { key: 0x55, n: 1, data: "ff" },
    { key: 0x55, n: 2, data: "ee99" }
  ];
  add(
    parse(
      "sizeof a codec field of an element by $index",
      "SizeofElemArg",
      "5501aa 5502bbcc 01 02",
      {
        blocks,
        recs: [{ s: 1 }, { s: 2 }]
      }
    ),
    parse("sizeof a codec field of a lambda element", "SizeofLambda", "5501aa 5502bbcc 01 02", {
      blocks,
      s: "0102"
    }),
    ser(
      "sizeof a codec field of a lambda element on write",
      "SizeofLambda",
      { blocks },
      "5501aa 5502bbcc 01 02"
    )
  );
}

// a string behind a codec in a derived window keeps its NULs ("a\0b" is 345537 after xor 0x55)
add(
  parse(
    "codec text in a derived window keeps NULs",
    "CodecTextNul",
    "03 345537",
    { len: 3, value: "a\u0000b" },
    { roundtrip: "value" }
  )
);

export default area(
  "codecs",
  "@via codecs with arguments, layered @size, @streaming, async, chains, @ranged positions, failures, codec reuse.",
  cases
);
