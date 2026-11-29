/**
 * Write-side formulas that read a derived field of another struct's value (`recs[n - 1].size`,
 * where `Rec.size` is derived from `data.length`) must see the value the writer derives, not the
 * one the input still holds after an edit. Such member accesses are replaced by the callee's
 * `derive` over the same object (`recs[n - 1].data.length`), when it is a plain value formula,
 * derived or written by the schema (the plain size of a byte array, `encodedSize(d, 0)` of
 * `u8 d[] @size(n)` or `sizeof(d)` of `u8 d[n]`, is its length). A normalizing formula
 * (`u8 n = k == 1 ? 5 : it`) stands in the same way, `it` being the input's value of the member.
 *
 * Struct arguments are shared by the reader and the writer, so a member access in one is replaced
 * only where the two agree by construction: a count (`u8 n  u8 d[n]`, `n` read as `d.length`) and
 * the `@size` of a byte array that reads to its window's end (`u8 n  u8 d[] @size(n)`): `T(es[0].n)`
 * becomes `T(es[0].d.length)`, which a parse reads as the same value.
 *
 * A field consumed by a `from` stream (`u8 d[n] @hidden  In x from d`) is rebuilt from the
 * stream's readers when its struct is written; the input has no (or a stale) value. A formula
 * reading it through member access (`p.d.length`) reads `written(p.d)`: the bytes the writer
 * produced for it.
 */
import type { IrExpr, IrField, IrProgram, IrStruct } from "../ir/index.ts";
import { containsIt, flatFields, mapExpr, visitType, walkExpr } from "../ir/walk.ts";
import { fieldValueTypeOf } from "./types.ts";

/** Builtins a value formula may call (no sizes, positions or encodings). */
const VALUE_CALLS = new Set([
  "len",
  "encodedLength",
  "lengths",
  "min",
  "max",
  "sum",
  "flatten",
  "contains",
  "isSorted",
  "findIndex"
]);

