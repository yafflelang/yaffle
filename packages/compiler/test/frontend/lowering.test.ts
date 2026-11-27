/**
 * Lowering of layout groups, alignment origins, strict fills, virtual fields, derived arrays and
 * slice carriers: a golden IR dump per feature (test/frontend/golden/lowering-*.txt) plus exact
 * assertions on the shapes the backends rely on.
 * Every program is validated against the IR invariants (helpers.check).
 */
import { describe, expect, it } from "vitest";
import { irToText } from "../../src/frontend/irtext.ts";
import type { IrExpr, IrLayer, IrType } from "../../src/ir/index.ts";
import { codes, expectDiag, field, ok, struct } from "../helpers.ts";

async function golden(name: string, source: string) {
  const p = ok(source);
  await expect(irToText(p)).toMatchFileSnapshot(`./golden/lowering-${name}.txt`);
  return p;
}

const layers = (t: IrType): IrLayer[] => (t.kind === "layered" ? t.layers : []);
/** An IR expression without its types, for compact shape assertions. */
function bare(e: unknown): unknown {
  return JSON.parse(JSON.stringify(e), (k, v) => (k === "type" ? undefined : v));
}

describe("flat nested layout paths", () => {
  it("lowers [*] paths flatly without layout groups", () => {
    const p = ok(`struct Leaf { u8 v }
struct Portal { u8 n  u8 ofs  Leaf points[n] at ofs }
struct Volume {
  u8     np
  Leaf  *pieces[np] : u8
  u8     nq
  Portal portals[nq]
}
export struct Cop {
  u8     n
  Volume volumes[n]
  layout {
    volumes[*].pieces[*]
    volumes[*].portals[*].points @align(2)
    volumes[*] @align(4)
  }
}`);
    expect(struct(p, "Cop").layout?.map(i => i.path)).toEqual([
      [
        { kind: "field", name: "volumes" },
        { kind: "each" },
        { kind: "field", name: "pieces" },
        { kind: "each" }
      ],
      [
        { kind: "field", name: "volumes" },
        { kind: "each" },
        { kind: "field", name: "portals" },
        { kind: "each" },
        { kind: "field", name: "points" }
      ],
      [{ kind: "field", name: "volumes" }, { kind: "each" }]
    ]);
  });
  it("rejects removed layout group syntax", () => {
    expectDiag(
      "struct L { u8 v }\nstruct E { L *p : u8 }\nstruct S { E es[2]  layout { es[*] { p } } }",
      "syntax-error",
      /Layout groups were removed/
    );
  });
});

describe("alignment origin and strict fill", () => {
  it("emits from only for file and strict on every padding kind", async () => {
    const p = await golden(
      "align-strict",
      `struct E @alignEnd(8, from: file, strict) { u8 a }
export struct S {
  u8 a @align(4)
  u8 b @align(4, from: base)
  u8 c @align(16, 0xff, from: file)
  u8 d @size(4, strict) @padBefore(1, strict) @padAfter(1, 0xcc, strict)
  u8 e @alignEnd(8)
  @size(8, strict) { u8 f }
  E  g
}`
    );
    const s = struct(p, "S");
    expect(bare(layers(field(s, "a").type))).toEqual([
      {
        kind: "align",
        to: { kind: "literal", value: { kind: "int", value: "4" } },
        fill: { kind: "byte", value: 0 }
      }
    ]);
    expect(layers(field(s, "b").type)[0]).not.toHaveProperty("from");
    expect(layers(field(s, "c").type)[0]).toMatchObject({
      from: "file",
      fill: { kind: "byte", value: 0xff }
    });
    expect(layers(field(s, "d").type).map(l => [l.kind, "strict" in l && l.strict])).toEqual([
      ["size", true],
      ["padBefore", true],
      ["padAfter", true]
    ]);
    expect(bare(layers(field(s, "e").type)[0])).toMatchObject({ kind: "alignEnd" });
    expect(s.members[5]).toMatchObject({
      kind: "block",
      layers: [{ kind: "size", strict: true }]
    });
    expect(struct(p, "E").layers).toEqual([
      expect.objectContaining({ kind: "alignEnd", from: "file", strict: true })
    ]);
  });
  it("diagnoses misuse", () => {
    expectDiag(
      "struct S { u8 a @align(4, offset: 3) }",
      "invalid-attribute-argument",
      /no argument named 'offset'/
    );
    expectDiag(
      "struct S { u8 a @align(4, from: files) }",
      "invalid-attribute-argument",
      /Did you mean 'file'/
    );
    expectDiag(
      "struct S { u8 a @align(strict) }",
      "invalid-attribute-argument",
      /takes 1 to 2 arguments, but 0 were given/
    );
    expectDiag(
      "struct S { u8 a @align(4, strict, 0xff) }",
      "invalid-attribute-argument",
      /`strict` comes last/
    );
    expectDiag(
      "struct L { u8 v }\nstruct S { L *p : u8  layout { p @align(4, strict) } }",
      "invalid-attribute-argument",
      /no effect in a layout item/
    );
    // a field named `strict` is an expression, not the word
    expect(codes("struct S { u8 strict  u8 a @padAfter(4, strict) }")).toContain("not-constant");
  });
});

