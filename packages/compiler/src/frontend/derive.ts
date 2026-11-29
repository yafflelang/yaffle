/**
 * Derivation and consistency (derived fields in DESIGN.md).
 *
 * Read-side uses of a field ("sources") let the writer compute it:
 * - array/bytes/string lengths    `Entry e[count]`        → count = e.length
 * - `@size` layers                `T b @size(n)`          → n = encodedSize(b, i)
 * - placements                    `T t at ofs * 0x800`    → ofs = offsetof(t) / 0x800 (+ constraint)
 * - struct arguments              `Blob(n) b`             → n = (Blob's own derivation of its param)
 * Linear expressions over one field (`+ − ×` and `<<` with constants) are inverted. Explicit
 * formulas are sampled against the read side: contradictions are errors, partial agreement and
 * lossy formulas are warnings, formulas equal to what the field would be derived as are hints.
 */
import type { Ctx } from "./ctx.ts";
import { removalFix, type Related } from "./diagnostics.ts";
import { exprKey, type Elaborator } from "./elaborate.ts";
import { intLit, literalInt } from "./expr.ts";
import type {
  IrBlock,
  IrMember,
  IrSwitch,
  IrSwitchCaseValue,
  IrBuiltinFn,
  IrExpr,
  IrField,
  IrLayer,
  IrStringType,
  IrStruct,
  IrStructType,
  IrRoot,
  IrType,
  IrValueType
} from "../ir/index.ts";
import { containsIt, fieldRefs, mapExpr, someExpr, visitStruct, walkExpr } from "../ir/walk.ts";
import { evalIr, invertLinear, irEqual, linear } from "./invert.ts";
import type { FieldResult, StructResult } from "./model.ts";
import { printIrExpr } from "./printer.ts";
import { widenLeft, type Span } from "./source.ts";
import { exclusive, type CondFrame, type FieldSym } from "./symbols.ts";
import { BIGINT, BOOL, STRING, coreType, isIntType, isIrField, valueTypeOf } from "./types.ts";

interface Source {
  kind: "len" | "size" | "at" | "arg";
  field: FieldSym;
  /** The read-side expression that uses the derived field. */
  expr: IrExpr;
  /** What the writer measures (`len(f)`, `offsetof(f)`, `encodedSize(f, i)`, …). */
  measure: IrExpr;
  /** Normalized key of `measure` for sampling. */
  key: string;
  describe: string;
  /** A counted string measured by a `len` source: exact once its length field is derived from it. */
  string?: IrStringType;
  /** An `arg` source: the use and the callee's parameter (its strings: markExactParamStrings). */
  use?: { st: IrStructType; param: string };
}

/** Measures of a string's size a computed length can read it back with (in bytes). */
const STRING_MEASURES = new Set(["len", "encodedLength", "sizeof", "encodedSize"]);

/**
 * A computed length that reads the string it counts back exactly (`u16 n = c ? name.length :
 * name.length * 2` with `char name[n]`, or `u8 n = sizeof(s)`): as when the length is derived,
 * it is recovered from the string, so the string keeps every unit (NULs too). A formula that
 * counts NUL padding or a terminator too (`name.length + 1`, B13) keeps the fixed-string rule.
 */
function markFormulaStrings(fields: FieldResult[], sources: Source[]): void {
  for (const x of fields) {
    const d = x.ir.derive;
    if (!d || x.ir.deriveKind !== "formula") continue;
    for (const src of sources) {
      if (!src.string || src.kind !== "len" || !fieldRefs(src.expr).has(x.sym.name)) continue;
      if (readsBackExactly(x, d, src)) src.string.exact = true;
    }
  }
}

/**
 * Whether `formula`, with some choice of the arms of its conditionals, gives the count that reads
 * a string of any size back whole, without padding: `src` measures the string.
 */
function readsBackExactly(x: FieldResult, formula: IrExpr, src: Source): boolean {
  const name = src.field.name;
  const unit = BigInt(src.string?.unit ?? 1);
  let conds = 0;
  walkExpr(formula, e => void (e.kind === "cond" && conds++));
  if (conds > 4) return false;
  const evalRead = (xv: bigint) =>
    evalIr(src.expr, { field: n => (n === x.sym.name ? xv : undefined) });
  for (let mask = 0; mask < 1 << conds; mask++) {
    // conditionals are numbered in the order mapExpr rebuilds them (children first)
    let i = 0;
    const arm = mapExpr(formula, e =>
      e.kind === "cond" ? ((mask >> i++) & 1 ? e.else : e.then) : e
    );
    const exact = SAMPLES.every(v => {
      if (v % unit !== 0n) return true;
      const xv = evalIr(arm, {
        call: c =>
          c.callee.kind === "builtin" &&
          STRING_MEASURES.has(c.callee.name) &&
          c.args[0]?.kind === "field" &&
          c.args[0].name === name
            ? v
            : undefined
      });
      if (typeof xv !== "bigint") return false;
      const ev = evalRead(xv);
      return typeof ev === "bigint" && ev * unit === v;
    });
    if (exact) return true;
  }
  return false;
}

/** `u16[lens[$index]] *lists[9] : u64`: `lens` is derived as `lengths(lists)`. */
interface Elementwise {
  field: FieldSym;
  /** The array field holding the per-element lengths. */
  target: string;
  /** `entries[$index].size`: the member of the target's elements holding them (B4). */
  member?: string;
  measure: IrExpr;
  /** Through a struct argument (`Blob(lens[$index])`): the use and the callee's parameter. */
  use?: { st: IrStructType; param: string };
}

/** `T items[n] at offsets[$index]`: `offsets` is derived as `offsets(items)` (optional input). */
interface ElementOffsets {
  field: FieldSym;
  /** The placed array's type (gets `elementGivenBy`). */
  array: Extract<IrType, { kind: "array" }>;
  /** The array field holding the per-element offsets. */
  target: string;
  measure: IrExpr;
}

/** Measures a formula is sampled at (counts, sizes, offsets). */
const SAMPLES = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 100, 255, 256, 1000, 4096
].map(BigInt);

const MEASURES = ["len", "encodedLength", "offsetof", "sizeof", "encodedSize"];

/** Measures of a field's encoding or position (not of its value). */
const EXTENT_MEASURES = new Set(["offsetof", "sizeof", "encodedSize", "bytesof", "encode"]);

function call(name: IrBuiltinFn, args: IrExpr[], type: IrValueType = BIGINT): IrExpr {
  return { kind: "call", callee: { kind: "builtin", name }, args, type };
}

export function analyzeDerivations(
  el: Elaborator,
  ctx: Ctx,
  result: StructResult,
  fixedFields = new Set<FieldSym>()
): void {
  const fields = [...result.fields.values()].sort((a, b) => a.sym.order - b.sym.order);
  const byName = new Map<string, FieldResult[]>();
  for (const f of fields) {
    if (!f.sym.name) continue;
    const l = byName.get(f.sym.name) ?? [];
    l.push(f);
    byName.set(f.sym.name, l);
  }
  const elementwise: Elementwise[] = [];
  const offsets: ElementOffsets[] = [];
  const sources = collectSources(el, result, fields, elementwise, offsets);
  sources.push(...blockSizeSources(result, fields));
  // before the other sources: a count shared with the offsets comes from the placed array
  const derivedOffsets = deriveElementOffsets(result, offsets, byName, fixedFields);
  sources.sort((a, b) => Number(lenOfAny(a, derivedOffsets)) - Number(lenOfAny(b, derivedOffsets)));
  deriveFromSources(result, sources, byName, fixedFields);
  deriveFromBranches(result, sources, fields, fixedFields);
  deriveElementwise(result, elementwise, byName, fixedFields);
  markFormulaStrings(fields, sources);
  collectMemberFills(result, sources, elementwise, byName);
  markFixedPlacements(fields, result.ptrSlots, byName);
  if (ctx.report) {
    for (const x of fields) {
      if (x.ir.deriveKind !== "formula" || !x.ir.derive || x.ir.input === "required") continue;
      if (x.sym.decl.clauses.defaultValue) continue;
      const src = sources.find(
        s => fieldRefs(s.expr).has(x.sym.name) && !exclusive(s.field.frames, x.sym.frames)
      );
      if (src) analyzeFormula(el, ctx, x, x.ir.derive, src);
    }
    // reported once every struct is checked (program.ts)
    for (const f of fields) {
      const ir = f.ir as IrField;
      if (ir.kind === "field" && ir.hidden && !ir.derive && !result.streamFields.has(f.sym.name))
        result.hiddenCandidates.push(f);
    }
  }
  reportLayoutCycles(el, ctx, result, fields, byName);
  const params = result.sym.params.filter(p => !p.bound).map(p => p.name);
  for (const name of params) {
    const p = { name };
    const uses = sources.filter(src => linearParam(src.expr)?.name === p.name);
    const plain = uses.find(src => !src.field.frames.length);
    if (plain) {
      const lin = linearParam(plain.expr)!;
      result.paramDerivations.set(p.name, invertLinear({ a: lin.a, b: lin.b }, plain.measure));
      measuredBy(result, p.name, [plain]);
      continue;
    }
    // used only in branches: the measure of the branch taken
    const d = branchDerivation(result, uses);
    // a condition on the parameter itself (`if (count > 0) { u8 d[count - 1] }`): not derived
    let self = false;
    if (d) walkExpr(d, e => (self ||= e.kind === "param" && e.name === p.name));
    if (d && !self) {
      result.paramDerivations.set(p.name, d);
      measuredBy(result, p.name, uses);
    }
  }
}

/**
 * The counted strings and struct arguments the derivation of parameter `param` measures: the
 * strings keep every unit if every use of the struct derives the argument (markExactParamStrings).
 */
function measuredBy(result: StructResult, param: string, uses: Source[]): void {
  const strings = uses.flatMap(u => (u.string ? [u.string] : []));
  if (strings.length) result.paramStrings.set(param, strings);
  for (const u of uses)
    if (u.use) result.derivingArgs.push({ use: u.use.st, param: u.use.param, via: param });
}

