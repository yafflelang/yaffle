/** Cases for conformance/cases/formulas. */
import {
  adler32,
  area,
  crc32,
  parse,
  parseOnly,
  perr,
  ser,
  serr,
  sum8,
  w,
  type Case
} from "../lib.ts";

const cases: Case[] = [];
const add = (...c: Case[]) => cases.push(...c);

const body = w().u16(2).raw("aabb");
add(
  parse("sizeof a struct", "Sized", w().u32(4).raw(body), { size: 4, body: { a: 2, b: "aabb" } }),
  ser(
    "sizeof derived on write",
    "Sized",
    { body: { b: "010203" } },
    w().u32(5).u16(3).raw("010203")
  ),
  parseOnly("sizeof is not checked on read", "Sized", w().u32(9).raw(body), {
    size: 9,
    body: { a: 2, b: "aabb" }
  }),
  ser("sizeof an empty body", "Sized", { body: { b: "" } }, w().u32(2).u16(0)),
  parse("sizeof an array", "SizedArray", w().u16(12).u32(1).u32(2).u32(3), {
    n: 12,
    items: [1, 2, 3]
  }),
  ser(
    "sizeof an array derived",
    "SizedArray",
    { items: [4, 5, 6] },
    w().u16(12).u32(4).u32(5).u32(6)
  )
);

const abcd = [0x61, 0x62, 0x63, 0x64];
add(
  parse("crc32 of bytes", "Crc", w().u32(crc32(abcd)).raw(abcd), {
    crc: crc32(abcd),
    data: "61626364"
  }),
  ser(
    "crc32 computed on write",
    "Crc",
    { data: "00000000" },
    w()
      .u32(crc32([0, 0, 0, 0]))
      .zeros(4)
  ),
  parseOnly("crc32 is not checked on read", "Crc", w().u32(0).raw(abcd), {
    crc: 0,
    data: "61626364"
  }),
  ser(
    "crc32 of a struct is over its bytes",
    "CrcStruct",
    { body: { b: "aabb" } },
    w().u32(crc32(body.out)).raw(body)
  ),
  parse("crc32 of a struct", "CrcStruct", w().u32(crc32(body.out)).raw(body), {
    crc: crc32(body.out),
    body: { a: 2, b: "aabb" }
  }),
  ser(
    "adler32 after the data",
    "Adler",
    { data: "010203" },
    w()
      .raw("010203")
      .u32(adler32([1, 2, 3]))
  ),
  parse(
    "adler32",
    "Adler",
    w()
      .raw("616263")
      .u32(adler32([0x61, 0x62, 0x63])),
    { data: "616263", check: 0x024d0127 }
  )
);

add(
  parse("offsetof a later field", "Ofs", "04 aabbcc dd", { ofs: 4, a: "aabbcc", b: 0xdd }),
  ser("offsetof derived", "Ofs", { a: "000000", b: 1 }, "04 000000 01"),
  parse("extern fn sum8", "Sum", w().u8(10).raw("01020304"), { s: 10, data: "01020304" }),
  ser(
    "extern fn sum8 wraps",
    "Sum",
    { data: "ffff0200" },
    w()
      .u8(sum8([0xff, 0xff, 2, 0]))
      .raw("ffff0200")
  ),
  ser(
    "extern fn over encode(struct)",
    "SumEncoded",
    { body: { b: "cc" } },
    w()
      .u16(1)
      .raw("cc")
      .u8(sum8([1, 0, 0xcc]))
  ),
  parse("extern fn over encode(struct) parse", "SumEncoded", w().u16(1).raw("cc").u8(0xcd), {
    body: { a: 1, b: "cc" },
    s: 0xcd
  })
);

