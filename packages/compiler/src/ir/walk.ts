/**
 * Generic traversal of IR expressions, types and members. Used by the frontend (renaming implicit
 * parameters, computing flags, analyses) and by the IR validator.
 */
import type {
  IrBitField,
  IrElementPlacement,
  IrExpr,
  IrField,
  IrFill,
  IrLayer,
  IrLength,
  IrMember,
  IrStruct,
  IrType
} from "./ir.ts";

/** Calls `fn` on each direct sub-expression of `e`, left to right. */
function forEachSubExpr(e: IrExpr, fn: (x: IrExpr) => void): void {
  switch (e.kind) {
    case "member":
      fn(e.object);
      break;
    case "index":
      fn(e.object);
      fn(e.index);
      break;
    case "slice":
      fn(e.object);
      if (e.start) fn(e.start);
      if (e.end) fn(e.end);
      break;
    case "map":
      fn(e.array);
      break;
    case "unary":
    case "convert":
      fn(e.operand);
      break;
    case "binary":
      fn(e.left);
      fn(e.right);
      break;
    case "cond":
      fn(e.test);
      fn(e.then);
      fn(e.else);
      break;
    case "call":
      e.args.forEach(a => fn(a));
      break;
    case "peek":
      fn(e.offset);
      break;
    case "isVariant":
      fn(e.value);
      break;
    case "in":
      fn(e.value);
      for (const it of e.items) {
        if (it.kind === "value") fn(it.value);
        else {
          fn(it.low);
          fn(it.high);
        }
      }
      break;
    case "regex":
      fn(e.value);
      break;
    case "lambda":
      fn(e.body);
      break;
    default:
      break;
  }
}

function mapTypeExpr(t: IrType, fn: (e: IrExpr) => IrExpr): IrType {
  const m = (e: IrExpr): IrExpr => mapExpr(e, fn);
  switch (t.kind) {
    case "dynInt":
      return { ...t, width: m(t.width) };
    case "string":
    case "bytes":
      return { ...t, length: mapLength(t.length, m) };
    case "array":
      return {
        ...t,
        element: mapTypeExpr(t.element, fn),
        length: mapLength(t.length, m),
        ...(t.elementPlacement ? { elementPlacement: mapElemPlace(t.elementPlacement, m) } : {})
      };
    case "struct":
    case "extern":
      return { ...t, args: t.args.map(m) };
    case "union":
      return { ...t, variants: t.variants.map(v => ({ ...v, type: mapTypeExpr(v.type, fn) })) };
    case "transform":
      return {
        ...t,
        inner: mapTypeExpr(t.inner, fn),
        read: m(t.read),
        ...(t.write ? { write: m(t.write) } : {})
      };
    case "layered":
      return {
        ...t,
        inner: mapTypeExpr(t.inner, fn),
        layers: t.layers.map(l => mapLayer(l, fn))
      };
    default:
      return t;
  }
}

function mapLength(l: IrLength, m: (e: IrExpr) => IrExpr): IrLength {
  if (l.kind === "count") return { ...l, expr: m(l.expr) };
  if (l.kind === "until") return { ...l, terminator: m(l.terminator) };
  if (l.kind === "untilPredicate") return { ...l, predicate: m(l.predicate) };
  if (l.kind === "while") return { ...l, condition: m(l.condition) };
  return l;
}

function mapElemPlace(p: IrElementPlacement, m: (e: IrExpr) => IrExpr): IrElementPlacement {
  return { ...p, offset: m(p.offset), ...(p.nullWhen ? { nullWhen: m(p.nullWhen) } : {}) };
}

/** Calls `fn` on `e` and every sub-expression, parents first. */
export function walkExpr(e: IrExpr, fn: (x: IrExpr) => void): void {
  fn(e);
  if (e.kind === "peek") visitType(e.targetType, { expr: x => fn(x) });
  if (e.kind === "call" && e.argType) visitType(e.argType, { expr: x => fn(x) });
  forEachSubExpr(e, x => walkExpr(x, fn));
}

