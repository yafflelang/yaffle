import { describe, expect, it } from "vitest";
import type { IrBits, IrExpr, IrField, IrType } from "../../src/ir/index.ts";
import { printIrExpr } from "../../src/frontend/printer.ts";
import { check, codes, expectDiag, expectNoDiag, field, fmt, ok, struct } from "../helpers.ts";

const transformWrite = (src: string, name: string): string | undefined => {
  const t = field(struct(ok(src), "S"), name).type as Extract<IrType, { kind: "transform" }>;
  return t.write ? printIrExpr(t.write) : undefined;
};

describe("bound values", () => {
  it("flow through generic instances", () => {
    const p = ok(`struct Motion { if ($version > 1) { u8 x } }
struct Box<T> { u8 tag  T inner }
export struct R { u16 $version  Box<Motion> b }`);
    expect(struct(p, "Box<Motion>").params.map(x => x.name)).toEqual(["endian", "version"]);
    expect(field(struct(p, "R"), "b").type).toMatchObject({
      args: [{}, { kind: "field", name: "version" }]
    });
  });

  it("flow through pointers, unions and arrays", () => {
    const p = ok(`struct M { u8 d[$n] }
union U { M  N }
struct N { u8 e[$n] }
export struct R @base { u8 $n  M *p : u32  U u  M arr[2] }`);
    const r = struct(p, "R");
    expect(field(r, "p").type).toMatchObject({
      kind: "struct",
      args: [{}, { kind: "field", name: "n" }]
    });
    expect(field(r, "p").placement).toMatchObject({
      offset: { operand: { kind: "field", name: "_ptr_p" } },
      ownership: "owned"
    });
    expect(field(r, "u").type).toMatchObject({
      kind: "union",
      variants: [
        { type: { args: [{}, { kind: "field", name: "n" }] } },
        { type: { args: [{}, { kind: "field", name: "n" }] } }
      ]
    });
    expect(field(r, "arr").type).toMatchObject({
      element: { args: [{}, { kind: "field", name: "n" }] }
    });
  });

  it("a struct reading before its own binding needs the value from callers", () => {
    const p = ok(`struct M { u8 a[$v]  u8 $v  u8 b[$v] }
export struct R { u8 $v  M m }`);
    const m = struct(p, "M");
    expect(m.params.map(x => x.name)).toEqual(["endian", "v"]);
    expect(field(m, "a").type).toMatchObject({ length: { expr: { kind: "param", name: "v" } } });
    expect(field(m, "b").type).toMatchObject({ length: { expr: { kind: "field", name: "v" } } });
  });

  it("warns when an inner binding shadows an outer one", () => {
    const d = expectDiag(
      "export struct R { u32 $v  M m }\nstruct M { u16 $v  u8 d[$v] }",
      "bound-shadowing"
    );
    expect(d.message).toContain("shadows the binding from R");
    expectNoDiag("export struct R { M m }\nstruct M { u16 $v  u8 d[$v] }", "bound-shadowing");
  });

  it("integer binding types widen", () => {
    const p = ok(
      "export struct A { u8 $v  M m }\nexport struct B { u32 $v  M m }\nstruct M { u8 d[$v] }"
    );
    expect(struct(p, "M").params[1]!.type).toEqual({ kind: "int", bits: 32, signed: false });
  });

  it("declared $ parameters: passed explicitly or filled from the binding", () => {
    const p = ok(
      "struct S(u32 $version) { if ($version > 1) { u8 x } }\nexport struct R { u32 $version  S a  S(7) b  S(version: 9) c }"
    );
    const r = struct(p, "R");
    expect(field(r, "a").type).toMatchObject({ args: [{}, { kind: "field", name: "version" }] });
    expect(field(r, "b").type).toMatchObject({ args: [{}, { kind: "literal" }] });
    expect(field(r, "c").type).toMatchObject({
      args: [{}, { kind: "literal", value: { value: "9" } }]
    });
  });

  it("a declared $ parameter omitted without a binding is missing", () => {
    expectDiag(
      "struct S(u32 $version) { u8 x }\nexport struct R { S a }",
      "missing-binding",
      "R → a (S)"
    );
  });

  it("implicit parameter names avoid declared ones", () => {
    const p = ok(
      "struct M(u8 version) { u8 d[$version + version] }\nexport struct R { u8 $version  M(1) m }"
    );
    expect(struct(p, "M").params.map(x => [x.name, x.origin, x.boundName])).toEqual([
      ["endian", "endian", undefined],
      ["version", "explicit", undefined],
      ["version_bound", "bound", "version"]
    ]);
  });

  it("$endian is the endian parameter", () => {
    const p = ok("export struct S { @endian($endian == be ? le : be) { u32 x } }");
    expect(struct(p, "S").usesEndian).toBe(true);
  });
});