/**
 * `struct T(u8 n) { char s[n] }` used as `u8 n  T(n) t`: `n` is derived from `s`, so, like a
 * counted string whose length field is derived from it, `s` keeps every unit (NULs included).
 * Only when every use of `T` derives the argument, directly or through a parameter of its own
 * struct that is itself derived that way (a root's parameters are given), as the string is one
 * type for every use.
 */
export function markExactParamStrings(
  results: readonly StructResult[],
  roots: readonly IrRoot[]
): void {
  const rootIds = new Set(roots.map(r => r.struct));
  const uses = new Map<string, IrStructType[]>();
  const owner = new Map<IrStructType, IrStruct>();
  const deriving = new Map<IrStructType, Map<string, string | undefined>>();
  for (const r of results) {
    visitStruct(r.ir, {
      type: t => {
        if (t.kind !== "struct") return;
        const l = uses.get(t.struct) ?? [];
        l.push(t);
        uses.set(t.struct, l);
        owner.set(t, r.ir);
      }
    });
    for (const d of r.derivingArgs) {
      const m = deriving.get(d.use) ?? new Map<string, string | undefined>();
      m.set(d.param, d.via);
      deriving.set(d.use, m);
    }
  }
  const memo = new Map<string, boolean>();
  const exact = (id: string, param: string): boolean => {
    const key = `${id}\u0000${param}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    memo.set(key, false); // recursion: not derived
    const all = uses.get(id) ?? [];
    const ok =
      !rootIds.has(id) &&
      all.length > 0 &&
      all.every(u => {
        const m = deriving.get(u);
        if (!m?.has(param)) return false;
        const via = m.get(param);
        return via === undefined || exact(owner.get(u)!.id, via);
      });
    memo.set(key, ok);
    return ok;
  };
  for (const r of results)
    for (const [param, strings] of r.paramStrings)
      if (exact(r.ir.id, param)) for (const str of strings) str.exact = true;
}

/**
 * A parameter used only in the branches of one if/else or switch (`switch (type) { case A: u8
 * data[n]  case B: u8 data[] @size(n) … }`): the measure of the branch taken, as a conditional
 * over the branches. Where no branch with a use is taken, `it` (the argument stays as given).
 * Branches nest (an if/else inside an `if`); `depth` skips the frames the derived field itself
 * sits in (its uses are inside its block).
 */
function branchDerivation(
  result: StructResult,
  uses: Source[],
  linOf: (e: IrExpr) => { a: bigint; b: bigint } | undefined = linearParam,
  depth = 0
): IrExpr | undefined {
  if (!uses.length) return undefined;
  const framesOf: Frame[][] = [];
  for (const u of uses) {
    const f = result.fields.get(u.field)?.ir;
    const fr = f && isIrField(f) ? irFrames(result.ir.members, f) : undefined;
    if (!fr || fr.length <= depth) return undefined;
    framesOf.push(fr.slice(depth));
  }
  return nestedDerivation(uses, framesOf, linOf);
}

type Frame = { member: IrBlock | IrSwitch; branch: number };

/** `branchDerivation` over the uses under one member (`frames`: from that member down). */
function nestedDerivation(
  uses: Source[],
  frames: Frame[][],
  linOf: (e: IrExpr) => { a: bigint; b: bigint } | undefined
): IrExpr | undefined {
  const m = frames[0]![0]!.member;
  if (frames.some(fr => fr[0]!.member !== m)) return undefined;
  const branches = branchTests(m);
  if (!branches) return undefined;
  const value = (b: number): IrExpr | undefined => {
    // a use right in the branch, else the branches nested in it
    const direct = frames.findIndex(fr => fr[0]!.branch === b && fr.length === 1);
    if (direct >= 0) {
      const lin = linOf(uses[direct]!.expr);
      return lin && invertLinear({ a: lin.a, b: lin.b }, uses[direct]!.measure);
    }
    const inner = frames.flatMap((fr, i) => (fr[0]!.branch === b ? [i] : []));
    if (!inner.length) return undefined;
    return nestedDerivation(
      inner.map(i => uses[i]!),
      inner.map(i => frames[i]!.slice(1)),
      linOf
    );
  };
  const values = branches.map((_, b) => value(b));
  // the last branch is the else (a switch without default: no match is an error on write)
  const covered = values.every(v => v);
  const exhaustive = m.kind === "switch" ? true : m.else !== undefined;
  let acc: IrExpr = covered && exhaustive ? values.at(-1)! : { kind: "it", type: BIGINT };
  for (let b = branches.length - (covered && exhaustive ? 2 : 1); b >= 0; b--) {
    const v = values[b];
    const t = branches[b]!.test;
    if (!v || !t) continue;
    acc = { kind: "cond", test: t, then: v, else: acc, type: BIGINT };
  }
  return acc;
}

/** The condition of each branch of an if/else or switch (the default's: no case matches). */
function branchTests(m: IrBlock | IrSwitch): { test: IrExpr | undefined }[] | undefined {
  const branches: { test: IrExpr | undefined }[] = [];
  if (m.kind === "block") {
    branches.push({ test: m.condition! });
    if (m.else)
      branches.push({ test: { kind: "unary", op: "!", operand: m.condition!, type: BOOL } });
    return branches;
  }
  const disc = m.discriminant;
  const eq = (v: IrSwitchCaseValue): IrExpr => {
    if ("kind" in v && v.kind === "range") {
      return {
        kind: "binary",
        op: "&&",
        left: {
          kind: "binary",
          op: "<=",
          left: { kind: "literal", value: v.low, type: disc.type },
          right: disc,
          type: BOOL
        },
        right: {
          kind: "binary",
          op: "<=",
          left: disc,
          right: { kind: "literal", value: v.high, type: disc.type },
          type: BOOL
        },
        type: BOOL
      };
    }
    return {
      kind: "binary",
      op: "==",
      left: disc,
      right: { kind: "literal", value: v, type: disc.type },
      type: BOOL
    };
  };
  for (const c of m.cases) {
    const tests = c.values.map(eq);
    if (!tests.length) return undefined;
    branches.push({
      test: tests.reduce((a, b) => ({ kind: "binary", op: "||", left: a, right: b, type: BOOL }))
    });
  }
  // the default: no case matches
  const any = branches.map(b => b.test!);
  if (m.default)
    branches.push({
      test: any.length
        ? {
            kind: "unary",
            op: "!",
            operand: any.reduce((a, b) => ({
              kind: "binary",
              op: "||",
              left: a,
              right: b,
              type: BOOL
            })),
            type: BOOL
          }
        : undefined
    });
  return branches;
}

/** The if/else blocks and switches `target` sits in (with the branch), outermost first. */
function irFrames(members: readonly IrMember[], target: IrField): Frame[] | undefined {
  for (const m of members) {
    if (m === target) return [];
    if (m.kind === "block") {
      const inside = irFrames(m.members, target);
      if (inside) return m.condition ? [{ member: m, branch: 0 }, ...inside] : inside;
      const inElse = m.else && irFrames(m.else, target);
      if (inElse) return [{ member: m, branch: 1 }, ...inElse];
    } else if (m.kind === "switch") {
      const all = [...m.cases.map(c => c.members), ...(m.default ? [m.default] : [])];
      for (let i = 0; i < all.length; i++) {
        const r = irFrames(all[i]!, target);
        if (r) return [{ member: m, branch: i }, ...r];
      }
    }
  }
  return undefined;
}

function setDerived(x: FieldResult, derive: IrExpr, source: string): void {
  x.ir.derive = derive;
  x.ir.deriveKind = "auto";
  x.ir.input = "absent";
  x.deriveDisplay = printIrExpr(derive);
  x.deriveSource = source;
}

/** Each field is derived from the first source linear in it (later ones are checked on write). */
function deriveFromSources(
  result: StructResult,
  sources: Source[],
  byName: Map<string, FieldResult[]>,
  fixedFields: Set<FieldSym>
): void {
  for (const src of sources) {
    if (src.kind === "at" && deriveBasedOffset(result, src, byName, fixedFields)) continue;
    const lin = linear(src.expr);
    if (!lin || !lin.x || lin.a === 0n) continue;
    // A name declared in several exclusive branches: each declaration the source can see
    for (const x of visibleFrom(byName.get(lin.x.name), src.field)) {
      // a length behind an `as` (`u16 len as it - 0xb000  u8 d[len]`): an optional input
      if (
        (src.kind === "len" || src.kind === "size") &&
        transformDerivable(x, fixedFields) &&
        !x.ir.derive &&
        isPrefix(src.field.frames, x.sym.frames, true) &&
        !containsIt(src.measure)
      ) {
        x.ir.derive = invertLinear(lin, src.measure);
        x.ir.deriveKind = "auto";
        x.ir.input = "optional";
        x.deriveDisplay = printIrExpr(x.ir.derive);
        x.deriveSource = src.describe;
        continue;
      }
      // an explicit formula, or already derived by an earlier source (shared count)
      if (!derivable(x, fixedFields) || x.ir.derive) continue;
      if (!isPrefix(src.field.frames, x.sym.frames, src.kind !== "at")) continue;
      if (containsIt(src.measure)) {
        if (lin.a !== 1n || lin.b !== 0n) continue;
        // derived only in some branches of the argument's struct: normalizes the input
        const it: IrExpr = {
          kind: "convert",
          operand: { kind: "it", type: x.value },
          type: BIGINT
        };
        const v = invertLinear(
          lin,
          mapExpr(src.measure, e => (e.kind === "it" ? it : e))
        );
        x.ir.derive = v;
        x.ir.deriveKind = "formula";
        x.deriveDisplay = printIrExpr(v);
        x.deriveSource = src.describe;
        continue;
      }
      let derived = invertLinear(lin, src.measure);
      const fir = result.fields.get(src.field)?.ir;
      const pl = fir && isIrField(fir) ? fir.placement : undefined;
      if (src.kind === "at" && pl?.nullWhen && pl.nullWhen.kind === "binary") {
        const nullLin = linear(pl.nullWhen.left);
        const nullVal = literalInt(pl.nullWhen.right);
        if (nullLin?.x?.name === x.sym.name && nullLin.a !== 0n && nullVal !== undefined) {
          const fe: IrExpr = {
            kind: "field",
            name: src.field.name,
            type: result.fields.get(src.field)!.value
          };
          const isNullTest: IrExpr = pl.emptyIsNull
            ? {
                kind: "binary",
                op: "==",
                left: call("len", [fe]),
                right: intLit(0),
                type: BOOL
              }
            : call("isNull", [fe], BOOL);
          const nullDerive = invertLinear(nullLin, intLit(nullVal));
          derived = {
            kind: "cond",
            test: isNullTest,
            then: nullDerive,
            else: derived,
            type: BIGINT
          };
        }
      }
      setDerived(x, derived, src.describe);
      if (src.use) result.derivingArgs.push({ use: src.use.st, param: src.use.param });
      if (src.kind === "at") {
        // `virtual u8 next = nextHigh * 4` at `next`: the offset must be one the parts can hold
        const v = isIrField(x.ir) && x.ir.virtual ? linear(x.ir.virtual.read) : undefined;
        constrain(
          result,
          src,
          v && v.x && v.a !== 0n ? { a: lin.a * v.a, b: lin.a * v.b + lin.b } : lin
        );
      }
      // the length is recovered from the string, so the string must keep every unit (NULs too)
      if (src.string) src.string.exact = true;
    }
  }
}

/**
 * `u8 data[len] at base + start` (`base` made of parameters or constants).
 */
function deriveBasedOffset(
  result: StructResult,
  src: Source,
  byName: Map<string, FieldResult[]>,
  fixedFields: Set<FieldSym>
): boolean {
  const split = splitParams(src.expr);
  if (!split) return false;
  const lin = linear(split.fieldPart);
  // (a coefficient would need a constraint relative to the base)
  if (!lin?.x || lin.a !== 1n || containsIt(src.measure)) return false;
  const placement = (result.fields.get(src.field)?.ir as IrField | undefined)?.placement;
  if (!placement) return false;
  const base: IrExpr =
    lin.b === 0n
      ? split.paramPart
      : { kind: "binary", op: "+", left: split.paramPart, right: intLit(lin.b), type: BIGINT };
  let derived = false;
  for (const x of visibleFrom(byName.get(lin.x.name), src.field)) {
    if (!derivable(x, fixedFields) || x.ir.derive) continue;
    if (!isPrefix(src.field.frames, x.sym.frames)) continue;
    const measure: IrExpr = {
      kind: "binary",
      op: "-",
      left: src.measure,
      right: split.paramPart,
      type: BIGINT
    };
    x.ir.derive = invertLinear(lin, measure);
    x.ir.deriveKind = "auto";
    x.ir.input = "optional";
    x.deriveDisplay = printIrExpr(x.ir.derive);
    x.deriveSource = src.describe;
    placement.givenBy = [...new Set([...(placement.givenBy ?? []), x.sym.name])];
    if (x.value.kind === "int" && !x.value.signed) placement.min = base;
    derived = true;
  }
  return derived;
}

/**
 * An offset `a·x + b + params` split into the part with the field and the part with only
 * parameters (and constants); undefined when there are no parameter terms.
 */
function splitParams(e: IrExpr): { fieldPart: IrExpr; paramPart: IrExpr } | undefined {
  const terms: { e: IrExpr; sign: 1 | -1 }[] = [];
  const flat = (x: IrExpr, sign: 1 | -1): void => {
    while (x.kind === "convert" && isIntType(x.type) && isIntType(x.operand.type)) x = x.operand;
    if (x.kind === "binary" && (x.op === "+" || x.op === "-")) {
      flat(x.left, sign);
      flat(x.right, x.op === "+" ? sign : sign === 1 ? -1 : 1);
    } else terms.push({ e: x, sign });
  };
  flat(e, 1);
  const onlyParams = (x: IrExpr): boolean => {
    let params = false;
    let other = false;
    walkExpr(x, y => {
      if (y.kind === "param") params = true;
      else if (
        y.kind === "field" ||
        y.kind === "builtinValue" ||
        y.kind === "it" ||
        y.kind === "call" ||
        y.kind === "member" ||
        y.kind === "index"
      )
        other = true;
    });
    return params && !other;
  };
  const isParam = terms.map(t => onlyParams(t.e));
  if (!isParam.some(Boolean) || isParam.every(Boolean)) return undefined;
  const big = (x: IrExpr): IrExpr =>
    x.type.kind === "bigint" ? x : { kind: "convert", operand: x, type: BIGINT };
  const sum = (ts: typeof terms): IrExpr =>
    ts
      .map((t): IrExpr =>
        t.sign === 1 ? big(t.e) : { kind: "unary", op: "-", operand: big(t.e), type: BIGINT }
      )
      .reduce((a, b): IrExpr => ({ kind: "binary", op: "+", left: a, right: b, type: BIGINT }));
  return {
    fieldPart: sum(terms.filter((_, i) => !isParam[i])),
    paramPart: sum(terms.filter((_, i) => isParam[i]))
  };
}

/**
 * `u8 size  switch (k) { case 1: u8 a[size]  default: u8 b[size] }`: a field used only in the
 * branches of one if/else or switch after it is derived from the branch taken (where a branch
 * doesn't use it, it stays as given: a normalizing formula).
 */
/**
 * A field measured only in branches (decision 3: C6's one-branch `@size`, G2's guarded offset,
 * N6's size that is its block's condition). Measured in every branch: derived. Otherwise an optional
 * input, used exactly when given (files keep their bytes); left out, it is the measure of the
 * branch taken, else the single value that makes the guard false (`if (n != 0)`: 0), else `it`:
 * the input is required there (an INPUT error naming the field).
 */
function deriveFromBranches(
  result: StructResult,
  sources: Source[],
  fields: FieldResult[],
  fixedFields: Set<FieldSym>
): void {
  for (const x of fields) {
    if (!x.sym.name || !derivable(x, fixedFields) || x.ir.derive) continue;
    if (x.ir.input !== "required") continue;
    // a field inside branches: its uses are in its own block, under more branches
    const depth = x.sym.frames.length;
    const uses = sources.filter(src => {
      if (src.kind !== "len" && src.kind !== "size" && src.kind !== "at") return false;
      const lin = linear(src.expr);
      // an offset: the bare field (`at o`), whose target then goes where the layout puts it
      if (src.kind === "at" && (lin?.a !== 1n || lin.b !== 0n)) return false;
      return lin?.x?.name === x.sym.name && lin.a !== 0n && src.field.order > x.sym.order;
    });
    if (
      !uses.length ||
      uses.some(u => u.field.frames.length <= depth || !isPrefix(x.sym.frames, u.field.frames))
    )
      continue;
    // offsets and lengths don't mix
    const at = uses.filter(u => u.kind === "at");
    if (at.length && at.length !== uses.length) continue;
    const d = branchDerivation(
      result,
      uses,
      e => {
        const lin = linear(e);
        return lin && lin.x?.name === x.sym.name ? lin : undefined;
      },
      depth
    );
    if (!d) continue;
    const it: IrExpr = { kind: "convert", operand: { kind: "it", type: x.value }, type: BIGINT };
    let derive: IrExpr | undefined;
    if (fieldRefs(d).has(x.sym.name)) {
      // a condition on the field itself (`if (n != 0) { u8 d[] @size(n) }`)
      if (at.length || depth) continue;
      derive = selfGuardDerivation(result, x, uses, it);
      if (!derive) continue;
    } else if (!containsIt(d) && !at.length) {
      // a length or size measured in every branch: derived
      setDerived(x, d, uses[0]!.describe);
      // the length is recovered from the string taken, which keeps every unit (NULs too)
      for (const u of uses) if (u.string) u.string.exact = true;
      continue;
    } else {
      // an offset stays given when given (its target goes exactly there), as B2's
      derive = mapExpr(d, e => (e.kind === "it" ? it : e));
    }
    x.ir.derive = derive;
    x.ir.deriveKind = "auto";
    x.ir.input = "optional";
    x.deriveDisplay = printIrExpr(derive);
    x.deriveSource = uses[0]!.describe;
    for (const u of at) givenBy(result, u, x);
  }
}

/** An offset field `x` the placement of `u` is given by: exactly there when the input has it. */
function givenBy(result: StructResult, u: Source, x: FieldResult): void {
  const placement = (result.fields.get(u.field)?.ir as IrField | undefined)?.placement;
  if (placement) placement.givenBy = [...new Set([...(placement.givenBy ?? []), x.sym.name])];
}

/**
 * `u8 n  if (n != 0) { u8 d[] @size(n) }` (N6).
 */
function selfGuardDerivation(
  result: StructResult,
  x: FieldResult,
  uses: Source[],
  it: IrExpr
): IrExpr | undefined {
  const fr = (u: Source): ReturnType<typeof irFrames> => {
    const f = result.fields.get(u.field)?.ir;
    return f && isIrField(f) ? irFrames(result.ir.members, f) : undefined;
  };
  const frames = uses.map(fr);
  const block = frames[0]?.[0]?.member;
  // the uses in the then-branch of one `if`
  if (!block || block.kind !== "block" || !block.condition) return undefined;
  if (frames.some(f => !f || f.length !== 1 || f[0]!.member !== block || f[0]!.branch !== 0))
    return undefined;
  const use = uses[0]!;
  const lin = linear(use.expr);
  if (!lin || lin.x?.name !== x.sym.name) return undefined;
  // the writer decides the block from the value before writing it: the measure must be known then
  const pre = measureBeforeWrite(result, use);
  if (!pre) return undefined;
  const measure = invertLinear(lin, pre);
  const cond = block.condition;
  const withMeasure = mapExpr(cond, e =>
    e.kind === "field" && e.name === x.sym.name
      ? { kind: "convert", operand: measure, type: e.type }
      : e
  );
  const taken: IrExpr = { kind: "cond", test: withMeasure, then: measure, else: it, type: BIGINT };
  const given: IrExpr = {
    kind: "call",
    callee: { kind: "builtin", name: "given" },
    args: [
      {
        kind: "field",
        name: use.field.name,
        type: valueTypeOf(result.fields.get(use.field)!.ir.type)
      }
    ],
    type: BOOL
  };
  const off = falseValue(cond, x);
  return { kind: "cond", test: given, then: taken, else: off ?? it, type: BIGINT };
}

/**
 * A measure the writer knows before writing the field: a count (`len(items)`), or the plain
 * encoding's size of a byte array (`encodedSize(d, 0)` of `u8 d[]` is its length).
 */
function measureBeforeWrite(result: StructResult, use: Source): IrExpr | undefined {
  const m = use.measure;
  if (m.kind !== "call" || m.callee.kind !== "builtin") return undefined;
  if (m.callee.name === "len") return m;
  if (m.callee.name !== "encodedSize" || literalInt(m.args[1]!) !== 0n) return undefined;
  const f = result.fields.get(use.field)?.ir;
  if (!f || !isIrField(f)) return undefined;
  let t = f.type;
  while (t.kind === "layered") t = t.inner;
  if (t.kind !== "bytes") return undefined;
  return {
    kind: "call",
    callee: { kind: "builtin", name: "len" },
    args: [m.args[0]!],
    type: BIGINT
  };
}

/** The single value of `x` that makes `cond` false, if there is exactly one. */
function falseValue(cond: IrExpr, x: FieldResult): IrExpr | undefined {
  if (cond.kind !== "binary") return undefined;
  const isX = (e: IrExpr): boolean => {
    while (e.kind === "convert") e = e.operand;
    return e.kind === "field" && e.name === x.sym.name;
  };
  const unsigned = x.value.kind === "int" && !x.value.signed;
  let op = cond.op;
  let c: bigint | undefined;
  if (isX(cond.left)) c = literalInt(cond.right);
  else if (isX(cond.right)) {
    c = literalInt(cond.left);
    // `0 < n` is `n > 0`
    const flip: Record<string, string> = { "<": ">", ">": "<", "<=": ">=", ">=": "<=" };
    op = (flip[op] ?? op) as typeof op;
  }
  if (c === undefined) return undefined;
  // `n != c` is false only at c; `n > 0` / `n >= 1` on an unsigned field only at 0
  if (op === "!=" || (unsigned && ((op === ">" && c === 0n) || (op === ">=" && c === 1n))))
    return intLit(op === "!=" ? c : 0n);
  return undefined;
}

/** The declarations of a name that a use in `at` can refer to (not in an exclusive branch). */
function visibleFrom(cands: FieldResult[] | undefined, at: FieldSym): FieldResult[] {
  return (cands ?? []).filter(c => !exclusive(c.sym.frames, at.frames));
}

/**
 * `u32 offsets[n]  T items[n] at offsets[$index]`: `offsets` is derived as `offsets(items)`.
 */
function deriveElementOffsets(
  result: StructResult,
  list: ElementOffsets[],
  byName: Map<string, FieldResult[]>,
  fixedFields: Set<FieldSym>
): Set<FieldResult> {
  const out = new Set<FieldResult>();
  for (const eo of list) {
    const cands = byName.get(eo.target) ?? [];
    if (cands.length !== 1 || eo.field.frames.length || eo.array.length.kind !== "count") continue;
    const x = cands[0]!;
    if (x.sym.frames.length || x.ir.derive || !isIrField(x.ir) || fixedFields.has(x.sym)) continue;
    if (x.ir.placement || x.ir.from || x.ir.virtual || x.ir.hidden) continue;
    const t = x.ir.type;
    if (t.kind !== "bytes" && (t.kind !== "array" || !isIntType(valueTypeOf(t.element)))) continue;
    if (t.kind === "array" && coreType(t.element).kind !== "prim") continue;
    if (t.length.kind !== "count" || !irEqual(t.length.expr, eo.array.length.expr)) continue;
    // read only by the placement (a size or a condition on it would wait for layout)
    let uses = 0;
    visitStruct(result.ir, {
      expr: e => {
        if (e.kind === "field" && e.name === eo.target) uses++;
      }
    });
    if (uses !== 1) continue;
    x.ir.derive = eo.measure;
    x.ir.deriveKind = "auto";
    x.ir.input = "optional";
    x.deriveDisplay = printIrExpr(eo.measure);
    x.deriveSource = `element offsets of ${eo.field.name}`;
    if (eo.array.elementPlacement) eo.array.elementPlacement.givenBy = [x.sym.name];
    out.add(x);
  }
  return out;
}

/** A length source of one of `fields` (another source of the same count is preferred). */
function lenOfAny(src: Source, fields: Set<FieldResult>): boolean {
  if (src.kind !== "len") return false;
  for (const f of fields) if (f.sym === src.field) return true;
  return false;
}

/** `at sector * 0x800`: the placement constraint of a derived linear offset. */
function constrain(result: StructResult, src: Source, lin: { a: bigint; b: bigint }): void {
  const placement = (result.fields.get(src.field)?.ir as IrField | undefined)?.placement;
  const m = lin.a < 0n ? -lin.a : lin.a;
  if (placement && m > 1n)
    placement.constraint = {
      modulus: m.toString(),
      remainder: (((lin.b % m) + m) % m).toString()
    };
}

function deriveElementwise(
  result: StructResult,
  elementwise: Elementwise[],
  byName: Map<string, FieldResult[]>,
  fixedFields: Set<FieldSym>
): void {
  for (const ew of elementwise) {
    if (ew.member) continue;
    for (const x of visibleFrom(byName.get(ew.target), ew.field)) {
      if (x.ir.derive || !isIrField(x.ir) || x.ir.placement || x.ir.from || fixedFields.has(x.sym))
        continue;
      const t = coreType(x.ir.type);
      if (t.kind !== "bytes" && (t.kind !== "array" || !isIntType(valueTypeOf(t.element))))
        continue;
      if (!isPrefix(ew.field.frames, x.sym.frames, true)) continue;
      setDerived(x, ew.measure, `element lengths of ${ew.field.name}`);
      if (ew.use) result.derivingArgs.push({ use: ew.use.st, param: ew.use.param });
    }
  }
}

/**
 * A placement is `fixed` unless its offset is derived from the target's own position, uses a value
 * known only after layout, or has optional `?= offsetof(...)` fields (`givenBy`).
 */
function markFixedPlacements(
  fields: FieldResult[],
  ptrSlots: StructResult["ptrSlots"],
  byName: Map<string, FieldResult[]>
): void {
  const usesOffsetOf = (e: IrExpr, target: string): boolean => {
    let hit = false;
    walkExpr(e, x => {
      if (
        x.kind === "call" &&
        x.callee.kind === "builtin" &&
        x.callee.name === "offsetof" &&
        x.args[0]?.kind === "field" &&
        x.args[0].name === target
      )
        hit = true;
    });
    return hit;
  };
  // Whether a field's value is known only after layout, for a placement declared at `order`:
  // its formula uses a position (`offsetof`, `$offset`), or the size or bytes of a placed
  // target or of a field written after the placement (directly or through other such fields).
  // An offset using one can't be evaluated where the placement is written, so the target is laid
  // out and the offset checked afterwards.
  const placed = (r: FieldResult): boolean => {
    if (!isIrField(r.ir)) return false;
    if (r.ir.placement) return true;
    const t = coreType(r.ir.type);
    return t.kind === "array" && !!t.elementPlacement;
  };
  const measuredLate = (name: string, order: number): boolean =>
    (byName.get(name) ?? []).some(r => placed(r) || r.sym.order >= order);
  const isAfterLayout = (name: string, order: number, seen: Set<string>): boolean => {
    if (seen.has(name)) return false;
    seen.add(name);
    const derives: IrExpr[] = [];
    for (const r of byName.get(name) ?? [])
      if (r.ir.derive && r.ir.input !== "required") derives.push(r.ir.derive);
    for (const p of ptrSlots) if (p.ir.name === name && p.ir.derive) derives.push(p.ir.derive);
    return derives.some(d => {
      let hit = false;
      walkExpr(d, x => {
        if (hit) return;
        if (x.kind === "call" && x.callee.kind === "builtin" && !x.argType) {
          if (POSITION_BUILTINS.has(x.callee.name)) hit = true;
          else if (EXTENT_BUILTINS.has(x.callee.name))
            hit = x.args.some(
              a =>
                someExpr(a, y => y.kind === "this") ||
                [...fieldRefs(a)].some(n => measuredLate(n, order))
            );
        } else if (x.kind === "builtinValue" && (x.name === "offset" || x.name === "end")) {
          hit = true;
        } else if (x.kind === "field" && isAfterLayout(x.name, order, seen)) hit = true;
      });
      return hit;
    });
  };
  const candidates: { ir: IrField; order: number }[] = [];
  for (const f of fields) if (isIrField(f.ir)) candidates.push({ ir: f.ir, order: f.sym.order });
  for (const p of ptrSlots) candidates.push({ ir: p.ir, order: p.owner.order });

  for (const { ir, order } of candidates) {
    // Elements placed one by one: laid out when their offset is known only after layout.
    const arr = coreType(ir.type);
    const ep = arr.kind === "array" ? arr.elementPlacement : undefined;
    if (ep && !ep.givenBy && ep.ownership !== "ref") {
      if ([...fieldRefs(ep.offset)].some(n => isAfterLayout(n, order, new Set())))
        ep.laidOut = true;
      else delete ep.laidOut;
    }
    if (!ir.placement) continue;
    if (ir.placement.trailer) {
      ir.placement.fixed = false;
      continue;
    }
    const refs = fieldRefs(ir.placement.offset);
    // Connect `?= expr` optional offset fields referencing `offsetof(thisField)` to `givenBy`.
    for (const n of refs) {
      for (const r of byName.get(n) ?? []) {
        if (r.ir.input === "optional" && r.ir.derive && usesOffsetOf(r.ir.derive, ir.name)) {
          ir.placement.givenBy = [...new Set([...(ir.placement.givenBy ?? []), r.sym.name])];
        }
      }
    }
    if (ir.placement.givenBy) {
      ir.placement.fixed = false;
      continue;
    }
    const hasDerivedOffset = [...refs].some(n => {
      if (ptrSlots.some(p => p.ir.name === n && p.ir.derive && usesOffsetOf(p.ir.derive, ir.name)))
        return true;
      const decls = byName.get(n);
      return (
        !!decls &&
        decls.length > 0 &&
        decls.every(
          r => !!r.ir.derive && r.ir.input === "absent" && usesOffsetOf(r.ir.derive, ir.name)
        )
      );
    });
    ir.placement.fixed =
      !hasDerivedOffset && ![...refs].some(n => isAfterLayout(n, order, new Set()));
  }
}

/** Builtins giving a position, known once the layout is done. */
const POSITION_BUILTINS = new Set(["offsetof", "offsets"]);
/** Builtins measuring a field's encoding, known once that field is written. */
const EXTENT_BUILTINS = new Set(["sizeof", "encodedSize", "bytesof", "encode", "written"]);

/** A variable-size derived value that depends on a position would move what it points at. */
function reportLayoutCycles(
  el: Elaborator,
  ctx: Ctx,
  result: StructResult,
  fields: FieldResult[],
  byName: Map<string, FieldResult[]>
): void {
  const dependsOnPosition = (f: FieldResult, seen: Set<FieldResult>): boolean => {
    if (!f.ir.derive || seen.has(f)) return false;
    seen.add(f);
    let dep = false;
    walkExpr(f.ir.derive, e => {
      if (e.kind === "call" && e.callee.kind === "builtin" && e.callee.name === "offsetof")
        dep = true;
      if (e.kind === "field")
        for (const o of byName.get(e.name) ?? [])
          if (o !== f && dependsOnPosition(o, seen)) dep = true;
    });
    return dep;
  };
  // A size or length computed from the position of the field itself or a later one.
  const laterOffset = (
    e: IrExpr,
    from: FieldResult,
    seen: Set<FieldResult>
  ): string | undefined => {
    let hit: string | undefined;
    walkExpr(e, x => {
      if (hit) return;
      if (x.kind === "call" && x.callee.kind === "builtin" && x.callee.name === "offsetof") {
        const a = x.args[0];
        const target = a?.kind === "field" ? visibleFrom(byName.get(a.name), from.sym) : [];
        if (
          target.some(
            t => t.sym.order > from.sym.order || (isIrField(t.ir) && t.ir.placement !== undefined)
          )
        )
          hit = a!.kind === "field" ? a.name : undefined;
      }
      if (x.kind === "field")
        for (const o of byName.get(x.name) ?? []) {
          if (seen.has(o) || !o.ir.derive || o.ir.input === "required") continue;
          seen.add(o);
          hit ??= laterOffset(o.ir.derive, from, seen);
        }
    });
    return hit;
  };
  // An argument of a struct-typed field computed from that field's own size or encoding.
  const selfMeasure = (e: IrExpr, f: FieldResult, seen: Set<FieldResult>): boolean => {
    let hit = false;
    walkExpr(e, x => {
      if (hit) return;
      if (
        x.kind === "call" &&
        x.callee.kind === "builtin" &&
        EXTENT_MEASURES.has(x.callee.name) &&
        x.callee.name !== "offsetof" &&
        x.args[0]?.kind === "field" &&
        x.args[0].name === f.sym.name
      )
        hit = true;
      if (x.kind === "field")
        for (const o of visibleFrom(byName.get(x.name), f.sym)) {
          if (seen.has(o) || !o.ir.derive || o.ir.input === "required") continue;
          seen.add(o);
          if (selfMeasure(o.ir.derive, f, seen)) hit = true;
        }
    });
    return hit;
  };
  for (const f of fields) {
    if (!isIrField(f.ir)) continue;
    const st = coreType(f.ir.type);
    if (st.kind !== "struct") continue;
    if (st.args.slice(1).some(a => selfMeasure(a, f, new Set()))) {
      el.report(
        ctx,
        f.sym.nameSpan,
        "layout-cycle",
        `An argument of '${f.sym.name}' is computed from its own size or encoding, which depends on that argument. Drop the formula: the argument is derived where the struct measures it.`
      );
    }
  }
  for (const f of fields) {
    if (!isIrField(f.ir) || f.ir.from) continue;
    for (const e of sizeExprs(f.ir.type)) {
      const later = laterOffset(e, f, new Set());
      if (!later) continue;
      el.report(
        ctx,
        f.sym.nameSpan,
        "layout-cycle",
        later === f.sym.name
          ? `The size of '${f.sym.name}' is computed from its own position, which the layout decides once its size is known. Make the offset an input.`
          : `The size of '${f.sym.name}' is computed from the position of '${later}', which its own size moves. Make one of them an input.`
      );
      break;
    }
  }
  // A condition reading a position the layout decides (`u8 o  if (o > 1) { u8 x }  u8 s at o`):
  // the writer evaluates it where the block is, before the layout it decides.
  const conds = new Map<IrMember, { first: FieldResult; span: Span }>();
  for (const f of fields) {
    if (!isIrField(f.ir)) continue;
    const frames = irFrames(result.ir.members, f.ir) ?? [];
    frames.forEach((fr, i) => {
      if (conds.has(fr.member)) return;
      const ast = f.sym.frames.length === frames.length ? f.sym.frames[i]?.member : undefined;
      const at = ast?.kind === "IfMember" ? ast.condition : ast?.discriminant;
      conds.set(fr.member, { first: f, span: at?.span ?? f.sym.nameSpan });
    });
  }
  for (const [m, { first, span }] of conds) {
    const cond =
      m.kind === "block" ? m.condition : m.kind === "switch" ? m.discriminant : undefined;
    const later = cond && laterOffset(cond, first, new Set());
    if (!later) continue;
    el.report(
      ctx,
      span,
      "layout-cycle",
      `This condition reads the position of '${later}', which the layout decides after the condition has chosen what is written. Make the offset an input (\`@fixed\`).`
    );
  }
  const laterMeasure = (
    e: IrExpr,
    from: FieldResult,
    seen: Set<FieldResult>
  ): string | undefined => {
    let hit: string | undefined;
    walkExpr(e, x => {
      if (hit) return;
      if (x.kind === "builtinValue" && x.name === "end") hit = "$end";
      if (x.kind === "call" && x.callee.kind === "builtin" && EXTENT_MEASURES.has(x.callee.name)) {
        const a = x.args[0];
        if (a?.kind === "this") hit = "this";
        else if (a?.kind === "field") {
          const t = visibleFrom(byName.get(a.name), from.sym);
          if (t.some(o => o.sym.order >= from.sym.order || (isIrField(o.ir) && o.ir.placement)))
            hit = a.name;
        }
      }
      if (x.kind === "field")
        for (const o of visibleFrom(byName.get(x.name), from.sym)) {
          if (seen.has(o) || !o.ir.derive || o.ir.input === "required") continue;
          seen.add(o);
          hit ??= laterMeasure(o.ir.derive, from, seen);
        }
    });
    return hit;
  };
  for (const f of fields) {
    if (!f.ir.derive || f.ir.input === "required" || !isIrField(f.ir)) continue;
    if (f.ir.type.kind !== "layered" || !f.ir.type.layers.some(l => l.kind === "via")) continue;
    const later = laterMeasure(f.ir.derive, f, new Set([f]));
    if (!later) continue;
    el.report(
      ctx,
      f.sym.nameSpan,
      "layout-cycle",
      `'${f.sym.name}' goes through a codec, so its encoded size depends on its value, which measures ${later.startsWith("$") || later === "this" ? later : `'${later}'`} (not written yet). Use \`.length\` of the data (known before it is written), compute it from earlier fields, or make it an input.`
    );
  }
  // Variable-width extern length fields measuring later content: pre-encode that content before writing the length.
  markPreEncodeTargets(result, el, ctx, fields, byName);
  for (const f of fields) {
    if (!f.ir.derive || !isIrField(f.ir)) continue;
    if (el.staticSize(f.type) !== undefined) continue;
    if (dependsOnPosition(f, new Set())) {
      el.report(
        ctx,
        f.sym.nameSpan,
        "layout-cycle",
        `'${f.sym.name}' has a variable size but is derived from a position: its own size would move what it points at. Use a fixed-size type.`
      );
    }
  }
}

