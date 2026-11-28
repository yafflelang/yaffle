/** IR queries the C++ emitters share: walks over members, expressions and types, and field sets. */
import type {
  IrArrayType,
  IrBitField,
  IrBits,
  IrExpr,
  IrField,
  IrLayer,
  IrLayoutItem,
  IrMember,
  IrStruct,
  IrType,
  IrValueType
} from "../../ir/index.ts";
import type { Model } from "./model.ts";

// ── walks ───────────────────────────────────────────────────────────────────

/** Calls `f` for every member in pre-order, descending into blocks and switch cases. */
export function forEachMember(ms: readonly IrMember[], f: (m: IrMember) => void): void {
  someMember(ms, m => {
    f(m);
    return false;
  });
}

/** True if `pred` holds for a member (pre-order, stopping at the first match). */
export function someMember(ms: readonly IrMember[], pred: (m: IrMember) => boolean): boolean {
  for (const m of ms) {
    if (pred(m)) return true;
    if (m.kind === "block") {
      if (someMember(m.members, pred) || (m.else !== undefined && someMember(m.else, pred)))
        return true;
    } else if (m.kind === "switch") {
      if (m.cases.some(c => someMember(c.members, pred))) return true;
      if (m.default && someMember(m.default, pred)) return true;
    }
  }
  return false;
}

/** Calls `f` for every derive expression of the members. */
function forEachDerive(ms: readonly IrMember[], f: (e: IrExpr) => void): void {
  forEachMember(ms, m => {
    if (m.kind === "field" && m.derive) f(m.derive);
    else if (m.kind === "bits") for (const b of m.fields) if (b.derive) f(b.derive);
  });
}

/** Calls `f` for every sub-expression. */
export function walkExpr(e: IrExpr, f: (e: IrExpr) => void): void {
  f(e);
  switch (e.kind) {
    case "member":
      walkExpr(e.object, f);
      break;
    case "index":
      walkExpr(e.object, f);
      walkExpr(e.index, f);
      break;
    case "slice":
      walkExpr(e.object, f);
      if (e.start) walkExpr(e.start, f);
      if (e.end) walkExpr(e.end, f);
      break;
    case "map":
      walkExpr(e.array, f);
      break;
    case "unary":
      walkExpr(e.operand, f);
      break;
    case "binary":
      walkExpr(e.left, f);
      walkExpr(e.right, f);
      break;
    case "cond":
      walkExpr(e.test, f);
      walkExpr(e.then, f);
      walkExpr(e.else, f);
      break;
    case "call":
      for (const a of e.args) walkExpr(a, f);
      break;
    case "in":
      walkExpr(e.value, f);
      for (const it of e.items) {
        if (it.kind === "value") walkExpr(it.value, f);
        else {
          walkExpr(it.low, f);
          walkExpr(it.high, f);
        }
      }
      break;
    case "regex":
      walkExpr(e.value, f);
      break;
    case "convert":
      walkExpr(e.operand, f);
      break;
    case "lambda":
      walkExpr(e.body, f);
      break;
    case "peek":
      walkExpr(e.offset, f);
      break;
    case "isVariant":
      walkExpr(e.value, f);
      break;
  }
}

/** True if some sub-expression satisfies `pred`. */
export function exprUses(e: IrExpr, pred: (e: IrExpr) => boolean): boolean {
  let found = false;
  walkExpr(e, x => {
    if (!found && pred(x)) found = true;
  });
  return found;
}

/** Field names an expression references. */
function addFieldRefs(e: IrExpr, out: Set<string>): void {
  walkExpr(e, x => {
    if (x.kind === "field") out.add(x.name);
  });
}

export function usesIt(e: IrExpr): boolean {
  return exprUses(e, x => x.kind === "it");
}

/** `$offset` or `$end` (positions; `$index` and `$count` are not). */
export function usesPosition(e: IrExpr): boolean {
  return exprUses(e, x => x.kind === "builtinValue" && (x.name === "offset" || x.name === "end"));
}

function forEachLengthExpr(l: IrArrayType["length"], f: (e: IrExpr) => void): void {
  if (l.kind === "count") f(l.expr);
  else if (l.kind === "until") f(l.terminator);
  else if (l.kind === "untilPredicate") f(l.predicate);
  else if (l.kind === "while") f(l.condition);
}

/** Calls `f` for every read-side expression of a type (lengths, arguments, transforms, layers). */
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
      t.args.forEach(a => f(a));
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

function forEachLayerExpr(ls: readonly IrLayer[], f: (e: IrExpr) => void): void {
  for (const l of ls) {
    if (l.kind === "size") f(l.size);
    else if (l.kind === "via") l.args.forEach(a => f(a));
    else if (l.kind === "align" || l.kind === "alignEnd") f(l.to);
    else if (l.kind === "padBefore" || l.kind === "padAfter") f(l.count);
    else if (l.kind === "endian") f(l.value);
    if ("fill" in l && l.fill?.kind === "fn") f(l.fill.expr);
  }
}

