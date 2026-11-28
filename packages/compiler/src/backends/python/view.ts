/**
 * View descriptor emitter: `_view_X` per struct, the `StructInfo` the runtime's lazy views use
 * (scan function, static size, which fields can be patched in place, which are structural), plus
 * the per-field patch encoders.
 */
import type { IrStruct } from "../../ir/index.ts";
import { childSafe, derivedFrom, structuralFields } from "./analysis.ts";
import { pyBool, pyStr, type Code } from "./code.ts";
import type { FieldRef, Model } from "./model.ts";
import type { Names } from "./names.ts";
import type { WriteEmitter } from "./write.ts";

export function emitViewInfo(
  code: Code,
  s: IrStruct,
  model: Model,
  names: Names,
  writer: WriteEmitter
): void {
  const cls = names.structClass(s.id);
  const structural = structuralFields(s);
  const derived = derivedFrom(s);
  const size = s.base ? undefined : model.structStaticSize(s.id);
  const fields: string[] = [];
  const encoders: string[] = [];
  for (const g of model.fieldsByName(s)) {
    // A name declared in exclusive branches: one entry, patched in place only when every
    // declaration encodes the same way.
    const decls = g.all.filter(f => (f.field ?? f.bit!).output);
    if (!decls.length) continue;
    const name = g.first.name;
    const inputs = decls.map(f => (f.field ?? f.bit!).input);
    const input = inputs.includes("required")
      ? "required"
      : inputs.includes("optional")
        ? "optional"
        : "absent";
    const same = decls.every(f => sameEncoding(f, decls[0]!));
    const attr = names.attr(s, name);
    const enc =
      inputs.includes("absent") || derived.has(name) || !same
        ? undefined
        : writer.encoderFor(code, s, name, decls[0]);
    fields.push(
      `${pyStr(attr)}: _rt.FieldInfo(${pyStr(name)}, ${pyStr(input)}, ${pyBool(structural.has(name))})`
    );
    if (enc) encoders.push(`${pyStr(attr)}: ${enc}`);
  }
  code.line(`_view_${cls} = _rt.StructInfo(`);
  code.indent(() => {
    code.line(`name=${pyStr(s.name)},`);
    code.line(`key=${pyStr(model.typeKey({ kind: "struct", struct: s.id, args: [] }))},`);
    code.line(`scan=_scan_${cls},`);
    code.line(`static_size=${size ?? "None"},`);
    code.line(`base=${pyBool(s.base)},`);
    code.line(`child_safe=${pyBool(childSafe(s))},`);
    if (s.base && !s.async) code.line(`measure=_read_${cls},`);
    code.line(`fields={${fields.join(", ")}},`);
    code.line(`encode={${encoders.join(", ")}},`);
  });
  code.line(")");
}

/** Two declarations of a name that encode their values the same way (type and checks). */
function sameEncoding(a: FieldRef, b: FieldRef): boolean {
  if (a === b) return true;
  // a bitfield patch re-encodes its whole bits member
  if (a.bit || b.bit) return false;
  const enc = (f: FieldRef): string =>
    JSON.stringify([f.field!.type, f.field!.placement, f.field!.checks]);
  return enc(a) === enc(b);
}
