/**
 * Values tied to other fields: virtual fields, derived arrays (lambdas, composite equality) and
 * hidden byte fields assembled from their stream slices. Each feature is tested on hand-written IR
 * and through the frontend (parse, serialize, canonical JSON, views, edits and rewrites).
 */
import { describe, expect, it, vi } from "vitest";
import type { IrExpr } from "yaffle/ir";
import { build, buildSource, errorOf, expectRoundTrip, hex, toHex } from "./harness.ts";
import * as ir from "./ir.ts";

// Each test generates and typechecks several programs.
vi.setConfig({ testTimeout: 120_000 });

const {
  S,
  f,
  derived,
  virtual,
  program,
  u8,
  u16,
  u32,
  u40,
  array,
  bytes,
  count,
  ref,
  fr,
  len,
  vt,
  int,
  bin,
  call,
  check,
  eq,
  member,
  lambda,
  lambdaParam,
  it: itE
} = ir;

describe("virtual fields", () => {
  const P = program({
    structs: [
      S("V", [
        derived("hi", u8, bin(">>", fr("size", vt.int(40)), 32)),
        derived("lo", u32, bin("&", fr("size", vt.int(40)), int(0xffffffff))),
        virtual("size", u40, bin("|", bin("<<", fr("hi", vt.int(8)), 32), fr("lo", vt.int(32)))),
        f("after", u8)
      ]),
      S("Lossy", [
        derived("half", u8, bin("/", fr("v", vt.int(8)), 2)),
        virtual("v", u8, bin("*", fr("half", vt.int(8)), 2))
      ]),
      S("Chk", [
        derived("raw", u8, fr("v", vt.int(8))),
        virtual("v", u8, fr("raw", vt.int(8)), {
          checks: [check(bin("<", itE(vt.int(8)), 100), "v < 100")]
        })
      ])
    ],
    roots: ["V", "Lossy", "Chk"]
  });

  it("reads the value, writes its parts and round-trips through JSON", async () => {
    const m = await build("virtual", P);
    const bytes = hex("01 02000000 09");
    const v = m.V.parse(bytes);
    expect(v.size).toBe(2 ** 32 + 2);
    expect(v.after).toBe(9);
    const json = m.V.toJson(v);
    expect(json).toEqual({ hi: 1, lo: 2, size: 2 ** 32 + 2, after: 9 });
    expect(toHex(m.V.serialize(m.V.fromJson(json)))).toBe("010200000009");
    expect(toHex(m.V.serialize({ size: 0x12_3456_789a, after: 0 }))).toBe("12" + "9a785634" + "00");
    expect(errorOf(() => m.V.serialize({ after: 0 })).code).toBe("INPUT");
    expect(errorOf(() => m.V.serialize({ size: 2 ** 41, after: 0 })).code).toBe("RANGE");
    // Lossy parts: the read expression must give the value back.
    expect(toHex(m.Lossy.serialize({ v: 6 }))).toBe("03");
    expect(errorOf(() => m.Lossy.serialize({ v: 7 })).code).toBe("DERIVE");
    // Checks apply to the value on read and write.
    expect(m.Chk.parse(hex("05"))).toEqual({ raw: 5, v: 5 });
    expect(errorOf(() => m.Chk.parse(hex("70"))).code).toBe("CHECK");
    expect(errorOf(() => m.Chk.serialize({ v: 120 })).code).toBe("CHECK");
  });

  it("views read and edit virtual fields", async () => {
    const m = await build("virtual-view", P);
    const view = m.V.view(hex("01 02000000 09"));
    expect(view.size).toBe(2 ** 32 + 2);
    view.size = 7;
    expect(toHex(view.$commit())).toBe("00" + "07000000" + "09");
    // The parts are derived from the virtual value: they can't be set themselves.
    const v2 = m.V.view(hex("01 02000000 09"));
    expect(errorOf(() => (v2.hi = 2)).code).toBe("INPUT");
  });

  it("from source: derives the parts on write, edits through views", async () => {
    const m = await buildSource(
      "virtual-src",
      `export struct V {
         u8  sizeHigh
         u32 sizeLow
         virtual u40 size = (sizeHigh << 32) | sizeLow
         u8  tail
       }`
    );
    const bytes = hex("12 78563412 09");
    expect(expectRoundTrip(m.V, bytes)).toEqual({
      sizeHigh: 0x12,
      sizeLow: 0x12345678,
      size: 0x1212345678,
      tail: 9
    });
    expect(toHex(m.V.serialize({ size: 0x0102030405, tail: 1 }))).toBe("010504030201");
    expect(() => m.V.serialize({ size: 2 ** 41, tail: 1 })).toThrow();
    const v = m.V.view(bytes);
    expect(v.size).toBe(0x1212345678);
    v.size = 0x0a_aabb_ccdd;
    expect(toHex(v.$commit())).toBe("0addccbbaa09");
  });
});