describe("nested structs removal", () => {
  it("reports a helpful error for nested struct declarations", () => {
    expectDiag(
      "export struct O { struct I { u8 d }  I i }",
      "syntax-error",
      /Nested 'struct' declarations inside structs were removed/
    );
  });

  it("explicit parameters replace nested structs cleanly", () => {
    const p = ok(
      "struct I(u32 k) { u8 d[k] }\nexport struct O(u32 k) { I(k) i }\nexport struct R { O(3) o }"
    );
    expect(field(struct(p, "O"), "i").type).toMatchObject({
      args: [{}, { kind: "param", name: "k" }]
    });
  });
});

describe("$index", () => {
  it("is fine inside array elements, also nested", () => {
    expectNoDiag(
      "export struct R { E e[2] }\nstruct E { F f }\nstruct F { u8 d[$index] }",
      "index-unavailable"
    );
  });
  it("element placement uses the element's own index", () => {
    const p = ok("struct F { u8 x }\nexport struct R { F fs[] at $index * 0x10 }");
    expect(field(struct(p, "R"), "fs").type).toMatchObject({
      elementPlacement: {
        offset: { kind: "binary", op: "*", left: { kind: "builtinValue", name: "index" } }
      }
    });
  });
});

describe("transforms", () => {
  it("inverts linear integer transforms", () => {
    expect(transformWrite("export struct S { u8 a as it + 5 }", "a")).toBe("it - 5");
    expect(transformWrite("export struct S { u8 a as it - 5 }", "a")).toBe("it + 5");
    expect(transformWrite("export struct S { u8 a as 10 - it }", "a")).toBe("10 - it");
    expect(transformWrite("export struct S { u8 a as it * 4 }", "a")).toBe("it / 4");
    expect(transformWrite("export struct S { u8 a as it << 2 }", "a")).toBe("it >> 2");
    expect(transformWrite("export struct S { u8 a as it ^ 0x5a }", "a")).toBe("it ^ 90");
    expect(transformWrite("export struct S { u8 a as ~it }", "a")).toBe("~it");
    expect(transformWrite("export struct S { u8 a as (it + 1) * 2 }", "a")).toBe("it / 2 - 1");
  });

  it("float transforms round on the way back", () => {
    expect(transformWrite("export struct S { i16 a as it / 256.0 }", "a")).toBe(
      "round(it * 256.0)"
    );
    expect(transformWrite("export struct S { u8 a as it * 0.5 + 10 }", "a")).toBe(
      "round((it - 10.0) / 0.5)"
    );
  });

  it("uses other fields in the transform", () => {
    expect(transformWrite("export struct S { u8 scale  u16 a as it * scale }", "a")).toBe(
      "it / scale"
    );
  });

  it("lookups invert to indexOf", () => {
    expect(transformWrite("export struct S { u8 n  str names[n]  u8 k as names[it] }", "k")).toBe(
      "indexOf(names, it)"
    );
  });

  it("non-invertible transforms are one-way", () => {
    expect(transformWrite("export struct S { u8 a as it * it }", "a")).toBeUndefined();
    expect(codes("export struct S { u8 a as it * it }")).toEqual(["one-way-transform"]);
  });

  it("an explicit inverse sees every field", () => {
    expect(
      transformWrite(
        "extern fn d(u32 x) -> u32\nextern fn e(u32 x, u32 k) -> u32\nexport struct S { u32 t as d(it) = e(it, key)  u32 key }",
        "t"
      )
    ).toBe("e(it, key)");
  });
});