/** Calls `f` for every read-side expression of a struct (everything but derives). */
function forEachReadExpr(s: IrStruct, f: (e: IrExpr) => void): void {
  const visit = (e: IrExpr): void => {
    f(e);
    walkExpr(e, x => {
      if (x.kind === "call" && x.argType) forEachTypeReadExpr(x.argType, visit);
      else if (x.kind === "peek") forEachTypeReadExpr(x.targetType, visit);
    });
  };
  forEachMember(s.members, m => {
    if (m.kind === "field") {
      if (m.virtual) visit(m.virtual.read);
      else forEachTypeReadExpr(m.type, visit);
      if (m.placement) {
        visit(m.placement.offset);
        if (m.placement.nullWhen) visit(m.placement.nullWhen);
        if (m.placement.trailer) visit(m.placement.trailer);
        if (m.placement.min) visit(m.placement.min);
      }
      m.checks.forEach(c => visit(c.expr));
    } else if (m.kind === "bits") {
      for (const b of m.fields) {
        b.checks.forEach(c => visit(c.expr));
        forEachTypeReadExpr(b.type, visit);
      }
    } else if (m.kind === "block") {
      if (m.condition) visit(m.condition);
      forEachLayerExpr(m.layers, visit);
    } else visit(m.discriminant);
  });
  forEachLayerExpr(s.layers, visit);
}

// ── types ───────────────────────────────────────────────────────────────────

/** The type under layers and transforms. */
export function strip(t: IrType): IrType {
  while (t.kind === "layered" || t.kind === "transform") t = t.inner;
  return t;
}

/** The type under layers. */
export function stripLayers(t: IrType): IrType {
  while (t.kind === "layered") t = t.inner;
  return t;
}

export function primSize(p: string): number {
  return Number(p.slice(1)) / 8;
}