function markPreEncodeTargets(
  result: StructResult,
  el: Elaborator,
  ctx: Ctx,
  fields: FieldResult[],
  byName: Map<string, FieldResult[]>
): void {
  const sizeBlockByField = new Map<IrField, IrBlock>();
  const scanBlocks = (ms: readonly IrMember[]) => {
    for (const m of ms) {
      if (m.kind === "block") {
        scanBlocks(m.members);
        if (m.else) scanBlocks(m.else);
        if (m.layers[0]?.kind === "size") {
          for (const child of m.members) {
            if (child.kind === "field") sizeBlockByField.set(child, m);
          }
        }
      } else if (m.kind === "switch") {
        for (const c of m.cases) scanBlocks(c.members);
        if (m.default) scanBlocks(m.default);
      }
    }
  };
  scanBlocks(result.ir.members);

  // The block or switch whose member list holds each member (undefined: the struct's own list).
  const parentOf = new Map<IrMember, IrBlock | IrSwitch | undefined>();
  const scanParents = (ms: readonly IrMember[], parent: IrBlock | IrSwitch | undefined) => {
    for (const m of ms) {
      parentOf.set(m, parent);
      if (m.kind === "block") {
        scanParents(m.members, m);
        if (m.else) scanParents(m.else, m);
      } else if (m.kind === "switch") {
        for (const c of m.cases) scanParents(c.members, m);
        if (m.default) scanParents(m.default, m);
      }
    }
  };
  scanParents(result.ir.members, undefined);
  /**
   * What to pre-encode for target `t` of variable-width field `f`: `t` itself when it sits in a
   * member list that holds `f` (or a block around `f`), else the outermost block around `t` that
   * does (`if (c) { uleb128 n }  if (c) { u8 d[] @size(n) }` pre-encodes the second block).
   * Writers pre-encode a list's marked members before writing any of them.
   */
  const hoisted = (f: IrField, t: IrField | IrBlock): IrField | IrBlock | IrSwitch => {
    const around = new Set<IrMember | undefined>([undefined]);
    for (let p = parentOf.get(f); p; p = parentOf.get(p)) around.add(p);
    let a: IrMember = t;
    while (!around.has(parentOf.get(a))) a = parentOf.get(a)!;
    return a as IrField | IrBlock | IrSwitch;
  };
  const allFields = (ms: readonly IrMember[]): IrField[] =>
    ms.flatMap(m =>
      m.kind === "field"
        ? [m]
        : m.kind === "block"
          ? [...allFields(m.members), ...allFields(m.else ?? [])]
          : m.kind === "switch"
            ? [...m.cases.flatMap(c => allFields(c.members)), ...allFields(m.default ?? [])]
            : []
    );

  const dependsOnOuterPosition = (e: IrExpr): boolean => {
    let hit = false;
    walkExpr(e, x => {
      if (x.kind === "builtinValue" && (x.name === "offset" || x.name === "end")) hit = true;
      if (x.kind === "call" && x.callee.kind === "builtin" && x.callee.name === "offsetof")
        hit = true;
    });
    return hit;
  };
  const fieldDependsOnOuterPos = (ir: IrField): boolean => {
    if (ir.placement || ir.from) return true;
    if (ir.derive && dependsOnOuterPosition(ir.derive)) return true;
    return false;
  };

  for (const f of fields) {
    if (!f.ir.derive || f.ir.input === "required" || !isIrField(f.ir)) continue;
    if (f.ir.type.kind === "layered" && f.ir.type.layers.some(l => l.kind === "via")) continue;
    if (coreType(f.type).kind !== "extern" || el.staticSize(f.type) !== undefined) continue;
    const targets: FieldResult[] = [];
    const seen = new Set<FieldResult>([f]);
    const collect = (e: IrExpr): void => {
      walkExpr(e, x => {
        if (
          x.kind === "call" &&
          x.callee.kind === "builtin" &&
          EXTENT_MEASURES.has(x.callee.name) &&
          x.callee.name !== "offsetof"
        ) {
          const a = x.args[0];
          if (a?.kind === "field") {
            for (const o of visibleFrom(byName.get(a.name), f.sym)) {
              if (o.sym.order > f.sym.order) targets.push(o);
            }
          }
        }
        if (x.kind === "field") {
          for (const o of visibleFrom(byName.get(x.name), f.sym)) {
            if (!seen.has(o) && o.ir.derive && o.ir.input !== "required") {
              seen.add(o);
              collect(o.ir.derive);
            }
          }
        }
      });
    };
    collect(f.ir.derive);
    if (!targets.length) continue;
    const blockTargets = new Set<IrBlock>();
    const fieldTargets = new Set<IrField>();
    for (const t of targets) {
      if (!isIrField(t.ir)) continue;
      const b = sizeBlockByField.get(t.ir);
      const target =
        b && b.layers[0]?.kind === "size" && fieldRefs(b.layers[0].size).has(f.sym.name) ? b : t.ir;
      // (a switch can't be pre-encoded: there, the target is pre-encoded in its case)
      const h = hoisted(f.ir, target);
      const pre = h.kind === "switch" ? target : h;
      if (pre.kind === "block") blockTargets.add(pre);
      else fieldTargets.add(pre);
    }
    for (const b of blockTargets) {
      const bad = allFields([b]).some(fieldDependsOnOuterPos);
      if (bad) {
        el.report(
          ctx,
          f.sym.nameSpan,
          "layout-cycle",
          `'${f.sym.name}' has variable width and measures a block that depends on offsets.`
        );
      } else {
        b.preEncode = true;
      }
    }
    for (const t of fieldTargets) {
      if (fieldDependsOnOuterPos(t)) {
        el.report(
          ctx,
          f.sym.nameSpan,
          "layout-cycle",
          `'${f.sym.name}' has variable width and measures '${t.name}', which depends on positions.`
        );
      } else {
        t.preEncode = true;
      }
    }
  }
}