describe("placements and derivations", () => {
  it("constraint remainders for offset expressions", () => {
    const p = ok("struct P { u8 x }\nexport struct S @base { u32 sec  P p at sec * 0x10 + 4 }");
    const s = struct(p, "S");
    expect(field(s, "p").placement).toMatchObject({
      constraint: { modulus: "16", remainder: "4" },
      fixed: false
    });
    expect(printIrExpr(field(s, "sec").derive!)).toBe("(offsetof(p) - 4) / 16");
  });

  it("offsets from parameters are fixed", () => {
    const p = ok("struct P { u8 x }\nstruct S(u32 o) { P p at o }\nexport struct R { S(4) s }");
    expect(field(struct(p, "S"), "p").placement).toMatchObject({ fixed: true });
  });

  it("computed offsets keep placements movable", () => {
    const p = ok(
      "struct P { u8 x }\nexport struct S @base { u32 o = offsetof(p) - 8  P p at o + 8 }"
    );
    expect(field(struct(p, "S"), "p").placement).toMatchObject({ fixed: false });
  });

  it("offsets from layout-derived fields keep placements movable", () => {
    const p = ok(
      "export struct S @base { u8 ofs  u8 size  u8 d[] @size(size) at ofs  u8 t[2] at ofs + size }"
    );
    expect(field(struct(p, "S"), "t").placement).toMatchObject({ fixed: false });
    // a field derived from a value, not from the layout: the target goes exactly there
    const q = ok("export struct S @base { u8 n  u8 d[n]  u8 t[2] at n + 2 }");
    expect(field(struct(q, "S"), "t").placement).toMatchObject({ fixed: true });
  });

  it("sizes known where a placement is written keep it fixed", () => {
    const src = `struct H { u8 a  u8 b }
struct R { u8 v }
export struct S @base {
  u8 hs
  u8 n
  u8 o
  u8 offs[2]
  H  h @size(hs)
  u8 d[] at o @size(n)
  u8 t[2] at hs + 8
  u8 u[2] at n + 8
  R  rs[2] at hs + offs[$index]
  R  *ps[2] : u8
}`;
    const s = struct(ok(src), "S");
    // the size of an earlier inline field: exactly there
    expect(field(s, "t").placement).toMatchObject({ fixed: true });
    // the size of a placed target: laid out, then checked
    expect(field(s, "u").placement).toMatchObject({ fixed: false });
    const elems = (name: string) =>
      (field(s, name).type as { elementPlacement?: object }).elementPlacement;
    expect(elems("rs")).not.toHaveProperty("laidOut");
    // pointer slots are derived from where the elements go
    expect(elems("ps")).toMatchObject({ laidOut: true });
  });

  it("derives through shifts and subtraction", () => {
    expect(
      printIrExpr(field(struct(ok("export struct S { u8 n  u8 d[n << 2] }"), "S"), "n").derive!)
    ).toBe("d.length / 4");
    expect(
      printIrExpr(field(struct(ok("export struct S { u8 n  u8 d[n - 2] }"), "S"), "n").derive!)
    ).toBe("d.length + 2");
  });

  it("derives a length through a struct argument", () => {
    const p = ok("struct Blob(u32 n) { u8 data[n * 2] }\nexport struct S { u32 len  Blob(len) b }");
    expect(printIrExpr(field(struct(p, "S"), "len").derive!)).toBe("b.data.length / 2");
  });

  it("a string whose length is derived from it keeps every unit (A4)", () => {
    const exact = (src: string, s: string, f: string): boolean =>
      (field(struct(ok(src), s), f).type as Extract<IrType, { kind: "string" }>).exact === true;
    expect(exact("export struct S { u8 n  char s[n] }", "S", "s")).toBe(true);
    expect(exact("export struct S { u8 n  u8 d[n]  char s[n] }", "S", "s")).toBe(false);
    // measured in every branch
    const branches =
      "export struct S { u8 t  u8 n  switch (t) { case 1: char a[n]  default: char b[n] } }";
    expect(exact(branches, "S", "a") && exact(branches, "S", "b")).toBe(true);
    // through a parameter, when every use derives the argument (also passed on)
    const arg = "struct T(u8 n) { char s[n] }\nexport struct S { u8 n  T(n) t }";
    expect(exact(arg, "T", "s")).toBe(true);
    const on =
      "struct T(u8 n) { char s[n] }\nstruct U(u8 n) { T(n) t }\nexport struct S { u8 n  U(n) u }";
    expect(exact(on, "T", "s")).toBe(true);
    const each =
      "struct T(u8 n) { char s[n] }\nexport struct S { u8 c  u8 ls[c]  T(ls[$index]) ts[c] }";
    expect(exact(each, "T", "s")).toBe(true);
    // a use with a given argument, or a root whose parameter is given: the fixed-string rule
    expect(
      exact("struct T(u8 n) { char s[n] }\nexport struct S { u8 n  T(n) t  T(2) f }", "T", "s")
    ).toBe(false);
    expect(
      exact("export struct T(u8 n) { char s[n] }\nexport struct S { u8 n  T(n) t }", "T", "s")
    ).toBe(false);
    expect(
      exact("struct T(u8 n) { char s[n] }\nexport struct S { u8 n  T(n | 0) t }", "T", "s")
    ).toBe(false);
  });

  it("a string a computed length or a union's window reads back keeps every unit (A4)", () => {
    const exact = (src: string, s: string, f: string): boolean =>
      (field(struct(ok(src), s), f).type as Extract<IrType, { kind: "string" }>).exact === true;
    // sys-vid 3: a computed length over the string's own length or size
    const formula =
      "export struct S { bool c  u16 n = c ? name.length : name.length * 2  if (c) { char name[n] } else { char16 name[n / 2] } }";
    const p = struct(ok(formula), "S");
    const names = (p.members.filter(m => m.kind === "block") as { members: IrField[] }[]).flatMap(
      b => b.members
    );
    expect(names.every(f => (f.type as { exact?: boolean }).exact === true)).toBe(true);
    expect(exact("export struct S { u8 n = sizeof(s)  char s[n] }", "S", "s")).toBe(true);
    // a formula that doesn't read the string, or counts its NUL terminator or padding too (B13):
    // the fixed-string rule
    expect(exact("export struct S { u8 k  u8 n = k + 1  char s[n] }", "S", "s")).toBe(false);
    const terminated = "export struct S { u16 n = s.length == 0 ? 0 : s.length + 1  char16 s[n] }";
    expect(exact(terminated, "S", "s")).toBe(false);
    expect(exact("export struct S { u32 n = (s.length + 3) / 4 * 4  char s[n] }", "S", "s")).toBe(
      false
    );
    // sys-vid 4: a rest string ending a union variant in a window derived from it
    const union =
      "struct T { char text[] }\nunion P { T }\nexport struct S { u8 n  P p @size(n)  u8 after }";
    expect(exact(union, "T", "text")).toBe(true);
    // the same struct also used outside such a window: the fixed-string rule
    expect(exact(union + "\nexport struct F { T t @size(4) }", "T", "text")).toBe(false);
  });

  it("a length used in one branch is an optional input (decision 3)", () => {
    const p = ok("export struct S { u8 n  u8 v  if (v > 0) { u8 d[n] } }");
    const n = field(struct(p, "S"), "n");
    expect(n.input).toBe("optional");
    // where no branch measures it, the input is required (`it`)
    expect(printIrExpr(n.derive!)).toBe("v > 0 ? d.length : it");
  });

  it("a length measured in nested branches, also from inside a branch (decision 3)", () => {
    const inIf = ok(
      "export struct S { u8 t  u8 k  if (t != 0) { u8 n  switch (k) { case 1: u8 a[n]  default: u8 b[n] } } }"
    );
    const n = (s: typeof inIf): IrField =>
      (s.structs[0]!.members.find(m => m.kind === "block") as { members: IrField[] }).members[0]!;
    expect(n(inIf)).toMatchObject({ input: "absent", deriveKind: "auto" });
    expect(printIrExpr(n(inIf).derive!)).toBe("k == 1 ? a.length : b.length");
    const nested = ok(
      "export struct S { u8 k  u8 j  u8 n  if (k == 1) { if (j == 1) { u8 x } else { u8 d[n] } } }"
    );
    const m = field(struct(nested, "S"), "n");
    expect(m.input).toBe("optional");
    expect(printIrExpr(m.derive!)).toBe("k == 1 ? !(j == 1) ? d.length : it : it");
  });

  it("a size that is its block's condition (decision 3, N6)", () => {
    const p = ok("export struct S { u8 n  if (n != 0) { u8 d[] @size(n) } }");
    const n = field(struct(p, "S"), "n");
    expect(n.input).toBe("optional");
    expect(printIrExpr(n.derive!)).toBe("given(d) ? d.length != 0 ? d.length : it : 0");
    // no single value makes `n == 3` false: required where the block is absent
    const q = ok("export struct S { u8 n  if (n < 3) { u8 d[n] } }");
    expect(printIrExpr(field(struct(q, "S"), "n").derive!)).toBe(
      "given(d) ? d.length < 3 ? d.length : it : it"
    );
  });

  it("a count stored in another struct is filled in by the struct using it (decision 2, B4)", () => {
    const p = ok(
      "struct H { u32 count  u8 kind }\nexport struct M { H h  u16 arr[h.count] }\nstruct E { u8 size }\nexport struct G { u8 n  E es[n]  u8[es[$index].size] fs[n] }"
    );
    expect(field(struct(p, "H"), "count")).toMatchObject({ input: "optional", deriveKind: "auto" });
    expect(field(struct(p, "M"), "h").memberFills).toMatchObject([{ member: "count" }]);
    expect(field(struct(p, "E"), "size").input).toBe("optional");
    expect(field(struct(p, "G"), "es").memberFills).toMatchObject([{ member: "size", each: true }]);
  });

  it("a formula over another struct's normalized or window-sized field sees the written value", () => {
    const p = ok("struct C { u8 k  u8 n = k == 1 ? 5 : it }\nexport struct R { u8 t = c.n  C c }");
    expect(printIrExpr(field(struct(p, "R"), "t").derive!)).toBe("c.k == 1 ? 5 : c.n");
    const q = ok("struct R1 { u8 n  u8 d[] @size(n) }\nexport struct T { u8 total = r.n  R1 r }");
    expect(printIrExpr(field(struct(q, "T"), "total").derive!)).toBe("r.d.length");
    // a formula the schema writes, too
    const f = ok(
      "struct L { u8 c = sizeof(d)  u8 n  u8 d[n] }\nexport struct R { L l  u8 t = l.c }"
    );
    expect(printIrExpr(field(struct(f, "R"), "t").derive!)).toBe("l.d.length");
  });

  it("sizeof of an element of the array being declared is its size there (dsk-doc 7)", () => {
    const p = ok(
      "struct C(u8 prev) { u8 p = prev  u8 n  u8 d[n] }\n" +
        "export struct R { u8 k  C($index == 0 ? 0 : 1 + sum(map(cs[0..$index - 1], c => sizeof(c)))) cs[k] }\n" +
        "export struct Q { u8 k  C($index == 0 ? 0 : sizeof(ds[$index - 1])) ds[k] }"
    );
    const arg = (s: string, f: string): string => {
      const t = field(struct(p, s), f).type;
      if (t.kind !== "array" || t.element.kind !== "struct") throw new Error("not an array");
      return printIrExpr(t.element.args[t.element.args.length - 1]!);
    };
    expect(arg("R", "cs")).toBe("$index == 0 ? 0 : 1 + sum(elementSizes(cs)[0..$index - 1])");
    expect(arg("Q", "ds")).toBe("$index == 0 ? 0 : elementSizes(ds)[$index - 1]");
    // only as the whole lambda of a map
    expectDiag(
      "struct C(u8 prev) { u8 p = prev  u8 n  u8 d[n] }\n" +
        "export struct R { u8 k  C(sum(map(cs[0..$index], c => sizeof(c) + 1))) cs[k] }",
      "invalid-lambda",
      "the whole lambda of a map"
    );
  });

  it("formulas over encoded bytes are ordered by the bytes they cover (dsk-doc 1)", () => {
    const p = ok(
      "struct E { u8 v }\n" +
        "export struct S { u32 hc = crc32(bytesof(this))  u32 dc = crc32(es)  E es[2] }\n" +
        "export struct T { u32 a = crc32(bytesof(b))  u32 b = crc32(es)  E es[2] }\n" +
        "export struct U { u32 c1 = crc32(bytesof(this))  u32 c2 = crc32(bytesof(this)) }"
    );
    expect(field(struct(p, "S"), "hc").contentRank).toBe(1);
    expect(field(struct(p, "S"), "dc").contentRank).toBeUndefined();
    expect(field(struct(p, "T"), "a").contentRank).toBe(1);
    // a later self-zeroing field reads as zeros: no cycle
    expect(field(struct(p, "U"), "c1").contentRank).toBeUndefined();
    expect(field(struct(p, "U"), "c2").contentRank).toBe(1);
    expectDiag(
      "struct E { u8 v }\nexport struct C { u32 a = crc32(bytesof(b))  u32 b = crc32(bytesof(a))  E e }",
      "layout-cycle",
      "neither can be computed first"
    );
  });

  it("a uleb128 size of content in a later block pre-encodes that block", () => {
    const p = ok(
      "export struct S { u8 n  if (n == 1) { uleb128 len }  u8 m  if (n == 1) { u8 d[] @size(len) } }"
    );
    const ms = struct(p, "S").members;
    expect(ms[3]).toMatchObject({ kind: "block", preEncode: true });
    expect(ms[3]!.kind === "block" && ms[3]!.members[0]).not.toHaveProperty("preEncode");
    // in the size's own list, the field itself is pre-encoded
    const q = ok("export struct T { u8 n  if (n == 1) { uleb128 len  u8 d[] @size(len) } }");
    const b = struct(q, "T").members[1]!;
    expect(b.kind === "block" && b.members[1]).toMatchObject({ preEncode: true });
    expect(b).not.toHaveProperty("preEncode");
  });

  it("a struct argument reads another struct's count or byte-array @size as the length", () => {
    const arg = (src: string, root: string, name: string): string => {
      const t = field(struct(ok(src), root), name).type;
      if (t.kind !== "struct") throw new Error("not a struct type");
      return printIrExpr(t.args[t.args.length - 1]!);
    };
    const T = "struct T(u8 v) { u8 t = v }\n";
    expect(
      arg(T + "struct E { u8 n  u8 d[] @size(n) }\nexport struct R { E e  T(e.n) t }", "R", "t")
    ).toContain("e.d.length");
    expect(
      arg(T + "struct F { u8 n  u8 d[n] }\nexport struct R { F f  T(f.n + 1) t }", "R", "t")
    ).toContain("f.d.length");
    // not equal by construction on read: kept
    expect(
      arg(T + "struct G { u8 n  u8 d[n * 2] }\nexport struct R { G g  T(g.n) t }", "R", "t")
    ).toBe("g.n");
    expect(
      arg(T + "struct H { u8 n  u16 d[] @size(n) }\nexport struct R { H h  T(h.n) t }", "R", "t")
    ).toBe("h.n");
  });

  it("@verify checks a computed field on read (decision 7, B15)", () => {
    const p = ok("export struct S { u8 n  u32 c = crc32(bytesof(d)) @verify  u8 d[n] }");
    expect(field(struct(p, "S"), "c").checks).toMatchObject([
      { deferred: true, message: "c == crc32(bytesof(d))" }
    ]);
    expectDiag("export struct S { u8 n ⟦@verify⟧ }", "invalid-attribute-target", "computed fields");
    expectDiag(
      "export struct S { u8 n = it | 1 ⟦@verify⟧ }",
      "invalid-attribute-target",
      "normalizes"
    );
  });

  it("a length behind an `as` is an optional input (decision 3, B5)", () => {
    const p = ok("export struct S { u16 len as it - 0xb000  u8 d[len] }");
    expect(field(struct(p, "S"), "len")).toMatchObject({ input: "optional", deriveKind: "auto" });
  });

  it("an offset used only in a branch is an optional input (decision 3, G2)", () => {
    const p = ok("export struct S { u8 k  u8 o  if (k == 1) { u8 data[2] at o } }");
    const s = struct(p, "S");
    expect(field(s, "o").input).toBe("optional");
    const data = (s.members[2] as { members: IrField[] }).members[0]!;
    expect(data.placement).toMatchObject({ fixed: false, givenBy: ["o"] });
  });

  it("derives a bitfield used as a length", () => {
    const p = ok("export struct S { bits u16 { u16 count : 12  u8 kind : 4 }  u8 d[count] }");
    const b = struct(p, "S").members[0] as IrBits;
    expect(b.fields[0]).toMatchObject({ name: "count", deriveKind: "auto", input: "absent" });
  });

  it("derived sizes for nested size layers", () => {
    const p = ok(
      "export struct S { u32 outer  u32 inner  u8 d[] @size(inner) @size(16) @size(outer) }"
    );
    const s = struct(p, "S");
    expect(printIrExpr(field(s, "inner").derive!)).toBe("encodedSize(d, 0)");
    expect(printIrExpr(field(s, "outer").derive!)).toBe("encodedSize(d, 2)");
  });
});

