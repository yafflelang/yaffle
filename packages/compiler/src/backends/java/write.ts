/**
 * Writer emitter: one `write(Writer, value, params…)` method per struct, relocation-style code over
 * the runtime `Writer` following docs/IR.md §3 and §4.
 *
 * Derived values are evaluated where they are written when they depend only on values; values
 * that depend on sizes, positions or encodings are written as placeholders and computed by
 * fixups after layout. References to a derived field inline its `derive` expression.
 */
import type {
  IrBitField,
  IrBits,
  IrBlock,
  IrCheck,
  IrElementPlacement,
  IrExpr,
  IrField,
  IrFrom,
  IrLayer,
  IrLayoutItem,
  IrMember,
  IrStreamExpr,
  IrStruct,
  IrType,
  IrValueType
} from "../../ir/index.ts";
import {
  exprHas,
  forEachMember,
  isOneWay,
  layoutConstant,
  layoutExprs,
  layoutUsesIndex,
  literalInt,
  patchableType,
  primSize,
  unlayer,
  usesCount,
  usesIndex,
  usesIt,
  writeExtentFields
} from "./analysis.ts";
import { boundStructLayers, flatFields, usesElementSizes, visitStruct } from "../../ir/walk.ts";
import { Code, ident, longLit, str, stripParens, wrap } from "./code.ts";
import { codecKey, Emitter, inBranch, slotKey, type EmitCtx } from "./emitter.ts";
import type { CExpr, ExprCtx } from "./expr.ts";
import { isPrimitive, refInput, type FieldRef, type Frame } from "./model.ts";
import { encoderScope, type EncoderScope } from "../backend.ts";

interface WCtx extends EmitCtx {
  /** Inside a fixup closure: positions and sizes are final. */
  deferred: boolean;
  /** Inside a codec's decoded region (finished before the layers around the codec). */
  inCodec?: boolean | undefined;
  /** Extent variable of the field being written (stage recording). */
  extent?: string | undefined;
  /** Field name being written (for placeable names). */
  fieldName: string;
  /** The value inside the current layers (codec reuse key). */
  reuse?: string | undefined;
  /** Code of `$offset` (deferred checks capture the position where the field started). */
  offsetCode?: string | undefined;
  /** Code of `$end` (deferred checks: the end of the finished region). */
  endCode?: string | undefined;
}

/**
 * What a derived value depends on, in increasing order of lateness: values, sizes, positions,
 * `@ref` target positions (resolved after layout), encoded content.
 */
type DeriveClass = "value" | "size" | "position" | "ref" | "content";

const RANK: Record<DeriveClass, number> = { value: 0, size: 1, position: 2, ref: 3, content: 4 };

/** The fixup phase of a deferred value of a class: layout, `@ref` resolution, content. */
function phaseOf(cls: DeriveClass): number {
  return cls === "content" ? 2 : cls === "ref" ? 1 : 0;
}

interface PreEncodedInfo {
  data: string;
  outerSizes: IrLayer[];
  cond?: string | undefined;
  innerExtents?: string[];
}

interface StructState {
  extents: Set<string>;
  maxDepth: number;
  /** Derives being inlined (cycle detection). */
  inlining: string[];
  /** Field values computed before the members (stream sources). */
  overrides: Map<string, string>;
  /** Arrays placed element-wise whose element placeables `offsets()` reads. */
  offsetLists: Set<string>;
  /** Pre-encoded fields/blocks (measured by earlier variable-width fields). */
  preEncoded: Map<IrMember, PreEncodedInfo>;
}

const newState = (extents = new Set<string>(), offsetLists = new Set<string>()): StructState => ({
  extents,
  maxDepth: 0,
  inlining: [],
  overrides: new Map(),
  offsetLists,
  preEncoded: new Map()
});

type ArrayType = Extract<IrType, { kind: "array" }>;

export class WriteEmitter extends Emitter<WCtx> {
  private st!: StructState;
  private readonly classMemo = new Map<FieldRef, DeriveClass>();

  protected structUsesIndex(s: IrStruct): boolean {
    return usesIndex(s) || layoutUsesIndex(s);
  }

  private rootCtx(s: IrStruct, slot: string, fieldName = ""): WCtx {
    return {
      s,
      endian: "endian",
      le: "$le",
      index: "-1L",
      count: "-1L",
      depth: 0,
      deferred: false,
      slot,
      fieldName
    };
  }

  /**
   * Encodes an arbitrary expression's value as bytes for generalized `sizeof`/`bytesof`/`encode`.
   * The encoder is an anonymous class (not a lambda): its `$w` and `$fr` shadow the enclosing
   * method's.
   */
  exprEncoder(
    s: IrStruct,
    t: IrType,
    valCode: string,
    endian: string,
    le: string,
    plain: boolean,
    /** The context of the call: the type's expressions see its `$index`, `$count` and lambdas. */
    scope?: ExprCtx
  ): string {
    const savedCode = this.code;
    const savedSt = this.st;
    this.st = newState();
    const inner = new Code();
    this.code = inner;
    const target = plain ? unlayer(t) : t;
    const vt = this.model.valueTypeOf(target);
    const jt = this.model.javaValueType(vt, false);
    const boxed = this.model.javaValueType(vt, true);
    const sc: EncoderScope | undefined = scope && encoderScope(target, scope);
    const ctx: WCtx = {
      ...this.rootCtx(s, ""),
      endian,
      le,
      ...(sc ? { index: sc.index, count: sc.count, lambdas: sc.lambdas } : {})
    };
    const param = inner.fresh("$ev");
    const val = jt === boxed ? param : inner.fresh("$v");
    let maxDepth = 0;
    try {
      if (jt !== boxed) inner.line(`final ${jt} ${val} = ${param};`);
      this.write(target, val, ctx);
      maxDepth = this.st.maxDepth;
    } finally {
      this.code = savedCode;
      this.st = savedSt;
    }
    const W = this.use("Writer");
    const body = new Code();
    body.line(`new java.util.function.Function<${boxed}, byte[]>() {`);
    body.indent(() => {
      body.line("@Override");
      body.block(`public byte[] apply(final ${boxed} ${param})`, () => {
        body.line(`return ${this.use("Api")}.encode(new java.util.function.Consumer<${W}>() {`);
        body.indent(() => {
          body.line("@Override");
          body.block(`public void accept(final ${W} $w)`, () => {
            body.line(
              `final ${this.use("Frame")} $fr = new ${this.use("Frame")}(${maxDepth || ""});`
            );
            body.append(inner);
          });
        });
        body.line("});");
      });
    });
    body.line(`}.apply(${valCode})`);
    return body.toString();
  }

  /**
   * The layout of a region rooted at `s` (the root, a `@base`): the hoisted constant, or
   * `LayoutItem.OWN` when `s`'s writer computes its items.
   */
  regionLayout(s: IrStruct): string {
    if (!s.layout?.length) return "null";
    const LI = this.use("LayoutItem");
    if (!layoutConstant(s.layout)) return `${LI}.OWN`;
    return this.cls.hoist(
      layoutLiteral(s.layout, LI, e => String(literalInt(e))),
      `${LI}[]`,
      "LAYOUT"
    );
  }

  /**
   * `$L.layout(…)` for a struct whose layout items read fields: the layers' arguments are
   * evaluated in the struct's write context, after its fields are written.
   */
  private emitDynamicLayout(s: IrStruct, ctx: WCtx): void {
    if (!s.layout?.length || layoutConstant(s.layout)) return;
    for (const e of layoutExprs(s.layout)) {
      const c = this.deriveClass(s, e);
      if (c === "position" || c === "content") {
        // Circular: positions and final encodings are only known after layout.
        throw new Error(
          `${s.name}: layout item arguments can't depend on positions or encoded content`
        );
      }
    }
    const items = layoutLiteral(s.layout, this.use("LayoutItem"), e => this.num(e, ctx));
    this.code.line(`$fr.f = "";`);
    this.code.line(`$L.layout(${items});`);
  }

  /** True if the struct's writer returns its layout structure. */
  returnsL(s: IrStruct): boolean {
    return !s.base && this.model.membersHavePlaceables(s);
  }

  emitStruct(out: Code, s: IrStruct): void {
    const name = this.model.className(s.id);
    this.st = newState(writeExtentFields(s), offsetLists(s));
    const hasL = this.model.membersHavePlaceables(s);
    const body = new Code();
    this.code = body;
    const ctx: WCtx = { ...this.rootCtx(s, name), index: "$index", count: "$count", owner: "$v" };
    this.emitStreamPrepass(s, ctx);
    this.emitMembers(s.members, ctx, hasL ? "$L" : undefined);
    if (hasL) this.emitDynamicLayout(s, ctx);

    const params = s.params.map(p => `${this.model.javaValueType(p.type)} ${ident(p.name)}`);
    const ret = this.returnsL(s) ? this.use("LStruct") : "void";
    const W = this.use("Writer");
    const fills = this.memberFills(s, ctx);
    const vin = fills.length ? "$in" : "$v";
    out.block(`static ${ret} write(${[`${W} $w`, `${name} ${vin}`, ...params].join(", ")})`, () => {
      if (s.params.some(p => p.origin === "endian")) {
        out.line(`final boolean $le = endian == ${this.use("Endian")}.LE;`);
      }
      out.line(`${this.use("Rt")}.need(${vin});`);
      if (fills.length) {
        // members of other structs this one fills in (B4), on copies, before anything reads them
        out.line(`${name} $vf = $in;`);
        for (const l of fills) out.line(l);
        out.line(`final ${name} $v = $vf;`);
      }
      for (const req of this.requiredChecks(s, s.members)) out.line(req);
      if (this.structUsesIndex(s)) out.line(`final long $index = $w.index;`);
      if (usesCount(s)) out.line(`final long $count = $w.count;`);
      const ownThis = this.st.extents.has("this") && !s.base;
      const emitBody = (inLambda: boolean): void => {
        // A base's `@alignEnd` pads its whole region, after its targets.
        if (s.base) {
          for (const l of s.layers)
            if (l.kind === "alignEnd") out.line(this.regionAlignEnd(l, ctx));
        }
        if (hasL) {
          const LS = this.use("LStruct");
          const own = s.layout?.length && !layoutConstant(s.layout);
          out.line(`final ${LS} $L = new ${LS}(${own ? "" : this.regionLayout(s)});`);
        }
        const X = this.use("Extent");
        for (const f of this.st.extents) {
          if (f === "this") {
            out.line(`final ${X} $x_this = ${s.base ? "$w.regionExtent()" : `new ${X}()`};`);
          } else out.line(`final ${X} ${extVar(f)} = new ${X}();`);
        }
        for (const f of this.st.offsetLists) {
          const Pl = this.use("Placeable");
          out.line(`final java.util.List<${Pl}> ${offsetsVar(f)} = new java.util.ArrayList<>();`);
        }
        const F = this.use("Frame");
        out.line(`final ${F} $fr = new ${F}(${this.st.maxDepth || ""});`);
        out.line(`$w.enter($fr);`);
        out.chain([
          [
            "try",
            () => {
              if (ownThis) out.line(`$w.start($x_this);`);
              out.append(body);
              if (ownThis) out.line(`$w.close($x_this);`);
            }
          ],
          [`catch (${this.use("YaffleException")} $e)`, () => out.line(`throw $fr.rethrow($e);`)],
          ["finally", () => out.line(`$w.leave();`)]
        ]);
        if (hasL) out.line("return $L;");
        else if (inLambda) out.line("return null;");
      };
      if (s.base) {
        out.line(`$w.base(${this.regionLayout(s)}, () -> {`);
        out.indent(() => emitBody(true));
        out.line(`}, $v);`);
      } else emitBody(false);
    });
  }

  /**
   * Emits into `body` with fresh struct state. False if `f` returns false, throws, or the code
   * needs extents (then the value can't be encoded on its own).
   */
  private standalone(body: Code, f: () => boolean): boolean {
    const savedCode = this.code;
    const savedSt = this.st;
    this.st = newState();
    this.code = body;
    try {
      return f() && !this.st.extents.size;
    } catch {
      return false;
    } finally {
      this.code = savedCode;
      this.st = savedSt;
    }
  }