add(
  parse("chosen formula", "Flags", w().u32(16).raw("0102"), { n: 16, flags: "0102" }),
  ser("chosen formula on write", "Flags", { flags: "ff" }, w().u32(8).raw("ff")),
  ser("chosen formula empty", "Flags", { flags: "" }, w().u32(0)),
  parseOnly("chosen formula is lossy for other values", "Flags", w().u32(10).raw("0102"), {
    n: 10,
    flags: "0102"
  }),
  parse("constant expression", "ConstExpr", "07000000", { x: 7 }),
  perr("constant expression is checked like a constant", "ConstExpr", "08000000", "CHECK", ["x"]),
  ser("constant expression written", "ConstExpr", {}, "07000000"),
  parse("formula over later fields", "Later", "05 02 03", { total: 5, a: 2, b: 3 }),
  ser("formula over later fields on write", "Later", { a: 10, b: 20 }, "1e 0a 14"),
  serr("formula result out of range", "Later", { a: 200, b: 100 }, "RANGE", ["total"]),
  parse("min and max", "MinMax", "05 03 03 05", { a: 5, b: 3, lo: 3, hi: 5 }),
  ser("min and max on write", "MinMax", { a: 1, b: 9 }, "01 09 01 09"),
  parse("constant length", "ConstLen", "03 010203", { n: 3, data: "010203" }),
  perr("constant length mismatch on read", "ConstLen", "02 0102", "CHECK", ["n"]),
  ser("constant length on write", "ConstLen", { data: "aabbcc" }, "03 aabbcc"),
  serr("constant length contradicts the array", "ConstLen", { data: "01" }, "DERIVE", ["data"]),
  parse("bitwise", "Bitwise", "34 12 3412 cb 26", {
    lo: 0x34,
    hi: 0x12,
    packed: 0x1234,
    inv: 0xcb,
    x: 0x26
  }),
  ser("bitwise on write", "Bitwise", { lo: 0xff, hi: 0x00 }, "ff 00 ff00 00 ff"),
  ser("conditional formula low", "Cond", { v: 5 }, "05 01"),
  ser("conditional formula high", "Cond", { v: 20 }, "14 02"),
  parse("conditional formula parse", "Cond", "14 02", { v: 20, kind: 2 })
);

add(
  parse("normalizing formula measuring a later size", "NormSize", "02 0102", { n: 2, d: "0102" }),
  parse("normalizing formula keeping the input", "NormSize", "ff 0102", { n: 255, d: "0102" }),
  ser("normalizing formula on write", "NormSize", { n: 5, d: "0102" }, "02 0102"),
  parse("normalizing formula measuring this", "NormThis", "04 aabbcc", { size: 4, data: "aabbcc" }),
  parse("normalizing formula measuring this, kept", "NormThis", "00 aabbcc", {
    size: 0,
    data: "aabbcc"
  }),
  ser(
    "normalizing formula measuring this on write",
    "NormThis",
    { size: 9, data: "aabbcc" },
    "04 aabbcc"
  ),
  parse(
    "normalizing formula over content",
    "NormCrc",
    w()
      .raw("0102")
      .u32(crc32([1, 2]))
      .raw("0708"),
    {
      h: { a: 1, b: 2 },
      crc: crc32([1, 2]),
      d: "0708"
    }
  ),
  ser(
    "normalizing formula over content on write",
    "NormCrc",
    { h: { a: 1, b: 2 }, crc: 0, d: "0708" },
    w()
      .raw("0102")
      .u32(crc32([1, 2]))
      .raw("0708")
  ),
  ser(
    "normalizing formula over content keeps the input",
    "NormCrc",
    { h: { a: 0, b: 2 }, crc: 5, d: "0708" },
    w().raw("0002").u32(5).raw("0708")
  ),
  parse("size of a placed field inside its size layer", "SizeOfPlaced", "02 03 aabbcc", {
    ofs: 2,
    size: 3,
    data: "aabbcc"
  })
);

add(
  parse("min, max and sum of a byte array", "BytesAggregate", "010301 00000000 01 0500", {
    order: "010301",
    data: "00000000",
    lo: 1,
    total: 5
  })
);

add(
  parse("formula over a derived field of an element", "LastSize", "02 02 01aa 02bbcc", {
    n: 2,
    last: 2,
    recs: [
      { size: 1, data: "aa" },
      { size: 2, data: "bbcc" }
    ]
  }),
  ser(
    "formula over a derived field of an element ignores its input",
    "LastSize",
    { recs: [{ size: 9, data: "aabbcc" }] },
    "01 03 03aabbcc"
  ),
  ser(
    "formula over a window size of a member ignores its input",
    "WindowSizeOfMember",
    { r: { n: 1, d: "aabb" } },
    "02 02 aabb"
  ),
  ser(
    "formula over a window size of a member left out",
    "WindowSizeOfMember",
    { r: { d: "aabb" } },
    "02 02 aabb"
  ),
  parse("formula over normalized members", "NormalizedMembers", "08 0105 0003", {
    t: 8,
    cs: [
      { k: 1, n: 5 },
      { k: 0, n: 3 }
    ]
  }),
  ser(
    "formula over normalized members sees the written values",
    "NormalizedMembers",
    {
      cs: [
        { k: 1, n: 0 },
        { k: 0, n: 3 }
      ]
    },
    "08 0105 0003"
  ),
  parse("formula over a member's formula", "FormulaOfMember", "02 02 aabb 02", {
    l: { c: 2, n: 2, d: "aabb" },
    copy: 2
  }),
  ser(
    "formula over a member's formula sees the written value",
    "FormulaOfMember",
    { l: { c: 2, n: 2, d: "aabbcc" }, copy: 2 },
    "03 03 aabbcc 03"
  )
);