export function literalInt(e: IrExpr): number | undefined {
  if (e.kind === "literal" && e.value.kind === "int") {
    const n = Number(e.value.value);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  if (e.kind === "convert") return literalInt(e.operand);
  return undefined;
}

/** A field type that is a transform without an inverse (possibly under layers). */
export function isOneWay(t: IrType): boolean {
  const x = stripLayers(t);
  return x.kind === "transform" && !x.write;
}

/** True if a codec (`@via`) layer wraps the value (views stop there). */
export function hasVia(t: IrType): boolean {
  for (; t.kind === "layered" || t.kind === "transform"; t = t.inner)
    if (t.kind === "layered" && t.layers.some(l => l.kind === "via")) return true;
  return false;
}

/** Types a view scan skips and reads on access (targets, codecs, struct contents, byte arrays). */
export function lazyType(t: IrType): boolean {
  switch (t.kind) {
    case "layered":
      return t.layers.some(l => l.kind === "via") || lazyType(t.inner);
    case "struct":
      return true;
    case "bytes":
      return t.length.kind === "count" || t.length.kind === "rest";
    case "array":
      return lazyType(t.element);
    default:
      return false;
  }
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

/** The size field of a stream piece: the count of `u8 x[n]`, or the innermost `@size(n)`. */
export function innerSizeField(t: IrType): string | undefined {
  const fieldOf = (e: IrExpr): string | undefined => {
    while (e.kind === "convert") e = e.operand;
    return e.kind === "field" ? e.name : undefined;
  };
  if (t.kind === "bytes" && t.length.kind === "count") return fieldOf(t.length.expr);
  if (t.kind !== "layered") return undefined;
  for (const l of t.layers) {
    if (l.kind === "via") return undefined;
    if (l.kind === "size") return fieldOf(l.size);
  }
  return undefined;
}

/**
 * A struct field read through exactly one codec, with only `@size` layers around it: views give it
 * a child view in the decoded space. Returns the codec layer's index.
 */
export function viaKidLayer(model: Model, t: IrType): number | undefined {
  if (t.kind !== "layered" || t.inner.kind !== "struct") return undefined;
  if (model.struct(t.inner.struct).layers.length) return undefined;
  if (!t.layers.every(l => l.kind === "via" || l.kind === "size")) return undefined;
  const vias = t.layers.flatMap((l, i) => (l.kind === "via" ? [i] : []));
  if (vias.length !== 1 || vias[0]! > 1) return undefined;
  const via = t.layers[vias[0]!] as Extract<IrLayer, { kind: "via" }>;
  return model.codec(via.codec).streaming ? undefined : vias[0];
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

// ── field sets ──────────────────────────────────────────────────────────────

/** True if the array references itself (`arr[0..$index]`, `arr[$index - 1]`) inside its length or elements. */
export function arraySelfRefs(t: IrArrayType, fieldName: string | undefined): boolean {
  if (!fieldName) return false;
  let found = false;
  const check = (e: IrExpr): void => {
    if (!found && exprUses(e, x => x.kind === "field" && x.name === fieldName)) found = true;
  };
  forEachLengthExpr(t.length, check);
  if (t.elementPlacement) {
    check(t.elementPlacement.offset);
    if (t.elementPlacement.nullWhen) check(t.elementPlacement.nullWhen);
  }
  forEachTypeReadExpr(t.element, check);
  return found;
}

/** True if the struct reads `$index` outside element placements (its own index in an array). */
function usesIndex(s: IrStruct): boolean {
  let found = false;
  const scan = (e: IrExpr): void => {
    if (!found) found = exprUses(e, x => x.kind === "builtinValue" && x.name === "index");
  };
  const arrayType = (t: IrType): void => {
    if (t.kind === "array") {
      if (t.length.kind === "count") scan(t.length.expr);
      arrayType(t.element);
    } else if (t.kind === "layered" || t.kind === "transform") arrayType(t.inner);
  };
  forEachMember(s.members, m => {
    if (m.kind === "field") {
      if (m.placement) {
        scan(m.placement.offset);
        if (m.placement.nullWhen) scan(m.placement.nullWhen);
      }
      if (m.virtual) scan(m.virtual.read);
      m.checks.forEach(c => scan(c.expr));
      if (m.derive) scan(m.derive);
      if (m.type.kind === "array") arrayType(m.type);
      else forEachTypeReadExpr(m.type, scan);
    } else if (m.kind === "block") {
      if (m.condition) scan(m.condition);
    } else if (m.kind === "switch") scan(m.discriminant);
  });
  // Layout item arguments are evaluated in the struct's write context.
  if (s.layout) forEachLayoutArg(s.layout, scan);
  return found;
}

/** True if values of `t` contain a struct that reads its own `$index`. */
export function elementUsesIndex(model: Model, t: IrType): boolean {
  switch (t.kind) {
    case "struct":
      return usesIndex(model.struct(t.struct));
    case "layered":
    case "transform":
      return elementUsesIndex(model, t.inner);
    case "union":
      return t.variants.some(v => elementUsesIndex(model, v.type));
    default:
      return false;
  }
}

/** A field's name in error paths: pointer slots `_ptr_p` are reported as `p`. */
export function displayName(name: string): string {
  return name.startsWith("_ptr_") ? name.slice(5) : name;
}

/** True if the struct reads `$count` directly. */
export function usesCount(s: IrStruct): boolean {
  let found = false;
  const scan = (e: IrExpr): void => {
    if (!found) found = exprUses(e, x => x.kind === "builtinValue" && x.name === "count");
  };
  forEachReadExpr(s, scan);
  forEachDerive(s.members, scan);
  return found;
}

/** True if values of `t` contain a struct that reads `$count`. */
export function elementUsesCount(model: Model, t: IrType): boolean {
  switch (t.kind) {
    case "struct":
      return usesCount(model.struct(t.struct));
    case "layered":
    case "transform":
      return elementUsesCount(model, t.inner);
    case "union":
      return t.variants.some(v => elementUsesCount(model, v.type));
    default:
      return false;
  }
}

/**
 * Fields whose position or encoding `sizeof`/`offsetof`/`encodedSize`/`bytesof`/`encode` use, in
 * read-side expressions (plus derives with `withDerives`). `this` names the struct.
 */
export function extentFields(s: IrStruct, withDerives: boolean): Set<string> {
  const out = new Set<string>();
  const scan = (e: IrExpr): void =>
    walkExpr(e, x => {
      if (x.kind !== "call" || x.callee.kind !== "builtin" || x.argType) return;
      if (!["sizeof", "offsetof", "encodedSize", "bytesof", "encode"].includes(x.callee.name))
        return;
      const a = x.args[0];
      if (a?.kind === "field") out.add(a.name);
      else if (a?.kind === "this") out.add("this");
    });
  forEachReadExpr(s, scan);
  if (!withDerives) {
    forEachMember(s.members, m => {
      if (m.kind === "field" && m.zeroSelf !== undefined) {
        out.add(m.name);
        out.add("this");
      }
    });
  }
  if (withDerives) forEachDerive(s.members, scan);
  return out;
}

/**
 * Fields a view scan must read in full: those that read-side expressions of other fields use
 * (lengths, conditions, arguments, offsets, checks of other fields). Stream sources are not among
 * them: views read streams through byte spaces built from the sources' scans.
 */
export function neededFields(s: IrStruct): Set<string> {
  const out = new Set<string>();
  const own = new Map<string, IrExpr[]>();
  forEachMember(s.members, m => {
    if (m.kind === "field")
      own.set(
        m.name,
        m.checks.map(c => c.expr)
      );
    else if (m.kind === "bits")
      for (const b of m.fields)
        if (b.name)
          own.set(
            b.name,
            b.checks.map(c => c.expr)
          );
  });
  const ownChecks = new Set([...own.values()].flat());
  forEachReadExpr(s, e => {
    if (!ownChecks.has(e)) addFieldRefs(e, out);
  });
  for (const [name, checks] of own)
    for (const e of checks)
      walkExpr(e, x => {
        if (x.kind === "field" && x.name !== name) out.add(x.name);
      });
  return out;
}

/** Fields that some derive expression references (changing them changes derived values). */
export function derivedFrom(s: IrStruct): Set<string> {
  const out = new Set<string>();
  forEachDerive(s.members, e => addFieldRefs(e, out));
  return out;
}

/** Fields inside blocks with layers (their encoding context is not the struct's own). */
export function fieldsInLayeredBlocks(
  ms: readonly IrMember[],
  inside = false,
  out = new Set<string>()
): Set<string> {
  for (const m of ms) {
    if (m.kind === "field" && inside) out.add(m.name);
    else if (m.kind === "bits" && inside) m.fields.forEach(b => b.name && out.add(b.name));
    else if (m.kind === "block") {
      const layered = inside || m.layers.length > 0;
      fieldsInLayeredBlocks(m.members, layered, out);
      if (m.else) fieldsInLayeredBlocks(m.else, layered, out);
    } else if (m.kind === "switch") {
      m.cases.forEach(c => fieldsInLayeredBlocks(c.members, inside, out));
      if (m.default) fieldsInLayeredBlocks(m.default, inside, out);
    }
  }
  return out;
}

/** No derive depends on the content of inline children (checksums, member access, externs). */
export function isChildSafe(s: IrStruct): boolean {
  let safe = true;
  forEachDerive(s.members, e => {
    if (
      exprUses(
        e,
        x =>
          x.kind === "member" ||
          x.kind === "index" ||
          x.kind === "slice" ||
          x.kind === "map" ||
          (x.kind === "call" &&
            (x.callee.kind === "extern" ||
              ["bytesof", "encode", "crc32", "adler32"].includes(x.callee.name)))
      )
    )
      safe = false;
  });
  return safe;
}

/** The bitfield group declaring a bitfield (by name: the first declaration). */
export function findBits(ms: readonly IrMember[], field: string | IrBitField): IrBits | undefined {
  let found: IrBits | undefined;
  someMember(ms, m => {
    if (m.kind === "bits" && m.fields.some(b => b === field || b.name === field)) found = m;
    return found !== undefined;
  });
  return found;
}

// ── layout items ────────────────────────────────────────────────────────────

/** What a layout item layer argument is: an alignment (≥ 1) or a padding (≥ 0). */
export type LayoutArg = "align" | "pad";

/** Arguments of a layout item layer, by what they are. */
function layoutLayerArgs(l: IrLayer): [IrExpr, LayoutArg][] {
  switch (l.kind) {
    case "align":
    case "alignEnd":
      return [[l.to, "align"]];
    case "padBefore":
    case "padAfter":
      return [[l.count, "pad"]];
    default:
      return [];
  }
}

/** Every layer argument of layout items. */
function forEachLayoutArg(
  items: readonly IrLayoutItem[],
  f: (e: IrExpr, what: LayoutArg) => void
): void {
  for (const it of items) {
    for (const l of it.layers) for (const [e, what] of layoutLayerArgs(l)) f(e, what);
  }
}

/** A layout argument that is a constant in its range (else it is evaluated per instance). */
export function constLayoutArg(e: IrExpr, what: LayoutArg): number | undefined {
  const v = literalInt(e);
  if (v === undefined || (what === "align" && v < 1) || (what === "pad" && v < 0)) return undefined;
  return v;
}

/**
 * True if a layout item layer argument must be evaluated per instance: it is not a constant, or
 * it is a constant out of range (the RANGE error is raised on write).
 */
export function dynamicLayout(items: readonly IrLayoutItem[]): boolean {
  let dynamic = false;
  forEachLayoutArg(items, (e, what) => {
    if (constLayoutArg(e, what) === undefined) dynamic = true;
  });
  return dynamic;
}

/** Fields that the struct's layout item arguments read. */
export function layoutArgFields(s: IrStruct): Set<string> {
  const out = new Set<string>();
  if (s.layout) forEachLayoutArg(s.layout, e => addFieldRefs(e, out));
  return out;
}