/**
 * The layer arguments that decide how many bytes a value of `t` takes inline.
 */
function sizeExprs(t: IrType): IrExpr[] {
  const out: IrExpr[] = [];
  if (t.kind === "layered") {
    for (const l of t.layers) {
      if (l.kind === "size") out.push(l.size);
      else if (l.kind === "padBefore" || l.kind === "padAfter") out.push(l.count);
    }
    out.push(...sizeExprs(t.inner));
  } else if (t.kind === "transform") out.push(...sizeExprs(t.inner));
  return out;
}

/** An integer field behind an `as` with an inverse (written back through it). */
function transformDerivable(x: FieldResult, fixedFields: Set<FieldSym>): boolean {
  if (fixedFields.has(x.sym)) return false;
  if (!isIrField(x.ir) || x.ir.placement || x.ir.from || x.ir.input !== "required") return false;
  let t = x.ir.type;
  if (t.kind === "layered") t = t.inner;
  if (t.kind !== "transform" || !t.write) return false;
  let inner = t.inner;
  if (inner.kind === "layered") inner = inner.inner;
  return inner.kind === "prim" && isIntType(x.value);
}

function derivable(x: FieldResult, fixedFields: Set<FieldSym>): boolean {
  if (fixedFields.has(x.sym)) return false;
  if (isIrField(x.ir)) {
    let t = x.ir.type;
    if (t.kind === "layered") t = t.inner;
    // integers and integer-valued extern types (varints); not transforms, arrays or placements
    if (t.kind !== "prim" && t.kind !== "extern" && t.kind !== "dynInt") return false;
    if (x.ir.placement || x.ir.from) return false;
  }
  return isIntType(x.value);
}