/** True if `e` or any sub-expression satisfies `pred`. */
export function someExpr(e: IrExpr, pred: (e: IrExpr) => boolean): boolean {
  let found = false;
  walkExpr(e, x => {
    if (!found && pred(x)) found = true;
  });
  return found;
}

/** Rewrites every expression node bottom-up (children first). */
export function mapExpr(e: IrExpr, fn: (e: IrExpr) => IrExpr): IrExpr {
  let r: IrExpr;
  switch (e.kind) {
    case "member":
      r = { ...e, object: mapExpr(e.object, fn) };
      break;
    case "index":
      r = { ...e, object: mapExpr(e.object, fn), index: mapExpr(e.index, fn) };
      break;
    case "slice":
      r = {
        ...e,
        object: mapExpr(e.object, fn),
        ...(e.start ? { start: mapExpr(e.start, fn) } : {}),
        ...(e.end ? { end: mapExpr(e.end, fn) } : {})
      };
      break;
    case "map":
      r = { ...e, array: mapExpr(e.array, fn) };
      break;
    case "unary":
      r = { ...e, operand: mapExpr(e.operand, fn) };
      break;
    case "binary":
      r = { ...e, left: mapExpr(e.left, fn), right: mapExpr(e.right, fn) };
      break;
    case "cond":
      r = { ...e, test: mapExpr(e.test, fn), then: mapExpr(e.then, fn), else: mapExpr(e.else, fn) };
      break;
    case "call":
      r = {
        ...e,
        args: e.args.map(a => mapExpr(a, fn)),
        ...(e.argType ? { argType: mapTypeExpr(e.argType, fn) } : {})
      };
      break;
    case "peek":
      r = { ...e, targetType: mapTypeExpr(e.targetType, fn), offset: mapExpr(e.offset, fn) };
      break;
    case "isVariant":
      r = { ...e, value: mapExpr(e.value, fn) };
      break;
    case "in":
      r = {
        ...e,
        value: mapExpr(e.value, fn),
        items: e.items.map(it =>
          it.kind === "value"
            ? { kind: "value" as const, value: mapExpr(it.value, fn) }
            : { kind: "range" as const, low: mapExpr(it.low, fn), high: mapExpr(it.high, fn) }
        )
      };
      break;
    case "regex":
      r = { ...e, value: mapExpr(e.value, fn) };
      break;
    case "convert":
      r = { ...e, operand: mapExpr(e.operand, fn) };
      break;
    case "lambda":
      r = { ...e, body: mapExpr(e.body, fn) };
      break;
    default:
      r = e;
  }
  return fn(r);
}

/** Does `e` use `it` anywhere (including lambda bodies)? */
export function containsIt(e: IrExpr): boolean {
  let found = false;
  walkExpr(e, x => {
    if (x.kind === "it") found = true;
  });
  return found;
}

/** Names of the fields `e` reads. */
export function fieldRefs(e: IrExpr): Set<string> {
  const out = new Set<string>();
  walkExpr(e, x => {
    if (x.kind === "field") out.add(x.name);
  });
  return out;
}

/** `elementSizes(field)`. */
export function isElementSizesOf(x: IrExpr, field: string): boolean {
  return (
    x.kind === "call" &&
    x.callee.kind === "builtin" &&
    x.callee.name === "elementSizes" &&
    x.args[0]?.kind === "field" &&
    x.args[0].name === field
  );
}

/**
 * True if the type of array field `field` uses `elementSizes(field)` (only its own element type
 * and length can): its reader and writer record the size of each element.
 */
export function usesElementSizes(t: IrType, field: string | undefined): boolean {
  if (field === undefined) return false;
  let found = false;
  visitType(t, { expr: e => void (found ||= isElementSizesOf(e, field)) });
  return found;
}

// ── visitors ─────────────────────────────────────────────────────────────────