describe("derived arrays and composite equality", () => {
  const arrU8 = vt.array(vt.int(8));
  const indicesOver5 = (): IrExpr =>
    call(
      "indicesWhere",
      [fr("vals", arrU8), lambda("v", bin(">", lambdaParam("v", vt.int(8)), 5))],
      arrU8
    );
  const recT = vt.struct("Rec");
  const P = program({
    structs: [
      S("D", [
        derived("n", u8, len(fr("vals", arrU8))),
        f("vals", bytes(count(fr("n", vt.int(8))))),
        derived("m", u8, len(fr("idx", vt.bytes))),
        derived("idx", bytes(count(fr("m", vt.int(8)))), indicesOver5(), {
          deriveKind: "formula",
          checks: [
            check(eq(itE(vt.bytes), indicesOver5()), "idx == indicesWhere(vals, v => v > 5)")
          ]
        }),
        derived(
          "twice",
          u16,
          call(
            "sum",
            [
              call(
                "map",
                [fr("vals", arrU8), lambda("v", bin("*", lambdaParam("v", vt.int(8)), 2))],
                arrU8
              )
            ],
            vt.int(16)
          ),
          { deriveKind: "formula" }
        ),
        derived(
          "big",
          u8,
          len(
            call(
              "filter",
              [fr("vals", arrU8), lambda("v", bin(">", lambdaParam("v", vt.int(8)), 5))],
              arrU8
            )
          ),
          { deriveKind: "formula" }
        ),
        derived(
          "idx7",
          u8,
          call(
            "findIndex",
            [fr("vals", arrU8), lambda("v", eq(lambdaParam("v", vt.int(8)), 7), vt.int(8))],
            vt.int(8)
          ),
          { deriveKind: "formula" }
        ),
        derived(
          "has7",
          ir.bool,
          call("contains", [fr("vals", arrU8), int(7, vt.int(8))], vt.bool),
          { deriveKind: "formula" }
        )
      ]),
      S("K", [
        f("keys", array(u16, count(3)), {
          checks: [
            check(
              call(
                "isSorted",
                [itE(vt.array(vt.int(16))), lambda("k", lambdaParam("k", vt.int(16)), vt.int(16))],
                vt.bool
              ),
              "isSorted(keys, k => k)"
            )
          ]
        })
      ]),
      S("Rec", [f("id", u8), f("name", ir.str(count(2), "ascii"))]),
      S("Names", [
        f("recs", array(ref("Rec"), count(3)), {
          checks: [
            check(
              call(
                "isSorted",
                [
                  itE(vt.array(recT)),
                  lambda("r", member(lambdaParam("r", recT), "name", vt.string), recT)
                ],
                vt.bool
              ),
              "recs sorted by name"
            )
          ]
        }),
        derived(
          "firstIds",
          u8,
          call(
            "sum",
            [
              call(
                "map",
                [
                  fr("recs", vt.array(recT)),
                  lambda("r", member(lambdaParam("r", recT), "id", vt.int(8)), recT)
                ],
                arrU8
              )
            ],
            vt.int(8)
          ),
          { deriveKind: "formula" }
        )
      ])
    ],
    roots: ["D", "K", "Names"]
  });

  it("indicesWhere/map/filter/findIndex/contains/concat in formulas and checks", async () => {
    const m = await build("derived-arrays", P);
    const out = m.D.serialize({ vals: new Uint8Array([1, 7, 3, 9, 9]) });
    // n=5, vals, m=3, idx=[1,3,4], twice=58, big=3, idx7=1, has7=true
    expect(toHex(out)).toBe("05" + "0107030909" + "03" + "010304" + "3a00" + "03" + "01" + "01");
    const v = m.D.parse(out);
    expect(Array.from(v.idx)).toEqual([1, 3, 4]);
    expect(v.twice).toBe(58);
    expect(v.idx7).toBe(1);
    expect(v.has7).toBe(true);
    // The check states the rule on read, in parse and in views.
    const bad = hex("05" + "0107030909" + "03" + "010305" + "3a00" + "03" + "01" + "01");
    expect(errorOf(() => m.D.parse(bad)).code).toBe("CHECK");
    const view = m.D.view(out);
    expect(Array.from(view.idx as Uint8Array)).toEqual([1, 3, 4]);
    expect(errorOf(() => m.D.view(bad).idx).code).toBe("CHECK");
  });

  it("isSorted checks over numbers and structs (strings by code point)", async () => {
    const m = await build("sorted-by", P);
    expect(m.K.parse(hex("0100 0200 0300")).keys).toEqual([1, 2, 3]);
    expect(errorOf(() => m.K.parse(hex("0200 0100 0300"))).code).toBe("CHECK");
    expect(errorOf(() => m.K.serialize({ keys: [3, 1, 2] })).code).toBe("CHECK");
    const recs = [
      { id: 1, name: "ab" },
      { id: 2, name: "ac" },
      { id: 3, name: "b" }
    ];
    const out = m.Names.serialize({ recs });
    expect(m.Names.parse(out).firstIds).toBe(6);
    expect(errorOf(() => m.Names.serialize({ recs: [recs[1], recs[0], recs[2]] })).code).toBe(
      "CHECK"
    );
  });

  it("from source: indicesWhere over nullable pointers, and an isSorted check", async () => {
    const m = await buildSource(
      "derived-arrays-src",
      `struct M { u8 x }
       struct R { M *model : u8 @nullable  u8 flags }
       export struct D {
         u8 s
         u8 r
         R  records[r]
         u8 index[s] = indicesWhere(records, rec => rec.model != null)
       }
       struct Key { u8 id  u8 v }
       export struct K {
         u8  n
         Key keys[n] where isSorted(it, k => k.id)
       }`
    );
    const value = {
      records: [
        { model: { x: 7 }, flags: 1 },
        { model: null, flags: 2 },
        { model: { x: 9 }, flags: 3 }
      ]
    };
    const bytes: Uint8Array = m.D.serialize(value);
    const p = m.D.parse(bytes);
    expect(p.s).toBe(2);
    expect(Array.from(p.index)).toEqual([0, 2]);
    expectRoundTrip(m.D, bytes);
    const v = m.D.view(bytes);
    v.records[1].model = { x: 5 };
    const out = m.D.parse(v.$commit());
    expect(Array.from(out.index)).toEqual([0, 1, 2]);

    expectRoundTrip(m.K, hex("02 0105 0206"));
    expect(() => m.K.parse(hex("02 0206 0105"))).toThrow(/CHECK/);
    const unsorted = [
      { id: 2, v: 0 },
      { id: 1, v: 0 }
    ];
    expect(() => m.K.serialize({ keys: unsorted })).toThrow();
  });
});