  /**
   * A view encoder for one field: `($nv, $ov, $a) -> bytes` (new value, the struct's plain value
   * with it applied, the struct's arguments), or undefined if the field's encoding depends on
   * sizes, positions or targets (then setting it is structural).
   */
  encoderFor(s: IrStruct, name: string, decl?: FieldRef): string | undefined {
    const fr = decl ?? this.model.field(s, name);
    if (!fr) return undefined;
    const f = fr.field;
    if (f && (f.placement || f.from || f.virtual || !patchableType(f.type))) {
      return undefined;
    }
    const body = new Code();
    const ctx: WCtx = {
      ...this.rootCtx(s, `${this.model.className(s.id)}.${name}`, name),
      scope: fr.frames
    };
    const ok = this.standalone(body, () => {
      if (!f) {
        const bits = findBits(s.members, fr.bit!);
        if (bits) this.emitBits(bits, ctx);
        return bits !== undefined;
      }
      const vt = this.model.valueTypeOf(f.type);
      const jt = this.model.javaValueType(vt);
      const R = this.use("Rt");
      const v = jt.includes("<")
        ? `${R}.cast($nv)`
        : this.cls.castFromObject(jt, `${R}.nonNull($nv, "a value")`);
      body.line(`final ${jt} $val = ${v};`);
      const checks = f.deriveKind === "constant" ? [] : f.checks.filter(ch => !ch.strictOnly);
      this.emitWriteChecks(checks, "$val", vt, ctx, "CHECK");
      return !this.write(f.type, "$val", ctx);
    });
    if (!ok) return undefined;
    const sname = this.model.className(s.id);
    const F = this.use("Frame");
    const out = new Code();
    out.line(`($nv, $ov, $a) -> ${this.use("Api")}.encode($w -> {`);
    out.indent(() => {
      out.line(`final ${sname} $v = (${sname}) $ov;`);
      s.params.forEach((p, i) => {
        const jt = this.model.javaValueType(p.type);
        out.line(`final ${jt} ${ident(p.name)} = ${this.cls.castFromObject(jt, `$a[${i}]`)};`);
      });
      if (s.params.some(p => p.origin === "endian")) {
        out.line(`final boolean $le = endian == ${this.use("Endian")}.LE;`);
      }
      out.line(`final ${F} $fr = new ${F}();`);
      out.line(`$fr.f = ${str(name)};`);
      out.append(body);
    });
    out.line("})");
    return out.toString();
  }

  /** Encoder of one element of a lazy scalar array (`le`: the little-endian flag in scope). */
  elementEncoder(s: IrStruct, t: IrType, le: string): string | undefined {
    if (!patchableType(t) || t.kind === "transform") return undefined;
    const body = new Code();
    const ctx: WCtx = { ...this.rootCtx(s, ""), le };
    const vt = this.model.valueTypeOf(t);
    const jt = this.model.javaValueType(vt);
    const ok = this.standalone(body, () => {
      body.line(
        `final ${jt} $val = ${this.cls.castFromObject(jt, `${this.use("Rt")}.nonNull($ev, "a value")`)};`
      );
      return !this.write(t, "$val", ctx);
    });
    if (!ok) return undefined;
    const out = new Code();
    out.line(`$ev -> ${this.use("Api")}.encode($w -> {`);
    out.indent(() => out.append(body));
    out.line("})");
    return out.toString();
  }

  /** Emits the write of a root struct (params are locals); returns the layout entry or null. */
  rootWrite(out: Code, s: IrStruct, value: string): string | null {
    this.st = newState();
    this.code = out;
    const ctx = this.rootCtx(s, this.model.className(s.id));
    const args: IrExpr[] = s.params.map(p => ({ kind: "param", name: p.name, type: p.type }));
    if (s.base) return this.struct(s.id, args, value, ctx);
    // The root is its file's base: `@alignEnd` pads the whole region, after the targets.
    for (const l of s.layers) if (l.kind === "alignEnd") out.line(this.regionAlignEnd(l, ctx));
    return this.struct(
      s.id,
      args,
      value,
      ctx,
      s.layers.filter(l => l.kind !== "alignEnd")
    );
  }

  /** `Rt.req` checks for required reference-typed fields of the unconditional part of a member list. */
  requiredChecks(s: IrStruct, ms: readonly IrMember[], scope: readonly Frame[] = []): string[] {
    const out: string[] = [];
    for (const name of this.requiredFields(ms)) {
      const fi = this.model.fieldInfo(s, name);
      const target = fi.raw ?? fi;
      if (isPrimitive(target.type)) continue;
      const fr = this.model.field(s, name, scope);
      const vt = fr?.field
        ? this.model.fieldValueTypeOf(fr.field)
        : fr?.bit && this.model.valueTypeOf(fr.bit.type);
      if (vt?.kind === "nullable") continue;
      out.push(`${this.use("Rt")}.req($v.${target.java}, ${str(name)});`);
    }
    return out;
  }

  /** Required input fields of the unconditional part of a member list. */
  private requiredFields(ms: readonly IrMember[]): string[] {
    const out: string[] = [];
    for (const m of ms) {
      if (m.kind === "field") {
        if (m.input === "required" && !m.hidden && !this.st.overrides.has(m.name)) out.push(m.name);
      } else if (m.kind === "bits") {
        for (const b of m.fields) if (b.name !== null && b.input === "required") out.push(b.name);
      } else if (m.kind === "block" && !m.condition) out.push(...this.requiredFields(m.members));
    }
    return out;
  }

  // ── derive classification ───────────────────────────────────────────────────

  deriveClass(
    s: IrStruct,
    e: IrExpr,
    seen: string[] = [],
    scope: readonly Frame[] = []
  ): DeriveClass {
    let cls: DeriveClass = "value";
    const bump = (c: DeriveClass): void => {
      if (RANK[c] > RANK[cls]) cls = c;
    };
    const isRefField = (name: string): boolean => {
      for (const f of this.model.fieldsNamed(s, name, scope)) {
        if (f.field?.placement?.ownership === "ref") return true;
        const arr = f.field && unlayer(f.field.type);
        if (arr?.kind === "array" && arr.elementPlacement?.ownership === "ref") return true;
      }
      return false;
    };
    exprHas(e, x => {
      if (x.kind === "call" && x.callee.kind === "builtin") {
        if (x.argType) return false;
        const n = x.callee.name;
        if (n === "sizeof" || n === "encodedSize") bump("size");
        else if (n === "offsetof" || n === "offsets") {
          const a = x.args[0];
          bump(a?.kind === "field" && isRefField(a.name) ? "ref" : "position");
        }
        // `written(p.d)`: known once that value is written (it may come later)
        else if (n === "bytesof" || n === "encode" || n === "written") bump("content");
      } else if (x.kind === "builtinValue" && (x.name === "offset" || x.name === "end")) {
        bump("position");
      } else if (x.kind === "field") {
        // every declaration the reference may mean (one per exclusive branch)
        for (const f of this.model.fieldsNamed(s, x.name, scope)) {
          const d = f.field?.derive ?? f.bit?.derive;
          if (d && refInput(f) !== "required" && !seen.includes(x.name)) {
            bump(this.fieldClass(s, f, [...seen, x.name]));
          }
        }
      }
      return false;
    });
    return cls;
  }

  private fieldClass(s: IrStruct, f: FieldRef, seen: string[] = []): DeriveClass {
    const hit = this.classMemo.get(f);
    if (hit) return hit;
    const d = f.field?.derive ?? f.bit?.derive;
    const c = d ? this.deriveClass(s, d, seen.length ? seen : [f.name], f.frames) : "value";
    this.classMemo.set(f, c);
    return c;
  }

  // ── expression context ──────────────────────────────────────────────────────

  exprCtx(ctx: WCtx): ExprCtx {
    return {
      ...this.commonExprCtx(ctx),
      elementSizes: name => {
        if (ctx.selfArray?.name !== name || !ctx.selfArray.sizes)
          throw new Error(`elementSizes(${name}) outside its array`);
        return ctx.selfArray.sizes;
      },
      field: (name, type) => {
        if (ctx.selfArray?.name === name) return this.x.typed(ctx.selfArray.local, type);
        return this.fieldRef(name, type, ctx);
      },
      given: name => `($v.${this.model.fieldInfo(ctx.s, name).java} != null)`,
      builtin: name => {
        if (name === "offset") return ctx.offsetCode ?? "$w.position()";
        if (name === "end") return ctx.endCode ?? `${this.use("Rt")}.endUnavailable()`;
        if (name === "count") return ctx.count;
        return ctx.index;
      },
      encodeExpr: (valCode, t, plain, scope) =>
        this.exprEncoder(ctx.s, t, valCode, ctx.endian, ctx.le, plain, scope),
      sizeof: f => `${this.extentVar(f)}.size()`,
      offsetof: f => `(long) ${this.extentVar(f)}.pos()`,
      offsets: f => offsetsVar(f),
      encodedSize: (f, k) => `${this.extentVar(f)}.stage(${k})`,
      bytesof: f => `${this.extentVar(f)}.bytes()`,
      encode: f => `${this.extentVar(f)}.plainBytes()`
    };
  }

  private extentVar(f: string): string {
    this.st.extents.add(f);
    return extVar(f);
  }

  /** The input value of a field as a typed CExpr (boxed fields unboxed). */
  /** An Object field's value as this branch's type (generic types by an unchecked `Rt.cast`). */
  private fromObject(code: string, vt: IrValueType): string {
    const jt = this.model.javaValueType(vt, true);
    return jt.includes("<") ? this.cls.castFromObject(jt, code) : this.x.unbox(code, vt, true).code;
  }

  /** The input of declaration `f` of a field with different types: its conversion as `f`. */
  private declInput(s: IrStruct, f: IrField, code: string): string {
    const di = this.model.declIndex(s, f);
    const fi = this.model.fieldInfo(s, f.name);
    return di === undefined || !fi.alts
      ? code
      : `${this.use("Rt")}.decl($v.${fi.alts}, ${code}, ${di})`;
  }

  private inputExpr(s: IrStruct, name: string, type: IrValueType): CExpr {
    const fi = this.model.fieldInfo(s, name);
    if (fi.raw) {
      const boxed = /^(java\.lang\.)?(Integer|Long|Double|Float|Boolean)$/.test(fi.raw.type);
      return this.x.fieldValue(`$v.${fi.raw.java}`, boxed, fi.type, type);
    }
    return this.x.fieldValue(`$v.${fi.java}`, fi.boxed, fi.type, type);
  }

  /** B4: statements filling in (on `$vf`) members of field values the input leaves out. */
  private memberFills(s: IrStruct, ctx: WCtx): string[] {
    const out: string[] = [];
    const R = this.use("Rt");
    const prim = (boxed: string): string =>
      ({ Integer: "int", Long: "long", Short: "short", Byte: "byte" })[boxed] ?? "long";
    for (const f of flatFields(s.members)) {
      if (!("memberFills" in f)) continue;
      for (const fill of f.memberFills ?? []) {
        let t = unlayer(f.type);
        if (fill.each && t.kind === "array") t = unlayer(t.element);
        if (t.kind !== "struct") continue;
        const ms = this.model.struct(t.struct);
        const holder = this.model.fieldInfo(s, f.name).java;
        const m = this.model.fieldInfo(ms, fill.member);
        if (!m.boxed) continue;
        // the value reads the input before `$v` is bound: through `$in`
        const c0 = this.x.compile(fill.value, this.exprCtx({ ...ctx, it: undefined }));
        const v = { ...c0, code: c0.code.replaceAll("$v.", "$in.") };
        const box = (x: string): string => `${m.type}.valueOf((${prim(m.type)}) (${x}))`;
        if (!fill.each) {
          out.push(
            `if ($vf.${holder} != null && $vf.${holder}.${m.java} == null) { $vf = $vf.copy(); $vf.${holder} = $vf.${holder}.copy(); $vf.${holder}.${m.java} = ${box(this.x.to(v, { kind: "int", bits: 64, signed: true }, this.exprCtx(ctx)))}; }`
          );
          continue;
        }
        out.push(
          `if ($vf.${holder} != null && $vf.${holder}.stream().anyMatch(e -> e != null && e.${m.java} == null)) { final Object $vals = ${v.code}; $vf = $vf.copy(); final java.util.List<${this.model.className(t.struct)}> $es = new java.util.ArrayList<>($vf.${holder}); for (int i = 0; i < $es.size(); i++) { var e = $es.get(i); if (e != null && e.${m.java} == null && i < ${R}.fillCount($vals)) { e = e.copy(); e.${m.java} = ${box(`${R}.fillValue($vals, i)`)}; $es.set(i, e); } } $vf.${holder} = $es; }`
        );
      }
    }
    return out;
  }

  /** An offset where the input gives its `givenBy` fields: computed from their input values. */
  private givenOffset(offset: IrExpr, givenBy: readonly string[], ctx: WCtx): string {
    const saved = new Map(this.st.overrides);
    for (const n of givenBy) {
      const f = this.model.field(ctx.s, n, ctx.scope ?? []);
      const t = f?.field ? this.model.valueTypeOf(f.field.type) : undefined;
      if (t) this.st.overrides.set(n, this.inputExpr(ctx.s, n, t).code);
    }
    try {
      return this.num(offset, ctx);
    } finally {
      this.st.overrides = saved;
    }
  }

  /**
   * `it` in an optional input's derive: where nothing measures the field, the input is required
   * (an INPUT error when it is left out).
   */
  private missingIt(
    input: string,
    name: string,
    type: IrValueType,
    ctx: WCtx
  ): { code: string; type: IrValueType } | undefined {
    if (input !== "optional") return undefined;
    const fi = this.model.fieldInfo(ctx.s, name);
    const R = this.use("Rt");
    const code = this.x.fieldValue(
      `${R}.required($v.${fi.java}, ${str(name)})`,
      fi.boxed,
      fi.type,
      type
    ).code;
    return { code, type };
  }