describe("bitfields", () => {
  it("rejects standalone C-style bitfields", () => {
    expectDiag(
      "export struct S { u8 a : 6 }",
      "syntax-error",
      /Standalone C-style bitfields were removed/
    );
  });

  it("bits blocks hold fields and unnamed padding", () => {
    const units = struct(ok("export struct S { bits u8 { u8 a : 2  u8 : 2  u8 b : 4 } }"), "S")
      .members as IrBits[];
    expect(units).toHaveLength(1);
    expect(units[0]!.fields.map(f => [f.name, f.width])).toEqual([
      ["a", 2],
      [null, 2],
      ["b", 4]
    ]);
  });

  it("enum bitfields must hold every value", () => {
    expectDiag(
      "enum E : u8 { A, B, C, D, E5 = 9 }\nexport struct S { bits u8 { E e : ⟦3⟧ } }",
      "bitfield-width",
      "can't hold every value"
    );
  });

  it("constants and checks on bitfields", () => {
    const b = struct(ok("export struct S { bits u8 { u8 ver : 4 = 2  u8 k : 4 in (1, 2) } }"), "S")
      .members[0] as IrBits;
    expect(b.fields[0]).toMatchObject({ deriveKind: "constant", input: "absent" });
    expect(b.fields[1]!.checks[0]!.message).toBe("k in (1, 2)");
  });

  it("follow $endian unless the storage is fixed", () => {
    expect(struct(ok("export struct S { bits u16 { u8 a : 8  u8 b : 8 } }"), "S").usesEndian).toBe(
      true
    );
    expect(
      struct(ok("export struct S { bits u16be { u8 a : 8  u8 b : 8 } }"), "S").usesEndian
    ).toBe(false);
  });
});

