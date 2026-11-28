/**
 * Static analyses over IR structs shared by the emitters: which expressions read which fields'
 * extents, which structs read `$index`, value types of reads, which fields views can patch, …
 * They mirror the TS backend's helpers so both targets agree.
 */
import type {
  IrArrayType,
  IrBitField,
  IrBits,
  IrExpr,
  IrField,
  IrLayer,
  IrLayoutItem,
  IrLength,
  IrMember,
  IrStruct,
  IrType,
  IrValueType
} from "../../ir/index.ts";
import { Model, allMembers, literalInt, someExpr, unlayer, walkExpr } from "./model.ts";

const EXTENT_FNS = new Set(["sizeof", "offsetof", "encodedSize", "bytesof", "encode"]);

/** The builtin an expression calls, if any. */
function builtinCall(x: IrExpr): string | undefined {
  return x.kind === "call" && x.callee.kind === "builtin" ? x.callee.name : undefined;
}

/** The field (or "this") whose extent a field-targeted `sizeof`/`offsetof`/… call reads. */
function extentTarget(x: IrExpr): string | undefined {
  const fn = builtinCall(x);
  if (!fn || !EXTENT_FNS.has(fn) || x.kind !== "call" || x.argType) return undefined;
  const a = x.args[0];
  return a?.kind === "field" ? a.name : a?.kind === "this" ? "this" : undefined;
}

/** Fields whose position or size read-side expressions use. */
export function readSideExtents(s: IrStruct): Set<string> {
  const out = new Set<string>();
  const scan = (e: IrExpr): void =>
    walkExpr(e, x => {
      const f = extentTarget(x);
      if (f) out.add(f);
    });
  forEachReadExpr(s, scan);
  for (const m of allMembers(s.members)) {
    if (m.kind === "field" && m.zeroSelf !== undefined) {
      out.add(m.name);
      out.add("this");
    }
  }
  return out;
}

/**
 * Fields whose extents the writer records (any expression of the struct uses them) and those
 * whose stage sizes it records too (`encodedSize`).
 */
export function writeSideExtents(s: IrStruct): { extents: Set<string>; stages: Set<string> } {
  const extents = new Set<string>();
  const stages = new Set<string>();
  const scan = (e: IrExpr): void =>
    walkExpr(e, x => {
      const f = extentTarget(x);
      if (!f) return;
      extents.add(f);
      if (f !== "this" && builtinCall(x) === "encodedSize") stages.add(f);
    });
  forEachReadExpr(s, scan);
  forEachDerive(s, scan);
  // layout item arguments are evaluated by the writer too
  layoutExprs(s.layout ?? []).forEach(scan);
  return { extents, stages };
}

/** Calls `f` for every derive expression of a struct (fields and bitfields). */
export function forEachDerive(s: IrStruct, f: (e: IrExpr) => void): void {
  for (const m of allMembers(s.members)) {
    if (m.kind === "field" && m.derive) f(m.derive);
    else if (m.kind === "bits") for (const b of m.fields) if (b.derive) f(b.derive);
  }
}

/** Calls `f` for every read-side expression of a struct (everything but derives). */
export function forEachReadExpr(s: IrStruct, f: (e: IrExpr) => void): void {
  const visit = (e: IrExpr): void => {
    f(e);
    walkExpr(e, x => {
      if (x.kind === "call" && x.argType) forEachTypeExpr(x.argType, visit);
      else if (x.kind === "peek") forEachTypeExpr(x.targetType, visit);
    });
  };
  for (const m of allMembers(s.members)) {
    if (m.kind === "field") {
      forEachTypeExpr(m.type, visit);
      if (m.placement) {
        visit(m.placement.offset);
        if (m.placement.nullWhen) visit(m.placement.nullWhen);
        if (m.placement.trailer) visit(m.placement.trailer);
        if (m.placement.min) visit(m.placement.min);
      }
      if (m.virtual) visit(m.virtual.read);
      for (const c of m.checks) visit(c.expr);
    } else if (m.kind === "bits") {
      for (const b of m.fields) {
        for (const c of b.checks) visit(c.expr);
        forEachTypeExpr(b.type, visit);
      }
    } else if (m.kind === "block") {
      if (m.condition) visit(m.condition);
      forEachLayerExpr(m.layers, visit);
    } else visit(m.discriminant);
  }
  forEachLayerExpr(s.layers, visit);
}