describe("slicing bytes and array expressions", () => {
  const u8arr = vt.array(vt.int(8));
  const slice = (
    object: IrExpr,
    start: number | undefined,
    end: number | undefined,
    type: typeof vt.bytes | typeof u8arr
  ): IrExpr => ({
    kind: "slice",
    object,
    ...(start !== undefined ? { start: int(start) } : {}),
    ...(end !== undefined ? { end: int(end) } : {}),
    type
  });
  const P = program({
    structs: [
      S("Sl", [
        f("raw", bytes(count(8))),
        derived("head", bytes(count(4)), slice(fr("raw", vt.bytes), undefined, 4, vt.bytes), {
          deriveKind: "formula",
          checks: [
            check(eq(itE(vt.bytes), slice(fr("raw", vt.bytes), undefined, 4, vt.bytes)), "head")
          ]
        }),
        derived("tail", bytes(count(4)), slice(fr("raw", vt.bytes), 4, undefined, vt.bytes), {
          deriveKind: "formula",
          checks: [
            check(eq(itE(vt.bytes), slice(fr("raw", vt.bytes), 4, undefined, vt.bytes)), "tail")
          ]
        })
      ]),
      S("Arr", [
        f("nums", array(u8, count(4))),
        derived("mid", array(u8, count(2)), slice(fr("nums", u8arr), 1, 3, u8arr), {
          deriveKind: "formula"
        })
      ])
    ],
    roots: ["Sl", "Arr"]
  });

  it("slices bytes and arrays with optional bounds", async () => {
    const m = await build("slices", P);
    const bytes0 = hex("01020304 0a0b0c0d 01020304 0a0b0c0d");
    const v = m.Sl.parse(bytes0);
    expect(v).toEqual({
      raw: hex("01020304 0a0b0c0d"),
      head: hex("01020304"),
      tail: hex("0a0b0c0d")
    });
    expect(toHex(m.Sl.serialize({ raw: hex("01020304 0a0b0c0d") }))).toBe(toHex(bytes0));
    expect(toHex(m.Sl.serialize(m.Sl.fromJson(m.Sl.toJson(v))))).toBe(toHex(bytes0));
    const view = m.Sl.view(bytes0);
    expect(toHex(view.head as Uint8Array)).toBe("01020304");
    expect(toHex(view.tail as Uint8Array)).toBe("0a0b0c0d");

    const bad = hex("01020304 0a0b0c0d 99020304 0a0b0c0d");
    expect(errorOf(() => m.Sl.parse(bad)).code).toBe("CHECK");

    const arrOut = m.Arr.serialize({ nums: [10, 20, 30, 40] });
    expect(toHex(arrOut)).toBe("0a141e28141e");
    expect(m.Arr.parse(arrOut)).toEqual({ nums: [10, 20, 30, 40], mid: [20, 30] });
  });

  it("from source: slices, flatten, contains, findIndex and view edits", async () => {
    const m = await buildSource(
      "slices-src",
      `struct Pair { u8 xs[2] }
       export struct Sl {
         u8   raw[8]
         u8   head[4] = raw[0..4]
         u8   tail[4] = raw[4..]
         u8   n
         Pair pairs[n]
         bool has5 = contains(flatten(pairs[*].xs), 5)
         i32  pos5 = findIndex(raw, b => b == 5)
         u8   endByte
       }`
    );
    const out: Uint8Array = m.Sl.serialize({
      raw: hex("01020304 05060708"),
      pairs: [{ xs: hex("0102") }, { xs: hex("0506") }],
      endByte: 0xff
    });
    const parsed = m.Sl.parse(out);
    expect(toHex(parsed.head)).toBe("01020304");
    expect(toHex(parsed.tail)).toBe("05060708");
    expect(parsed.has5).toBe(true);
    expect(parsed.pos5).toBe(4);
    expect(parsed.endByte).toBe(0xff);
    expectRoundTrip(m.Sl, out);

    const v = m.Sl.view(out);
    v.raw = hex("11121314 15161718");
    const edited = m.Sl.parse(v.$commit());
    expect(toHex(edited.head)).toBe("11121314");
    expect(toHex(edited.tail)).toBe("15161718");
    expect(edited.pos5).toBe(-1);
  });
});

describe("64-bit inputs given as numbers", () => {
  it("an element of a u64 array and a 64-bit transform value", async () => {
    // `offs[0] - 1` and `it - 0x7e0000` are bigint arithmetic; inputs may hold numbers
    const m = await buildSource(
      "big-inputs",
      `export struct X {
         u32 h as it - 0x7e0000
         u8  n
         u64 offs[n]
         u8  d[offs[0] - 1]
       }`
    );
    const bytes: Uint8Array = m.X.serialize({ h: 5, offs: [3], d: hex("aabb") });
    expect(toHex(bytes)).toBe("05007e00010300000000000000aabb");
    expect(m.X.parse(bytes).h).toBe(5n);
  });
});