describe("aliases and generics", () => {
  it("alias clauses merge into fields that use them directly", () => {
    const p = ok(
      "type Even = u32 where it % 2 == 0\ntype Magic = u16 = 0xbeef\nexport struct S { Even e  Magic m }"
    );
    const s = struct(p, "S");
    expect(field(s, "e").checks[0]!.message).toBe("e % 2 == 0");
    expect(field(s, "m")).toMatchObject({ deriveKind: "constant", input: "absent" });
  });

  it("alias checks can't apply per array element", () => {
    expectDiag(
      "type Even = u32 where it % 2 == 0\nexport struct S { Even e[4] }",
      "type-mismatch",
      "can't apply per element"
    );
  });

  it("aliases of aliases and generic aliases", () => {
    const p = ok(
      "type A = u32\ntype B = A\ntype Arr<T> = T[4]\nstruct P { u8 x }\nexport struct S { B b  Arr<P> ps }"
    );
    const s = struct(p, "S");
    expect(field(s, "b").type).toEqual({ kind: "prim", prim: "u32", endian: "inherit" });
    expect(field(s, "ps").type).toMatchObject({
      kind: "array",
      element: { kind: "struct", struct: "P" }
    });
  });

  it("nested generic instances get distinct ids and names", () => {
    const p = ok(
      "struct P { u8 x }\nstruct Sp<T> { u8 n  T items[n] }\nexport struct S { Sp<Sp<P>> a  Sp<P> b  Sp<u8> c }"
    );
    expect(p.structs.map(s => [s.id, s.name]).filter(([id]) => id!.startsWith("Sp"))).toEqual([
      ["Sp<Sp<P>>", "Sp_Sp_P"],
      ["Sp<P>", "Sp_P"],
      ["Sp<u8>", "Sp_u8"]
    ]);
  });

  it("generic arguments with constant struct arguments", () => {
    const p = ok(
      "struct Blob(u32 n) { u8 d[n] }\nstruct Box<T> { T t }\nexport struct S { Box<Blob(4)> a  Box<Blob(8)> b }"
    );
    expect(p.structs.map(s => s.id).filter(id => id.startsWith("Box"))).toEqual([
      "Box<Blob(4)>",
      "Box<Blob(8)>"
    ]);
  });

  it("generic bodies are checked once with opaque parameters", () => {
    expectDiag("struct Box<T> { T t  u8 d[t.⟦size⟧] }", "unknown-member", "type parameter");
  });
});