function forEachLengthExpr(l: IrLength, f: (e: IrExpr) => void): void {
  if (l.kind === "count") f(l.expr);
  else if (l.kind === "until") f(l.terminator);
  else if (l.kind === "untilPredicate") f(l.predicate);
  else if (l.kind === "while") f(l.condition);
}

/** Calls `f` for every expression inside a type (lengths, arguments, transforms, layers). */
export function forEachTypeExpr(t: IrType, f: (e: IrExpr) => void): void {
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
      forEachTypeExpr(t.element, f);
      break;
    case "struct":
    case "extern":
      t.args.forEach(f);
      break;
    case "union":
      for (const v of t.variants) forEachTypeExpr(v.type, f);
      break;
    case "transform":
      f(t.read);
      forEachTypeExpr(t.inner, f);
      break;
    case "layered":
      forEachLayerExpr(t.layers, f);
      forEachTypeExpr(t.inner, f);
      break;
  }
}

function forEachLayerExpr(layers: readonly IrLayer[], f: (e: IrExpr) => void): void {
  for (const l of layers) {
    if (l.kind === "size") f(l.size);
    else if (l.kind === "via") l.args.forEach(f);
    else if (l.kind === "align" || l.kind === "alignEnd") f(l.to);
    else if (l.kind === "padBefore" || l.kind === "padAfter") f(l.count);
    else if (l.kind === "endian") f(l.value);
    if ("fill" in l && l.fill?.kind === "fn") f(l.fill.expr);
  }
}

const isIndex = (x: IrExpr): boolean => x.kind === "builtinValue" && x.name === "index";
const isCount = (x: IrExpr): boolean => x.kind === "builtinValue" && x.name === "count";

/** True if the array references itself (`arr[0..$index]`, `arr[$index - 1]`) inside its length or elements. */
export function arraySelfRefs(t: IrArrayType, fieldName: string | undefined): boolean {
  if (!fieldName) return false;
  let found = false;
  const check = (e: IrExpr): void => {
    if (!found && someExpr(e, x => x.kind === "field" && x.name === fieldName)) found = true;
  };
  forEachLengthExpr(t.length, check);
  if (t.elementPlacement) {
    check(t.elementPlacement.offset);
    if (t.elementPlacement.nullWhen) check(t.elementPlacement.nullWhen);
  }
  forEachTypeExpr(t.element, check);
  return found;
}

/**
 * True if the struct reads `$index` (its own index in an array) outside element placements. With
 * `write`, layout item arguments count too (the writer evaluates them).
 */
export function usesIndex(s: IrStruct, write = false): boolean {
  let found = false;
  const scan = (e: IrExpr): void => {
    if (!found && someExpr(e, isIndex)) found = true;
  };
  if (write) layoutExprs(s.layout ?? []).forEach(scan);
  const arrayCounts = (t: IrType): void => {
    if (t.kind === "array") {
      if (t.length.kind === "count") scan(t.length.expr);
      arrayCounts(t.element);
    } else if (t.kind === "layered" || t.kind === "transform") arrayCounts(t.inner);
  };
  for (const m of allMembers(s.members)) {
    if (m.kind === "field") {
      if (m.placement) {
        scan(m.placement.offset);
        if (m.placement.nullWhen) scan(m.placement.nullWhen);
      }
      if (m.virtual) scan(m.virtual.read);
      m.checks.forEach(c => scan(c.expr));
      if (m.derive) scan(m.derive);
      if (m.type.kind === "array") arrayCounts(m.type);
      else forEachTypeExpr(m.type, scan);
    } else if (m.kind === "block") {
      if (m.condition) scan(m.condition);
    } else if (m.kind === "switch") scan(m.discriminant);
  }
  return found;
}

/** Every layer argument of a struct's layout items. */
export function layoutExprs(items: readonly IrLayoutItem[]): IrExpr[] {
  const out: IrExpr[] = [];
  for (const it of items) {
    for (const l of it.layers) {
      if (l.kind === "align" || l.kind === "alignEnd") out.push(l.to);
      else if (l.kind === "padBefore" || l.kind === "padAfter") out.push(l.count);
    }
  }
  return out;
}