/** `lens[$index]` (possibly converted): the per-element length array `lens`. */
function elementwiseTarget(e: IrExpr): string | undefined {
  while (e.kind === "convert") e = e.operand;
  if (e.kind !== "index" || e.object.kind !== "field") return undefined;
  let i = e.index;
  while (i.kind === "convert") i = i.operand;
  return i.kind === "builtinValue" && i.name === "index" ? e.object.name : undefined;
}

/** `entries[$index].size` (possibly converted): the array `entries` and the member `size`. */
function elementwiseMember(e: IrExpr): { target: string; member: string } | undefined {
  while (e.kind === "convert") e = e.operand;
  if (e.kind !== "member") return undefined;
  const target = elementwiseTarget(e.object);
  return target ? { target, member: e.name } : undefined;
}

/**
 * B4: a count or length stored in another struct (`H h  T arr[h.count]`, `u8[entries[$index].size]
 * files[n]`, `B(hs[$index].len) bs[n]`): the member is filled in by this struct when the input
 * leaves it out (applied by `applyMemberFills` once every struct is lowered).
 */
function collectMemberFills(
  result: StructResult,
  sources: Source[],
  elementwise: Elementwise[],
  byName: Map<string, FieldResult[]>
): void {
  const holderOf = (name: string): FieldResult | undefined => {
    const hs = byName.get(name) ?? [];
    return hs.length === 1 && !hs[0]!.sym.frames.length ? hs[0] : undefined;
  };
  for (const src of sources) {
    if (src.kind !== "len" && src.kind !== "size") continue;
    if (src.field.frames.length) continue;
    // `h.count` (with a coefficient: `h.count * 2`), as a stand-in variable
    let access: Extract<IrExpr, { kind: "member" }> | undefined;
    const stub = mapExpr(src.expr, e => {
      if (e.kind !== "member" || e.object.kind !== "field" || access) return e;
      access = e;
      return { kind: "field", name: "\0member", type: e.type };
    });
    const lin = access && linear(stub);
    if (!access || !lin?.x || lin.x.name !== "\0member" || lin.a === 0n) continue;
    const holder = holderOf((access.object as { name: string }).name);
    // the measure must be known before the holder is written
    const pre = src.kind === "len" ? src.measure : measureBeforeWrite(result, src);
    if (!holder || !pre) continue;
    result.memberFills.push({
      holder,
      member: access.name,
      value: invertLinear(lin, pre),
      each: false
    });
  }
  for (const ew of elementwise) {
    if (!ew.member || ew.field.frames.length) continue;
    const holder = holderOf(ew.target);
    if (holder)
      result.memberFills.push({ holder, member: ew.member, value: ew.measure, each: true });
  }
}