describe("expressions", () => {
  it("compares enums with members, bare or qualified", () => {
    const p = ok(
      "enum K : u8 { A, B }\nexport struct S { K k  if (k == B) { u8 x }  if (K.A != k) { u8 y } }"
    );
    expect(struct(p, "S").members[1]).toMatchObject({
      condition: { right: { value: { kind: "enum", member: "B" } } }
    });
  });

  it("rejects comparing enums with numbers", () => {
    expectDiag(
      "enum K : u8 { A }\nexport struct S { K k  if (k == ⟦1⟧) { u8 x } }",
      "type-mismatch",
      "Compare enums with members"
    );
  });

  it("switch range cases", () => {
    const p = ok(
      "export struct S { u32be t  switch (t) { case 0x41524356..0x41524359: u8 a  default: u8 b } }"
    );
    expect(struct(p, "S").members[1]).toMatchObject({
      cases: [
        {
          values: [
            {
              kind: "range",
              low: { value: String(0x41524356) },
              high: { value: String(0x41524359) }
            }
          ]
        }
      ]
    });
  });

  it("integer literal comparisons take the field's type", () => {
    const p = ok("export struct S { u16 v  if (v >= 3) { u8 x } }");
    const cond = (struct(p, "S").members[1] as { condition: IrExpr }).condition;
    expect(cond).toMatchObject({
      left: { kind: "field", type: { bits: 16 } },
      right: { kind: "literal", type: { kind: "int", bits: 16 } }
    });
  });

  it("mixed int/float arithmetic converts to f64", () => {
    const p = ok("export struct S { u8 a  f32 b  f64 c = a * b }");
    expect(field(struct(p, "S"), "c").derive).toMatchObject({
      type: { kind: "float", bits: 64 },
      left: { kind: "convert", type: { kind: "float" } },
      right: { kind: "convert" }
    });
  });

  it("folds constant expressions", () => {
    const p = ok(
      "const u32 A = 2\nconst u32 B = A << 4\nexport struct S { u8 d[B * 2 + max(1, 3)] }"
    );
    expect(field(struct(p, "S"), "d").type).toMatchObject({
      length: { expr: { kind: "literal", value: { value: "67" } } }
    });
  });

  it("string lengths count code units in their encoding", () => {
    const p = ok("export struct S { u8 n  char16 t[n]  u32 total = t.length * 2 }");
    expect(printIrExpr(field(struct(p, "S"), "n").derive!)).toBe("t.length");
    expect(field(struct(p, "S"), "n").derive).toMatchObject({
      kind: "binary",
      op: "/",
      left: { callee: { name: "encodedLength" } },
      right: { value: { value: "2" } }
    });
  });

  it("struct-typed members in expressions", () => {
    const p = ok(
      "struct H { u32 n  u8 flags }\nexport struct S { H h  u8 d[h.n]  if (h.flags & 1 == 1) { u8 x } }"
    );
    expect(field(struct(p, "S"), "d").type).toMatchObject({
      length: { expr: { kind: "member", name: "n" } }
    });
  });

  it("arr[*].field in expressions is a map", () => {
    const p = ok(
      "struct E { u32 size }\nextern fn sum(u32 xs[]) -> u32\nexport struct S { u8 n  E es[n]  u32 total = sum(es[*].size) }"
    );
    expect(field(struct(p, "S"), "total").derive).toMatchObject({
      args: [{ kind: "map", field: "size" }]
    });
  });
});