describe("virtual fields", () => {
  it("lowers the read side and derives the parts", async () => {
    const p = await golden(
      "virtual",
      `export struct S {
  u8  hi
  u32 lo
  virtual u40 size = (hi << 32) | lo
  u8  a
  u8  b in (0..9)
  virtual u16 dec = a * 10 + b ?= 7
  u16 n
  virtual u32 bytes = (n - 1) * 4 where it % 4 == 0
}`
    );
    const s = struct(p, "S");
    const size = field(s, "size");
    expect(size).toMatchObject({
      input: "required",
      output: true,
      type: { kind: "prim", prim: "u40" }
    });
    expect(size).not.toHaveProperty("derive");
    expect(bare(size.virtual!.read)).toEqual({
      kind: "binary",
      op: "|",
      left: {
        kind: "binary",
        op: "<<",
        left: { kind: "convert", operand: { kind: "field", name: "hi" } },
        right: { kind: "literal", value: { kind: "int", value: "32" } }
      },
      right: { kind: "convert", operand: { kind: "field", name: "lo" } }
    });
    const derive = (n: string) => bare(field(s, n).derive);
    const v = (name: string) => ({ kind: "convert", operand: { kind: "field", name } });
    const int = (n: number) => ({ kind: "literal", value: { kind: "int", value: String(n) } });
    expect(derive("hi")).toEqual({ kind: "binary", op: ">>", left: v("size"), right: int(32) });
    expect(derive("lo")).toEqual({
      kind: "binary",
      op: "&",
      left: v("size"),
      right: int(0xffffffff)
    });
    expect(derive("a")).toEqual({ kind: "binary", op: "/", left: v("dec"), right: int(10) });
    expect(derive("b")).toEqual({ kind: "binary", op: "%", left: v("dec"), right: int(10) });
    expect(derive("n")).toEqual({
      kind: "binary",
      op: "/",
      left: { kind: "binary", op: "+", left: v("bytes"), right: int(4) },
      right: int(4)
    });
    for (const n of ["hi", "lo", "a", "b", "n"])
      expect(field(s, n)).toMatchObject({ deriveKind: "auto", input: "absent", output: true });
    expect(field(s, "dec")).toMatchObject({ input: "optional", deriveKind: "formula" });
    expect(field(s, "bytes").checks).toHaveLength(1);
  });
  it("reports what can't be inverted, and misuse", () => {
    expectDiag(
      "struct S { u8 a  u8 b  virtual u16 v = a * b }",
      "virtual-not-invertible",
      /multiplied together/
    );
    expectDiag(
      "struct S { u8 a  virtual u16 v = a >> 1 }",
      "virtual-not-invertible",
      /`>>` can't be inverted/
    );
    expectDiag(
      "struct S { u8 a  u8 b  virtual u16 v = a * 10 + b }",
      "virtual-not-invertible",
      /reaches 10/
    );
    expectDiag(
      "struct S { i8 a  u8 b  virtual i16 v = (b << 8) | a }",
      "virtual-not-invertible",
      /can be negative/
    );
    expectDiag(
      "struct S { u8 a  u8 b = 1  virtual u16 v = (a << 8) | b }",
      "virtual-not-invertible",
      /remove its formula/
    );
    expectDiag("struct S { u8 a  virtual u16 v }", "invalid-virtual", /needs `= expression`/);
    expectDiag("struct S { u8 a  virtual u16 v = a @align(4) }", "invalid-virtual", /no bytes/);
    expectDiag("struct S { u8 a  virtual u16 v = a at 4 }", "invalid-virtual", /takes no `at`/);
    expectDiag("struct S { virtual u16 v = w  u8 w }", "forward-reference");
  });
});

