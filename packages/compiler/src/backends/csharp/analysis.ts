/** IR helpers and analyses shared by the C# emitters. */
import type {
  IrExpr,
  IrField,
  IrLayer,
  IrLength,
  IrMember,
  IrStruct,
  IrType,
  IrValueType
} from "../../ir/index.ts";
import { flatFields, visitExpr } from "../../ir/walk.ts";
import type { Model } from "./model.ts";

/** Calls `f` for every sub-expression of `e`. */
export function walkExpr(e: IrExpr, f: (e: IrExpr) => void): void {
  visitExpr(e, { expr: f });
}

/** True if some sub-expression of `e` satisfies `pred`. */
export function exprUses(e: IrExpr, pred: (e: IrExpr) => boolean): boolean {
  let found = false;
  walkExpr(e, x => {
    if (!found && pred(x)) found = true;
  });
  return found;
}

/** True if an expression mentions `it`. */
export function usesIt(e: IrExpr): boolean {
  return exprUses(e, x => x.kind === "it");
}

/** The type under any layers. */
export function stripLayers(t: IrType): IrType {
  while (t.kind === "layered") t = t.inner;
  return t;
}

/** The storage type under any layers and transforms. */
export function stripType(t: IrType): IrType {
  while (t.kind === "layered" || t.kind === "transform") t = t.inner;
  return t;
}

/** A struct (possibly under layers): read with a pre-registered object. */
export function isStructType(t: IrType): boolean {
  return stripLayers(t).kind === "struct";
}