/** Callbacks for `visit*`: `expr` sees children before parents, `type` sees parents first. */
export interface Visitor {
  expr?(e: IrExpr): void;
  type?(t: IrType): void;
  member?(m: IrMember): void;
}

export function visitExpr(e: IrExpr, v: Visitor): void {
  forEachSubExpr(e, x => visitExpr(x, v));
  if (e.kind === "peek") visitType(e.targetType, v);
  if (e.kind === "call" && e.argType) visitType(e.argType, v);
  v.expr?.(e);
}

export function visitType(t: IrType, v: Visitor): void {
  v.type?.(t);
  switch (t.kind) {
    case "dynInt":
      visitExpr(t.width, v);
      break;
    case "string":
    case "bytes":
      visitLength(t.length, v);
      break;
    case "array":
      visitType(t.element, v);
      visitLength(t.length, v);
      if (t.elementPlacement) {
        visitExpr(t.elementPlacement.offset, v);
        if (t.elementPlacement.nullWhen) visitExpr(t.elementPlacement.nullWhen, v);
      }
      break;
    case "struct":
    case "extern":
      for (const a of t.args) visitExpr(a, v);
      break;
    case "union":
      for (const x of t.variants) visitType(x.type, v);
      break;
    case "transform":
      visitType(t.inner, v);
      visitExpr(t.read, v);
      if (t.write) visitExpr(t.write, v);
      break;
    case "layered":
      visitType(t.inner, v);
      for (const l of t.layers) visitLayer(l, v);
      break;
    default:
      break;
  }
}

function visitLength(l: IrLength, v: Visitor): void {
  if (l.kind === "count") visitExpr(l.expr, v);
  else if (l.kind === "until") visitExpr(l.terminator, v);
  else if (l.kind === "untilPredicate") visitExpr(l.predicate, v);
  else if (l.kind === "while") visitExpr(l.condition, v);
}

export function visitLayer(l: IrLayer, v: Visitor): void {
  switch (l.kind) {
    case "size":
      visitExpr(l.size, v);
      if (l.fill?.kind === "fn") visitExpr(l.fill.expr, v);
      return;
    case "via":
      for (const a of l.args) visitExpr(a, v);
      return;
    case "align":
    case "alignEnd":
      visitExpr(l.to, v);
      if (l.fill.kind === "fn") visitExpr(l.fill.expr, v);
      return;
    case "padBefore":
    case "padAfter":
      visitExpr(l.count, v);
      if (l.fill.kind === "fn") visitExpr(l.fill.expr, v);
      return;
    case "endian":
      visitExpr(l.value, v);
      return;
    case "strict":
      return;
  }
}

/** A copy of a layer with every expression rewritten by `fn` (via `mapExpr`). */
export function mapLayer(l: IrLayer, fn: (e: IrExpr) => IrExpr): IrLayer {
  const m = (e: IrExpr): IrExpr => mapExpr(e, fn);
  const fill = (f: IrFill): IrFill => (f.kind === "fn" ? { ...f, expr: m(f.expr) } : f);
  switch (l.kind) {
    case "size":
      return { ...l, size: m(l.size), ...(l.fill ? { fill: fill(l.fill) } : {}) };
    case "via":
      return { ...l, args: l.args.map(m) };
    case "align":
    case "alignEnd":
      return {
        ...l,
        to: m(l.to),
        fill: fill(l.fill)
      };
    case "padBefore":
    case "padAfter":
      return { ...l, count: m(l.count), fill: fill(l.fill) };
    case "endian":
      return { ...l, value: m(l.value) };
    case "strict":
      return l;
  }
}

/**
 * The sizes of a pointer or `at` target's own `@size` windows, outermost first. They are part of
 * the target's identity: the same struct, arguments and address in another window is another value.
 */
export function windowSizes(t: IrType): IrExpr[] {
  const out: IrExpr[] = [];
  for (; t.kind === "layered" || t.kind === "transform"; t = t.inner)
    if (t.kind === "layered") for (const l of t.layers) if (l.kind === "size") out.push(l.size);
  return out;
}