/** True if reading (with `write`, writing) a value of this type reads `$index` (struct elements). */
export function elementUsesIndex(model: Model, t: IrType, write = false): boolean {
  switch (t.kind) {
    case "struct":
      return usesIndex(model.struct(t.struct), write);
    case "dynInt":
      return someExpr(t.width, isIndex);
    case "layered":
    case "transform":
      return elementUsesIndex(model, t.inner, write);
    case "union":
      return t.variants.some(v => elementUsesIndex(model, v.type, write));
    default:
      return false;
  }
}

/** True if the struct reads `$count` directly (bound by an enclosing counted array). */
export function usesCount(s: IrStruct): boolean {
  let found = false;
  const scan = (e: IrExpr): void => {
    if (!found && someExpr(e, isCount)) found = true;
  };
  forEachReadExpr(s, scan);
  forEachDerive(s, scan);
  return found;
}

/** True if an element of type `t` reads `$count` (its enclosing counted array's length). */
export function elementUsesCount(model: Model, t: IrType): boolean {
  switch (t.kind) {
    case "struct":
      return usesCount(model.struct(t.struct));
    case "dynInt":
      return someExpr(t.width, isCount);
    case "layered":
    case "transform":
      return elementUsesCount(model, t.inner);
    case "union":
      return t.variants.some(v => elementUsesCount(model, v.type));
    default:
      return false;
  }
}

/** True if reading `t` can reach an async codec. */
export function reachesAsync(model: Model, t: IrType): boolean {
  switch (t.kind) {
    case "struct":
      return model.struct(t.struct).async;
    case "array":
      return reachesAsync(model, t.element);
    case "union":
      return t.variants.some(v => reachesAsync(model, v.type));
    case "transform":
      return reachesAsync(model, t.inner);
    case "layered":
      return (
        t.layers.some(l => l.kind === "via" && model.codec(l.codec).async) ||
        reachesAsync(model, t.inner)
      );
    default:
      return false;
  }
}

/** The value type a field produces (nullable when `placement.nullWhen` is set). */
export function fieldValueTypeOf(model: Model, f: IrField): IrValueType {
  const inner = valueTypeOf(model, f.type);
  return f.placement?.nullWhen && !f.placement.emptyIsNull ? { kind: "nullable", inner } : inner;
}