  /** A field reference in the write context: input value, or the inlined derive. */
  fieldRef(name: string, type: IrValueType, ctx: WCtx): CExpr {
    const override = this.st.overrides.get(name);
    if (override) return this.x.typed(override, type);
    const f = this.model.field(ctx.s, name, ctx.scope ?? []);
    if (!f) throw new Error(`unknown field ${name} in ${ctx.s.name}`);
    const input = refInput(f);
    const derive = f.field ? f.field.derive : f.bit!.derive;
    if (input === "required" && !f.field?.hidden) {
      const i = this.inputExpr(ctx.s, name, type);
      // `u8 flags = it | 0x80`: the input is normalized by the formula.
      if (derive && usesIt(derive)) {
        return this.x.compile(derive, this.exprCtx({ ...ctx, it: { code: i.code, type } }));
      }
      return i;
    }
    if (!derive) return this.inputExpr(ctx.s, name, type);
    if (this.st.inlining.includes(name)) {
      throw new Error(`derive cycle through ${name} in ${ctx.s.name}`);
    }
    this.st.inlining.push(name);
    const d = this.x.compile(
      derive,
      this.exprCtx({ ...ctx, it: this.missingIt(input, name, type, ctx) })
    );
    this.st.inlining.pop();
    if (input !== "optional") return d;
    const fi = this.model.fieldInfo(ctx.s, name);
    const i = this.inputExpr(ctx.s, name, type);
    // a derived array (`offsets(items)` computes longs) as the field holds it
    const dv =
      (type.kind === "array" || type.kind === "bytes") &&
      (d.repr !== i.repr || (d.listElem !== undefined && d.listElem !== i.listElem))
        ? { ...i, code: this.x.to(d, type, this.exprCtx(ctx)) }
        : d;
    return this.x.cond({ code: `$v.${fi.java} != null`, repr: "bool" }, i, dv, this.exprCtx(ctx));
  }

  // ── members ─────────────────────────────────────────────────────────────────

  emitMembers(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    this.preEncodeMembers(ms, ctx, L);
    // A branch first checks the required fields it holds.
    const branch = (members: readonly IrMember[], bctx: WCtx, run: () => void): void => {
      const req = this.requiredChecks(ctx.s, members, bctx.scope);
      if (req.length) {
        c.line(`$fr.f = "";`);
        for (const r of req) c.line(r);
      }
      run();
    };
    for (const m of ms) {
      switch (m.kind) {
        case "field":
          this.emitField(m, ctx, L);
          break;
        case "bits":
          this.emitBits(m, ctx);
          break;
        case "block": {
          const els = m.else;
          const elsePart = (): [string, () => void] => [
            "else",
            () => {
              const bctx = inBranch(ctx, m, 1);
              branch(els!, bctx, () => this.emitMembers(els!, bctx, L));
            }
          ];
          const pe = this.st.preEncoded.get(m);
          if (pe) {
            // encoded ahead (`preEncode`): its bytes go here, inside its trailing `@size` layers
            const emitPre = (bctx: WCtx): void => {
              const raw = (): string | null => {
                const ps = c.fresh("$ps");
                c.line(`final int ${ps} = $w.offset();`);
                c.line(`$w.raw(${pe.data});`);
                for (const ex of pe.innerExtents ?? []) c.line(`$w.rebaseExtent(${ex}, ${ps});`);
                return null;
              };
              if (pe.outerSizes.length) {
                this.emitLayers(pe.outerSizes, pe.outerSizes.length - 1, bctx, raw, "", undefined);
              } else raw();
            };
            if (m.condition) {
              const parts: [string, () => void][] = [
                [`if (${pe.cond})`, () => emitPre(inBranch(ctx, m, 0))]
              ];
              if (els) parts.push(elsePart());
              c.chain(parts);
            } else c.block("", () => emitPre(ctx));
            break;
          }
          const body = (bctx: WCtx): void => {
            this.emitLayers(
              m.layers,
              m.layers.length - 1,
              bctx,
              inner => {
                this.emitMembers(m.members, inner, L);
                return null;
              },
              "",
              undefined
            );
          };
          if (m.condition) {
            const cond = this.blockCondExpr(m, ctx);
            const parts: [string, () => void][] = [
              [
                `if (${stripParens(cond)})`,
                () => {
                  const bctx = inBranch(ctx, m, 0);
                  branch(m.members, bctx, () => body(bctx));
                }
              ]
            ];
            if (els) parts.push(elsePart());
            c.chain(parts);
          } else c.block("", () => body(ctx));
          break;
        }
        case "switch":
          this.emitSwitch(
            m,
            ctx,
            (ms, bctx) => branch(ms, bctx, () => this.emitMembers(ms, bctx, L)),
            d => this.fail("CHECK", `"no case matches " + ${d}`)
          );
          break;
      }
    }
  }

  /**
   * A block's condition. One reading `$end` is only known once the region is written: the
   * input's fields choose the branch, and the condition must agree once it is known.
   */
  private blockCondExpr(m: IrBlock, ctx: WCtx): string {
    const c = this.code;
    if (!exprHas(m.condition!, x => x.kind === "builtinValue" && x.name === "end"))
      return this.expr(m.condition!, ctx).code;
    const taken = c.fresh("$taken");
    c.line(`final boolean ${taken} = ${this.branchPresence(ctx.s, m)};`);
    const dctx = this.deferredCtx(ctx);
    const cond = this.expr(m.condition!, dctx).code;
    c.line(
      `$w.deferCheck(() -> { if ((${stripParens(cond)}) != ${taken}) ${this.fail("DERIVE", str("a condition on $end disagrees with the fields given"))} }, 0);`
    );
    return taken;
  }