/**
 * A struct's own layers as they apply at a use site: its parameters replaced by the use site's
 * arguments (`args`, one per `s.params` entry). Struct layers are applied where the struct is
 * used, around the call, so they read the arguments, not the callee's parameters.
 */
export function boundStructLayers(
  s: IrStruct,
  args: readonly IrExpr[],
  layers: readonly IrLayer[] = s.layers
): IrLayer[] {
  if (!layers.length) return [];
  return layers.map(l =>
    mapLayer(l, e => {
      if (e.kind !== "param") return e;
      const i = s.params.findIndex(p => p.name === e.name);
      return i >= 0 && args[i] ? args[i] : e;
    })
  );
}

/**
 * The blocks whose layers apply to `target` (outermost first): every enclosing block, except
 * that an else branch is outside its block's layers. Undefined if `target` isn't in `members`.
 */
export function blocksAround(
  members: readonly IrMember[],
  target: IrField
): Extract<IrMember, { kind: "block" }>[] | undefined {
  for (const m of members) {
    if (m === target) return [];
    if (m.kind === "block") {
      const inside = blocksAround(m.members, target);
      if (inside) return [m, ...inside];
      const inElse = m.else && blocksAround(m.else, target);
      if (inElse) return inElse;
    } else if (m.kind === "switch") {
      for (const c of [...m.cases.map(c => c.members), m.default ?? []]) {
        const r = blocksAround(c, target);
        if (r) return r;
      }
    }
  }
  return undefined;
}

export function visitMembers(members: IrMember[], v: Visitor): void {
  for (const m of members) {
    v.member?.(m);
    switch (m.kind) {
      case "field":
        visitType(m.type, v);
        for (const c of m.checks) visitExpr(c.expr, v);
        if (m.placement) {
          visitExpr(m.placement.offset, v);
          if (m.placement.nullWhen) visitExpr(m.placement.nullWhen, v);
          if (m.placement.trailer) visitExpr(m.placement.trailer, v);
          if (m.placement.min) visitExpr(m.placement.min, v);
        }
        if (m.derive) visitExpr(m.derive, v);
        if (m.virtual) visitExpr(m.virtual.read, v);
        break;
      case "bits":
        for (const f of m.fields) {
          visitType(f.type, v);
          for (const c of f.checks) visitExpr(c.expr, v);
          if (f.derive) visitExpr(f.derive, v);
        }
        break;
      case "block":
        if (m.condition) visitExpr(m.condition, v);
        for (const l of m.layers) visitLayer(l, v);
        visitMembers(m.members, v);
        if (m.else) visitMembers(m.else, v);
        break;
      case "switch":
        visitExpr(m.discriminant, v);
        for (const c of m.cases) visitMembers(c.members, v);
        if (m.default) visitMembers(m.default, v);
        break;
    }
  }
}

export function visitStruct(s: IrStruct, v: Visitor): void {
  for (const p of s.params) if (p.default) visitExpr(p.default, v);
  for (const l of s.layers) visitLayer(l, v);
  visitMembers(s.members, v);
  for (const i of s.layout ?? []) for (const l of i.layers) visitLayer(l, v);
}

/** All named fields of a member list (flattened through blocks, switches and bits). */
export function flatFields(members: IrMember[]): (IrField | (IrBitField & { kind?: undefined }))[] {
  const out: (IrField | IrBitField)[] = [];
  const visit = (ms: IrMember[]) => {
    for (const m of ms) {
      if (m.kind === "field") out.push(m);
      else if (m.kind === "bits") out.push(...m.fields.filter(f => f.name !== null));
      else if (m.kind === "block") {
        visit(m.members);
        if (m.else) visit(m.else);
      } else {
        for (const c of m.cases) visit(c.members);
        if (m.default) visit(m.default);
      }
    }
  };
  visit(members);
  return out as (IrField | (IrBitField & { kind?: undefined }))[];
}