/**
 * Applies the member fills of every struct (B4): the member becomes an optional input of its
 * struct (required where nothing fills it), and the holder field fills it in on write. Only an
 * unconditional integer member that is an input of its own struct qualifies.
 */
export function applyMemberFills(results: Iterable<StructResult>): void {
  const all = [...results];
  const byId = new Map(all.map(r => [r.ir.id, r]));
  for (const r of all) {
    for (const fill of r.memberFills) {
      const hir = fill.holder.ir as IrField;
      let t = coreType(hir.type);
      if (fill.each) {
        if (t.kind !== "array") continue;
        t = coreType(t.element);
      }
      if (t.kind !== "struct") continue;
      const owner = byId.get(t.struct);
      const m = owner && [...owner.fields.values()].find(f => f.sym.name === fill.member);
      const ownerFixed = owner
        ? new Set(
            [...owner.fields.values()]
              .filter(f => f.sym.decl.attrs.some(a => a.name.name === "fixed"))
              .map(f => f.sym)
          )
        : new Set<FieldSym>();
      if (!m || m.sym.frames.length || !derivable(m, ownerFixed) || m.ir.derive) continue;
      if (m.ir.input !== "required" || (isIrField(m.ir) && m.ir.hidden)) continue;
      const it: IrExpr = { kind: "convert", operand: { kind: "it", type: m.value }, type: BIGINT };
      m.ir.derive = it;
      m.ir.deriveKind = "auto";
      m.ir.input = "optional";
      m.deriveDisplay = "filled in by the struct using it";
      m.deriveSource = `${r.name}.${fill.holder.sym.name}`;
      const fills = (hir.memberFills ??= []);
      if (!fills.some(f => f.member === fill.member))
        fills.push({
          member: fill.member,
          value: fill.value,
          ...(fill.each ? { each: true as const } : {})
        });
    }
  }
}

/**
 * True if the branches `a` are the first of `b`. With `sameGuard`, also the same branch of an
 * `if` with a structurally identical condition (two blocks under the same guard:
 * `if (v >= 1) { u8 n }  …  if (v >= 1) { u8 d[n] }`), for lengths and sizes. (An offset used
 * under the same guard stays fixed: deriving it would move the targets of existing files.)
 */