  /**
   * Encodes the fields and blocks marked `preEncode` (measured by earlier variable-width fields,
   * such as a `uleb128` `@size` length) before the members that measure them are written. Their
   * trailing `@size` layers measured by computed values are written around the bytes later.
   */
  private preEncodeMembers(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    const splitTrailingSizes = (
      layers: readonly IrLayer[]
    ): { innerLayers: IrLayer[]; outerSizes: IrLayer[] } => {
      let cut = layers.length;
      while (cut > 0) {
        const l = layers[cut - 1]!;
        if (l.kind !== "size" || this.deriveClass(ctx.s, l.size, [], ctx.scope) === "value") break;
        cut--;
      }
      return { innerLayers: layers.slice(0, cut), outerSizes: layers.slice(cut) };
    };
    for (const m of ms) {
      if (m.kind === "field" && m.preEncode && !m.from && !m.virtual) {
        c.line(`$fr.f = ${str(displayName(m.name))};`);
        const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${m.name}`, fieldName: m.name };
        const ext = this.st.extents.has(m.name) ? extVar(m.name) : undefined;
        const vt = this.model.fieldValueTypeOf(m);
        const ectx = this.exprCtx(fctx);
        const fi = this.model.fieldInfo(ctx.s, m.name);
        let input = `$v.${fi.raw ? fi.raw.java : fi.java}`;
        if (!fi.raw && fi.type === this.model.lang("Object"))
          input = this.fromObject(this.declInput(ctx.s, m, input), vt);
        let value: string;
        const override = this.st.overrides.get(m.name);
        if (override) value = override;
        else if (m.input === "required" && !m.hidden) {
          value =
            m.derive && usesIt(m.derive)
              ? this.x.to(this.fieldRef(m.name, vt, fctx), vt, ectx)
              : input;
        } else if (m.derive) value = this.x.to(this.fieldRef(m.name, vt, fctx), vt, ectx);
        else value = input;
        const checks = m.deriveKind === "constant" ? [] : m.checks.filter(ch => !ch.strictOnly);
        if (checks.length || /[^A-Za-z0-9_$.]/.test(value)) {
          const tmp = c.fresh("$val");
          c.line(`final ${this.model.javaValueType(vt)} ${tmp} = ${value};`);
          value = tmp;
          this.emitWriteChecks(checks, value, vt, fctx, m.input !== "absent" ? "CHECK" : "DERIVE");
        }
        let innerType = m.type;
        let outerSizes: IrLayer[] = [];
        if (m.type.kind === "layered") {
          const split = splitTrailingSizes(m.type.layers);
          outerSizes = split.outerSizes;
          innerType = split.innerLayers.length
            ? { kind: "layered", inner: m.type.inner, layers: split.innerLayers }
            : m.type.inner;
        }
        const v = value;
        const body = this.entryClosure(() => this.write(innerType, v, { ...fctx, extent: ext }));
        const pre = c.fresh("$pre");
        c.line(`final byte[] ${pre} = $w.subRegion(() -> ${body});`);
        if (ext) c.line(`$w.setPreEncoded(${ext}, ${pre});`);
        this.st.preEncoded.set(m, { data: pre, outerSizes });
      } else if (m.kind === "block" && m.preEncode) {
        const { innerLayers, outerSizes } = splitTrailingSizes(m.layers);
        const pre = c.fresh("$pre");
        const bctx = m.condition ? inBranch(ctx, m, 0) : ctx;
        const innerExtents = new Set<string>();
        forEachMember(m.members, sub => {
          if (sub.kind === "field" && this.st.extents.has(sub.name))
            innerExtents.add(extVar(sub.name));
        });
        const subCall = (): string => {
          const body = this.entryClosure(() => {
            this.emitLayers(
              innerLayers,
              innerLayers.length - 1,
              bctx,
              inner => {
                this.emitMembers(m.members, inner, L);
                return null;
              },
              "",
              undefined
            );
            return null;
          });
          return `$w.subRegion(() -> ${body})`;
        };
        let cond: string | undefined;
        if (m.condition) {
          cond = c.fresh("$cv");
          c.line(`final boolean ${cond} = ${this.blockCondExpr(m, ctx)};`);
          c.line(`final byte[] ${pre};`);
          c.chain([
            [
              `if (${cond})`,
              () => {
                const req = this.requiredChecks(ctx.s, m.members, bctx.scope);
                if (req.length) {
                  c.line(`$fr.f = "";`);
                  for (const r of req) c.line(r);
                }
                c.line(`${pre} = ${subCall()};`);
              }
            ],
            ["else", () => c.line(`${pre} = null;`)]
          ]);
        } else c.line(`final byte[] ${pre} = ${subCall()};`);
        this.st.preEncoded.set(m, { data: pre, outerSizes, cond, innerExtents: [...innerExtents] });
      }
    }
  }

  /** The value written for a field: input, or derive (immediately or as a fixup). */
  emitField(f: IrField, ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    if (f.from) return; // encoded by the stream prepass into its source fields
    // a pointer's hidden slot `_ptr_x` is the pointer `x` in error paths
    c.line(`$fr.f = ${str(displayName(f.name))};`);
    const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, fieldName: f.name };
    const ext = this.st.extents.has(f.name) ? extVar(f.name) : undefined;
    const pe = this.st.preEncoded.get(f);
    if (pe) {
      // encoded ahead (`preEncode`): its bytes go here, inside its trailing `@size` layers
      const start = ext ? c.fresh("$ps") : undefined;
      if (start) c.line(`final int ${start} = $w.offset();`);
      const raw = (): string | null => {
        c.line(`$w.raw(${pe.data});`);
        return null;
      };
      if (pe.outerSizes.length) {
        this.emitLayers(pe.outerSizes, pe.outerSizes.length - 1, fctx, raw, fctx.slot, ext);
      } else raw();
      if (ext && start) c.line(`$w.rebindExtent(${ext}, ${start});`);
      return;
    }
    if (f.virtual) {
      this.emitVirtual(f, f.virtual.read, fctx);
      return;
    }
    const vt = this.model.fieldValueTypeOf(f);
    const ectx = this.exprCtx(fctx);
    const fi = this.model.fieldInfo(ctx.s, f.name);
    const inputCode = (): string => {
      const code = `$v.${fi.raw ? fi.raw.java : fi.java}`;
      // A field with different types in different branches: this branch's type.
      if (!fi.raw && fi.type === this.model.lang("Object"))
        return this.fromObject(this.declInput(ctx.s, f, code), vt);
      return code;
    };
    const override = this.st.overrides.get(f.name);
    let value: string;
    let cls: DeriveClass = "value";
    if (override) value = override;
    else if (f.input === "required" && !f.hidden) {
      value =
        f.derive && usesIt(f.derive)
          ? this.x.to(this.fieldRef(f.name, vt, fctx), vt, ectx)
          : inputCode();
      // A normalizing formula that measures sizes, positions or content is computed after layout.
      // (A value of variable size can't wait for layout: it is computed where it is written.)
      if (f.derive && usesIt(f.derive) && this.deferrable(f.type, f.derive, ctx))
        cls = this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!);
    } else if (f.derive) {
      const fc = this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!);
      cls = this.deferrable(f.type, f.derive, ctx) ? fc : "value";
      if (f.input === "optional" && cls !== "value") {
        // Use the input when given, else compute after layout.
        c.block(`if ($v.${fi.java} != null)`, () =>
          this.emitFieldValue(f, this.unboxed(inputCode(), vt, fi.boxed), fctx, L, ext, "value")
        );
        c.block("else", () => {
          const d = this.expr(f.derive!, {
            ...fctx,
            it: this.missingIt(f.input, f.name, vt, fctx)
          });
          this.emitFieldValue(f, this.x.to(d, vt, ectx), fctx, L, ext, cls);
        });
        return;
      }
      value = this.x.to(this.fieldRef(f.name, vt, fctx), vt, ectx);
    } else value = inputCode();
    this.emitFieldValue(f, value, fctx, L, ext, cls);
  }

  /**
   * A virtual field writes no bytes: its value comes from the input (or its default), the fields
   * it is read from derive from it, and reading it back from them must give the value (DERIVE
   * otherwise).
   */
  private emitVirtual(f: IrField, read: IrExpr, ctx: WCtx): void {
    // derived from a size or position (`virtual u8 next = nextHigh * 4` used `at next`): the
    // value and its checks come after layout
    // (an optional input: when the input leaves it out)
    const cls =
      f.derive && f.input !== "required"
        ? this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!)
        : "value";
    if (cls !== "value") {
      const later = (): void => {
        const saved = this.code;
        const inner = saved.child();
        this.code = inner;
        try {
          this.emitVirtualChecks(f, read, { ...ctx, deferred: true }, true);
        } finally {
          this.code = saved;
        }
        saved.line("$w.deferCheck(() -> {");
        saved.indent(() => saved.append(inner));
        saved.line(`}, ${phaseOf(cls)});`);
      };
      if (f.input === "optional") {
        const fi = this.model.fieldInfo(ctx.s, f.name);
        this.code.block(`if ($v.${fi.java} != null)`, () =>
          this.emitVirtualChecks(f, read, ctx, false)
        );
        this.code.block("else", later);
      } else later();
      return;
    }
    this.emitVirtualChecks(f, read, ctx, false);
  }

  private emitVirtualChecks(f: IrField, read: IrExpr, ctx: WCtx, late: boolean): void {
    const c = this.code;
    const vt = this.model.valueTypeOf(f.type);
    const ectx = this.exprCtx(ctx);
    const fi = this.model.fieldInfo(ctx.s, f.name);
    // the input value, or the derived one (a virtual length or offset)
    const value =
      f.derive && f.input !== "required"
        ? this.x.to(this.fieldRef(f.name, vt, ctx), vt, ectx)
        : this.unboxed(`$v.${fi.java}`, vt, fi.boxed);
    const tmp = c.fresh("$val");
    c.line(`final ${this.model.javaValueType(vt)} ${tmp} = ${value};`);
    this.emitWriteChecks(
      f.checks.filter(ch => !ch.strictOnly),
      tmp,
      vt,
      ctx,
      "CHECK"
    );
    const back = this.x.to(this.expr(read, { ...ctx, deferred: true }), vt, ectx);
    const check = `${this.use("Rt")}.checkVirtual(${tmp}, ${back}, ${str(f.name)})`;
    if (late || this.deriveClass(ctx.s, read, [], ctx.scope) === "value") c.line(`${check};`);
    else c.line(`$w.deferCheck(() -> ${check}, 0);`);
  }

  private unboxed(code: string, vt: IrValueType, boxed: boolean): string {
    return boxed && vt.kind !== "nullable"
      ? `${code}.${this.model.javaValueType(vt, false)}Value()`
      : code;
  }

  private emitFieldValue(
    f: IrField,
    value: string,
    ctx: WCtx,
    L: string | undefined,
    ext: string | undefined,
    cls: DeriveClass
  ): void {
    const c = this.code;
    const deferred = cls !== "value";
    // Derived values are checked when computed (DERIVE), inputs before writing (CHECK).
    // Constants are correct by construction and one-way transforms write their raw value: their
    // checks only matter on read.
    const oneWay = isOneWay(f.type);
    const checks =
      f.deriveKind === "constant" || oneWay ? [] : f.checks.filter(ch => !ch.strictOnly);
    const vt = oneWay
      ? this.model.valueTypeOf(oneWayInner(f.type))
      : this.model.fieldValueTypeOf(f);
    // fixup phase: a self-zeroing checksum (`zeroSelf`) after the content it covers
    // content formulas in dependency order (`contentRank`)
    const phase =
      f.zeroSelf !== undefined || cls === "content"
        ? 2 + (f.contentRank ?? f.zeroSelf ?? 0)
        : phaseOf(cls);
    let v = value;
    if (!deferred && (checks.length || f.placement || /[^A-Za-z0-9_$.]/.test(value))) {
      v = c.fresh("$val");
      c.line(`final ${this.model.javaValueType(vt)} ${v} = ${value};`);
      this.emitWriteChecks(checks, v, vt, ctx, f.input !== "absent" ? "CHECK" : "DERIVE");
    }
    if (f.placement) {
      this.emitPlaced(f, v, vt, ctx, L, ext, deferred ? { value, phase, checks } : undefined);
      return;
    }
    if (ext) c.line(`$w.start(${ext});`);
    const entry = deferred
      ? this.writeDeferred(f.type, value, { ...ctx, extent: ext }, phase, checks, f.derive)
      : this.write(f.type, v, { ...ctx, extent: ext });
    if (ext) c.line(`$w.close(${ext});`);
    if (entry && L) c.line(`${L}.set(${str(f.name)}, ${entry});`);
  }

  /**
   * An `at` field (or a pointer's target): its value goes into a placeable of the base region, or
   * with `@ref`, points at an equal value placed elsewhere. With `nullWhen`, a null (or with
   * `@nullable(empty)`, empty) value places nothing, and the condition must agree after layout.
   */
  private emitPlaced(
    f: IrField,
    v: string,
    vt: IrValueType,
    ctx: WCtx,
    L: string | undefined,
    ext: string | undefined,
    /** A value computed after layout (`u8 h[16] = md5(bytesof(t)) at pos`): reserved, filled then. */
    deferred?: { value: string; phase: number; checks: readonly IrCheck[] }
  ): void {
    const c = this.code;
    const pl = f.placement!;
    const Pl = this.use("Placeable");
    const key = str(this.model.typeKey(f.type));
    const wctx: WCtx = { ...ctx, extent: ext };
    // a nullable value of a primitive type is written as its primitive
    const prim = this.model.javaType(f.type, false);
    const typedV =
      vt.kind === "nullable" && isPrimitive(prim) && !deferred ? `${v}.${prim}Value()` : v;
    const target = (): string => {
      if (pl.ownership === "ref") {
        // `@ref`: an equal value placed in this base (or an enclosing one), found after layout
        const body = this.entryClosure(() => this.write(f.type, typedV, wctx));
        return `$w.refTarget(${key}, ${typedV}, ${str(f.name)}, () -> $w.encodeAlone(() -> ${body}))`;
      }
      let opts = "null";
      if (pl.trailer) opts = `${Pl}.PlaceOptions.trailerAt(${this.num(pl.trailer, ctx)})`;
      else if (pl.fixed) opts = `${Pl}.PlaceOptions.fixedAt(${this.num(pl.offset, ctx)})`;
      else if (pl.constraint || pl.givenBy || pl.min) {
        // optional offset fields: exactly at the offset when the input gives them; a lowest offset
        const k = pl.constraint;
        const given = (pl.givenBy ?? [])
          .map(n => `$v.${this.model.fieldInfo(ctx.s, n).java} != null`)
          .join(" && ");
        const fixed = pl.givenBy
          ? `${given} ? java.lang.Long.valueOf(${this.givenOffset(pl.offset, pl.givenBy, ctx)}) : null`
          : "null";
        const min = pl.min ? `java.lang.Long.valueOf(${this.num(pl.min, ctx)})` : "null";
        opts = `new ${Pl}.PlaceOptions(${k ? longLit(BigInt(k.modulus)) : "0L"}, ${k ? longLit(BigInt(k.remainder)) : "0L"}, ${fixed}, ${min})`;
      }
      const body = this.entryClosure(() => {
        // the extent starts in the placeable's block (its own size layers measure it while written)
        if (ext) this.code.line(`$w.anchorExtent(${ext});`);
        return deferred
          ? this.writeDeferred(
              f.type,
              deferred.value,
              wctx,
              deferred.phase,
              deferred.checks,
              f.derive
            )
          : this.write(f.type, typedV, wctx);
      });
      // The same object placed twice (shared identity on read) is one target. (A value computed
      // after layout isn't known yet: no sharing by value.)
      const pv = deferred ? "null" : typedV;
      return `$w.place(${str(f.name)}, ${pv}, () -> ${body}, ${opts}, $v, ${key})`;
    };
    // A pointer slot table of a `@ref` pointer array is laid out under the pointer's name.
    const layoutKey = ((): string => {
      if (!f.name.startsWith("_ptr_")) return f.name;
      const base = f.name.slice("_ptr_".length);
      const bf = this.model.field(ctx.s, base, ctx.scope ?? [])?.field;
      const bt = bf && unlayer(bf.type);
      return bf?.placement?.ownership === "ref" ||
        (bt?.kind === "array" && bt.elementPlacement?.ownership === "ref")
        ? base
        : f.name;
    })();
    const placed = (): void => {
      const P = c.fresh("$P");
      c.line(`final ${Pl} ${P} = ${target()};`);
      if (ext) c.line(`$w.bindExtent(${ext}, ${P}, ${pl.emptyIsNull === true});`);
      if (pl.ownership === "ref") return;
      if (L) c.line(`${L}.set(${str(layoutKey)}, ${P});`);
      if (pl.fixed || pl.trailer) return;
      // The read-side offset expression must agree with where layout put the value.
      const dctx = { ...ctx, deferred: true };
      const off = this.expr(pl.offset, dctx);
      if (off.code === `(long) ${extVar(f.name)}.pos()`) return;
      c.line(
        `$w.deferCheck(() -> ${this.use("Rt")}.checkPlacement(${this.x.asLong(off, this.exprCtx(dctx))}, ${P}, ${str(f.name)}), 0);`
      );
    };
    if (!pl.nullWhen) {
      placed();
      return;
    }
    const isNull = c.fresh("$isn");
    c.line(
      `final boolean ${isNull} = ${pl.emptyIsNull ? `${this.use("Rt")}.isEmpty(${v})` : `${v} == null`};`
    );
    c.chain([
      [
        `if (${isNull})`,
        () => {
          // nothing placed: an empty extent here
          if (ext) {
            c.line(`$w.start(${ext});`);
            c.line(`$w.close(${ext});`);
          }
        }
      ],
      ["else", placed]
    ]);
    // The offset field's null test must agree with the value once offsets are known.
    const nullCond = this.expr(pl.nullWhen, this.deferredCtx(ctx)).code;
    c.line(
      `$w.deferCheck(() -> { if ((${stripParens(nullCond)}) != ${isNull}) ${this.fail("DERIVE", `"nullable offset disagrees with target value"`)} }, ${pl.ownership === "ref" ? 1 : 0});`
    );
  }

  /** `throw new YaffleException(code, message);` (`message`: Java code of a string). */
  private fail(code: string, message: string): string {
    return `throw new ${this.use("YaffleException")}(${this.use("ErrorCode")}.${code}, ${message});`;
  }

  /** `if (!check) throw …` lines. */
  private checkLines(
    checks: readonly IrCheck[],
    value: string,
    vt: IrValueType,
    ctx: WCtx,
    code: "CHECK" | "DERIVE"
  ): string[] {
    return checks.map(ch => {
      const cond = this.expr(ch.expr, { ...ctx, it: { code: value, type: vt } }).code;
      return `if (!${wrap(cond)}) ${this.fail(code, str(`check failed: ${ch.message}`))}`;
    });
  }

  private emitWriteChecks(
    checks: readonly IrCheck[],
    value: string,
    vt: IrValueType,
    ctx: WCtx,
    code: "CHECK" | "DERIVE"
  ): void {
    // `$end` is unknown while writing: such checks only apply on read. `@verify` holds: the
    // writer stores the formula.
    const now = checks.filter(
      ch => !ch.deferred && !exprHas(ch.expr, e => e.kind === "builtinValue" && e.name === "end")
    );
    for (const l of this.checkLines(now, value, vt, ctx, code)) this.code.line(l);
  }

  /**
   * Whether a value of type `t` can be written as a fixup (its size known without its value): a
   * `uint(w)` whose width is known where it is written (not after layout).
   */
  private deferrable(t: IrType, derive: IrExpr | undefined, ctx: WCtx): boolean {
    const x = unlayer(t);
    if (x.kind === "transform") return this.deferrable(x.inner, derive, ctx);
    if (x.kind === "prim" || x.kind === "bool" || x.kind === "enum") return true;
    if (x.kind === "dynInt")
      return (
        literalInt(x.width) !== undefined ||
        this.deriveClass(ctx.s, x.width, [], ctx.scope ?? []) === "value"
      );
    if (x.kind === "extern") {
      const ex = this.model.extern(x.extern);
      return ex.kind === "type" && ex.fixedSize !== undefined;
    }
    // `x[] = offsets(items)`: as many elements as `items` has
    const isOffsets = offsetsArg(derive) !== undefined;
    if (x.kind === "array") {
      if (!this.deferrable(x.element, undefined, ctx)) return false;
      if (x.length.kind === "count") return true;
      return (x.length.kind === "rest" || x.length.kind === "until") && isOffsets;
    }
    if (x.kind === "bytes") {
      if (x.length.kind === "count") return true;
      return (x.length.kind === "rest" || x.length.kind === "until") && isOffsets;
    }
    return x.kind === "string" && this.model.staticSize(x) !== undefined;
  }

  /** Writes a derived value whose computation needs sizes/positions/content (a fixup). */
  private writeDeferred(
    t: IrType,
    value: string,
    ctx: WCtx,
    phase: number,
    checks: readonly IrCheck[],
    derive?: IrExpr
  ): string | null {
    const vt = this.model.valueTypeOf(t);
    const P = this.use("Prim");
    const Ints = this.use("Ints");
    // `@verify` holds: the writer stores the formula
    const now = checks.filter(ch => !ch.deferred);
    /** A Supplier<Object> lambda computing `raw` (the field's Java value), after the checks. */
    const compute = (raw: string, rawType: IrValueType): string => {
      const norm = (code: string): string =>
        this.x.reprOf(rawType) === "u64" ? `${Ints}.u64(${code})` : code;
      if (!now.length) return `() -> ${norm(raw)}`;
      const body = new Code();
      body.line("() -> {");
      body.indent(() => {
        body.line(`final ${this.model.javaValueType(rawType)} $it = ${raw};`);
        for (const l of this.checkLines(now, "$it", vt, { ...ctx, deferred: true }, "DERIVE")) {
          body.line(l);
        }
        body.line(`return ${norm("$it")};`);
      });
      body.line("}");
      return body.toString();
    };
    // the array an `offsets(items)` value measures: items
    const offsetsArr = (lctx: WCtx): string => {
      const name = offsetsArg(derive);
      const arr = name !== undefined ? this.model.field(ctx.s, name, ctx.scope ?? []) : undefined;
      if (!name || !arr?.field)
        throw new Error("internal: a deferred length that is not offsets()");
      const items = this.fieldRef(name, this.model.valueTypeOf(arr.field.type), lctx).code;
      return `${this.use("Rt")}.nonNull(${items}, "an array")`;
    };
    // `x[] = offsets(items)` with a `rest`/`until` length: as many elements as `items` has
    const offsetsCount = (lctx: WCtx): string => `${offsetsArr(lctx)}.size()`;
    // a count known only after layout (`let n = bytesof(h)[2]` over a size the layout fills in)
    // can't reserve the room now: `offsets(items)` has one element per element of items, and the
    // count is checked against that after layout
    const countLen = (e: IrExpr, lctx: WCtx): string => {
      if (offsetsArg(derive) === undefined || this.deriveClass(ctx.s, e, [], ctx.scope) === "value")
        return this.len(e, lctx);
      this.lengthCheck(e, lctx, offsetsArr(lctx), false);
      return offsetsCount(lctx);
    };
    /** One element of a deferred array (`get` computes it). */
    const element = (el: IrType, get: string, lctx: WCtx): void => {
      const c = this.code;
      if (el.kind === "prim" && el.prim[0] !== "f") {
        c.line(
          `$w.deferPrim(${P}.${el.prim.toUpperCase()}, ${this.leOf(el.endian, lctx)}, () -> ${get}, ${phase});`
        );
      } else if (el.kind === "dynInt") {
        c.line(
          `$w.deferDynInt(${this.len(el.width, lctx)}, ${el.signed}, ${this.leOf(el.endian, lctx)}, () -> ${get}, ${phase});`
        );
      } else if (el.kind === "extern") {
        const ex = this.model.extern(el.extern);
        if (ex.kind !== "type" || ex.fixedSize === undefined)
          throw new Error(`cannot write a deferred array element of extern ${ex.name}`);
        const args = this.argCodes(ex.params, el.args, lctx);
        c.line(
          `$w.deferExtern(${this.cls.externObj(el.extern)}, new Object[] {${args.join(", ")}}, ${ex.fixedSize}, () -> ${get}, ${phase});`
        );
      } else throw new Error(`cannot write a deferred array element of type ${el.kind}`);
    };
    const leaf = (tt: IrType, raw: string, rawType: IrValueType, lctx: WCtx): string | null => {
      const c = this.code;
      switch (tt.kind) {
        case "prim":
          c.line(
            `$w.deferPrim(${P}.${tt.prim.toUpperCase()}, ${this.leOf(tt.endian, lctx)}, ${compute(raw, rawType)}, ${phase});`
          );
          return null;
        case "dynInt":
          c.line(
            `$w.deferDynInt(${this.len(tt.width, lctx)}, ${tt.signed}, ${this.leOf(tt.endian, lctx)}, ${compute(raw, rawType)}, ${phase});`
          );
          return null;
        case "bool":
          c.line(`$w.deferPrim(${P}.U8, true, ${compute(raw, rawType)}, ${phase});`);
          return null;
        case "enum": {
          const storage = this.model.enum(tt.enum).storage.toUpperCase();
          const v = compute(`${wrap(raw)}.value()`, { kind: "int", bits: 64, signed: true });
          c.line(`$w.deferPrim(${P}.${storage}, ${this.leOf(tt.endian, lctx)}, ${v}, ${phase});`);
          return null;
        }
        case "extern": {
          const ex = this.model.extern(tt.extern);
          if (ex.kind !== "type" || ex.fixedSize === undefined) break;
          const args = this.argCodes(ex.params, tt.args, lctx);
          c.line(
            `$w.deferExtern(${this.cls.externObj(tt.extern)}, new Object[] {${args.join(", ")}}, ${ex.fixedSize}, ${compute(raw, rawType)}, ${phase});`
          );
          return null;
        }
        case "transform": {
          if (!tt.write) return leaf(tt.inner, raw, rawType, lctx);
          const innerVt = this.model.valueTypeOf(tt.inner);
          const w = this.expr(tt.write, {
            ...lctx,
            deferred: true,
            it: { code: `(${raw})`, type: tt.valueType }
          });
          return leaf(tt.inner, this.x.to(w, innerVt, this.exprCtx(lctx)), innerVt, lctx);
        }
        case "layered":
          return this.emitLayers(
            tt.layers,
            tt.layers.length - 1,
            lctx,
            inner => leaf(tt.inner, raw, rawType, inner),
            lctx.slot,
            lctx.extent
          );
        case "array": {
          // `u32 offsets[n] = offsets(items)`: n known now, the elements after layout
          const el = unlayer(tt.element);
          const len = tt.length;
          if (len.kind !== "count" && len.kind !== "rest" && len.kind !== "until") break;
          const n = c.fresh("$n");
          c.line(
            `final int ${n} = ${len.kind === "count" ? countLen(len.expr, lctx) : offsetsCount(lctx)};`
          );
          const get = c.fresh("$dv");
          const k = c.fresh("$k");
          c.line(
            `final java.util.function.Supplier<Object> ${get} = ${Ints}.memo(${compute(raw, rawType)});`
          );
          c.block(`for (int ${k} = 0; ${k} < ${n}; ${k}++)`, () => {
            c.line(`final int ${k}_ = ${k};`);
            element(el, `${Ints}.elementAt(${get}.get(), ${k}_)`, lctx);
          });
          if (len.kind === "until") {
            const evt = this.model.valueTypeOf(tt.element);
            const term = c.fresh("$term");
            c.line(
              `final ${this.model.javaValueType(evt)} ${term} = ${this.x.to(this.expr(len.terminator, lctx), evt, this.exprCtx(lctx))};`
            );
            this.write(tt.element, term, lctx);
          }
          return null;
        }
        case "bytes":
        case "string": {
          const len = tt.length;
          if (
            tt.kind === "bytes" &&
            (len.kind === "count" || len.kind === "rest" || len.kind === "until") &&
            this.model.staticSize(tt) === undefined
          ) {
            const n = len.kind === "count" ? countLen(len.expr, lctx) : offsetsCount(lctx);
            c.line(`$w.deferBytes(${n}, ${compute(raw, rawType)}, ${phase});`);
            if (len.kind === "until") c.line(`$w.u8(${this.num(len.terminator, lctx)});`);
            return null;
          }
          const n = this.model.staticSize(tt);
          if (n === undefined) break;
          const conv =
            tt.kind === "string"
              ? `${this.use("Rt")}.encodeFixedString(${raw}, ${n}, ${tt.unit}, ${this.use("Encoding")}.${tt.encoding.toUpperCase()}, ${this.leOf(tt.endian, lctx)})`
              : raw;
          c.line(`$w.deferBytes(${n}, ${compute(conv, { kind: "bytes" })}, ${phase});`);
          return null;
        }
      }
      throw new Error(`cannot write a deferred derived value of type ${tt.kind}`);
    };
    // Booleans are stored as 0/1.
    if (unlayer(t).kind === "bool") {
      return leaf(t, `(${value} ? 1 : 0)`, { kind: "int", bits: 8, signed: false }, ctx);
    }
    return leaf(t, value, vt, ctx);
  }

  /** A lambda body: what `f` emits, then it returns `f`'s layout entry (or null). */
  private entryClosure(f: () => string | null): string {
    return this.closure(() => f() ?? "null", true);
  }

  // ── types ───────────────────────────────────────────────────────────────────

  /**
   * Emits the write of `value` (Java code of the type's Java representation) with type `t`;
   * returns code of the produced layout entry, or null.
   */
  write(t: IrType, value: string, ctx: WCtx): string | null {
    if (!this.model.isRefTarget(t)) return this.writeInner(t, value, ctx);
    const s = this.code.fresh("$rs");
    this.code.line(`final int ${s} = $w.offset();`);
    const e = this.writeInner(t, value, ctx);
    this.code.line(`$w.refSite(${str(this.model.typeKey(t))}, ${s}, ${value});`);
    return e;
  }

  private writeInner(t: IrType, value: string, ctx: WCtx): string | null {
    const c = this.code;
    switch (t.kind) {
      case "prim":
        c.line(this.primWrite(t.prim, value, this.leOf(t.endian, ctx)));
        return null;
      case "dynInt":
        c.line(
          `$w.dynInt(${this.len(t.width, ctx)}, ${t.signed}, ${value}, ${this.leOf(t.endian, ctx)});`
        );
        return null;
      case "bool":
        c.line(`$w.bool(${value});`);
        return null;
      case "string": {
        const le = t.unit === 1 ? "true" : this.leOf(t.endian, ctx);
        const enc = `${this.use("Encoding")}.${t.encoding.toUpperCase()}`;
        if (
          t.length.kind === "count" &&
          this.deriveClass(ctx.s, t.length.expr, [], ctx.scope) !== "value"
        ) {
          // a count known only after the string is written (`u16 n = sizeof(name)  char name[n]`):
          // the string is written as it is, and its code units checked against the count after layout
          const so = c.fresh("$so");
          c.line(`final int ${so} = $w.offset();`);
          c.line(`$w.strRest(${value}, ${t.unit}, ${enc}, ${le}${t.exact ? ", true" : ""});`);
          const su = c.fresh("$su");
          c.line(`final int ${su} = ($w.offset() - ${so}) / ${t.unit};`);
          this.lengthCheck(t.length.expr, ctx, value, false, su);
        } else if (t.length.kind === "count") {
          c.line(
            `$w.strFixed(${value}, ${t.unit}, ${enc}, ${le}, ${this.len(t.length.expr, ctx)}${t.exact ? ", true" : ""});`
          );
        } else if (t.length.kind === "until") {
          // a custom terminator code unit (0 by default)
          const term = this.num(t.length.terminator, ctx);
          c.line(
            `$w.strUntil(${value}, ${t.unit}, ${enc}, ${le}${term === "0L" ? "" : `, ${term}`});`
          );
        } else c.line(`$w.strRest(${value}, ${t.unit}, ${enc}, ${le}${t.exact ? ", true" : ""});`);
        return null;
      }
      case "bytes": {
        if (t.length.kind === "count") {
          const n = this.lengthCheck(t.length.expr, ctx, value, true);
          c.line(n === undefined ? `$w.bytes(${value});` : `$w.bytesN(${value}, ${n});`);
        } else if (t.length.kind === "until") {
          c.line(`$w.bytesUntil(${value}, ${this.num(t.length.terminator, ctx)});`);
        } else if (t.length.kind === "untilPredicate") {
          // only the last byte may (and must) satisfy the predicate
          const pred = t.length.predicate;
          const b = c.fresh("$b");
          const k = c.fresh("$k");
          c.line(`final byte[] ${b} = ${this.use("Rt")}.nonNull(${value}, "bytes");`);
          c.line(
            `if (${b}.length == 0) ${this.fail("CHECK", `"until: the byte array needs an element that ends it"`)}`
          );
          c.block(`for (int ${k} = 0; ${k} < ${b}.length; ${k}++)`, () => {
            const it = {
              code: `(${b}[${k}] & 0xff)`,
              type: { kind: "int", bits: 8, signed: false } as const
            };
            const cond = this.expr(pred, { ...ctx, it }).code;
            c.line(
              `if ((${stripParens(cond)}) != (${k} == ${b}.length - 1)) ${this.fail("CHECK", `"until: only the last byte may (and must) end the array"`)}`
            );
          });
          c.line(`$w.bytes(${b});`);
        } else c.line(`$w.bytes(${value});`);
        return null;
      }
      case "array":
        return this.array(t, value, ctx);
      case "struct":
        return this.struct(t.struct, t.args, value, ctx);
      case "enum": {
        const storage = this.model.enum(t.enum).storage;
        const v = `${this.use("Rt")}.nonNull(${value}, "an enum member").value()`;
        const le = this.leOf(t.endian, ctx);
        if (storage === "u64") c.line(`$w.u64(${v}, ${le});`);
        else c.line(`$w.prim(${this.use("Prim")}.${storage.toUpperCase()}, ${v}, ${le});`);
        return null;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        const args = this.argCodes(x.params, t.args, ctx);
        const fixed = x.kind === "type" && x.fixedSize !== undefined ? x.fixedSize : -1;
        c.line(
          `$w.extern(${this.cls.externObj(t.extern)}, ${value}, new Object[] {${args.join(", ")}}, ${fixed});`
        );
        return null;
      }
      case "union": {
        const un = this.model.unionOfT(t);
        const u = c.fresh("$u");
        const l = c.fresh("$l");
        const hasL = this.model.hasPlaceables(t);
        c.line(`final ${un.name} ${u} = ${this.use("Rt")}.nonNull(${value}, "a union value");`);
        if (hasL) c.line(`${this.use("LEntry")} ${l} = null;`);
        c.block(`switch (${u})`, () => {
          t.variants.forEach((vr, i) => {
            const pv = c.fresh("$uv");
            c.block(`case ${un.name}.${un.variants[i]!.java} ${pv} ->`, () => {
              const e = this.write(vr.type, `${pv}.value()`, ctx);
              if (e && hasL) c.line(`${l} = ${e};`);
            });
          });
        });
        return hasL ? l : null;
      }
      case "transform":
        return t.write ? this.transform(t, value, ctx) : this.write(t.inner, value, ctx);
      case "layered":
        return this.emitLayers(
          t.layers,
          t.layers.length - 1,
          { ...ctx, reuse: value },
          inner => this.write(t.inner, value, inner),
          ctx.slot,
          ctx.extent
        );
    }
  }

  /** A transform with an inverse: the raw value, checked to read back as the value. */
  private transform(
    t: Extract<IrType, { kind: "transform" }>,
    value: string,
    ctx: WCtx
  ): string | null {
    const c = this.code;
    const ectx = this.exprCtx(ctx);
    const val = c.fresh("$tv");
    c.line(`final ${this.model.javaValueType(t.valueType)} ${val} = ${value};`);
    const raw = c.fresh("$raw");
    const innerVt = this.model.valueTypeOf(t.inner);
    const w = this.expr(t.write!, { ...ctx, it: { code: val, type: t.valueType } });
    c.line(`final ${this.model.javaValueType(innerVt)} ${raw} = ${this.x.to(w, innerVt, ectx)};`);
    // read(write(v)) must give v back (floats: within half a storage step).
    const back = this.expr(t.read, { ...ctx, it: { code: raw, type: innerVt } });
    const R = this.use("Rt");
    if (t.valueType.kind === "float" && innerVt.kind === "int") {
      const next = this.expr(t.read, {
        ...ctx,
        it: { code: `((long) ${raw} + 1L)`, type: { kind: "int", bits: 64, signed: true } }
      });
      c.line(
        `${R}.checkFloatRoundTrip(${val}, ${this.x.asDouble(back, ectx)}, ${this.x.asDouble(next, ectx)});`
      );
    } else {
      c.line(`${R}.checkRoundTrip(${val}, ${this.x.to(back, t.valueType, ectx)});`);
    }
    return this.write(t.inner, raw, ctx);
  }

  /**
   * The length a count expression gives, for checking the written value. When it depends on
   * sizes or positions (`u8 gap[tOfs - 0x19 - $offset]`), the check runs after layout instead and
   * this returns undefined.
   */
  private lengthCheck(
    e: IrExpr,
    ctx: WCtx,
    value: string,
    bytes: boolean,
    actual?: string
  ): string | undefined {
    if (this.deriveClass(ctx.s, e, [], ctx.scope) === "value") return this.len(e, ctx);
    const n = this.len(e, this.deferredCtx(ctx));
    const size = actual ?? (bytes ? `${value}.length` : `${value}.size()`);
    // inside a codec region, the check may read sizes of the layers around it: run it last
    this.code.line(
      ctx.inCodec
        ? `$w.deferCheckLate(() -> ${this.use("Rt")}.checkLength(${size}, ${n}));`
        : `$w.deferCheck(() -> ${this.use("Rt")}.checkLength(${size}, ${n}), 0);`
    );
    return undefined;
  }

  /**
   * A context for expressions evaluated after layout (in a deferred check) that read `$offset`
   * and `$end` as they are here: the current position and the end of the enclosing `@size`
   * window or region.
   */
  private deferredCtx(ctx: WCtx): WCtx {
    const m = this.code.fresh("$m");
    this.code.line(`final ${this.use("Writer")}.Mark ${m} = $w.mark();`);
    const end = this.code.fresh("$end");
    this.code.line(`final ${this.use("LongSupplier")} ${end} = $w.endAt();`);
    return { ...ctx, deferred: true, offsetCode: `${m}.pos()`, endCode: `${end}.getAsLong()` };
  }

  /**
   * Whether the input takes the then-branch of a conditional block, from the fields it gives
   * (for conditions only known after writing): any input field of the then-branch, else none of
   * the else-branch's.
   */
  private branchPresence(s: IrStruct, m: IrBlock): string {
    const inputs = (ms: readonly IrMember[]): string[] => {
      const out: string[] = [];
      forEachMember(ms, x => {
        if (x.kind === "field" && x.input !== "absent" && !x.hidden) out.push(x.name);
        else if (x.kind === "bits")
          for (const b of x.fields) if (b.name !== null && b.input !== "absent") out.push(b.name);
      });
      return out;
    };
    const present = (names: string[]): string =>
      names
        .map(n => {
          const fi = this.model.fieldInfo(s, n);
          if (!fi.nullable) return "true";
          return fi.present
            ? `($v.${fi.java} != null || $v.${fi.present})`
            : `$v.${fi.java} != null`;
        })
        .join(" || ");
    const then = inputs(m.members);
    if (then.length) return `(${present(then)})`;
    const els = inputs(m.else ?? []);
    return els.length ? `!(${present(els)})` : "true";
  }

  /** A primitive write of `value` (in the prim's Java representation). */
  private primWrite(p: string, value: string, le: string): string {
    switch (p) {
      case "u8":
        return `$w.u8(${value});`;
      case "u64":
      case "f16":
      case "f32":
      case "f64":
        return `$w.${p}(${value}, ${le});`;
      default:
        return `$w.prim(${this.use("Prim")}.${p.toUpperCase()}, ${value}, ${le});`;
    }
  }

  private struct(
    id: string,
    args: readonly IrExpr[],
    value: string,
    ctx: WCtx,
    ownLayers: readonly IrLayer[] = this.outerLayers(this.model.struct(id))
  ): string | null {
    const s = this.model.struct(id);
    // struct layers apply here, reading this use site's arguments
    const layers = boundStructLayers(s, args, ownLayers);
    const call = (inner: WCtx): string | null => {
      const argCode = this.argCodes(s.params, args, inner);
      const callExpr = `${this.model.className(id)}.write(${["$w", value, ...argCode].join(", ")})`;
      // a value pointers or `at` fields may refer to: they point here instead of writing a copy
      if (this.model.identityStructs.has(id) && !s.base)
        this.code.line(
          `$w.anchor(${value}, ${str(this.model.typeKey({ kind: "struct", struct: id, args: [] }))}, ${str(inner.fieldName)});`
        );
      if (!this.returnsL(s)) {
        this.code.line(`${callExpr};`);
        return null;
      }
      const l = this.code.fresh("$l");
      this.code.line(`final ${this.use("LStruct")} ${l} = ${callExpr};`);
      return l;
    };
    if (!layers.length) return call(ctx);
    return this.emitLayers(
      layers,
      layers.length - 1,
      { ...ctx, reuse: value },
      call,
      `${ctx.slot}#${s.name}`,
      undefined
    );
  }

  private array(t: ArrayType, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const depth = ctx.depth;
    this.st.maxDepth = Math.max(this.st.maxDepth, depth + 1);
    const a = c.fresh("$a");
    const k = c.fresh("$k");
    const i = c.fresh("$i");
    const R = this.use("Rt");
    // the elements' value type (a nullable placed element is null or its value)
    const evt = (this.model.valueTypeOf(t) as Extract<IrValueType, { kind: "array" }>).element;
    c.line(
      `final ${this.use("List")}<${this.model.javaValueType(evt, true)}> ${a} = ${R}.nonNull(${value}, "an array");`
    );
    if (t.length.kind === "count") {
      const n = this.lengthCheck(t.length.expr, ctx, a, false);
      if (n !== undefined) c.line(`${R}.checkLength(${a}.size(), ${n});`);
    }
    const la = this.model.hasPlaceables(t) ? c.fresh("$la") : undefined;
    if (la) c.line(`final ${this.use("LArray")} ${la} = new ${this.use("LArray")}();`);
    const ep = t.elementPlacement;
    const setIndex =
      this.elementUsesIndex(t.element) ||
      (ep !== undefined &&
        exprHas(ep.offset, x => x.kind === "builtinValue" && x.name === "index"));
    const saved = setIndex ? c.fresh("$ix") : undefined;
    if (saved) c.line(`final int ${saved} = $w.index;`);
    // `$count` in the elements: this array's length
    const savedCount = this.elementUsesCount(t.element) ? c.fresh("$cx") : undefined;
    if (savedCount) {
      c.line(`final int ${savedCount} = $w.count;`);
      c.line(`$w.count = ${a}.size();`);
    }
    // `elementSizes(arr)` in the elements: the bytes of each element written so far
    const sizes =
      !ctx.selfArray && usesElementSizes(t, ctx.fieldName || undefined) ? c.fresh("$z") : undefined;
    if (sizes && t.elementPlacement) throw new Error("elementSizes() needs inline elements");
    if (sizes)
      c.line(
        `final ${this.use("List")}<${this.use("BigInteger")}> ${sizes} = new ${this.use("ArrayList")}<>();`
      );
    const ectx: WCtx = {
      ...ctx,
      index: `(long) ${i}`,
      count: `(long) ${a}.size()`,
      depth: depth + 1,
      extent: undefined,
      // the elements see the array itself as written so far (`arr[0..$index]`)
      ...(ctx.fieldName && !ctx.selfArray
        ? { selfArray: { name: ctx.fieldName, local: a, sizes } }
        : {})
    };
    const term = t.length.kind === "until" ? this.expr(t.length.terminator, ctx) : undefined;
    const pred = t.length.kind === "untilPredicate" ? t.length.predicate : undefined;
    // `[while cond]`: every element written must satisfy it (unless it looks ahead or at `$end`)
    const whileCond =
      t.length.kind === "while" &&
      !exprHas(
        t.length.condition,
        x => x.kind === "peek" || (x.kind === "builtinValue" && x.name === "end")
      )
        ? t.length.condition
        : undefined;
    const ectxE = this.exprCtx(ctx);
    c.block(`for (int ${k} = 0; ${k} < ${a}.size(); ${k}++)`, () => {
      c.line(`final int ${i} = ${k};`);
      c.line(`$fr.i[${depth}] = ${i};`);
      if (saved) c.line(`$w.index = ${i};`);
      const el = c.fresh("$el");
      const jt = this.model.javaValueType(evt);
      if (evt.kind === "nullable") c.line(`final ${jt} ${el} = ${a}.get(${i});`);
      else c.line(`final ${jt} ${el} = ${R}.nonNull(${a}.get(${i}), "an array element");`);
      if (whileCond) {
        const cond = this.expr(whileCond, ectx).code;
        c.line(`if (!${wrap(cond)}) ${this.fail("CHECK", `"while condition failed on write"`)}`);
      }
      if (term) {
        const eq = this.x.equality("==", this.x.typed(el, evt), term, ectxE);
        c.line(
          `if (${stripParens(eq)}) ${this.fail("INPUT", `"an element equals the terminator"`)}`
        );
      }
      if (ep) {
        // a nullable element of a primitive type is written as its primitive
        const prim = this.model.javaType(t.element, false);
        const typedEl = evt.kind === "nullable" && isPrimitive(prim) ? `${el}.${prim}Value()` : el;
        this.placeElement(t, ep, el, typedEl, i, ctx, ectx, la);
      } else {
        const p = sizes ? c.fresh("$p") : "";
        if (sizes) c.line(`final int ${p} = $w.offset();`);
        const e = this.write(t.element, el, ectx);
        if (la) c.line(`${la}.push(${e ?? "null"});`);
        if (sizes) c.line(`${sizes}.add(${this.use("BigInteger")}.valueOf($w.offset() - ${p}));`);
      }
      if (pred) {
        // `until <predicate>`: only the last element may satisfy it (and it must). Checked after
        // the element, which the predicate sees with `$offset` after it, as on read.
        const cond = this.expr(pred, { ...ctx, it: { code: el, type: evt } }).code;
        c.line(
          `if ((${cond}) != (${i} == ${a}.size() - 1)) ${this.fail("CHECK", `"until: only the last element may (and must) end the array"`)}`
        );
      }
    });
    if (pred) {
      c.line(
        `if (${a}.isEmpty()) ${this.fail("CHECK", `"until: the array needs an element that ends it"`)}`
      );
    }
    if (term) {
      c.line(`$fr.i[${depth}] = ${a}.size();`);
      if (saved) c.line(`$w.index = ${a}.size();`);
      const tv = c.fresh("$term");
      c.line(`final ${this.model.javaValueType(evt)} ${tv} = ${this.x.to(term, evt, ectxE)};`);
      const e = this.write(t.element, tv, { ...ectx, index: `(long) ${a}.size()` });
      if (la && e) c.line(`${la}.push(${e});`);
    }
    if (savedCount) c.line(`$w.count = ${savedCount};`);
    if (saved) c.line(`$w.index = ${saved};`);
    c.line(`$fr.i[${depth}] = -1;`);
    return la ?? null;
  }

  /**
   * An element of an array placed element-wise (`T items[n] at offsets[$index]`): a placeable
   * (exactly at its offset unless that offset is computed), or with `@ref`, a pointer to an equal
   * value placed elsewhere. With `nullWhen`, a null (or empty) element places nothing, and the
   * condition must agree after layout.
   */
  private placeElement(
    t: ArrayType,
    ep: IrElementPlacement,
    el: string,
    typedEl: string,
    i: string,
    ctx: WCtx,
    ectx: WCtx,
    la: string | undefined
  ): void {
    const c = this.code;
    const Pl = this.use("Placeable");
    const key = str(this.model.typeKey(t.element));
    const name = str(`${ctx.fieldName}[]`);
    const offsets =
      ctx.fieldName && this.st.offsetLists.has(ctx.fieldName)
        ? offsetsVar(ctx.fieldName)
        : undefined;
    const target = (): string => {
      const body = this.entryClosure(() => this.write(t.element, typedEl, ectx));
      if (ep.ownership === "ref") {
        return `$w.refTarget(${key}, ${typedEl}, ${name}, () -> $w.encodeAlone(() -> ${body}))`;
      }
      let opts = "null";
      let share = "null";
      if (ep.givenBy?.length) {
        // optional offsets (`at offsets[$index]`): exactly there when given, else laid out
        const given = ep.givenBy
          .map(n => `$v.${this.model.fieldInfo(ctx.s, n).java} != null`)
          .join(" && ");
        opts = `${given} ? ${Pl}.PlaceOptions.fixedAt(${this.num(ep.offset, ectx)}) : null`;
      } else if (!ep.laidOut) {
        opts = `${Pl}.PlaceOptions.fixedAt(${this.num(ep.offset, ectx)})`;
      } else share = key; // laid out: the same object placed twice is one target
      return `$w.place(${name}, ${typedEl}, () -> ${body}, ${opts}, null, ${share})`;
    };
    const placed = (): void => {
      const P = c.fresh("$P");
      c.line(`final ${Pl} ${P} = ${target()};`);
      if (la && ep.ownership !== "ref") c.line(`${la}.push(${P});`);
      if (offsets) c.line(`${offsets}.add(${P});`);
    };
    if (!ep.nullWhen) {
      placed();
      return;
    }
    const isNull = c.fresh("$isn");
    c.line(
      `final boolean ${isNull} = ${ep.emptyIsNull ? `${this.use("Rt")}.isEmpty(${el})` : `${el} == null`};`
    );
    c.chain([
      [
        `if (${isNull})`,
        () => {
          if (la) c.line(`${la}.push(null);`);
          if (offsets) c.line(`${offsets}.add(null);`);
        }
      ],
      ["else", placed]
    ]);
    // The offset's null test must agree with the element once offsets are known.
    const nullCond = this.expr(ep.nullWhen, { ...this.deferredCtx(ectx), index: `(long) ${i}` });
    c.line(
      `$w.deferCheck(() -> { if ((${stripParens(nullCond.code)}) != ${isNull}) ${this.fail("DERIVE", `"nullable element offset disagrees with value"`)} }, ${ep.ownership === "ref" ? 1 : 0});`
    );
  }

  // ── bits ────────────────────────────────────────────────────────────────────

  emitBits(b: IrBits, ctx: WCtx): void {
    // A bit field derived from a size, position or content (`u8 n:4` with `B body @size(n)`):
    // the whole unit is computed after layout.
    let cls: DeriveClass = "value";
    for (const f of b.fields) {
      if (f.name === null || !f.derive || (f.input === "required" && !usesIt(f.derive))) continue;
      const fr = this.model.fields(ctx.s).find(x => x.bit === f);
      const fc = fr ? this.fieldClass(ctx.s, fr) : "value";
      if (RANK[fc] > RANK[cls]) cls = fc;
    }
    const unit = (u: string, fctx: WCtx): void => {
      const c = this.code;
      c.line(`long ${u} = 0;`);
      for (const f of b.fields) {
        if (f.name === null) continue;
        c.line(`$fr.f = ${str(f.name)};`);
        const bits = this.bitsOf(f, this.bitFieldValue(f, fctx), fctx);
        c.line(f.shift ? `${u} |= ${bits} << ${f.shift};` : `${u} |= ${bits};`);
      }
    };
    const c = this.code;
    const size = primSize(b.storage);
    const le = this.leOf(b.endian, ctx);
    if (cls !== "value") {
      const body = this.closure(() => {
        const u = this.code.fresh("$u");
        unit(u, { ...ctx, deferred: true });
        return size === 8 ? `${this.use("Ints")}.u64(${u})` : u;
      }, true);
      c.line(
        `$w.deferPrim(${this.use("Prim")}.U${size * 8}, ${le}, () -> ${body}, ${phaseOf(cls)});`
      );
      return;
    }
    const u = c.fresh("$u");
    unit(u, ctx);
    if (size === 8) c.line(`$w.u64(${u}, ${le});`);
    else if (size === 1) c.line(`$w.u8(${u});`);
    else c.line(`$w.prim(${this.use("Prim")}.U${size * 8}, ${u}, ${le});`);
  }

  private bitFieldValue(f: IrBitField, ctx: WCtx): string {
    const vt = this.model.valueTypeOf(f.type);
    // a normalizing formula (`= k == 1 ? d.length : it`) applies to the input
    const v =
      f.derive && (f.input !== "required" || usesIt(f.derive))
        ? this.x.to(this.fieldRef(f.name!, vt, ctx), vt, this.exprCtx(ctx))
        : this.inputExpr(ctx.s, f.name!, vt).code;
    const checks = f.checks.filter(ch => !ch.strictOnly);
    if (!checks.length) return v;
    const tmp = this.code.fresh("$val");
    this.code.line(`final ${this.model.javaValueType(vt)} ${tmp} = ${v};`);
    this.emitWriteChecks(checks, tmp, vt, ctx, f.input === "absent" ? "DERIVE" : "CHECK");
    return tmp;
  }

  private bitsOf(f: IrBitField, value: string, ctx: WCtx): string {
    let t = f.type;
    if (t.kind === "layered") t = t.inner;
    if (t.kind === "transform" && t.write) {
      const innerVt = this.model.valueTypeOf(t.inner);
      const w = this.expr(t.write, { ...ctx, it: { code: value, type: t.valueType } });
      const ectx = this.exprCtx(ctx);
      const raw = this.code.fresh("$raw");
      this.code.line(
        `final ${this.model.javaValueType(innerVt)} ${raw} = ${this.x.to(w, innerVt, ectx)};`
      );
      // read(write(v)) must give v back
      if (t.valueType.kind !== "float") {
        const back = this.expr(t.read, { ...ctx, it: { code: raw, type: innerVt } });
        this.code.line(
          `${this.use("Rt")}.checkRoundTrip(${value}, ${this.x.to(back, t.valueType, ectx)});`
        );
      }
      return this.bitsOfType(t.inner, raw, f.width);
    }
    if (t.kind === "transform") t = t.inner;
    return this.bitsOfType(t, value, f.width);
  }

  private bitsOfType(t: IrType, value: string, width: number): string {
    const R = this.use("Rt");
    if (t.kind === "bool") return `(${value} ? 1L : 0L)`;
    if (t.kind === "enum") {
      return `${R}.bitsOf(${R}.nonNull(${value}, "an enum member").value(), ${width}, false)`;
    }
    if (t.kind === "prim" && t.prim === "u64") return `${R}.bitsOfU64(${value}, ${width})`;
    const signed = t.kind === "prim" && t.prim[0] === "i";
    return `${R}.bitsOf(${value}, ${width}, ${signed})`;
  }

  // ── layers ──────────────────────────────────────────────────────────────────

  emitLayers(
    layers: readonly IrLayer[],
    idx: number,
    ctx: WCtx,
    inner: (ctx: WCtx) => string | null,
    slot: string,
    extent: string | undefined
  ): string | null {
    if (idx < 0) return inner(ctx);
    const l = layers[idx]!;
    const c = this.code;
    const recordStage = (k: number, sizeExpr: string): void => {
      if (extent) c.line(`${extent}.stage(${k}, ${sizeExpr});`);
    };
    const next = (x: WCtx): string | null => {
      const s = extent ? c.fresh("$so") : undefined;
      if (s) c.line(`final int ${s} = $w.offset();`);
      const e = this.emitLayers(layers, idx - 1, x, inner, slot, extent);
      if (s) recordStage(idx, `$w.offset() - ${s}`);
      return e;
    };
    switch (l.kind) {
      case "align":
        c.line(this.alignWrite(l, ctx));
        return next(ctx);
      case "padBefore":
        c.line(`$w.pad(${this.num(l.count, ctx)}, ${this.fill(l.fill, ctx)});`);
        return next(ctx);
      case "padAfter": {
        const e = next(ctx);
        c.line(`$w.pad(${this.num(l.count, ctx)}, ${this.fill(l.fill, ctx)});`);
        return e;
      }
      case "alignEnd": {
        const e = next(ctx);
        c.line(this.alignWrite(l, ctx));
        return e;
      }
      case "size": {
        const s = c.fresh("$s");
        c.line(`final int ${s} = $w.offset();`);
        // `$end` inside is the window's end
        const win = c.fresh("$win");
        c.line(`final ${this.use("Writer")}.SizeWindow ${win} = $w.openWindow();`);
        const e = next(ctx);
        // content that reads to the window's end can't be padded (it would read back longer)
        const fill = l.fill ? `, ${this.fill(l.fill, ctx)}` : "";
        c.line(
          `$w.sizeWindow(${s}, ${this.num(l.size, ctx)}, ${win}${l.fills || fill ? `, ${l.fills === true}` : ""}${fill});`
        );
        return e;
      }
      case "via": {
        const codec = this.model.codec(l.codec);
        const args = this.argCodes(codec.params, l.args, ctx);
        const plain = c.fresh("$plain");
        const body = this.entryClosure(() => {
          this.emitLayers(layers, idx - 1, { ...ctx, inCodec: true }, inner, slot, extent);
          return null;
        });
        c.line(`final byte[] ${plain} = $w.subRegion(() -> ${body});`);
        recordStage(idx, `${plain}.length`);
        if (extent) c.line(`${extent}.plain(${plain});`);
        // The decoded size, when an inner `@size` gives it.
        let outSize = "-1";
        for (let k = idx - 1; k >= 0; k--) {
          const kind = layers[k]!.kind;
          if (kind === "via") break;
          if (kind === "size") {
            outSize = `${plain}.length`;
            break;
          }
        }
        const cc = `new ${this.use("CodecCtx")}(new Object[] {${args.join(", ")}}, ${outSize}, 0)`;
        const Cs = this.use("Codecs");
        const reuse = c.fresh("$reuse");
        // by the struct holding the field (slot and array indices), then by the value
        const owner = ctx.owner
          ? `, ${ctx.owner}, ${codecKey(slotKey(`${slot}#${idx}`, ctx.depth, Cs), args, Cs)}`
          : "";
        c.line(
          `final byte[] ${reuse} = ${Cs}.reuse(${ctx.reuse ?? "null"}, ${codecKey(str(`${slot}#${idx}`), args, Cs)}, ${plain}${owner});`
        );
        c.line(
          `$w.raw(${reuse} != null ? ${reuse} : ${Cs}.encode(${this.cls.externObj(l.codec)}, ${str(codec.name)}, ${plain}, ${cc}));`
        );
        return null;
      }
      case "endian": {
        const e = c.fresh("$e");
        const le = c.fresh("$le");
        const E = this.use("Endian");
        c.line(`final ${E} ${e} = ${this.expr(l.value, ctx).code};`);
        c.line(`final boolean ${le} = ${e} == ${E}.LE;`);
        return next({ ...ctx, endian: e, le });
      }
      case "strict":
        return next(ctx);
    }
  }

  /** An `align`/`alignEnd` write: from the base, or from the byte space. */
  private alignWrite(l: Extract<IrLayer, { kind: "align" | "alignEnd" }>, ctx: WCtx): string {
    const fill = this.fill(l.fill, ctx);
    if (l.from !== "file") return `$w.align(${this.num(l.to, ctx)}, ${fill});`;
    return `$w.alignAt(${this.num(l.to, ctx)}, ${fill}, true);`;
  }

  /** `$w.regionAlignEnd` for a base's (or root's) `@alignEnd`. */
  private regionAlignEnd(l: Extract<IrLayer, { kind: "alignEnd" }>, ctx: WCtx): string {
    if (l.fill.kind !== "byte" || l.fill.value !== 0)
      return `$w.regionAlignEnd(${this.num(l.to, ctx)}, ${l.from === "file"}, ${this.fill(l.fill, ctx)});`;
    if (l.from !== "file") return `$w.regionAlignEnd(${this.num(l.to, ctx)});`;
    return `$w.regionAlignEnd(${this.num(l.to, ctx)}, true);`;
  }

  // ── streams ─────────────────────────────────────────────────────────────────

  /**
   * `from` fields: encode the value, then hand the bytes to the stream's source fields (they are
   * written with these overrides). Later `from` fields first: a stream's source may itself be a
   * `from` field whose value is only known once its own readers are encoded.
   */
  private emitStreamPrepass(s: IrStruct, ctx: WCtx): void {
    const c = this.code;
    const refs = this.model.fields(s).filter(f => f.field?.from !== undefined);
    for (let k = refs.length - 1; k >= 0; k--) {
      const f = refs[k]!;
      const fld = f.field!;
      const from = fld.from!;
      const enc = c.fresh("$stream");
      const fi = this.model.fieldInfo(s, fld.name);
      const value = this.st.overrides.get(fld.name) ?? `$v.${fi.java}`;
      // the `@endian` of the blocks the field sits in
      const fctx = this.blockEndian(f.blocks, ctx);
      const body = this.entryClosure(() =>
        this.write(fld.type, value, {
          ...fctx,
          fieldName: fld.name,
          slot: `${s.id}.${fld.name}`
        })
      );
      c.line(`$fr.f = ${str(fld.name)};`);
      // A `from` field in a conditional branch is encoded only when its branch is taken.
      const taken = this.branchCondition(f.frames, ctx);
      const sub = `$w.subRegion(() -> ${body})`;
      c.line(`final byte[] ${enc} = ${taken ? `${taken} ? ${sub} : null` : sub};`);
      const src = from.stream;
      // where no consumer is taken, the stream's source is the input's value
      let bytes = enc;
      if (taken && src.kind === "field") {
        // (null when the input leaves it out: an error only if it is written)
        const input =
          this.st.overrides.get(src.field) ?? `$v.${this.model.fieldInfo(s, src.field).java}`;
        bytes = `${enc} != null ? ${enc} : ${input}`;
      }
      this.streamTargets(src, bytes, s, ctx, from.split, taken !== undefined);
    }
  }

  /** The context inside the `@endian` layers of `blocks` (outermost first). */
  private blockEndian(blocks: readonly IrBlock[], ctx: WCtx): WCtx {
    let x = ctx;
    for (const b of blocks) {
      for (let i = b.layers.length - 1; i >= 0; i--) {
        const l = b.layers[i]!;
        if (l.kind !== "endian") continue;
        const E = this.use("Endian");
        const e = this.code.fresh("$e");
        const le = this.code.fresh("$le");
        this.code.line(`final ${E} ${e} = ${this.expr(l.value, x).code};`);
        this.code.line(`final boolean ${le} = ${e} == ${E}.LE;`);
        x = { ...x, endian: e, le };
      }
    }
    return x;
  }

  /**
   * Code testing that the branches `frames` are taken, evaluated in the write context; undefined
   * when there are none.
   */
  private branchCondition(frames: readonly Frame[], ctx: WCtx): string | undefined {
    if (!frames.length) return undefined;
    return frames
      .map((fr, i) => {
        const m = fr.member;
        const fctx: WCtx = { ...ctx, scope: frames.slice(0, i) };
        if (m.kind === "block") {
          const c = exprHas(m.condition!, e => e.kind === "builtinValue" && e.name === "end")
            ? this.branchPresence(ctx.s, m)
            : `(${stripParens(this.expr(m.condition!, fctx).code)})`;
          return fr.branch === 0 ? c : `!${c}`;
        }
        if (m.kind !== "switch") throw new Error("internal: a frame that is not a branch");
        const ectx = this.exprCtx(fctx);
        const d = this.expr(m.discriminant, fctx);
        const eq = (vals: (typeof m.cases)[number]["values"]): string =>
          vals.map(v => this.x.switchCaseCond(d, v, m.discriminant.type, ectx)).join(" || ");
        if (fr.branch < m.cases.length) return `(${eq(m.cases[fr.branch]!.values) || "false"})`;
        const all = eq(m.cases.flatMap(c => c.values));
        return all ? `!(${all})` : "true";
      })
      .join(" && ");
  }

  private streamTargets(
    st: IrStreamExpr,
    bytes: string,
    s: IrStruct,
    ctx: WCtx,
    policy: IrFrom["split"],
    /** The bytes may be null (a consumer in a branch not taken): then the input's pieces. */
    maybe: boolean
  ): void {
    const c = this.code;
    if (st.kind === "field") {
      const local = c.fresh("$source");
      c.line(`final byte[] ${local} = ${bytes};`);
      this.st.overrides.set(st.field, local);
      // formulas of other structs read it with `written(v.field)`
      c.line(`$w.record($v, ${str(st.field)}, ${local});`);
      return;
    }
    // each: split into the elements' bytes fields, by the pieces' size fields from the input,
    // else by the @split policy (fit: the longest piece whose element fits before the next one).
    const arr = this.model.field(s, st.array)?.field;
    if (!arr) throw new Error(`unknown stream array ${st.array}`);
    const el = unlayer(arr.type);
    if (el.kind !== "array") throw new Error(`${st.array} is not an array`);
    const et = unlayer(el.element);
    if (et.kind !== "struct") throw new Error(`${st.array} elements are not structs`);
    const es = this.model.struct(et.struct);
    const E = this.model.className(es.id);
    const piece = this.model.field(es, st.field)?.field;
    const sizeField = piece ? innerSizeField(piece.type) : undefined;
    const pieceJ = this.model.fieldInfo(es, st.field).java;
    const sizeFi = sizeField ? this.model.fieldInfo(es, sizeField) : undefined;
    const local = c.fresh("$els");
    const S = this.use("Streams");
    const Long = this.model.lang("Long");
    let size = "null";
    if (sizeFi?.boxed) {
      size = `$pe.${sizeFi.java} == null ? null : ${Long}.valueOf($pe.${sizeFi.java}.longValue())`;
    } else if (sizeFi) size = `${Long}.valueOf($pe.${sizeFi.java})`;
    const pieces = new Code();
    pieces.line(`new ${S}.Pieces<${E}>() {`);
    pieces.indent(() => {
      pieces.line("@Override");
      pieces.block(`public byte[] piece(${E} $pe)`, () => pieces.line(`return $pe.${pieceJ};`));
      pieces.line("@Override");
      pieces.block(`public ${Long} size(${E} $pe)`, () => pieces.line(`return ${size};`));
      pieces.line("@Override");
      pieces.block(`public boolean hasSizeField()`, () =>
        pieces.line(`return ${sizeFi !== undefined};`)
      );
      pieces.line("@Override");
      pieces.block(`public ${E} with(${E} $pe, byte[] $piece, boolean $clear)`, () => {
        pieces.line(`final ${E} $c = $pe == null ? new ${E}() : $pe.copy();`);
        pieces.line(`$c.${pieceJ} = $piece;`);
        if (sizeFi?.nullable) pieces.line(`if ($clear) $c.${sizeFi.java} = null;`);
        pieces.line("return $c;");
      });
    });
    pieces.line("}");
    let fit = "null";
    if (policy?.policy === "every") fit = `${S}.Fit.every(${policy.every})`;
    if (policy?.policy === "fit" && el.elementPlacement) {
      const kk = c.fresh("$kk");
      const off = this.num(el.elementPlacement.offset, { ...ctx, index: `(long) ${kk}` });
      const ee = c.fresh("$ee");
      const call = this.entryClosure(() =>
        this.write(el.element, ee, { ...ctx, index: "-1L", fieldName: st.array })
      );
      fit = `new ${S}.Fit<${E}>(${kk} -> ${this.use("Ints")}.toInt(${off}), ${ee} -> $w.encodeAlone(() -> ${call}).length)`;
    }
    const arrFi = this.model.fieldInfo(s, st.array);
    const input = this.st.overrides.get(st.array) ?? `$v.${arrFi.java}`;
    const split = `${S}.splitStream($v.${arrFi.java}, ${bytes}, ${pieces.toString()}, ${fit})`;
    c.line(
      `final ${this.use("List")}<${E}> ${local} = ${maybe ? `${bytes} != null ? ${split} : ${input}` : split};`
    );
    this.st.overrides.set(st.array, local);
  }
}