describe("derived arrays", () => {
  it("lowers lambdas, builtins, isNull and composite equality", async () => {
    const p = await golden(
      "derived",
      `struct M { u8 x }
struct R { M *model : u8 @nullable  u8 flags }
struct K { u8 len  char name[len] }
export struct S {
  u8 r
  u8 s
  R  records[r]
  u8 index[s] = indicesWhere(records, r => r.model != null)
  u8 n
  K  keys[n] where isSorted(it, k => k.name)
  u8 m
  u8 ids[m] = concat(map(records, x => x.flags), contains(index, 0) ? index : filter(index, x => x > 0))
}`
    );
    const s = struct(p, "S");
    const index = field(s, "index");
    expect(index).toMatchObject({ deriveKind: "formula", input: "absent" });
    expect(index.derive).toEqual({
      kind: "call",
      callee: { kind: "builtin", name: "indicesWhere" },
      args: [
        {
          kind: "field",
          name: "records",
          type: { kind: "array", element: { kind: "struct", struct: "R" } }
        },
        {
          kind: "lambda",
          param: "r",
          type: { kind: "struct", struct: "R" },
          body: {
            kind: "unary",
            op: "!",
            type: { kind: "bool" },
            operand: {
              kind: "call",
              callee: { kind: "builtin", name: "isNull" },
              type: { kind: "bool" },
              args: [
                {
                  kind: "member",
                  name: "model",
                  object: { kind: "lambdaParam", name: "r", type: { kind: "struct", struct: "R" } },
                  type: { kind: "nullable", inner: { kind: "struct", struct: "M" } }
                }
              ]
            }
          }
        }
      ],
      type: { kind: "array", element: { kind: "bigint" } }
    });
    expect(field(s, "s")).toMatchObject({ deriveKind: "auto", input: "absent" });
    const check = field(s, "keys").checks[0]!.expr as IrExpr & { kind: "call" };
    expect(check).toMatchObject({
      kind: "call",
      callee: { name: "isSorted" },
      args: [{ kind: "it" }, { kind: "lambda", param: "k" }]
    });
    expect(field(s, "ids").derive).toMatchObject({
      kind: "call",
      callee: { name: "concat" },
      type: { kind: "array", element: { kind: "int", bits: 8, signed: false } }
    });
  });
  it("types and diagnoses lambdas", () => {
    expectDiag("struct S { u8 n  u8 xs[n]  u8 y = n => 1 }", "invalid-lambda", /only allowed/);
    expectDiag(
      "struct S { u8 n  u8 xs[n]  u8 ys[n] = filter(xs, x => x + 1) }",
      "type-mismatch",
      /must be bool/
    );
    expectDiag(
      "struct S { u8 n  u8 xs[n]  u8 ys[n] = map(n, x => x) }",
      "type-mismatch",
      /needs an array/
    );
    expectDiag(
      "struct S { u8 n  u8 xs[n]  u8 y = n where it != null }",
      "type-mismatch",
      /never null/
    );
    expectDiag(
      "struct K { u8 a }\nstruct S { u8 n  K ks[n] where isSorted(it, k => k) }",
      "type-mismatch",
      /keys are numbers, strings or bytes/
    );
  });
});

describe("bytes slices and v0.0.5 lowering", () => {
  it("lowers bytes and array slicing, fn, let, zeroSelf, and reserveEnd", () => {
    const p = ok(`fn add1(u8 x) -> u8 = x + 1
export struct S {
  u8 raw[8]
  u8 head[4] = raw[0..4]
  u8 tail[] = raw[4..]
  u8 rest[]
  u16 endTag
  u32 c = crc32(bytesof(this)) @verify
  let tmp = add1(raw[0])
  u8 v = tmp + 1
}`);
    const s = struct(p, "S");
    expect(field(s, "head").derive).toMatchObject({ kind: "slice" });
    expect(field(s, "tail").derive).toMatchObject({ kind: "slice" });
    expect(field(s, "tail").derive).not.toHaveProperty("end");
    expect(field(s, "rest").type).toMatchObject({
      kind: "bytes",
      length: { kind: "rest", reserveEnd: 7 }
    });
    expect(field(s, "c").zeroSelf).toBe(0);
    expect(field(s, "v").derive).toMatchObject({ kind: "binary", op: "+" });
  });
});