function isPrefix(a: FieldSym["frames"], b: FieldSym["frames"], sameGuard = false): boolean {
  if (a.length > b.length) return false;
  return a.every((f, i) => sameFrame(f, b[i]!, sameGuard));
}

function sameFrame(a: CondFrame, b: CondFrame, sameGuard: boolean): boolean {
  if (a.branch !== b.branch) return false;
  if (a.member === b.member) return true;
  if (!sameGuard) return false;
  const ca = a.member.kind === "IfMember" ? a.member.condition : undefined;
  const cb = b.member.kind === "IfMember" ? b.member.condition : undefined;
  return !!ca && !!cb && exprKey(ca) === exprKey(cb);
}

/**
 * `@size(n) { u8 x  u8 y[] }`: a block's size is the sum of its fields' sizes, when it holds only
 * named inline fields (the innermost layer; `n` is then derived like a field's `@size`).
 */
function blockSizeSources(result: StructResult, fields: FieldResult[]): Source[] {
  const out: Source[] = [];
  const symOf = new Map(fields.map(f => [f.ir, f]));
  const visit = (ms: readonly IrMember[]): void => {
    for (const m of ms) {
      if (m.kind === "block") {
        visit(m.members);
        if (m.else) visit(m.else);
        const l = m.layers[0];
        if (!l || l.kind !== "size" || !m.members.length) continue;
        const inline = m.members.every(
          x => x.kind === "field" && !x.placement && !x.from && !x.virtual && symOf.has(x)
        );
        if (!inline) continue;
        const parts = (m.members as IrField[]).map((x): IrExpr =>
          call("sizeof", [{ kind: "field", name: x.name, type: symOf.get(x)!.value }])
        );
        const measure = parts.reduce((a, b): IrExpr => ({
          kind: "binary",
          op: "+",
          left: a,
          right: b,
          type: BIGINT
        }));
        const first = symOf.get(m.members[0] as IrField)!;
        out.push({
          kind: "size",
          field: first.sym,
          expr: l.size,
          measure,
          key: `block:${first.sym.name}`,
          describe: `size of the block starting at ${first.sym.name}`
        });
      } else if (m.kind === "switch") {
        for (const c of m.cases) visit(c.members);
        if (m.default) visit(m.default);
      }
    }
  };
  visit(result.ir.members);
  return out;
}

function collectSources(
  el: Elaborator,
  result: StructResult,
  fields: FieldResult[],
  elementwise: Elementwise[],
  offsets: ElementOffsets[]
): Source[] {
  const out: Source[] = [];
  for (const ps of result.ptrSlots) {
    const ptrFe: IrExpr = {
      kind: "field",
      name: ps.ir.name,
      type: valueTypeOf(ps.ir.type, undefined, el.externValueType)
    };
    sizeSources(ps.owner, ps.ir, ptrFe, out);
    if (ps.ir.placement && !ps.ir.placement.trailer) {
      out.push({
        kind: "at",
        field: ps.owner,
        expr: ps.ir.placement.offset,
        measure: call("offsetof", [ptrFe]),
        key: `off:${ps.ir.name}`,
        describe: `offset of ${ps.owner.name}`
      });
    }
  }
  for (const f of fields) {
    if (!isIrField(f.ir) || !f.sym.name) continue;
    const ir = f.ir;
    const fe: IrExpr = { kind: "field", name: f.sym.name, type: f.value };
    sizeSources(f.sym, ir, fe, out);
    const own = coreType(ir.type);
    if (own.kind === "array" && own.elementPlacement && own.length.kind === "count") {
      const target = elementwiseTarget(own.elementPlacement.offset);
      if (target)
        offsets.push({
          field: f.sym,
          array: own,
          target,
          measure: call("offsets", [fe], { kind: "array", element: BIGINT })
        });
    }
    const core = coreType(ir.type);
    if (core.kind === "array") {
      const elt = coreType(core.element);
      if ((elt.kind === "array" || elt.kind === "bytes") && elt.length.kind === "count") {
        const target = elementwiseTarget(elt.length.expr);
        const member = target ? undefined : elementwiseMember(elt.length.expr);
        if (target || member)
          elementwise.push({
            field: f.sym,
            target: target ?? member!.target,
            ...(member ? { member: member.member } : {}),
            measure: call("lengths", [fe], { kind: "array", element: BIGINT })
          });
      }
    }
    if (
      (core.kind === "array" || core.kind === "bytes" || core.kind === "string") &&
      core.length.kind === "count"
    ) {
      let measure = call("len", [fe]);
      if (core.kind === "string") {
        const unit = core.unit;
        const bytes = call("encodedLength", [
          fe,
          intLit(unit),
          { kind: "literal", value: { kind: "string", value: core.encoding }, type: STRING }
        ]);
        measure =
          unit === 1
            ? bytes
            : { kind: "binary", op: "/", left: bytes, right: intLit(unit), type: BIGINT };
      }
      out.push({
        kind: "len",
        field: f.sym,
        expr: core.length.expr,
        measure,
        key: `len:${f.sym.name}`,
        describe: `${core.kind === "string" ? "length" : "element count"} of ${f.sym.name}`,
        ...(core.kind === "string" ? { string: core } : {})
      });
    }
    if (ir.placement && !ir.placement.trailer) {
      out.push({
        kind: "at",
        field: f.sym,
        expr: ir.placement.offset,
        measure: call("offsetof", [fe]),
        key: `off:${f.sym.name}`,
        describe: `offset of ${f.sym.name}`
      });
    }
    if (!(ir.placement?.nullWhen && !ir.placement.emptyIsNull)) {
      argumentSources(el, result, f, ir, fe, out);
    }
    if (
      core.kind === "array" &&
      !(core.elementPlacement?.nullWhen && !core.elementPlacement.emptyIsNull)
    ) {
      elementArgumentSources(el, result, f, ir, fe, elementwise);
    }
  }
  return out;
}

function sizeSources(field: FieldSym, ir: IrField, fe: IrExpr, out: Source[]): void {
  const layers: IrLayer[] = ir.type.kind === "layered" ? ir.type.layers : [];
  layers.forEach((l, i) => {
    if (l.kind !== "size") return;
    const insideVia = layers.slice(i + 1).some(x => x.kind === "via");
    const outsideVia = layers.slice(0, i).some(x => x.kind === "via");
    out.push({
      kind: "size",
      field,
      expr: l.size,
      measure: call("encodedSize", [fe, intLit(i)]),
      key: sizeKey(ir.name, layers, i),
      describe: insideVia
        ? `decoded size of ${field.name}`
        : outsideVia
          ? `on-disk size of ${field.name}`
          : `size of ${field.name}`
    });
  });
}

/**
 * `Blob(len) c`: `len` is derived through Blob's own derivation of its parameter.
 */
function argumentSources(
  el: Elaborator,
  _result: StructResult,
  f: FieldResult,
  ir: IrField,
  fe: IrExpr,
  out: Source[]
): void {
  const c = argumentCallee(el, ir.type);
  if (!c) return;
  const { inst, callee, st } = c;
  for (let idx = 0; idx < inst.sym.params.length; idx++) {
    const p = inst.sym.params[idx]!;
    const arg = st.args[idx + 1];
    const d = callee.paramDerivations.get(p.name);
    if (!arg || !d) continue;
    const measure = argumentMeasure(callee, st, d, fe);
    if (!measure) continue;
    out.push({
      kind: "arg",
      field: f.sym,
      expr: arg,
      measure,
      key: `arg:${f.sym.name}:${p.name}`,
      describe: `argument ${p.name} of ${f.sym.name}`,
      use: { st, param: p.name }
    });
  }
}

/**
 * `u8 lens[n]  Blob(lens[$index]) bs[n]`: `lens` is derived element-wise through Blob's own
 * derivation of its parameter, as `map(bs, b => …)`.
 */
function elementArgumentSources(
  el: Elaborator,
  _result: StructResult,
  f: FieldResult,
  ir: IrField,
  fe: IrExpr,
  out: Elementwise[]
): void {
  const arr = coreType(ir.type);
  if (arr.kind !== "array" || f.value.kind !== "array") return;
  const c = argumentCallee(el, arr.element);
  if (!c) return;
  const { inst, callee, st } = c;
  const elType = f.value.element;
  const param = "el";
  const x: IrExpr = { kind: "lambdaParam", name: param, type: elType };
  inst.sym.params.forEach((p, idx) => {
    const arg = st.args[idx + 1];
    // `B(lens[$index])`, or through a member of another array's elements (`B(hs[$index].len)`, B4)
    const target = arg && elementwiseTarget(arg);
    const member = arg && !target ? elementwiseMember(arg) : undefined;
    const d = callee.paramDerivations.get(p.name);
    if ((!target && !member) || !d || containsIt(d)) return;
    const body = argumentMeasure(callee, st, d, x);
    // the other arguments it reads must be the same for every element
    let perElement = false;
    if (body) walkExpr(body, e => (perElement ||= e.kind === "builtinValue"));
    if (!body || perElement) return;
    out.push({
      field: f.sym,
      target: target ?? member!.target,
      ...(member ? { member: member.member } : {}),
      measure: call("map", [fe, { kind: "lambda", param, body, type: elType }], {
        kind: "array",
        element: BIGINT
      }),
      use: { st, param: p.name }
    });
  });
}

/** The struct a field of type `t` holds. */
function argumentCallee(
  el: Elaborator,
  t: IrType
):
  | {
      inst: NonNullable<ReturnType<Elaborator["instancesById"]["get"]>>;
      callee: StructResult;
      st: Extract<IrType, { kind: "struct" }>;
    }
  | undefined {
  const st = coreType(t);
  if (st.kind !== "struct") return undefined;
  const inst = el.instancesById.get(st.struct);
  if (!inst) return undefined;
  const needed = !inst.typeArgs.length && inst.sym.params.some(p => !p.bound);
  const callee = el.results.get(st.struct) ?? (needed ? el.structResult(inst.sym) : undefined);
  if (!callee?.done) return undefined;
  return { inst, callee, st };
}