describe("program contents", () => {
  it("includes only reachable structs, used enums and externs, exported consts", () => {
    const p = ok(`enum Used : u8 { A }
enum Unused : u8 { B }
extern codec zstd
extern codec unusedCodec
const u32 PRIVATE = 1
export const u32 PUBLIC = 2
struct Reached { Used u }
struct Unreached { u8 x }
export struct Root { Reached r  u8 d[] @via(zstd) @size(PRIVATE) }`);
    expect(p.structs.map(s => s.id)).toEqual(["Root", "Reached"]);
    expect(p.enums.map(e => e.id)).toEqual(["Used"]);
    expect(p.externs.map(e => e.id)).toEqual(["zstd"]);
    expect(p.consts.map(c => c.name)).toEqual(["PUBLIC"]);
  });

  it("files without exports produce an empty program", () => {
    const r = check("struct S { u8 x }");
    expect(r.program?.structs).toEqual([]);
  });

  it("async and usesEndian propagate through several levels", () => {
    const p = ok(
      "extern async codec oodle\nstruct C { u8 d[] @via(oodle) }\nstruct B { C c }\nstruct E { u8 x }\nexport struct A { B b  E e }"
    );
    expect(p.structs.map(s => [s.id, s.async])).toEqual([
      ["A", true],
      ["B", true],
      ["E", false],
      ["C", true]
    ]);
  });

  it("errors anywhere suppress the program", () => {
    const r = check("export struct A { u8 x }\nstruct B { u8 y[nope] }");
    expect(r.program).toBeUndefined();
    expect(r.diagnostics.map(fmt)).toEqual(["2:17 error unknown-name: Unknown name 'nope'."]);
  });
});
