/** Pure IR analyses shared by the Go emitters. */
import type {
  IrArrayType,
  IrBits,
  IrExpr,
  IrField,
  IrLayer,
  IrLayoutItem,
  IrMember,
  IrStruct,
  IrType
} from "../../ir/index.ts";
import { fieldRefs, someExpr, walkExpr } from "../../ir/walk.ts";

export function literalInt(e: IrExpr): number | undefined {
  if (e.kind === "literal" && e.value.kind === "int") {
    const n = Number(e.value.value);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  if (e.kind === "convert") return literalInt(e.operand);
  return undefined;
}

/** Removes transforms/layers to find the underlying storage type. */
export function stripType(t: IrType | undefined): IrType | undefined {
  while (t && (t.kind === "layered" || t.kind === "transform")) t = t.inner;
  return t;
}

/** Removes layers. */
export function stripLayers(t: IrType): IrType {
  while (t.kind === "layered") t = t.inner;
  return t;
}

/** A field type that is a transform without an inverse (possibly under layers). */
export function isOneWay(t: IrType): boolean {
  const x = stripLayers(t);
  return x.kind === "transform" && !x.write;
}

/** Every field and bits member of a member list, through blocks, else branches and switch cases. */
export function leafMembers(ms: readonly IrMember[]): (IrField | IrBits)[] {
  const out: (IrField | IrBits)[] = [];
  const walk = (list: readonly IrMember[]): void => {
    for (const m of list) {
      if (m.kind === "field" || m.kind === "bits") out.push(m);
      else if (m.kind === "block") {
        walk(m.members);
        if (m.else) walk(m.else);
      } else {
        for (const c of m.cases) walk(c.members);
        if (m.default) walk(m.default);
      }
    }
  };
  walk(ms);
  return out;
}

/** Calls f for every derive expression of a struct (fields and bitfields). */
export function forEachDerive(s: IrStruct, f: (e: IrExpr) => void): void {
  for (const m of leafMembers(s.members)) {
    if (m.kind === "field") {
      if (m.derive) f(m.derive);
    } else for (const b of m.fields) if (b.derive) f(b.derive);
  }
}

/** Fields that some derive expression references. */
export function derivedFrom(s: IrStruct): Set<string> {
  const out = new Set<string>();
  forEachDerive(s, e => fieldRefs(e).forEach(n => out.add(n)));
  return out;
}

// ── read-side expressions ────────────────────────────────────────────────────

/** Calls f for every expression of a type: lengths, arguments, placements, transforms, layers. */
export function forEachTypeExpr(t: IrType, f: (e: IrExpr) => void): void {
  switch (t.kind) {
    case "dynInt":
      f(t.width);
      break;
    case "string":
    case "bytes":
    case "array":
      if (t.length.kind === "count") f(t.length.expr);
      if (t.length.kind === "until") f(t.length.terminator);
      if (t.length.kind === "while") f(t.length.condition);
      if (t.length.kind === "untilPredicate") f(t.length.predicate);
      if (t.kind === "array") {
        if (t.elementPlacement) {
          f(t.elementPlacement.offset);
          if (t.elementPlacement.nullWhen) f(t.elementPlacement.nullWhen);
        }
        forEachTypeExpr(t.element, f);
      }
      break;
    case "struct":
    case "extern":
      t.args.forEach(f);
      break;
    case "union":
      t.variants.forEach(v => forEachTypeExpr(v.type, f));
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

function forEachLayerExpr(ls: readonly IrLayer[], f: (e: IrExpr) => void): void {
  for (const l of ls) {
    if (l.kind === "size") f(l.size);
    else if (l.kind === "via") l.args.forEach(f);
    else if (l.kind === "align" || l.kind === "alignEnd") f(l.to);
    else if (l.kind === "padBefore" || l.kind === "padAfter") f(l.count);
    else if (l.kind === "endian") f(l.value);
    if ("fill" in l && l.fill?.kind === "fn") f(l.fill.expr);
  }
}

/** Calls f for every read-side expression of a struct (everything but derives). */
export function forEachReadExpr(s: IrStruct, f: (e: IrExpr) => void): void {
  const visit = (e: IrExpr): void => {
    f(e);
    walkExpr(e, x => {
      if (x.kind === "call" && x.argType) forEachTypeExpr(x.argType, visit);
      else if (x.kind === "peek") forEachTypeExpr(x.targetType, visit);
    });
  };
  const members = (ms: readonly IrMember[]): void => {
    for (const m of ms) {
      if (m.kind === "field") {
        forEachTypeExpr(m.type, visit);
        if (m.placement) {
          visit(m.placement.offset);
          if (m.placement.nullWhen) visit(m.placement.nullWhen);
          if (m.placement.trailer) visit(m.placement.trailer);
          if (m.placement.min) visit(m.placement.min);
        }
        if (m.virtual) visit(m.virtual.read);
        m.checks.forEach(c => visit(c.expr));
      } else if (m.kind === "bits") {
        for (const b of m.fields) {
          b.checks.forEach(c => visit(c.expr));
          forEachTypeExpr(b.type, visit);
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

// ── extents ─────────────────────────────────────────────────────────────────

const EXTENT_BUILTINS = new Set(["sizeof", "offsetof", "encodedSize", "bytesof", "encode"]);

/** Calls f with the field (or "this") of every sizeof/offsetof/encodedSize/bytesof/encode in e. */
function forEachExtentUse(e: IrExpr, f: (field: string, builtin: string) => void): void {
  walkExpr(e, x => {
    if (
      x.kind !== "call" ||
      x.callee.kind !== "builtin" ||
      !EXTENT_BUILTINS.has(x.callee.name) ||
      x.argType !== undefined
    )
      return;
    const a = x.args[0];
    if (a?.kind === "field") f(a.name, x.callee.name);
    else if (a?.kind === "this") f("this", x.callee.name);
  });
}

/** Fields whose position/size read-side expressions use (sizeof/offsetof on read). */
export function readSideExtents(s: IrStruct): Set<string> {
  const out = new Set<string>();
  const scan = (e: IrExpr): void => forEachExtentUse(e, name => out.add(name));
  forEachReadExpr(s, scan);
  for (const m of leafMembers(s.members)) {
    if (m.kind === "field" && m.zeroSelf !== undefined) {
      out.add(m.name);
      out.add("this");
    }
  }
  return out;
}

/** Fields that need extents (sizeof/offsetof/… anywhere in the struct). */
export function writeSideExtents(s: IrStruct): Set<string> {
  const out = readSideExtents(s);
  forEachDerive(s, e => forEachExtentUse(e, name => out.add(name)));
  return out;
}

/** The size field of a stream piece (`u8 data[n]` → n; `@size(exp) @via(…)` → exp). */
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

// ── $index and layouts ───────────────────────────────────────────────────────

const isCount = (x: IrExpr): boolean => x.kind === "builtinValue" && x.name === "count";

/** True if the array references itself (`arr[0..$index]`, `arr[$index - 1]`) inside its length or elements. */
export function arraySelfRefs(t: IrArrayType, fieldName: string | undefined): boolean {
  if (!fieldName) return false;
  let found = false;
  const check = (e: IrExpr): void => {
    if (!found && someExpr(e, x => x.kind === "field" && x.name === fieldName)) found = true;
  };
  if (t.length.kind === "count") check(t.length.expr);
  else if (t.length.kind === "until") check(t.length.terminator);
  else if (t.length.kind === "while") check(t.length.condition);
  else if (t.length.kind === "untilPredicate") check(t.length.predicate);
  if (t.elementPlacement) {
    check(t.elementPlacement.offset);
    if (t.elementPlacement.nullWhen) check(t.elementPlacement.nullWhen);
  }
  forEachTypeExpr(t.element, check);
  return found;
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

/**
 * True if the struct reads `$index` outside element placements (its own index in an array);
 * with layout, also in layout item arguments (write side only).
 */
export function usesIndex(s: IrStruct, layout = false): boolean {
  let found = false;
  const scan = (e: IrExpr): void => {
    walkExpr(e, x => {
      if (x.kind === "builtinValue" && x.name === "index") found = true;
    });
  };
  // In an array field only the counts matter (element placements give each element its own).
  const arrayType = (t: IrType): void => {
    if (t.kind === "array") {
      if (t.length.kind === "count") scan(t.length.expr);
      arrayType(t.element);
    } else if (t.kind === "layered" || t.kind === "transform") arrayType(t.inner);
  };
  const members = (ms: readonly IrMember[]): void => {
    for (const m of ms) {
      if (m.kind === "field") {
        if (m.placement) {
          scan(m.placement.offset);
          if (m.placement.nullWhen) scan(m.placement.nullWhen);
        }
        if (m.virtual) scan(m.virtual.read);
        m.checks.forEach(c => scan(c.expr));
        if (m.derive) scan(m.derive);
        if (m.type.kind === "array") arrayType(m.type);
        else forEachTypeExpr(m.type, scan);
      } else if (m.kind === "block") {
        if (m.condition) scan(m.condition);
        members(m.members);
        if (m.else) members(m.else);
      } else if (m.kind === "switch") {
        scan(m.discriminant);
        m.cases.forEach(c => members(c.members));
        if (m.default) members(m.default);
      } else {
        for (const b of m.fields) {
          b.checks.forEach(c => scan(c.expr));
          if (b.derive) scan(b.derive);
        }
      }
    }
  };
  members(s.members);
  if (layout) forEachLayoutExpr(s, scan);
  return found;
}

/**
 * Calls f for every argument of the struct's layout item layers:
 * write-side expressions over the struct's own fields.
 */
export function forEachLayoutExpr(s: IrStruct, f: (e: IrExpr) => void): void {
  for (const it of s.layout ?? []) {
    for (const l of it.layers) {
      if (l.kind === "align" || l.kind === "alignEnd") f(l.to);
      else if (l.kind === "padBefore" || l.kind === "padAfter") f(l.count);
    }
  }
}

/** True if a layout item layer argument is not a constant. */
export function dynamicLayout(items: readonly IrLayoutItem[]): boolean {
  return items.some(it =>
    it.layers.some(l => {
      const arg =
        l.kind === "align" || l.kind === "alignEnd"
          ? l.to
          : l.kind === "padBefore" || l.kind === "padAfter"
            ? l.count
            : undefined;
      return arg !== undefined && literalInt(arg) === undefined;
    })
  );
}

/** Types whose encoding has a size independent of position and context (patchable in views). */
export function patchableType(t: IrType): boolean {
  switch (t.kind) {
    case "prim":
    case "bool":
    case "enum":
      return true;
    case "dynInt":
      return literalInt(t.width) !== undefined;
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

/** True if field `name` of `s` is a pointer's target (its offset is in a hidden `_ptr_<name>` slot). */
export function pointerArray(s: IrStruct, name: string): boolean {
  const slot = `_ptr_${name}`;
  return leafMembers(s.members).some(m => m.kind === "field" && m.name === slot);
}