export function inlineMemberDerives(program: IrProgram): void {
  const byId = new Map(program.structs.map(s => [s.id, s]));
  /** A value formula over the struct's own fields (`it` too when `normalizing`). */
  const valueFormula = (d: IrExpr, normalizing: boolean): boolean => {
    let ok = true;
    walkExpr(d, e => {
      if (
        e.kind === "param" ||
        e.kind === "builtinValue" ||
        (e.kind === "it" && !normalizing) ||
        e.kind === "this" ||
        e.kind === "lambda" ||
        (e.kind === "call" && (e.callee.kind !== "builtin" || !VALUE_CALLS.has(e.callee.name)))
      )
        ok = false;
    });
    return ok;
  };
  /**
   * The derive of field `name` of struct `id`, if it can stand in for the field's value:
   * derived (`normalizing` false), or a normalizing formula of a required input (true).
   */
  const derived = (id: string, name: string, normalizing = false): IrExpr | undefined => {
    const s = byId.get(id);
    if (!s) return undefined;
    const fields = flatFields(s.members);
    const decls = fields.filter(f => f.name === name);
    if (decls.length !== 1) return undefined;
    const f = decls[0]!;
    if (!f.derive) return undefined;
    if (normalizing ? f.deriveKind !== "formula" : f.deriveKind === "constant") return undefined;
    if (f.input !== (normalizing ? "required" : "absent")) return undefined;
    if (normalizing !== containsIt(f.derive)) return undefined;
    // the plain size of a byte array is its length: `encodedSize(d, 0)`, and `sizeof(d)` without
    // layers
    const d = mapExpr(f.derive, e => {
      if (e.kind !== "call" || e.callee.kind !== "builtin" || e.argType) return e;
      if (e.callee.name !== "encodedSize" && e.callee.name !== "sizeof") return e;
      const [a, k] = e.args;
      const t = a?.kind === "field" ? fields.find(g => g.name === a.name) : undefined;
      const ft = t?.kind === "field" ? t.type : undefined;
      if (!a || ft === undefined) return e;
      if (e.callee.name === "sizeof") {
        if (ft.kind !== "bytes") return e;
      } else {
        const inner = ft.kind === "layered" ? ft.inner : ft;
        if (inner.kind !== "bytes" || k?.kind !== "literal" || k.value.kind !== "int") return e;
        if (k.value.value !== "0") return e;
      }
      return { ...e, callee: { kind: "builtin", name: "len" }, args: [a] };
    });
    return valueFormula(d, normalizing) ? d : undefined;
  };
  const rewrite = (e: IrExpr): IrExpr =>
    mapExpr(e, x => {
      if (x.kind !== "member" || x.object.type.kind !== "struct") return x;
      const d = derived(x.object.type.struct, x.name);
      if (!d) return x;
      const obj = x.object;
      const v = mapExpr(d, y =>
        y.kind === "field" ? { kind: "member", object: obj, name: y.name, type: y.type } : y
      );
      // the formula's value as the field holds it
      return sameType(v.type, x.type) ? v : { kind: "convert", operand: v, type: x.type };
    });
  /** One pass (a formula's `it` is the member itself, not rewritten again). */
  const normalize = (e: IrExpr): IrExpr =>
    mapExpr(e, x => {
      if (x.kind !== "member" || x.object.type.kind !== "struct") return x;
      const d = derived(x.object.type.struct, x.name, true);
      if (!d) return x;
      const obj = x.object;
      const v = mapExpr(d, y =>
        y.kind === "field"
          ? { kind: "member", object: obj, name: y.name, type: y.type }
          : y.kind === "it"
            ? sameType(y.type, x.type)
              ? x
              : { kind: "convert", operand: x, type: y.type }
            : y
      );
      return sameType(v.type, x.type) ? v : { kind: "convert", operand: v, type: x.type };
    });
  /** Fields of struct `id` rebuilt by its `from` streams (they have no derive). */
  const carrierMemo = new Map<string, Set<string>>();
  const carriers = (id: string): Set<string> => {
    let c = carrierMemo.get(id);
    if (c) return c;
    c = new Set();
    const s = byId.get(id);
    if (s) {
      const fields = flatFields(s.members);
      for (const f of fields) {
        if (f.kind !== "field" || !f.from) continue;
        const st = f.from.stream;
        if (st.kind !== "field") continue;
        const root = st.field;
        const decls = fields.filter(g => g.name === root);
        if (decls.every(g => g.kind === "field" && g.input === "absent" && !g.derive && !g.virtual))
          c.add(root);
      }
    }
    carrierMemo.set(id, c);
    return c;
  };
  const written = (e: IrExpr): IrExpr =>
    mapExpr(e, x =>
      x.kind === "member" &&
      x.object.type.kind === "struct" &&
      carriers(x.object.type.struct).has(x.name)
        ? { kind: "call", callee: { kind: "builtin", name: "written" }, args: [x], type: x.type }
        : x
    );
  /**
   * The array or byte array whose length field `name` of struct `id` is by construction (see
   * above): a struct argument may read that length instead of the field.
   */
  const lengthOf = (id: string, name: string): string | undefined => {
    const s = byId.get(id);
    if (!s) return undefined;
    const fields = flatFields(s.members);
    const decls = fields.filter(f => f.name === name);
    const f = decls[0];
    if (
      decls.length !== 1 ||
      f?.kind !== "field" ||
      f.deriveKind !== "auto" ||
      f.input !== "absent"
    )
      return undefined;
    const d = f.derive;
    if (d?.kind !== "call" || d.callee.kind !== "builtin" || d.args[0]?.kind !== "field")
      return undefined;
    const arr = d.args[0].name;
    const targets = fields.filter(g => g.name === arr);
    const t = targets[0]?.kind === "field" && targets.length === 1 ? targets[0].type : undefined;
    const isN = (e: IrExpr): boolean => e.kind === "field" && e.name === name;
    if (d.callee.name === "len" && d.args.length === 1) {
      // `u8 d[n]`, `E es[n]`
      if ((t?.kind === "bytes" || t?.kind === "array") && t.length.kind === "count")
        return isN(t.length.expr) ? arr : undefined;
      return undefined;
    }
    if (d.callee.name === "encodedSize" && d.args.length === 2) {
      // `u8 d[] @size(n)`: the bytes fill the window
      const k = d.args[1];
      if (k?.kind !== "literal" || k.value.kind !== "int" || k.value.value !== "0")
        return undefined;
      if (t?.kind !== "layered" || t.layers.length !== 1) return undefined;
      const l = t.layers[0]!;
      if (l.kind !== "size" || !isN(l.size)) return undefined;
      return t.inner.kind === "bytes" && t.inner.length.kind === "rest" ? arr : undefined;
    }
    return undefined;
  };
  const argLengths = (e: IrExpr): IrExpr =>
    mapExpr(e, x => {
      if (x.kind !== "member" || x.object.type.kind !== "struct") return x;
      const arr = lengthOf(x.object.type.struct, x.name);
      if (!arr) return x;
      const at = byId.get(x.object.type.struct)!;
      const af = flatFields(at.members).find(g => g.name === arr)!;
      const len: IrExpr = {
        kind: "call",
        callee: { kind: "builtin", name: "len" },
        args: [
          { kind: "member", object: x.object, name: arr, type: fieldValueTypeOf(af as IrField) }
        ],
        type: { kind: "bigint" }
      };
      return { kind: "convert", operand: len, type: x.type };
    });
  for (const s of program.structs) {
    rewriteStruct(s, rewrite, normalize, written);
    for (const f of flatFields(s.members)) {
      if (f.kind !== "field") continue;
      visitType(f.type, {
        type: t => {
          if (t.kind === "struct" && t.args.length) t.args = t.args.map(argLengths);
        }
      });
    }
  }
}

function rewriteStruct(
  s: IrStruct,
  rewrite: (e: IrExpr) => IrExpr,
  normalize: (e: IrExpr) => IrExpr,
  written: (e: IrExpr) => IrExpr
): void {
  for (const f of flatFields(s.members)) {
    // only write-side formulas (derive); read-side expressions see the values read
    if (!f.derive) continue;
    let d = f.derive;
    for (let i = 0; i < 8; i++) {
      const next = rewrite(d);
      if (JSON.stringify(next) === JSON.stringify(d)) break;
      d = next;
    }
    (f as IrField).derive = written(normalize(d));
  }
}

function sameType(a: IrExpr["type"], b: IrExpr["type"]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
