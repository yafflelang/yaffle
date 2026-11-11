/**
 * Write-side formulas that read a derived field of another struct's value (`recs[n - 1].size`,
 * where `Rec.size` is derived from `data.length`) must see the value the writer derives, not the
 * one the input still holds after an edit. Such member accesses are replaced by the callee's
 * `derive` over the same object (`recs[n - 1].data.length`), when it is a plain value formula.
 */
import type { IrExpr, IrField, IrProgram, IrStruct } from "../ir/index.ts";
import { flatFields, mapExpr, walkExpr } from "../ir/walk.ts";

/** Builtins a value formula may call (no sizes, positions or encodings). */
const VALUE_CALLS = new Set(["len", "encodedLength", "lengths", "min", "max", "sum", "abs"]);

export function inlineMemberDerives(program: IrProgram): void {
  const byId = new Map(program.structs.map(s => [s.id, s]));
  /** The derive of field `name` of struct `id`, if it can stand in for the field's value. */
  const derived = (id: string, name: string): IrExpr | undefined => {
    const s = byId.get(id);
    if (!s) return undefined;
    const decls = flatFields(s.members).filter(f => f.name === name);
    if (decls.length !== 1) return undefined;
    const f = decls[0]!;
    if (f.deriveKind !== "auto" || f.input !== "absent" || !f.derive) return undefined;
    let ok = true;
    walkExpr(f.derive, e => {
      if (
        e.kind === "param" ||
        e.kind === "builtinValue" ||
        e.kind === "it" ||
        e.kind === "this" ||
        e.kind === "lambda" ||
        (e.kind === "call" && (e.callee.kind !== "builtin" || !VALUE_CALLS.has(e.callee.name)))
      )
        ok = false;
    });
    return ok ? f.derive : undefined;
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
  for (const s of program.structs) rewriteStruct(s, rewrite);
}

function rewriteStruct(s: IrStruct, rewrite: (e: IrExpr) => IrExpr): void {
  for (const f of flatFields(s.members)) {
    // only write-side formulas (derive); read-side expressions see the values read
    if (!f.derive) continue;
    let d = f.derive;
    for (let i = 0; i < 8; i++) {
      const next = rewrite(d);
      if (JSON.stringify(next) === JSON.stringify(d)) break;
      d = next;
    }
    (f as IrField).derive = d;
  }
}

function sameType(a: IrExpr["type"], b: IrExpr["type"]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