// a struct argument reading another struct's count or byte-array @size: the written value
add(
  parse("argument from a member's @size", "ArgOfSizedMember", "01 02 aabb 02", {
    c: 1,
    es: [{ n: 2, d: "aabb" }],
    t: { t: 2 }
  }),
  ser(
    "argument from a member's @size sees the written value",
    "ArgOfSizedMember",
    { es: [{ n: 2, d: "aabbcc" }], t: { t: 2 } },
    "01 03 aabbcc 03"
  ),
  parse("argument from a member's count", "ArgOfCountedMember", "01 aa 02", {
    f: { n: 1, d: "aa" },
    t: { t: 2 }
  }),
  ser(
    "argument from a member's count sees the written value",
    "ArgOfCountedMember",
    { f: { n: 1, d: "aabbcc" }, t: { t: 2 } },
    "03 aabbcc 04"
  )
);

// placed computed fields (H3)
const placedCrc = w()
  .u8(3)
  .u8(5)
  .u8(6)
  .u32(crc32([5, 6]));
add(
  parse("a placed crc32", "PlacedCrc", placedCrc, {
    pos: 3,
    p: { a: 5, b: 6 },
    crc: crc32([5, 6])
  }),
  ser(
    "a placed crc32 computed after layout",
    "PlacedCrc",
    { pos: 3, p: { a: 5, b: 6 } },
    placedCrc
  ),
  parse("placed bytes of a later field", "PlacedCopy", "05 0506 01 aa 0506", {
    pos: 5,
    copy: "0506",
    p: { a: 5, b: 6 },
    n: 1,
    rest: "aa"
  }),
  ser(
    "placed bytes of a later field computed after layout",
    "PlacedCopy",
    { pos: 5, p: { a: 7, b: 8 }, rest: "bb" },
    "05 0708 01 bb 0708"
  )
);

// placed computed fields measuring a later target (I1)
add(
  parse("a placed sizeof", "PlacedSize", "02 03 03 02aabb", {
    pos: 2,
    bofs: 3,
    size: 3,
    b: { n: 2, d: "aabb" }
  }),
  ser(
    "a placed sizeof computed after layout",
    "PlacedSize",
    { b: { d: "aabbcc" } },
    "02 03 04 03aabbcc"
  ),
  parse("a sizeof at a fixed offset", "FixedPlacedSize", "03 00 03 02aabb", {
    bofs: 3,
    size: 3,
    b: { n: 2, d: "aabb" }
  }),
  ser(
    "a sizeof at a fixed offset computed after layout",
    "FixedPlacedSize",
    { b: { d: "aabbcc" } },
    "03 00 04 03aabbcc"
  ),
  parse("placed sizes in array elements", "SizedTags", "02 05 02 07 03 01aa 02bbcc", {
    n: 2,
    tags: [
      { bofs: 5, size: 2, b: { n: 1, d: "aa" } },
      { bofs: 7, size: 3, b: { n: 2, d: "bbcc" } }
    ]
  }),
  ser(
    "placed sizes in array elements computed after layout",
    "SizedTags",
    { tags: [{ b: { d: "aa" } }, { b: { d: "bbccdd" } }] },
    "02 05 02 07 04 01aa 03bbccdd"
  )
);

// struct arguments reading the bytes of an earlier field (K3)
add(
  parse("argument from the bytes of a field", "ArgFromBytes", "0200 aabb", {
    hdr: "0200",
    b: { d: "aabb" }
  }),
  ser(
    "argument from the bytes of a field on write",
    "ArgFromBytes",
    { hdr: "0100", b: { d: "aa" } },
    "0100 aa"
  ),
  serr(
    "argument from the bytes of a field disagrees with the array",
    "ArgFromBytes",
    { hdr: "0100", b: { d: "aabb" } },
    "DERIVE",
    ["b", "d"]
  ),
  ser(
    "argument from the bytes of a struct on write",
    "ArgFromStructBytes",
    { p: { a: 1, b: 2 }, b: { d: "aabbcc" } },
    "0102 aabbcc"
  )
);