/** The raw (inner) type of a one-way transform field. */
function oneWayInner(t: IrType): IrType {
  const u = unlayer(t);
  return u.kind === "transform" ? u.inner : u;
}

function findBits(ms: readonly IrMember[], bit: IrBitField): IrBits | undefined {
  let found: IrBits | undefined;
  forEachMember(ms, m => {
    if (!found && m.kind === "bits" && m.fields.includes(bit)) found = m;
  });
  return found;
}

function extVar(f: string): string {
  return f === "this" ? "$x_this" : `$x_${f.replace(/[^A-Za-z0-9_]/g, "_")}`;
}

/** The field a piece's size comes from: its count, or the size of its innermost `@size` window. */
function innerSizeField(t: IrType): string | undefined {
  const fieldOf = (e: IrExpr): string | undefined => {
    while (e.kind === "convert") e = e.operand;
    return e.kind === "field" ? e.name : undefined;
  };
  if (t.kind === "bytes") return t.length.kind === "count" ? fieldOf(t.length.expr) : undefined;
  if (t.kind !== "layered") return undefined;
  for (const l of t.layers) {
    if (l.kind === "via") return undefined;
    if (l.kind === "size") return fieldOf(l.size);
  }
  return undefined;
}

/** Layout items as a Java array initializer; `n` gives the code of a layer argument (a long). */
export function layoutLiteral(
  items: readonly IrLayoutItem[],
  LI: string,
  n: (e: IrExpr) => string
): string {
  const item = (it: IrLayoutItem): string => {
    const path =
      it.path === "this"
        ? "null"
        : `new String[] {${it.path.map(seg => (seg.kind === "each" ? `"*"` : str(seg.name))).join(", ")}}`;
    const layers = it.layers.flatMap(l => {
      switch (l.kind) {
        case "align":
          if (l.from !== "file") return [`${LI}.align(${n(l.to)})`];
          return [`${LI}.alignAt(${n(l.to)}, true)`];
        case "alignEnd":
          return [`${LI}.alignEnd(${n(l.to)})`];
        case "padBefore":
          return [`${LI}.padBefore(${n(l.count)})`];
        case "padAfter":
          return [`${LI}.padAfter(${n(l.count)})`];
        default:
          return [];
      }
    });
    return `${LI}.of(${[path, ...layers].join(", ")})`;
  };
  return `new ${LI}[] {${items.map(item).join(", ")}}`;
}

/** The array field of a derive `offsets(items, …)`, if it is one. */
function offsetsArg(derive: IrExpr | undefined): string | undefined {
  if (derive?.kind !== "call" || derive.callee.kind !== "builtin") return undefined;
  if (derive.callee.name !== "offsets") return undefined;
  const a = derive.args[0];
  return a?.kind === "field" ? a.name : undefined;
}

/** A field's name in error paths: a pointer's hidden slot `_ptr_<name>` is the pointer `<name>`. */
function displayName(name: string): string {
  return name.startsWith("_ptr_") ? name.slice("_ptr_".length) : name;
}

/** `offsets(items)`: the list of `items`' element placeables (null for a null element). */
function offsetsVar(field: string): string {
  return `$ol_${field.replace(/[^A-Za-z0-9_]/g, "_")}`;
}

/** Arrays whose element offsets a formula of the struct reads (`offsets(items)`). */
function offsetLists(s: IrStruct): Set<string> {
  const out = new Set<string>();
  visitStruct(s, {
    expr: e => {
      if (e.kind !== "call" || e.callee.kind !== "builtin" || e.callee.name !== "offsets") return;
      const a = e.args[0];
      if (a?.kind === "field") out.add(a.name);
    }
  });
  return out;
}