/**
 * The callee's derivation `d` of a parameter, measured through `object` (the caller's value of
 * the struct); undefined when it measures positions or sizes, or reads what the caller can't give.
 */
function argumentMeasure(
  callee: StructResult,
  st: Extract<IrType, { kind: "struct" }>,
  d: IrExpr,
  object: IrExpr
): IrExpr | undefined {
  let ok = true;
  const types = new Map(
    [...callee.fields.values()]
      .filter(r => isIrField(r.ir))
      .map(r => [r.sym.name, (r.ir as IrField).type])
  );
  const dv = mapExpr(d, e => {
    if (e.kind !== "call" || e.callee.kind !== "builtin" || e.callee.name !== "encodedSize")
      return e;
    const [a, k] = e.args;
    const t = a?.kind === "field" ? types.get(a.name) : undefined;
    const inner = t?.kind === "layered" ? t.inner : t;
    return a && inner?.kind === "bytes" && literalInt(k!) === 0n ? call("len", [a]) : e;
  });
  walkExpr(dv, e => {
    if (e.kind === "call" && e.callee.kind === "builtin" && EXTENT_MEASURES.has(e.callee.name))
      ok = false;
  });
  const measure = mapExpr(dv, e => {
    if (e.kind === "field") return { kind: "member", object, name: e.name, type: e.type };
    if (e.kind === "param") {
      const i = callee.ir.params.findIndex(q => q.name === e.name);
      const a = i >= 0 ? st.args[i] : undefined;
      if (a) return a;
      ok = false;
    }
    if (e.kind === "builtinValue") ok = false;
    return e;
  });
  return ok ? measure : undefined;
}

/** Sizes measured through a run of size layers are the same value. */
function sizeKey(field: string, layers: IrLayer[], i: number): string {
  let k = i;
  while (k < layers.length && layers[k]!.kind === "size") k++;
  return `size:${field}:${k}`;
}

function measureKey(e: IrExpr, fields: Map<string, IrType>): string | undefined {
  if (e.kind !== "call" || e.callee.kind !== "builtin") return undefined;
  const a0 = e.args[0];
  if (!a0 || a0.kind !== "field") return undefined;
  const name = a0.name;
  const t = fields.get(name);
  const layers = t && t.kind === "layered" ? t.layers : [];
  switch (e.callee.name) {
    case "len":
    case "encodedLength":
      return `len:${name}`;
    case "offsetof":
      return `off:${name}`;
    case "sizeof":
      return sizeKey(name, layers, layers.length);
    case "encodedSize": {
      const i = literalInt(e.args[1]!);
      return i === undefined ? undefined : sizeKey(name, layers, Number(i));
    }
  }
  return undefined;
}

/** Samples an explicit formula for `x` against the read-side source that uses it. */
function analyzeFormula(
  el: Elaborator,
  ctx: Ctx,
  x: FieldResult,
  formula: IrExpr,
  src: Source
): void {
  const types = new Map<string, IrType>();
  if (ctx.struct) for (const [f, t] of ctx.fieldTypes) types.set(f.name, t.ir);
  if (!dependsOnlyOnMeasure(formula, src.key, types)) return;
  const evalAt = (e: IrExpr, v: bigint) =>
    evalIr(e, { call: c => (measureKey(c, types) === src.key ? v : undefined) });
  const evalRead = (xv: bigint) =>
    evalIr(src.expr, { field: n => (n === x.sym.name ? xv : undefined) });
  // only measures some value of the field can produce count (`ids[p * 2]` only has even lengths)
  const lin = linear(src.expr);
  const reachable = (v: bigint): boolean => {
    if (!lin || !lin.x || lin.a === 0n) return true;
    const d = v - lin.b;
    return d % lin.a === 0n && d / lin.a >= 0n;
  };
  let matches = 0;
  let mismatches = 0;
  let firstBad: bigint | undefined;
  for (const v of SAMPLES) {
    if (!reachable(v)) continue;
    const xv = evalAt(formula, v);
    if (typeof xv !== "bigint") return;
    const ev = evalRead(xv);
    if (typeof ev !== "bigint") return;
    // a string's measure is in bytes, its length in code units; reading more units than it has
    // reads its NUL padding, the same text (B13)
    const unit = BigInt(src.string?.unit ?? 1);
    if (v % unit !== 0n) continue;
    const back = ev * unit;
    if (back === v || (src.string && !src.string.exact && back > v)) matches++;
    else {
      mismatches++;
      if (firstBad === undefined && v > 0n) firstBad = v;
    }
  }
  const file = ctx.module.file;
  const clause = x.sym.decl.clauses.spans.formula;
  const span = clause ?? x.sym.nameSpan;
  const removeFix = clause
    ? [removalFix("Remove the formula", file, widenLeft(file, clause), true)]
    : [];
  const readAs: Related[] = [
    { file, span: src.field.nameSpan, message: `'${x.sym.name}' is read as the ${src.describe}` }
  ];
  const what = src.kind === "len" ? "elements" : src.kind === "at" ? "offset" : "bytes";
  if (mismatches && matches <= 1) {
    el.report(
      ctx,
      span,
      "contradictory-formula",
      `This formula can never agree with how '${x.sym.name}' is read (${src.describe}): writing ${firstBad ?? 1n} ${what} would read back differently.`,
      { related: readAs }
    );
    return;
  }
  if (mismatches) {
    el.report(
      ctx,
      span,
      "formula-mismatch",
      `This formula agrees with how '${x.sym.name}' is read only for some values: e.g. ${firstBad} ${what} would read back differently.`,
      { related: readAs }
    );
    return;
  }
  // consistent: redundant (equal to the derived value) or lossy (read side not injective)
  if (lin && lin.x && lin.x.name === x.sym.name && lin.a !== 0n) {
    const auto = invertLinear(lin, src.measure);
    const same =
      irEqual(auto, formula) ||
      SAMPLES.every(v => evalAt(auto, v) === evalAt(formula, v) || (v - lin.b) % lin.a !== 0n);
    if (same)
      el.report(
        ctx,
        span,
        "redundant-formula",
        `'${x.sym.name}' is derived from the ${src.describe}; the formula is redundant.`,
        { tags: ["unnecessary"], fixes: removeFix }
      );
    return;
  }
  const collision = firstCollision(x, evalRead);
  if (collision)
    el.report(
      ctx,
      span,
      "lossy-formula",
      `Consistent but lossy: files where '${x.sym.name}' is ${collision[1]} read the same as ${collision[0]}, but are rebuilt with the formula's value. Drop the formula to keep the original value (byte-exact rebuilds).`,
      { fixes: removeFix }
    );
}

/** The formula reads nothing but the source's measure (no fields, parameters or other measures). */
function dependsOnlyOnMeasure(formula: IrExpr, key: string, types: Map<string, IrType>): boolean {
  let measured = false;
  let other = false;
  walkExpr(formula, e => {
    if (e.kind === "call") {
      if (measureKey(e, types) === key) measured = true;
      else if (e.callee.kind === "extern" || MEASURES.includes(e.callee.name)) other = true;
    }
    if (e.kind === "field" && !isMeasured(formula, e)) other = true;
    if (
      e.kind === "param" ||
      e.kind === "builtinValue" ||
      e.kind === "member" ||
      e.kind === "map" ||
      e.kind === "index"
    )
      other = true;
  });
  return measured && !other;
}

/** Is `target` the argument of a call (a measure) inside `root`? */
function isMeasured(root: IrExpr, target: IrExpr): boolean {
  let under = false;
  walkExpr(root, e => {
    if (e.kind === "call" && e.args.includes(target)) under = true;
  });
  return under;
}

/**
 * Two values of `x` that read back the same, among the values a file can hold: in range and
 * passing the field's checks (`u32 nodeSize = nodes.length * 24 where it % 24 == 0` can't be 1).
 */
function firstCollision(
  x: FieldResult,
  evalRead: (xv: bigint) => unknown
): [bigint, bigint] | undefined {
  const admissible = (n: bigint): boolean => {
    const v = x.value;
    if (v.kind === "int") {
      const bits = BigInt(x.bits?.width ?? v.bits);
      const lo = v.signed ? -(1n << (bits - 1n)) : 0n;
      const hi = v.signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
      if (n < lo || n > hi) return false;
    }
    if ("type" in x.ir && x.ir.type.kind === "transform") return true;
    return x.ir.checks.every(c => evalIr(c.expr, { it: n }) !== false);
  };
  const seen = new Map<string, bigint>();
  for (let n = 0n; n <= 300n; n++) {
    if (!admissible(n)) continue;
    const ev = evalRead(n);
    if (typeof ev !== "bigint") return undefined;
    const prev = seen.get(ev.toString());
    if (prev !== undefined) return [prev, n];
    seen.set(ev.toString(), n);
  }
  return undefined;
}

/** `a·p + b` over a single *parameter* p. */
function linearParam(e: IrExpr): { a: bigint; b: bigint; name: string } | undefined {
  let name: string | undefined;
  let bad = false;
  const asField = mapExpr(e, x => {
    if (x.kind === "param") {
      if (name && name !== x.name) bad = true;
      name = x.name;
      return { kind: "field", name: `\u0000${x.name}`, type: x.type };
    }
    if (x.kind === "field") bad = true;
    return x;
  });
  if (bad || !name) return undefined;
  const lin = linear(asField);
  if (!lin || !lin.x || lin.a === 0n) return undefined;
  return { a: lin.a, b: lin.b, name };
}

/** Reports a `@hidden` field that is neither derived nor computed. */
export function reportHiddenUnderivable(el: Elaborator, f: FieldResult): void {
  const attr = f.sym.decl.attrs.find(a => a.name.name === "hidden");
  const file = f.sym.module.file;
  el.diags.report(
    file,
    attr?.span ?? f.sym.nameSpan,
    "hidden-not-derivable",
    `'${f.sym.name}' is @hidden but neither derived nor computed: give it a formula (= …) or use it as a length, size or offset.`,
    attr ? { fixes: [removalFix("Remove @hidden", file, widenLeft(file, attr.span))] } : {}
  );
}