/** The value of an integer literal (through conversions) when it is a safe JS integer. */
export function literalInt(e: IrExpr): number | undefined {
  if (e.kind === "literal" && e.value.kind === "int") {
    const n = Number(e.value.value);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  if (e.kind === "convert") return literalInt(e.operand);
  return undefined;
}

export function primSize(p: string): number {
  return Number(p.slice(1)) / 8;
}

/** The IR value type of a primitive's raw value. */
export function primValueType(p: string): IrValueType {
  if (p[0] === "f") return { kind: "float", bits: Number(p.slice(1)) as 16 | 32 | 64 };
  return { kind: "int", bits: Number(p.slice(1)) as 8, signed: p[0] === "i" };
}

const EXTENT_FNS = new Set(["sizeof", "offsetof", "encodedSize", "bytesof", "encode"]);

/**
 * Fields (or "this") whose extent `sizeof`, `offsetof`, `encodedSize`, `bytesof` or `encode` ask
 * for in read-side expressions (checks, placement offsets, conditions, transforms); with `derives`,
 * in derive expressions and field `zeroSelf` requirements too.
 */
export function extentFields(s: IrStruct, derives = false): Set<string> {
  const out = new Set<string>();
  const scan = (e: IrExpr): void =>
    walkExpr(e, x => {
      if (
        x.kind !== "call" ||
        x.callee.kind !== "builtin" ||
        !EXTENT_FNS.has(x.callee.name) ||
        x.argType !== undefined
      )
        return;
      const a = x.args[0];
      if (a?.kind === "field") out.add(a.name);
      else if (a?.kind === "this") out.add("this");
    });
  forEachReadExpr(s, scan);
  for (const f of flatFields(s.members)) {
    if ("zeroSelf" in f && f.zeroSelf !== undefined && f.name !== null) {
      out.add(f.name);
      out.add("this");
    }
    if (derives && f.derive) scan(f.derive);
  }
  return out;
}

function forEachLengthExpr(l: IrLength, f: (e: IrExpr) => void): void {
  if (l.kind === "count") f(l.expr);
  else if (l.kind === "until") f(l.terminator);
  else if (l.kind === "untilPredicate") f(l.predicate);
  else if (l.kind === "while") f(l.condition);
}

function forEachLayerExpr(ls: readonly IrLayer[], f: (e: IrExpr) => void): void {
  for (const l of ls) {
    if (l.kind === "size") f(l.size);
    else if (l.kind === "via") l.args.forEach(f);
    else if (l.kind === "align" || l.kind === "alignEnd") f(l.to);
    else if (l.kind === "padBefore" || l.kind === "padAfter") f(l.count);
    else if (l.kind === "endian") f(l.value);
    if ("fill" in l && l.fill.kind === "fn") f(l.fill.expr);
  }
}

/** Calls `f` for every read-side expression of a type (lengths, arguments, layers, transforms). */
function forEachTypeReadExpr(t: IrType, f: (e: IrExpr) => void): void {
  switch (t.kind) {
    case "dynInt":
      f(t.width);
      break;
    case "string":
    case "bytes":
      forEachLengthExpr(t.length, f);
      break;
    case "array":
      forEachLengthExpr(t.length, f);
      if (t.elementPlacement) {
        f(t.elementPlacement.offset);
        if (t.elementPlacement.nullWhen) f(t.elementPlacement.nullWhen);
      }
      forEachTypeReadExpr(t.element, f);
      break;
    case "struct":
    case "extern":
      t.args.forEach(f);
      break;
    case "union":
      t.variants.forEach(v => forEachTypeReadExpr(v.type, f));
      break;
    case "transform":
      f(t.read);
      forEachTypeReadExpr(t.inner, f);
      break;
    case "layered":
      forEachLayerExpr(t.layers, f);
      forEachTypeReadExpr(t.inner, f);
      break;
  }
}

/** Calls `f` for every read-side expression of a struct (everything but derives). */
export function forEachReadExpr(s: IrStruct, f: (e: IrExpr) => void): void {
  const visit = (e: IrExpr): void => {
    f(e);
    walkExpr(e, x => {
      if (x.kind === "call" && x.argType) forEachTypeReadExpr(x.argType, visit);
      else if (x.kind === "peek") forEachTypeReadExpr(x.targetType, visit);
    });
  };
  const members = (ms: readonly IrMember[]): void => {
    for (const m of ms) {
      if (m.kind === "field") {
        forEachTypeReadExpr(m.type, visit);
        if (m.placement) {
          visit(m.placement.offset);
          if (m.placement.nullWhen) visit(m.placement.nullWhen);
          if (m.placement.min) visit(m.placement.min);
          if (m.placement.trailer) visit(m.placement.trailer);
        }
        if (m.virtual) visit(m.virtual.read);
        m.checks.forEach(c => visit(c.expr));
      } else if (m.kind === "bits") {
        for (const b of m.fields) {
          b.checks.forEach(c => visit(c.expr));
          forEachTypeReadExpr(b.type, visit);
        }
      } else if (m.kind === "block") {
        if (m.condition) visit(m.condition);
        forEachLayerExpr(m.layers, visit);
        members(m.members);
        if (m.else) members(m.else);
      } else {
        visit(m.discriminant);
        m.cases.forEach(c => members(c.members));
        if (m.default) members(m.default);
      }
    }
  };
  members(s.members);
  forEachLayerExpr(s.layers, visit);
}

/** Every layout item layer argument of a struct (they may read the struct's fields). */
export function forEachLayoutExpr(s: IrStruct, f: (e: IrExpr) => void): void {
  if (!s.layout) return;
  for (const it of s.layout) {
    for (const l of it.layers) {
      if (l.kind === "align" || l.kind === "alignEnd") f(l.to);
      else if (l.kind === "padBefore" || l.kind === "padAfter") f(l.count);
    }
  }
}

/** Calls `f` for every member, looking into blocks and switches. */
function forEachMember(ms: readonly IrMember[], f: (m: IrMember) => void): void {
  for (const m of ms) {
    f(m);
    if (m.kind === "block") {
      forEachMember(m.members, f);
      if (m.else) forEachMember(m.else, f);
    } else if (m.kind === "switch") {
      m.cases.forEach(c => forEachMember(c.members, f));
      if (m.default) forEachMember(m.default, f);
    }
  }
}

/** True if the struct reads `$index` (or `$count`) outside element placements, which bind their own. */
function usesArrayBuiltin(s: IrStruct, builtin: "index" | "count", write = false): boolean {
  let found = false;
  const scan = (e: IrExpr): void => {
    if (!found) found = exprUses(e, x => x.kind === "builtinValue" && x.name === builtin);
  };
  const type = (t: IrType): void => {
    if (t.kind === "array") {
      forEachLengthExpr(t.length, scan);
      type(t.element);
    } else if (t.kind === "layered" || t.kind === "transform") type(t.inner);
  };
  forEachMember(s.members, m => {
    if (m.kind === "field") {
      if (m.placement) {
        scan(m.placement.offset);
        if (m.placement.nullWhen) scan(m.placement.nullWhen);
        if (m.placement.min) scan(m.placement.min);
        if (m.placement.trailer) scan(m.placement.trailer);
      }
      if (m.virtual) scan(m.virtual.read);
      m.checks.forEach(c => scan(c.expr));
      if (m.derive) scan(m.derive);
      if (m.type.kind === "array") type(m.type);
      else forEachTypeReadExpr(m.type, scan);
    } else if (m.kind === "block") {
      if (m.condition) scan(m.condition);
    } else if (m.kind === "switch") scan(m.discriminant);
  });
  if (write) forEachLayoutExpr(s, scan);
  return found;
}

/**
 * True if the struct reads `$index` (its own index in an array) outside element placements, which
 * bind their own. `write`: also in layout item arguments, which only writers evaluate.
 */
export function usesIndex(s: IrStruct, write = false): boolean {
  return usesArrayBuiltin(s, "index", write);
}

/** True if the struct reads `$count` (its enclosing counted array's length). */
export function usesCount(s: IrStruct, write = false): boolean {
  return usesArrayBuiltin(s, "count", write);
}

function elementUsesBuiltin(
  model: Model,
  t: IrType,
  builtin: "index" | "count",
  write = false
): boolean {
  switch (t.kind) {
    case "struct":
      return usesArrayBuiltin(model.struct(t.struct), builtin, write);
    case "dynInt":
      return exprUses(t.width, x => x.kind === "builtinValue" && x.name === builtin);
    case "layered":
    case "transform":
      return elementUsesBuiltin(model, t.inner, builtin, write);
    case "union":
      return t.variants.some(v => elementUsesBuiltin(model, v.type, builtin, write));
    default:
      return false;
  }
}

/** True if any element (through layers, transforms, unions) is a struct using `$index`. */
export function elementUsesIndex(model: Model, t: IrType, write = false): boolean {
  return elementUsesBuiltin(model, t, "index", write);
}

/** True if any element (through layers, transforms, unions) is a struct using `$count`. */
export function elementUsesCount(model: Model, t: IrType, write = false): boolean {
  return elementUsesBuiltin(model, t, "count", write);
}

/** The value type a read of `t` produces (for `it` and comparisons). */
export function valueTypeOf(model: Model, t: IrType): IrValueType {
  switch (t.kind) {
    case "prim":
      return primValueType(t.prim);
    case "dynInt":
      return { kind: "int", bits: 64, signed: t.signed };
    case "bool":
      return { kind: "bool" };
    case "string":
      return { kind: "string" };
    case "bytes":
      return { kind: "bytes" };
    case "array": {
      const inner = valueTypeOf(model, t.element);
      const element =
        t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull
          ? ({ kind: "nullable", inner } as const)
          : inner;
      return { kind: "array", element };
    }
    case "struct":
      return { kind: "struct", struct: t.struct };
    case "enum":
      return { kind: "enum", enum: t.enum };
    case "extern": {
      const x = model.extern(t.extern);
      return x.kind === "type" ? x.valueType : { kind: "bytes" };
    }
    case "union":
      return {
        kind: "union",
        variants: t.variants.map(v => ({ name: v.name, type: valueTypeOf(model, v.type) }))
      };
    case "transform":
      return t.valueType;
    case "layered":
      return valueTypeOf(model, t.inner);
  }
}

/** Value type of a field including `placement?.nullWhen` (when not `@nullable(empty)`). */
export function fieldValueTypeOf(model: Model, f: IrField): IrValueType {
  const inner = valueTypeOf(model, f.type);
  return f.placement?.nullWhen && !f.placement.emptyIsNull ? { kind: "nullable", inner } : inner;
}