/** The value type a read of `t` produces (for `it` and comparisons). */
export function valueTypeOf(model: Model, t: IrType): IrValueType {
  switch (t.kind) {
    case "prim":
      if (t.prim[0] === "f")
        return { kind: "float", bits: Number(t.prim.slice(1)) as 16 | 32 | 64 };
      return {
        kind: "int",
        bits: Number(t.prim.slice(1)) as 8 | 16 | 24 | 32 | 40 | 48 | 56 | 64,
        signed: t.prim[0] === "i"
      };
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

/** A field type that is a transform without an inverse (possibly under layers). */
export function isOneWay(t: IrType): boolean {
  const u = unlayer(t);
  return u.kind === "transform" && !u.write;
}

/** A struct (possibly under layers): read with a pre-registered object. */
export function structUnderLayers(t: IrType): string | undefined {
  const u = unlayer(t);
  return u.kind === "struct" ? u.struct : undefined;
}

/** The empty value of an array, bytes or string type (for `@nullable(empty)`). */
export function emptyValue(t: IrType): string {
  const u = unlayer(t);
  return u.kind === "bytes" ? 'b""' : u.kind === "string" ? '""' : "[]";
}

/** The size field a piece's bytes length comes from (`u8 data[] @size(exp)` → "exp"). */
export function innerSizeField(t: IrType): string | undefined {
  const fieldName = (e: IrExpr): string | undefined => {
    while (e.kind === "convert") e = e.operand;
    return e.kind === "field" ? e.name : undefined;
  };
  if (t.kind === "bytes" && t.length.kind === "count") return fieldName(t.length.expr);
  if (t.kind !== "layered") return undefined;
  for (const l of t.layers) {
    if (l.kind === "via") return undefined;
    if (l.kind === "size") return fieldName(l.size);
  }
  return undefined;
}

/** The `@alignEnd` layers of a list. */
export function alignEnds(layers: readonly IrLayer[]): Extract<IrLayer, { kind: "alignEnd" }>[] {
  return layers.filter(l => l.kind === "alignEnd");
}

/**
 * The layers applied around a struct where it is used: a base's `@alignEnd` pads its whole
 * region, so its reader and writer apply it instead.
 */
export function inlineLayers(s: IrStruct): readonly IrLayer[] {
  return s.base ? s.layers.filter(l => l.kind !== "alignEnd") : s.layers;
}

/** The `@size` layer just inside codec layer `idx` (the decoded size the codec is told). */
export function decodedSize(layers: readonly IrLayer[], idx: number): IrExpr | undefined {
  for (let k = idx - 1; k >= 0; k--) {
    const l = layers[k]!;
    if (l.kind === "via") return undefined;
    if (l.kind === "size") return l.size;
  }
  return undefined;
}

/** Types whose encoding has a size independent of position and context (patchable in views). */
export function patchableType(t: IrType): boolean {
  switch (t.kind) {
    case "prim":
    case "bool":
    case "enum":
      return true;
    case "string":
    case "bytes":
      return t.length.kind === "count";
    case "transform":
      return t.write !== undefined && patchableType(t.inner);
    case "layered":
      return (
        t.layers.every(
          l =>
            l.kind === "endian" ||
            l.kind === "strict" ||
            (l.kind === "size" && literalInt(l.size) !== undefined)
        ) && patchableType(t.inner)
      );
    default:
      return false;
  }
}

/** The bits member declaring the bitfield `bit`. */
export function findBits(ms: readonly IrMember[], bit: IrBitField): IrBits | undefined {
  for (const m of allMembers(ms)) {
    if (m.kind === "bits" && m.fields.includes(bit)) return m;
  }
  return undefined;
}

/** True if an expression mentions `it` (a formula applied to the field's own input). */
export function usesIt(e: IrExpr): boolean {
  return someExpr(e, x => x.kind === "it");
}

// ── views ───────────────────────────────────────────────────────────────────

/**
 * Fields whose values decide the structure in views: read-side expressions other than the
 * field's own checks reference them, or layout items read them (an in-place patch would leave
 * the targets where the old value put them). Editing one re-encodes on commit.
 */
export function structuralFields(s: IrStruct): Set<string> {
  const out = new Set<string>();
  const add = (e: IrExpr): void =>
    walkExpr(e, x => {
      if (x.kind === "field") out.add(x.name);
    });
  const own = new Map<string, Set<IrExpr>>();
  for (const m of allMembers(s.members)) {
    // a name declared in several exclusive branches: the checks of every declaration
    if (m.kind === "field")
      own.set(m.name, new Set([...(own.get(m.name) ?? []), ...m.checks.map(c => c.expr)]));
  }
  const allOwn = new Set<IrExpr>([...own.values()].flatMap(set => [...set]));
  forEachReadExpr(s, e => {
    if (!allOwn.has(e)) add(e);
  });
  // A field's checks that mention other fields make those structural.
  for (const [name, set] of own) {
    for (const e of set) {
      walkExpr(e, x => {
        if (x.kind === "field" && x.name !== name) out.add(x.name);
      });
    }
  }
  for (const e of layoutExprs(s.layout ?? [])) add(e);
  return out;
}

/** Fields that some derive expression references. */
export function derivedFrom(s: IrStruct): Set<string> {
  const out = new Set<string>();
  forEachDerive(s, e =>
    walkExpr(e, x => {
      if (x.kind === "field") out.add(x.name);
    })
  );
  return out;
}

const CONTENT_FNS = new Set(["bytesof", "encode", "crc32", "adler32"]);

/** No derive depends on the content of inline children (checksums, member access, externs). */
export function childSafe(s: IrStruct): boolean {
  let safe = true;
  forEachDerive(s, e => {
    if (
      someExpr(
        e,
        x =>
          x.kind === "member" ||
          x.kind === "index" ||
          x.kind === "map" ||
          x.kind === "slice" ||
          (x.kind === "call" && (x.callee.kind === "extern" || CONTENT_FNS.has(x.callee.name)))
      )
    )
      safe = false;
  });
  return safe;
}