// A8 variants: a normalizing formula over bytesof() of a later field
add(
  parse("hash of a later field", "HashLater", "01 05 0203", { k: 1, id: 5, body: { a: 2, b: 3 } }),
  parse("hash of a later field, kept as given", "HashLater", "00 09 0203", {
    k: 0,
    id: 9,
    body: { a: 2, b: 3 }
  }),
  ser(
    "hash of a later field on write",
    "HashLater",
    { k: 1, id: 0, body: { a: 2, b: 3 } },
    "01 05 0203"
  ),
  parse("bytes of a later field", "HashLaterBytes", "4d61696e 0203 0203", {
    kind: "Main",
    id: "0203",
    body: { a: 2, b: 3 }
  }),
  ser(
    "bytes of a later field on write",
    "HashLaterBytes",
    { kind: "Main", id: "0000", body: { a: 2, b: 3 } },
    "4d61696e 0203 0203"
  )
);

// B15: `@verify` checks a computed field on read
{
  const crc = crc32([0xaa, 0xbb]);
  const good = w().u8(2).u32(crc).raw([0xaa, 0xbb]);
  const bad = w()
    .u8(2)
    .u32(crc ^ 1)
    .raw([0xaa, 0xbb]);
  cases.push(
    parse("verified computed field", "Verified", "01 02 03", { a: 1, b: 2, sum: 3 }),
    perr("verified computed field that differs", "Verified", "01 02 04", "CHECK", ["sum"]),
    parse("verified over a later field", "VerifiedLater", good, { n: 2, crc, data: "aabb" }),
    perr("verified over a later field that differs", "VerifiedLater", bad, "CHECK", ["crc"]),
    // the check selects the variant: a wrong checksum falls through to the next one
    parse("verified field selects a union variant", "PickVerified", good, {
      v: { type: "VerifiedLater", value: { n: 2, crc, data: "aabb" } }
    }),
    parse("verified field in a branch", "VerifiedCond", "01 01 02 03", { k: 1, a: 1, b: 2, s: 3 }),
    perr("verified field in a branch that differs", "VerifiedCond", "01 01 02 04", "CHECK", ["s"]),
    parse("verified field in a branch not taken", "VerifiedCond", "00", { k: 0 }),
    parse("verified field rejects a union variant", "PickVerified", bad, {
      v: { type: "RawRest", value: { rest: bad.hex().replace(/ /g, "") } }
    })
  );
}

// @verify over an array of structs placed with `at`
add(
  parse(
    "verified crc of a placed struct array",
    "VerifiedPlacedArray",
    w()
      .u8(6)
      .u8(2)
      .u32(crc32([0xaa, 0xbb]))
      .raw("aabb"),
    {
      ofs: 6,
      n: 2,
      dc: crc32([0xaa, 0xbb]),
      es: [{ v: 0xaa }, { v: 0xbb }]
    }
  )
);

// formulas over encoded bytes run after the ones whose bytes they cover
{
  const le32 = (n: number): string => w().u32(n).hex();
  const dc = crc32([0xaa, 0xbb]);
  const hc = crc32([...Buffer.from("00000000" + le32(dc) + "aabb", "hex")]);
  const b = crc32([1, 2]);
  const a = crc32([...Buffer.from(le32(b), "hex")]);
  const inner = le32(a) + le32(b) + "0102";
  const oc = crc32([...Buffer.from(inner, "hex")]);
  add(
    parse(
      "self-zeroing checksum over a later checksum",
      "SelfOverLater",
      le32(hc) + le32(dc) + "aabb",
      { hc, dc, es: [{ v: 0xaa }, { v: 0xbb }] },
      { roundtrip: "value" }
    ),
    ser(
      "self-zeroing checksum over a later checksum on write",
      "SelfOverLater",
      { es: [{ v: 0xaa }, { v: 0xbb }] },
      le32(hc) + le32(dc) + "aabb"
    ),
    ser("checksum of a later checksum on write", "CrcOverLaterCrc", { h: { x: 1, y: 2 } }, inner),
    ser(
      "checksum over a struct whose checksums are ordered",
      "OuterOverInner",
      { r: { h: { x: 1, y: 2 } } },
      le32(oc) + inner
    )
  );
}

export default area(
  "formulas",
  "Computed fields: sizeof, offsetof, crc32, adler32, encode, min/max, extern fn, later fields, chosen formulas for non-derivable fields.",
  cases
);
