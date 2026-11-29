/**
 * Writer emitter: one `writeX` function per struct, relocation-style code over yaffle.Writer
 * following docs/IR.md §3 and §4.
 *
 * Derived values are evaluated where they are written when they depend only on values; values
 * that depend on sizes, positions or encodings are written as placeholders and computed by fixups
 * after layout. References to a derived field inline its `derive` expression.
 */
import type {
  IrBitField,
  IrBits,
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
  IrSwitchCaseValue,
  IrType,
  IrValueType
} from "../../ir/index.ts";
import { Code, fixUnused, funcLit, goStr, mentions, stripParens } from "./code.ts";
import { Emitter, inBranch, paramList, structCtx, type EmitCtx } from "./emitter.ts";
import { encConst, type CExpr, type ExprCtx } from "./expr.ts";
import {
  arraySelfRefs,
  dynamicLayout,
  innerSizeField,
  leafMembers,
  literalInt,
  patchableType,
  stripLayers,
  usesCount,
  usesIndex,
  writeSideExtents
} from "./irutil.ts";
import {
  blocksAround,
  boundStructLayers,
  containsIt,
  flatFields,
  someExpr,
  usesElementSizes,
  visitStruct,
  walkExpr
} from "../../ir/walk.ts";
import {
  BackendError,
  fieldValueTypeOf,
  isNilable,
  primConst,
  primGo,
  primSize,
  valueTypeOf,
  type FieldRef,
  type Frame,
  type GoField
} from "./model.ts";

interface WCtx extends EmitCtx {
  /** Extent variable of the field being written (stage recording). */
  extent?: string | undefined;
  fieldName: string;
  /** Inside a codec's decoded region (finished before the layers around the codec). */
  inCodec?: boolean | undefined;
  /** Code of the value inside the current layers when it is a struct (codec reuse). */
  reuse?: string | undefined;
  /** `$offset` and `$end` in a check that runs after layout. */
  offsetCode?: string | undefined;
  endCode?: string | undefined;
  /** Encoding an expression's value on its own (`sizeof(expr)`): no codec reuse through `v`. */
  noReuse?: boolean | undefined;
}

/**
 * What a derived value depends on: values only, sizes, positions, the positions of `@ref`
 * targets (resolved after layout) or encoded content.
 */
type DeriveClass = "value" | "size" | "position" | "ref" | "content";

const RANK: Record<DeriveClass, number> = { value: 0, size: 1, position: 2, ref: 3, content: 4 };

/** The fixup phase of a value of a class: positions, then `@ref` targets, then content. */
function phaseOf(cls: DeriveClass): number {
  return cls === "content" ? 2 : cls === "ref" ? 1 : 0;
}

/** A member encoded ahead of time (`preEncode`), written later from its bytes. */
interface PreEncoded {
  /** The local holding the bytes. */
  data: string;
  /** Trailing `@size` layers whose sizes are only known later: written around the bytes. */
  outerSizes: IrLayer[];
  /** A conditional block: the local holding whether its branch is taken. */
  cond?: string | undefined;
  /** Extents of the block's fields, shifted to where the bytes land. */
  innerExtents?: string[] | undefined;
}

interface StructState {
  /** Fields with extents (sizeof/offsetof/…), in the order of their extent variables. */
  extents: Set<string>;
  /** Extents some expression reads. */
  extentRead: Set<string>;
  /** Arrays placed element-wise whose element placeables `offsets()` reads. */
  offsetLists: Set<string>;
  /** Derived fields being inlined (cycle detection). */
  inlining: string[];
  /** Fields whose value is given (stream sources: the stream's encoding). */
  overrides: Map<string, CExpr>;
  /** Members encoded ahead of time (`preEncode`). */
  preEncoded: Map<IrMember, PreEncoded>;
}

function emptyState(): StructState {
  return {
    extents: new Set(),
    extentRead: new Set(),
    offsetLists: new Set(),
    inlining: [],
    overrides: new Map(),
    preEncoded: new Map()
  };
}

function writeCtx(s: IrStruct, index: string, slot: string, fieldName = ""): WCtx {
  return { ...structCtx(s, index, slot), fieldName };
}

export class WriteEmitter extends Emitter<WCtx> {
  private st!: StructState;
  private readonly classMemo = new Map<FieldRef, DeriveClass>();

  /**
   * The struct's layout as a package variable, or "nil" (no layout, or one whose item arguments
   * read fields: each instance builds its own, see instanceLayout).
   */
  layoutVar(s: IrStruct): string {
    if (!s.layout || !s.layout.length || dynamicLayout(s.layout)) return "nil";
    return this.mod.hoist(layoutLiteral(s.layout), `layout${this.model.structName(s.id)}`);
  }

  /**
   * The layout of one instance, for a layout whose item arguments read fields: evaluated like
   * computed fields, in the struct's write context once its fields are written, and checked by
   * yaffle.InstanceLayout (an alignment below 1 is RANGE).
   */
  private instanceLayout(s: IrStruct, ctx: WCtx): string {
    const items = layoutLiteral(s.layout!, (e, what) => {
      if (this.deriveClass(s, e) !== "value")
        throw new BackendError(
          "not implemented: layout item arguments that depend on sizes, positions or encodings"
        );
      return this.x.asOffset(this.expr(e, ctx), what);
    });
    return `yaffle.InstanceLayout(${items})`;
  }

  /**
   * The body of a view patch encoder for a scalar field: statements writing the field of `v`
   * (inside yaffle.EncodeWith), or undefined if its encoding depends on sizes, positions or
   * targets (then setting it is structural).
   */
  encoderBody(s: IrStruct, fr: FieldRef): string | undefined {
    const name = fr.name;
    const f = fr.field;
    if (f && (f.placement || f.from || f.virtual || !patchableType(f.type))) return undefined;
    const savedCode = this.code;
    const savedSt = this.st;
    this.st = emptyState();
    const body = new Code();
    this.code = body;
    const ctx = {
      ...writeCtx(s, "-1", `${this.model.structName(s.id)}.${name}`, name),
      scope: fr.frames
    };
    try {
      body.line(`w.Field(fr, ${goStr(pathName(name))})`);
      if (f) {
        const checks = f.deriveKind === "constant" ? [] : f.checks.filter(ch => !ch.strictOnly);
        const val = this.inputValue(this.model.goFieldOf(s, fr));
        this.emitWriteChecks(
          checks,
          this.x.typed(val, valueTypeOf(this.model, f.type)),
          ctx,
          "CHECK"
        );
        if (this.write(f.type, val, ctx)) return undefined;
      } else {
        const bits = leafMembers(s.members).find(
          (m): m is IrBits => m.kind === "bits" && m.fields.includes(fr.bit!)
        );
        if (!bits) return undefined;
        this.emitBits(bits, ctx);
      }
      if (this.st.extents.size) return undefined;
      return body.toString();
    } catch {
      return undefined;
    } finally {
      this.code = savedCode;
      this.st = savedSt;
    }
  }

  /** `sizeof(expr)`/`bytesof(expr)`/`encode(expr)` in a reader: the value encoded on its own. */
  encodeReadExpr(valCode: string, t: IrType, plain: boolean, ctx: EmitCtx): string {
    return this.encodeValue(valCode, t, plain, ctx);
  }

  /**
   * Go code of the bytes of a value of type t encoded on its own (in a fresh writer), plain: its
   * innermost encoding (without its layers).
   */
  private encodeValue(valCode: string, t: IrType, plain: boolean, from: EmitCtx): string {
    const target = plain ? stripLayers(t) : t;
    const savedCode = this.code;
    const savedSt = this.st;
    this.st = emptyState();
    const inner = savedCode ? savedCode.child() : new Code();
    this.code = inner;
    const ev = inner.fresh("ev");
    // the type's expressions see the call's `$index` and `$count` (`blocks[$index].key`)
    const ctx: WCtx = {
      ...writeCtx(from.s, from.index, "", ""),
      ...(from.count !== undefined ? { count: from.count } : {}),
      endian: from.endian,
      le: from.le,
      lambdas: from.lambdas,
      scope: from.scope,
      noReuse: true
    };
    try {
      this.write(target, ev, ctx);
    } finally {
      this.code = savedCode;
      this.st = savedSt;
    }
    const body = new Code();
    body.block(`func(${ev} ${this.model.goType(target)}) []byte`, () => {
      body.line("return yaffle.EncodeWith(func(w *yaffle.Writer) {");
      body.indent(() => body.append(inner));
      body.line("})");
    });
    return `${body.toString()}(${valCode})`;
  }

  emitStruct(out: Code, s: IrStruct): void {
    const name = this.model.structName(s.id);
    this.st = { ...emptyState(), extents: writeSideExtents(s), offsetLists: offsetLists(s) };
    const hasL = this.model.membersHavePlaceables(s.members);
    const body = new Code();
    this.code = body;
    const ctx: WCtx = { ...writeCtx(s, "index", name), count: "count" };
    this.emitStreamPrepass(s, ctx);
    this.emitMembers(s.members, ctx, hasL ? "L" : undefined);
    const returns = this.model.structHasPlaceables(s.id);
    const fn = new Code();
    fn.block(
      `func write${name}(w *yaffle.Writer, v *${name}, ${paramList(this.model, s)})${returns ? " *yaffle.LStruct" : ""}`,
      () => {
        fn.block("if v == nil", () => fn.line(`yaffle.Fail(yaffle.INPUT, "missing value")`));
        fn.declareLe(body.toString());
        if (usesIndex(s, true)) fn.line(`index := w.Index`);
        if (usesCount(s)) fn.line(`count := w.Count`);
        const emitBody = (): void => {
          fn.line(`fr := w.Enter()`);
          this.emitNeeds(fn, s, s.members, false);
          this.emitMemberFills(fn, s, ctx);
          if (s.base) {
            for (const l of s.layers) if (l.kind === "alignEnd") fn.line(this.alignEnd(l, ctx));
          }
          if (hasL) fn.line(`L := yaffle.NewLStruct(${this.layoutVar(s)})`);
          for (const f of this.st.extents) {
            const xv = this.extentName(f);
            if (f === "this") fn.line(`${xv} := ${s.base ? "w.RegionExtent()" : "w.Extent()"}`);
            else fn.line(`var ${xv} *yaffle.Extent`);
            if (!this.st.extentRead.has(f)) fn.line(`_ = ${xv}`);
          }
          for (const f of this.st.offsetLists) {
            fn.line(`var ${offsetsVar(f)} []*yaffle.Placeable`);
            fn.line(`_ = ${offsetsVar(f)}`);
          }
          fn.append(body);
          if (this.st.extents.has("this") && !s.base)
            fn.line(`w.Close(${this.extentName("this")})`);
          if (hasL && s.layout && dynamicLayout(s.layout)) {
            // Errors in the arguments report the struct, not its last field.
            fn.line(`w.Field(fr, "")`);
            fn.line(`L.Layout = ${this.instanceLayout(s, ctx)}`);
          }
          fn.line(`w.Leave(fr)`);
        };
        if (s.base) {
          fn.line(`w.Base(${this.layoutVar(s)}, func() yaffle.LEntry {`);
          fn.indent(() => {
            emitBody();
            fn.line(hasL ? "return L" : "return nil");
          });
          fn.line(`}, v)`);
        } else {
          emitBody();
          if (returns) fn.line(hasL ? "return L" : "return nil");
        }
      }
    );
    out.line(fixUnused(fn.toString()));
  }

  /** Emits the write of a root struct (params are locals); returns the layout entry code or null. */
  rootWrite(out: Code, s: IrStruct, value: string): string | null {
    this.st = emptyState();
    this.code = out;
    const ctx = writeCtx(s, "-1", this.model.structName(s.id));
    const args: IrExpr[] = s.params.map(p => ({ kind: "param", name: p.name, type: p.type }));
    // A root's @alignEnd pads the whole output (a @base struct handles its own).
    const ends = s.base ? [] : s.layers.filter(l => l.kind === "alignEnd");
    for (const l of ends) out.line(this.alignEnd(l, ctx));
    const layers = ends.length ? s.layers.filter(l => l.kind !== "alignEnd") : undefined;
    return this.struct(s.id, args, value, ctx, layers);
  }

  /**
   * B4: members of field values the input leaves out, filled in by this struct before anything
   * reads them, on copies (the input is not changed).
   */
  private emitMemberFills(c: Code, s: IrStruct, ctx: WCtx): void {
    for (const f of flatFields(s.members)) {
      if (!("memberFills" in f)) continue;
      for (const fill of f.memberFills ?? []) {
        let t = stripLayers(f.type);
        if (fill.each && t.kind === "array") t = stripLayers(t.element);
        if (t.kind !== "struct") continue;
        const holder = this.model.goField(s, f.name);
        const ms = this.model.struct(t.struct);
        const m = this.model.goField(ms, fill.member);
        if (!m.ptr) continue;
        const v = this.expr(fill.value, ctx);
        const st = this.model.structName(t.struct);
        if (!fill.each) {
          const mf = ms.members.find(
            (x): x is IrField => x.kind === "field" && x.name === fill.member
          );
          if (!mf) continue;
          const mt = valueTypeOf(this.model, mf.type);
          const val = this.x.to(v, mt, this.exprCtx(ctx), fill.member);
          c.block(`if v.${holder.go} != nil && v.${holder.go}.${m.go} == nil`, () => {
            c.line(`vc, hc := *v, *v.${holder.go}`);
            c.line(`x := ${m.valueType}(${val})`);
            c.line(`hc.${m.go} = &x`);
            c.line(`vc.${holder.go} = &hc`);
            c.line(`v = &vc`);
          });
          continue;
        }
        c.block(
          `if yaffle.AnyMissing(v.${holder.go}, func(e *${st}) bool { return e.${m.go} == nil })`,
          () => {
            c.line(`vals := ${v.code}`);
            c.line(`vc := *v`);
            c.line(`vc.${holder.go} = make([]*${st}, len(v.${holder.go}))`);
            c.block(`for i, e := range v.${holder.go}`, () => {
              c.block(`if e != nil && e.${m.go} == nil && i < len(vals)`, () => {
                c.line(`ec := *e`);
                c.line(`x := ${m.valueType}(vals[i])`);
                c.line(`ec.${m.go} = &x`);
                c.line(`e = &ec`);
              });
              c.line(`vc.${holder.go}[i] = e`);
            });
            c.line(`v = &vc`);
          }
        );
      }
    }
  }

  /** `yaffle.Need` for each required field of a member list (missing values are INPUT). */
  private emitNeeds(c: Code, s: IrStruct, ms: readonly IrMember[], conditional: boolean): void {
    for (const g of this.requiredFields(s, ms, conditional))
      c.line(`yaffle.Need(w.PS, fr, v.${g.go} == nil, ${goStr(pathName(g.name))})`);
  }

  /** Required nilable input fields of the unconditional part of a member list. */
  private requiredFields(s: IrStruct, ms: readonly IrMember[], conditional: boolean): GoField[] {
    const out: GoField[] = [];
    for (const m of ms) {
      if (m.kind === "field") {
        if (m.input !== "required" || m.hidden || m.from || this.st.overrides.has(m.name)) continue;
        const g = this.model.goFieldOfDecl(s, m);
        if (!isNilable(g.type)) continue;
        // A nullable placement's nil is null, not missing.
        if (m.placement?.nullWhen && !m.placement.emptyIsNull && !g.ptr) continue;
        if (g.nilAbsent || (!conditional && g.type.startsWith("*"))) out.push(g);
      } else if (m.kind === "bits") {
        for (const b of m.fields) {
          if (b.name === null || b.input !== "required") continue;
          const g = this.model.goFieldOfDecl(s, b);
          if (g.ptr) out.push(g);
        }
      } else if (m.kind === "block" && !m.condition)
        out.push(...this.requiredFields(s, m.members, conditional));
    }
    return out;
  }

  // ── derive classification ─────────────────────────────────────────────────

  private deriveClass(
    s: IrStruct,
    e: IrExpr,
    seen: string[] = [],
    scope: readonly Frame[] = []
  ): DeriveClass {
    let cls: DeriveClass = "value";
    const bump = (c: DeriveClass): void => {
      if (RANK[c] > RANK[cls]) cls = c;
    };
    // a `@ref` target (or array of them): its position is known once refs are resolved
    const isRefField = (name: string): boolean =>
      this.model.fieldsNamed(s, name, scope).some(f => {
        if (f.field?.placement?.ownership === "ref") return true;
        const t = f.field && stripLayers(f.field.type);
        return t?.kind === "array" && t.elementPlacement?.ownership === "ref";
      });
    walkExpr(e, x => {
      if (x.kind === "call" && x.callee.kind === "builtin") {
        // `sizeof(expr)`, `bytesof(expr)`: the value encoded on its own
        if (x.argType) return;
        const n = x.callee.name;
        if (n === "sizeof" || n === "encodedSize") bump("size");
        else if (n === "offsetof" || n === "offsets") {
          const a = x.args[0];
          bump(a?.kind === "field" && isRefField(a.name) ? "ref" : "position");
        }
        // `written(p.d)`: known once that value is written (it may come later)
        else if (n === "bytesof" || n === "encode" || n === "written") bump("content");
      } else if (x.kind === "builtinValue" && (x.name === "offset" || x.name === "end"))
        bump("position");
      else if (x.kind === "field") {
        // every declaration the reference may mean (one per exclusive branch)
        for (const f of this.model.fieldsNamed(s, x.name, scope)) {
          const d = f.field?.derive ?? f.bit?.derive;
          const input = f.field?.input ?? f.bit?.input;
          if (d && input !== "required" && !seen.includes(x.name))
            bump(this.fieldClass(s, f, [...seen, x.name]));
        }
      }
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

  // ── expression context ────────────────────────────────────────────────────

  exprCtx(ctx: WCtx): ExprCtx {
    return {
      ...this.commonExprCtx(ctx),
      mode: "write",
      elementSizes: name => {
        if (ctx.selfArray?.name !== name || !ctx.selfArray.sizes)
          throw new BackendError(`elementSizes(${name}) outside its array`);
        return ctx.selfArray.sizes;
      },
      field: (name, type) => {
        // the array being written, inside its own elements (`arr[0..$index]`)
        if (ctx.selfArray?.name === name)
          return {
            code: ctx.selfArray.code,
            gt: ctx.selfArray.gt,
            kind: this.x.kindOf(type),
            safe: true
          };
        return this.fieldRef(name, type, ctx);
      },
      given: name => {
        const f = this.model.field(ctx.s, name, ctx.scope ?? []);
        const g = f && this.model.goFieldOf(ctx.s, f);
        if (!g?.nilAbsent) throw new BackendError(`given(${name}): not an optional input`);
        return `(v.${g.go} != nil)`;
      },
      builtin: name => {
        if (name === "offset") return ctx.offsetCode ?? "w.Position()";
        if (name === "end")
          return ctx.endCode ?? `yaffle.FailInt(yaffle.DERIVE, "$end is not available on write")`;
        if (name === "count") return ctx.count ?? "w.Count";
        return ctx.index;
      },
      encodeExpr: (valCode, t, plain) => this.encodeValue(valCode, t, plain, ctx),
      sizeof: f => `${this.extentVar(f)}.Size()`,
      offsetof: f => `${this.extentVar(f)}.Pos()`,
      encodedSize: (f, k) => `${this.extentVar(f)}.StageSize(${k})`,
      bytesof: f => `${this.extentVar(f)}.Bytes()`,
      encode: f => `${this.extentVar(f)}.PlainBytes()`,
      offsets: f => offsetsVar(f)
    };
  }

  private extentName(f: string): string {
    const list = [...this.st.extents];
    let i = list.indexOf(f);
    if (i < 0) {
      this.st.extents.add(f);
      i = list.length;
    }
    return `xt${i + 1}`;
  }

  private extentVar(f: string): string {
    this.st.extentRead.add(f);
    return this.extentName(f);
  }

  /** A field reference in the write context: input value, or the inlined derive. */
  private fieldRef(name: string, type: IrValueType, ctx: WCtx): CExpr {
    const override = this.st.overrides.get(name);
    if (override) return override;
    const f = this.model.field(ctx.s, name, ctx.scope ?? []);
    if (!f) throw new BackendError(`unknown field ${name} in ${ctx.s.name}`);
    const g = this.model.goFieldOf(ctx.s, f);
    const input = f.field ? f.field.input : f.bit!.input;
    const derive = f.field ? f.field.derive : f.bit!.derive;
    const inputCode = (): CExpr => this.x.typed(this.inputValue(g), type, !g.ptr);
    if (input === "required" && !f.field?.hidden) {
      if (derive && containsIt(derive))
        return this.x.compile(derive, this.exprCtx({ ...ctx, it: inputCode() }));
      return inputCode();
    }
    if (!derive) return inputCode();
    if (this.st.inlining.includes(name))
      throw new BackendError(`derive cycle through ${name} in ${ctx.s.name}`);
    this.st.inlining.push(name);
    // `it` in an optional input's derive: where nothing measures it, the input is required
    const it =
      input === "optional" && g.ptr
        ? this.x.typed(`yaffle.Required(v.${g.go}, ${goStr(name)})`, type, false)
        : undefined;
    const d = this.x.compile(derive, this.exprCtx({ ...ctx, it }));
    this.st.inlining.pop();
    if (input === "optional" && g.nilAbsent) {
      const vt = valueTypeOf(this.model, f.field ? f.field.type : f.bit!.type);
      const dv = this.x.to(d, vt, this.exprCtx(ctx), name);
      // a pointer, or a slice (nil when the input leaves it out)
      return this.x.typed(
        `yaffle.${g.ptr ? "Or" : "OrSlice"}(v.${g.go}, func() ${g.valueType} { return ${dv} })`,
        vt,
        false
      );
    }
    // a derived array (`map(…)` computes int64s) as the field holds it
    if ((type.kind === "array" || type.kind === "bytes") && d.gt !== this.model.goValueType(type))
      return this.x.typed(this.x.to(d, type, this.exprCtx(ctx), name), type);
    return d;
  }

  // ── members ───────────────────────────────────────────────────────────────

  private emitMembers(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
    this.preEncodeMembers(ms, ctx, L);
    for (const m of ms) {
      if (m.kind === "field") this.emitField(m, ctx, L);
      else if (m.kind === "bits") this.emitBits(m, ctx);
      else if (m.kind === "block") this.emitBlock(m, ctx, L);
      else this.emitSwitch(m, ctx, L);
    }
  }

  /** A branch: its required fields, then its members. */
  private emitBranch(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
    this.emitNeeds(this.code, ctx.s, ms, true);
    this.emitMembers(ms, ctx, L);
  }

  /**
   * The condition of a conditional block. One on `$end` is only known once the region is
   * written: the input's fields choose the branch, and the condition must agree once it is known.
   */
  private blockCondExpr(m: Extract<IrMember, { kind: "block" }>, ctx: WCtx): string {
    const c = this.code;
    if (!usesEnd(m.condition!)) return stripParens(this.expr(m.condition!, ctx).code);
    const taken = c.fresh("tk");
    c.line(`${taken} := ${this.branchPresence(ctx.s, m)}`);
    const d = this.deferredCtx(ctx);
    const cond = d.used(this.expr(m.condition!, d.ctx).code);
    const msg = goStr("a condition on $end disagrees with the fields given");
    c.line("w.DeferCheck(0, func() {");
    c.indent(() =>
      c.block(`if ${wrapP(cond)} != ${taken}`, () =>
        c.line(`yaffle.FailMsg(yaffle.DERIVE, ${msg})`)
      )
    );
    c.line("})");
    return taken;
  }

  /** Trailing `@size` layers whose size is only known later (measured by an earlier field). */
  private splitTrailingSizes(
    layers: readonly IrLayer[],
    ctx: WCtx
  ): { inner: IrLayer[]; outer: IrLayer[] } {
    let cut = layers.length;
    while (cut > 0) {
      const l = layers[cut - 1]!;
      if (l.kind !== "size" || this.deriveClass(ctx.s, l.size, [], ctx.scope) === "value") break;
      cut--;
    }
    return { inner: layers.slice(0, cut), outer: layers.slice(cut) };
  }

  /**
   * Encodes the fields and blocks marked `preEncode` (measured by an earlier variable-width
   * field, such as a `uleb128` `@size` length) ahead of time, so their sizes are known when that
   * earlier field is written; they are written later from these bytes.
   */
  private preEncodeMembers(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    for (const m of ms) {
      if (m.kind === "field" && m.preEncode && !m.from && !m.virtual) {
        const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${m.name}`, fieldName: m.name };
        const g = this.model.goFieldOfDecl(ctx.s, m);
        const vt = valueTypeOf(this.model, m.type);
        const toVt = (d: CExpr): string => this.x.to(d, vt, this.exprCtx(fctx), pathName(m.name));
        c.line(`w.Field(fr, ${goStr(pathName(m.name))})`);
        let value: string;
        const override = this.st.overrides.get(m.name);
        if (override) value = override.code;
        else if (m.input === "required" && !m.hidden) {
          if (g.raw)
            value = g.ptr ? `yaffle.Get(v.${g.raw.go}, ${goStr(m.name)})` : `v.${g.raw.go}`;
          else
            value =
              m.derive && containsIt(m.derive)
                ? toVt(this.fieldRef(m.name, vt, fctx))
                : this.inputValue(g);
        } else if (m.derive) value = toVt(this.fieldRef(m.name, vt, fctx));
        else value = this.inputValue(g);
        const checks = m.deriveKind === "constant" ? [] : m.checks.filter(ch => !ch.strictOnly);
        if (checks.length || !/^[A-Za-z0-9_.()*]+$/.test(value)) {
          const tmp = c.fresh("val");
          c.line(`${tmp} := ${value}`);
          value = tmp;
          this.emitWriteChecks(
            checks,
            this.x.typed(tmp, vt),
            fctx,
            m.input !== "absent" ? "CHECK" : "DERIVE"
          );
        }
        let inner = m.type;
        let outer: IrLayer[] = [];
        if (m.type.kind === "layered") {
          const split = this.splitTrailingSizes(m.type.layers, fctx);
          outer = split.outer;
          inner = split.inner.length
            ? { kind: "layered", inner: m.type.inner, layers: split.inner }
            : m.type.inner;
        }
        const ext = this.st.extents.has(m.name) ? this.extentName(m.name) : undefined;
        if (ext) c.line(`${ext} = w.Extent()`);
        const body = this.entryClosure(() => this.write(inner, value, { ...fctx, extent: ext }));
        const pre = c.fresh("pre");
        c.line(`${pre} := w.EncodeAlone(${body})`);
        if (ext) c.line(`w.SetPreEncoded(${ext}, ${pre})`);
        this.st.preEncoded.set(m, { data: pre, outerSizes: outer });
      } else if (m.kind === "block" && m.preEncode) {
        const { inner, outer } = this.splitTrailingSizes(m.layers, ctx);
        const pre = c.fresh("pre");
        const cond = m.condition ? this.blockCondExpr(m, ctx) : undefined;
        const bctx = m.condition ? inBranch(ctx, m, 0) : ctx;
        const innerExtents = new Set<string>();
        for (const sub of leafMembers(m.members))
          if (sub.kind === "field" && this.st.extents.has(sub.name))
            innerExtents.add(this.extentName(sub.name));
        const encode = (): string =>
          `w.EncodeAlone(${this.entryClosure(() =>
            this.emitLayers(inner, inner.length - 1, bctx, `${ctx.slot}.block`, undefined, x => {
              this.emitMembers(m.members, x, L);
              return null;
            })
          )})`;
        let condVar: string | undefined;
        if (cond !== undefined) {
          condVar = c.fresh("tk");
          c.line(`${condVar} := ${cond}`);
          c.line(`var ${pre} []byte`);
          c.block(`if ${condVar}`, () => {
            this.emitNeeds(c, ctx.s, m.members, true);
            c.line(`${pre} = ${encode()}`);
          });
        } else c.line(`${pre} := ${encode()}`);
        this.st.preEncoded.set(m, {
          data: pre,
          outerSizes: outer,
          cond: condVar,
          innerExtents: [...innerExtents]
        });
      }
    }
  }

  private emitBlock(
    m: Extract<IrMember, { kind: "block" }>,
    ctx: WCtx,
    L: string | undefined
  ): void {
    const c = this.code;
    const pe = this.st.preEncoded.get(m);
    if (pe) {
      // encoded ahead of time: its bytes, shifting the extents of its fields to where they land
      const emitPre = (bctx: WCtx): void => {
        const run = (): null => {
          const ps = c.fresh("ps");
          c.line(`${ps} := w.Offset()`);
          c.line(`w.Bytes(${pe.data})`);
          for (const ex of pe.innerExtents ?? []) c.line(`w.ShiftExtent(${ex}, ${ps})`);
          return null;
        };
        if (pe.outerSizes.length)
          this.emitLayers(
            pe.outerSizes,
            pe.outerSizes.length - 1,
            bctx,
            `${ctx.slot}.block`,
            undefined,
            run
          );
        else run();
      };
      if (pe.cond) {
        const parts: [string, () => void][] = [
          [`if ${pe.cond}`, () => emitPre(inBranch(ctx, m, 0))]
        ];
        const els = m.else;
        if (els) parts.push(["else", () => this.emitBranch(els, inBranch(ctx, m, 1), L)]);
        c.chain(parts);
      } else c.block("", () => emitPre(ctx));
      return;
    }
    const body = (bctx: WCtx): void => {
      this.emitLayers(
        m.layers,
        m.layers.length - 1,
        bctx,
        `${ctx.slot}.block`,
        undefined,
        inner => {
          this.emitMembers(m.members, inner, L);
          return null;
        }
      );
    };
    if (m.condition) {
      const parts: [string, () => void][] = [
        [
          `if ${this.blockCondExpr(m, ctx)}`,
          () => {
            this.emitNeeds(c, ctx.s, m.members, true);
            body(inBranch(ctx, m, 0));
          }
        ]
      ];
      const els = m.else;
      if (els) parts.push(["else", () => this.emitBranch(els, inBranch(ctx, m, 1), L)]);
      c.chain(parts);
    } else if (m.layers.length) c.block("", () => body(ctx));
    else this.emitMembers(m.members, ctx, L);
  }

  private emitSwitch(
    m: Extract<IrMember, { kind: "switch" }>,
    ctx: WCtx,
    L: string | undefined
  ): void {
    const c = this.code;
    const d = c.fresh("d");
    const disc = this.expr(m.discriminant, ctx);
    c.line(`${d} := ${disc.code}`);
    const parts: [string, () => void][] = m.cases.map((cs, i) => {
      const conds = cs.values.map(v =>
        stripParens(this.x.switchCaseCond({ ...disc, code: d }, v, this.exprCtx(ctx)))
      );
      const cond = conds.length > 1 ? conds.map(x => `(${x})`).join(" || ") : conds[0];
      return [
        `${i ? "else if" : "if"} ${cond}`,
        () => this.emitBranch(cs.members, inBranch(ctx, m, i), L)
      ];
    });
    const def = m.default;
    const last = def
      ? () => this.emitBranch(def, inBranch(ctx, m, m.cases.length), L)
      : () => c.line(`yaffle.Fail(yaffle.CHECK, "no case matches %v", ${d})`);
    if (parts.length) c.chain([...parts, ["else", last]]);
    else last();
  }

  /** The Go value of an input field (dereferenced). */
  private inputValue(g: GoField): string {
    return g.ptr ? `yaffle.Get(v.${g.go}, ${goStr(pathName(g.name))})` : `v.${g.go}`;
  }

  /** The value written for a field: input, or derive (immediately or as a fixup). */
  private emitField(f: IrField, ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    if (f.from) return;
    c.line(`w.Field(fr, ${goStr(pathName(f.name))})`);
    const g = this.model.goFieldOfDecl(ctx.s, f);
    const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, fieldName: f.name };
    const ext = this.st.extents.has(f.name) ? this.extentName(f.name) : undefined;
    const pe = this.st.preEncoded.get(f);
    if (pe) {
      // encoded ahead of time (preEncodeMembers): its bytes, inside the layers measured later
      const rs = ext ? c.fresh("ps") : undefined;
      if (rs) c.line(`${rs} := w.Offset()`);
      const run = (): null => {
        c.line(`w.Bytes(${pe.data})`);
        return null;
      };
      if (pe.outerSizes.length)
        this.emitLayers(pe.outerSizes, pe.outerSizes.length - 1, fctx, fctx.slot, ext, run);
      else run();
      if (ext && rs) c.line(`w.RebindExtent(${ext}, ${rs})`);
      return;
    }
    if (f.virtual) {
      this.emitVirtual(f, fctx);
      return;
    }
    const vt = fieldValueTypeOf(this.model, f);
    const toVt = (d: CExpr): string => this.x.to(d, vt, this.exprCtx(fctx), pathName(f.name));
    let value: string;
    let cls: DeriveClass = "value";
    const override = this.st.overrides.get(f.name);
    if (override) value = override.code;
    else if (f.input === "required" && !f.hidden) {
      if (g.raw) value = g.ptr ? `yaffle.Get(v.${g.raw.go}, ${goStr(f.name)})` : `v.${g.raw.go}`;
      else
        value =
          f.derive && containsIt(f.derive)
            ? toVt(this.fieldRef(f.name, vt, fctx))
            : this.inputValue(g);
      // A normalizing formula that measures sizes, positions or content is computed after layout.
      // (A value of variable size can't wait for layout: it is computed where it is written.)
      if (!g.raw && f.derive && containsIt(f.derive) && this.deferrable(f.type, f.derive, ctx))
        cls = this.fieldClass(ctx.s, this.model.refOf(ctx.s, f));
    } else if (f.derive) {
      const fc = this.fieldClass(ctx.s, this.model.refOf(ctx.s, f));
      cls = this.deferrable(f.type, f.derive, ctx) ? fc : "value";
      if (f.input === "optional" && cls !== "value" && g.nilAbsent) {
        // A given value is written as is; otherwise the derive runs after layout.
        c.chain([
          [
            `if v.${g.go} != nil`,
            () =>
              this.emitFieldValue(f, g.ptr ? `(*v.${g.go})` : `v.${g.go}`, fctx, L, ext, "value")
          ],
          [
            "else",
            () => {
              // `it` where nothing measures the field: the input is required there
              const it = g.ptr
                ? this.x.typed(`yaffle.Required(v.${g.go}, ${goStr(f.name)})`, vt, false)
                : undefined;
              this.emitFieldValue(
                f,
                toVt(this.expr(f.derive!, { ...fctx, it })),
                fctx,
                L,
                ext,
                cls
              );
            }
          ]
        ]);
        return;
      }
      value = toVt(this.fieldRef(f.name, vt, fctx));
    } else value = this.inputValue(g);
    this.emitFieldValue(f, value, fctx, L, ext, cls);
  }

  /**
   * A virtual field writes no bytes. Its value is the input (or the default); the fields it is
   * read from derive from it, and reading it back from them must give the value again.
   */
  private emitVirtual(f: IrField, ctx: WCtx): void {
    // derived from a size or position (`virtual u8 next = nextHigh * 4` used `at next`): the
    // value and its checks come after layout (an optional input: when the input leaves it out)
    const decl = this.model.field(ctx.s, f.name, ctx.scope ?? [])!;
    const g = this.model.goFieldOf(ctx.s, decl);
    if (f.derive && (f.input === "absent" || (f.input === "optional" && g.nilAbsent))) {
      const cls = this.fieldClass(ctx.s, decl);
      if (cls !== "value") {
        const later = (): void => {
          const { inner } = this.capture(() => this.emitVirtualChecks(f, ctx, true));
          this.code.line(`w.DeferCheck(${phaseOf(cls)}, func() {`);
          this.code.indent(() => this.code.append(inner));
          this.code.line("})");
        };
        if (f.input === "optional")
          this.code.chain([
            [`if v.${g.go} != nil`, () => this.emitVirtualChecks(f, ctx, false)],
            ["else", later]
          ]);
        else later();
        return;
      }
    }
    this.emitVirtualChecks(f, ctx, false);
  }

  private emitVirtualChecks(f: IrField, ctx: WCtx, late: boolean): void {
    const c = this.code;
    const vt = valueTypeOf(this.model, f.type);
    const value = this.fieldRef(f.name, vt, ctx);
    const tmp = c.fresh("val");
    c.line(`${tmp} := ${this.x.to(value, vt, this.exprCtx(ctx), f.name)}`);
    const checks = f.checks.filter(ch => !ch.strictOnly);
    this.emitWriteChecks(checks, this.x.typed(tmp, vt), ctx, "CHECK");
    const back = this.expr(f.virtual!.read, ctx);
    const eq = this.x.equality("!=", this.x.typed(tmp, vt), back, this.exprCtx(ctx));
    const fail = `yaffle.FailMsg(yaffle.DERIVE, ${goStr(`${f.name} does not read back from the fields it is made of`)})`;
    const cls = late ? "value" : this.deriveClass(ctx.s, f.virtual!.read, [], ctx.scope);
    if (cls === "value") {
      c.block(`if ${stripParens(eq)}`, () => c.line(fail));
    } else {
      c.line(`w.DeferCheck(${phaseOf(cls)}, func() {`);
      c.indent(() => c.block(`if ${stripParens(eq)}`, () => c.line(fail)));
      c.line("})");
    }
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
    const checks = f.deriveKind === "constant" ? [] : f.checks.filter(ch => !ch.strictOnly);
    // self-zeroing checksums (`bytesof(this)`) are filled in order, after the other content
    // content formulas in dependency order (`contentRank`)
    const phase =
      f.zeroSelf !== undefined || cls === "content"
        ? 2 + (f.contentRank ?? f.zeroSelf ?? 0)
        : phaseOf(cls);
    let v = value;
    if (
      !deferred &&
      (checks.length || f.placement?.nullWhen || !/^[A-Za-z0-9_.()*]+$/.test(value))
    ) {
      v = c.fresh("val");
      c.line(`${v} := ${value}`);
      this.emitWriteChecks(
        checks,
        this.x.typed(v, fieldValueTypeOf(this.model, f)),
        ctx,
        f.input !== "absent" ? "CHECK" : "DERIVE"
      );
    }
    if (f.placement) {
      this.emitPlaced(f, v, ctx, L, ext, deferred ? { value, phase, checks } : undefined);
      return;
    }
    if (ext) c.line(`${ext} = w.Extent()`);
    const entry = deferred
      ? this.writeDeferred(f.type, value, { ...ctx, extent: ext }, phase, checks, f.derive)
      : this.write(f.type, v, { ...ctx, extent: ext });
    if (ext) c.line(`w.Close(${ext})`);
    if (entry && L) c.line(`${L}.Set(${goStr(f.name)}, ${entry})`);
  }

  /**
   * An `at` field (or a pointer's target): a placeable at its offset (fixed, a trailer at the
   * region's end, or laid out and checked against where it lands), or with `@ref` an equal value
   * placed elsewhere. A nullable one places nothing when the value is null.
   */
  private emitPlaced(
    f: IrField,
    v: string,
    ctx: WCtx,
    L: string | undefined,
    ext: string | undefined,
    /** A value computed after layout (`u8 h[16] = md5(bytesof(t)) at pos`): reserved, filled then. */
    deferred?: { value: string; phase: number; checks: readonly IrCheck[] }
  ): void {
    const c = this.code;
    const pl = f.placement!;
    const name = goStr(pathName(f.name));
    const key = goStr(this.model.typeKey(f.type));
    // a nullable value of a non-nilable Go type is a pointer to it
    const nullable = Boolean(pl.nullWhen && !pl.emptyIsNull);
    const typedV = nullable && !isNilable(this.model.goType(f.type)) ? `(*${v})` : v;
    const isNull =
      pl.nullWhen && !deferred ? (pl.emptyIsNull ? `len(${v}) == 0` : `${v} == nil`) : undefined;
    let optsCode = "yaffle.PlaceOpts{}";
    if (pl.ownership !== "ref") {
      const opts: string[] = [];
      if (pl.trailer) opts.push(`Trailer: ${this.len(pl.trailer, ctx)}`, "HasTrailer: true");
      else if (pl.fixed) opts.push(`Fixed: ${this.num(pl.offset, ctx)}`, "HasFixed: true");
      if (pl.constraint)
        opts.push(`Modulus: ${pl.constraint.modulus}`, `Remainder: ${pl.constraint.remainder}`);
      optsCode = `yaffle.PlaceOpts{${opts.join(", ")}}`;
      if (!pl.fixed && !pl.trailer && (pl.givenBy || pl.min)) {
        const po = c.fresh("po");
        c.line(`${po} := ${optsCode}`);
        if (pl.min) c.line(`${po}.Min, ${po}.HasMin = ${this.num(pl.min, ctx)}, true`);
        if (pl.givenBy) {
          // optional offset fields: exactly at the offset when the input gives them
          const given = pl.givenBy
            .map(n => `v.${this.model.goField(ctx.s, n, ctx.scope).go} != nil`)
            .join(" && ");
          c.block(`if ${given}`, () =>
            c.line(`${po}.Fixed, ${po}.HasFixed = ${this.num(pl.offset, ctx)}, true`)
          );
        }
        optsCode = po;
      }
    }
    const place = (): string => {
      const wctx: WCtx = { ...ctx, extent: ext };
      if (pl.ownership === "ref") {
        // `@ref`: the offset of an equal value placed in this base or an enclosing one
        const enc = this.entryClosure(() => this.write(f.type, typedV, wctx));
        return `w.RefTarget(${this.identity(f.type, typedV)}, ${key}, ${name}, ${funcLit("func() []byte", `w.EncodeAlone(${enc})`)})`;
      }
      const body = this.entryClosure(() => {
        // the extent starts in the placeable's block (its own size layers measure it while written)
        if (ext) this.code.line(`w.AnchorExtent(${ext})`);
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
      const id = deferred ? "nil" : this.identity(f.type, typedV);
      return `w.PlaceShared(${name}, ${id}, ${key}, ${body}, ${optsCode}, v)`;
    };
    if (ext) c.line(`${ext} = w.Extent()`);
    const placed = (): void => {
      const P = c.fresh("pl");
      c.line(`${P} := ${place()}`);
      if (ext) c.line(`w.BindExtent(${ext}, ${P}, ${pl.emptyIsNull === true})`);
      if (pl.ownership === "ref") return;
      if (L) c.line(`${L}.Set(${goStr(this.layoutKey(f, ctx))}, ${P})`);
      if (pl.fixed || pl.trailer) return;
      const plain = this.num(pl.offset, ctx);
      if (ext && plain === `${ext}.Pos()`) return;
      // the offset as it is here, evaluated after layout
      const cls = this.deriveClass(ctx.s, pl.offset, [], ctx.scope);
      const d = this.deferredCtx(ctx);
      const off = d.used(this.num(pl.offset, d.ctx));
      c.line(
        `w.DeferCheck(${phaseOf(cls)}, func() { yaffle.CheckPlacement(${off}, ${P}, ${name}) })`
      );
    };
    if (!isNull) {
      placed();
      return;
    }
    if (ext) {
      c.chain([
        [`if ${isNull}`, () => c.line(`w.Close(${ext})`)],
        ["else", placed]
      ]);
    } else c.block(`if !(${isNull})`, placed);
    // the offset field's null value must agree with the value's
    const isN = c.fresh("isn");
    c.line(`${isN} := ${isNull}`);
    const d = this.deferredCtx(ctx);
    const nullCond = d.used(this.expr(pl.nullWhen!, d.ctx).code);
    c.line(`w.DeferCheck(${pl.ownership === "ref" ? 1 : 0}, func() {`);
    c.indent(() =>
      c.block(`if ${wrapP(nullCond)} != ${isN}`, () =>
        c.line(`yaffle.FailMsg(yaffle.DERIVE, "nullable offset disagrees with target value")`)
      )
    );
    c.line("})");
  }

  /**
   * The key of a placed field in its struct's layout: a placed table of `@ref` pointers
   * (`_ptr_<name>`) goes by the pointers' name (`layout { <name> }`).
   */
  private layoutKey(f: IrField, ctx: WCtx): string {
    if (!f.name.startsWith("_ptr_")) return f.name;
    const base = pathName(f.name);
    const bf = this.model.field(ctx.s, base, ctx.scope ?? [])?.field;
    const bt = bf && stripLayers(bf.type);
    return bf?.placement?.ownership === "ref" ||
      (bt?.kind === "array" && bt.elementPlacement?.ownership === "ref")
      ? base
      : f.name;
  }

  private emitWriteChecks(
    checks: readonly IrCheck[],
    value: CExpr,
    ctx: WCtx,
    code: "CHECK" | "DERIVE"
  ): void {
    for (const ch of checks) {
      // `@verify` holds: the writer stores the formula
      if (ch.deferred) continue;
      if (!usesEnd(ch.expr)) this.emitCheck(this.code, ch, value, ctx, code);
    }
  }

  /** `if !check { fail }` with `it` bound to value. */
  private emitCheck(
    out: Code,
    ch: IrCheck,
    value: CExpr,
    ctx: WCtx,
    code: "CHECK" | "DERIVE"
  ): void {
    const cond = this.expr(ch.expr, { ...ctx, it: value }).code;
    out.block(`if !${wrapP(cond)}`, () =>
      out.line(`yaffle.FailMsg(yaffle.${code}, ${goStr(`check failed: ${ch.message}`)})`)
    );
  }

  /**
   * Whether a value of type `t` can be written as a fixup (its size known without its value): a
   * `uint(w)` whose width is known where it is written (not after layout).
   */
  private deferrable(t: IrType, derive: IrExpr | undefined, ctx: WCtx): boolean {
    const x = stripLayers(t);
    switch (x.kind) {
      case "transform":
        return this.deferrable(x.inner, derive, ctx);
      case "prim":
      case "bool":
      case "enum":
        return true;
      case "dynInt":
        return (
          literalInt(x.width) !== undefined ||
          this.deriveClass(ctx.s, x.width, [], ctx.scope ?? []) === "value"
        );
      case "extern": {
        const ex = this.model.extern(x.extern);
        return ex.kind === "type" && ex.fixedSize !== undefined;
      }
      case "array":
      case "bytes":
        if (x.kind === "array" && !this.deferrable(x.element, undefined, ctx)) return false;
        if (x.length.kind === "count") return true;
        // `u32 ptrs[] = offsets(items)`: as many as items has
        return (
          (x.length.kind === "rest" || x.length.kind === "until") &&
          offsetsSource(derive) !== undefined
        );
      case "string":
        return this.model.staticSize(x) !== undefined;
      default:
        return false;
    }
  }

  /** Writes a derived value whose computation needs sizes/positions/content (a fixup). */
  private writeDeferred(
    t: IrType,
    value: string,
    ctx: WCtx,
    phase: number,
    checks: readonly IrCheck[],
    derive: IrExpr | undefined
  ): string | null {
    const vt = valueTypeOf(this.model, t);
    // `@verify` holds: the writer stores the formula
    const live = checks.filter(ch => !ch.deferred);
    /** A func literal computing the value (checked), converted by conv. */
    const compute = (raw: string, retType: string, conv = (x: string): string => x): string => {
      if (!live.length) return funcLit(`func() ${retType}`, conv(raw));
      const body = new Code();
      body.block(`func() ${retType}`, () => {
        body.line(`it := ${raw}`);
        for (const ch of live) this.emitCheck(body, ch, this.x.typed("it", vt), ctx, "DERIVE");
        body.line(`return ${conv("it")}`);
      });
      return body.toString();
    };
    // the array an `offsets(items)` value measures: items
    const offsetsArr = (lctx: WCtx): string => {
      const src = offsetsSource(derive);
      const sf = src !== undefined ? this.model.field(ctx.s, src, ctx.scope ?? []) : undefined;
      const st = sf?.field?.type;
      if (!src || !st)
        throw new BackendError("cannot write a deferred array whose length is not known");
      return this.fieldRef(src, valueTypeOf(this.model, st), lctx).code;
    };
    // the length of an array derived as `offsets(items)` (rest or until): that of items
    const offsetsLen = (lctx: WCtx): string => `len(${offsetsArr(lctx)})`;
    // a count known only after layout (`let n = bytesof(h)[2]` over a size the layout fills in)
    // can't reserve the room now: `offsets(items)` has one element per element of items, and the
    // count is checked against that after layout
    const countLen = (e: IrExpr, lctx: WCtx): string => {
      if (
        offsetsSource(derive) === undefined ||
        this.deriveClass(ctx.s, e, [], ctx.scope) === "value"
      )
        return this.len(e, lctx);
      const arr = offsetsArr(lctx);
      this.lengthCheck(e, lctx, arr);
      return `len(${arr})`;
    };
    const leaf = (tt: IrType, raw: string, lctx: WCtx): string | null => {
      const c = this.code;
      switch (tt.kind) {
        case "prim":
        case "enum": {
          const prim = tt.kind === "prim" ? tt.prim : this.model.enum(tt.enum).storage;
          c.line(
            `w.DeferPrim(${primConst(prim)}, ${this.leOf(tt.endian, lctx)}, ${phase}, ${compute(raw, "any")})`
          );
          return null;
        }
        case "dynInt": {
          const gt = tt.signed ? "int64" : "uint64";
          c.line(
            `w.DeferDynInt${tt.signed ? "I" : "U"}(${this.len(tt.width, lctx)}, ${this.leOf(tt.endian, lctx)}, ${phase}, ${compute(raw, gt)})`
          );
          return null;
        }
        case "bool":
          c.line(`w.DeferPrim(yaffle.U8, true, ${phase}, ${compute(raw, "any")})`);
          return null;
        case "extern": {
          const x = this.model.extern(tt.extern);
          if (x.kind !== "type" || x.fixedSize === undefined) break;
          const gt = this.model.goValueType(x.valueType);
          const args = this.args(tt.args, x.params, lctx);
          c.line(
            `yaffle.DeferExtern[${gt}](w, ${this.mod.extern(tt.extern)}, []any{${args.join(", ")}}, ${x.fixedSize}, ${phase}, ${compute(raw, gt)})`
          );
          return null;
        }
        case "transform": {
          if (!tt.write) return leaf(tt.inner, raw, lctx);
          const w = this.expr(tt.write, {
            ...lctx,
            it: this.x.typed(`(${raw})`, tt.valueType, false)
          });
          const innerVt = valueTypeOf(this.model, tt.inner);
          return leaf(tt.inner, this.x.to(w, innerVt, this.exprCtx(lctx), lctx.fieldName), lctx);
        }
        case "layered":
          return this.emitLayers(
            tt.layers,
            tt.layers.length - 1,
            lctx,
            lctx.slot,
            lctx.extent,
            inner => leaf(tt.inner, raw, inner)
          );
        case "array": {
          // `u32 offsets[n] = offsets(items)`: n known now, the elements after layout
          if (tt.length.kind !== "count" && tt.length.kind !== "rest" && tt.length.kind !== "until")
            break;
          const el = stripLayers(tt.element);
          const n = c.fresh("n");
          c.line(
            `${n} := ${tt.length.kind === "count" ? countLen(tt.length.expr, lctx) : offsetsLen(lctx)}`
          );
          const get = c.fresh("dv");
          const k = c.fresh("k");
          c.line(`${get} := yaffle.Memo(${compute(raw, this.model.goType(tt))})`);
          c.block(`for ${k} := 0; ${k} < ${n}; ${k}++`, () => {
            c.line(`${k} := ${k}`);
            const at = `${get}()[${k}]`;
            if (el.kind === "prim")
              c.line(
                `w.DeferPrim(${primConst(el.prim)}, ${this.leOf(el.endian, lctx)}, ${phase}, func() any { return ${at} })`
              );
            else if (el.kind === "enum")
              c.line(
                `w.DeferPrim(${primConst(this.model.enum(el.enum).storage)}, ${this.leOf(el.endian, lctx)}, ${phase}, func() any { return ${at} })`
              );
            else if (el.kind === "dynInt") {
              const gt = el.signed ? "int64" : "uint64";
              c.line(
                `w.DeferDynInt${el.signed ? "I" : "U"}(${this.len(el.width, lctx)}, ${this.leOf(el.endian, lctx)}, ${phase}, func() ${gt} { return ${gt}(${at}) })`
              );
            } else if (el.kind === "extern") {
              const x = this.model.extern(el.extern);
              if (x.kind !== "type" || x.fixedSize === undefined)
                throw new BackendError(`cannot write a deferred array of extern ${x.name}`);
              const gt = this.model.goValueType(x.valueType);
              const args = this.args(el.args, x.params, lctx);
              c.line(
                `yaffle.DeferExtern[${gt}](w, ${this.mod.extern(el.extern)}, []any{${args.join(", ")}}, ${x.fixedSize}, ${phase}, func() ${gt} { return ${at} })`
              );
            } else
              throw new BackendError(
                `cannot write a deferred array of elements of type ${el.kind}`
              );
          });
          if (tt.length.kind === "until") {
            const term = this.expr(tt.length.terminator, lctx);
            const elemVt = valueTypeOf(this.model, tt.element);
            this.write(tt.element, this.x.to(term, elemVt, this.exprCtx(lctx)), lctx);
          }
          return null;
        }
        case "bytes":
        case "string": {
          if (tt.kind === "bytes" && this.model.staticSize(tt) === undefined) {
            if (
              tt.length.kind !== "count" &&
              tt.length.kind !== "rest" &&
              tt.length.kind !== "until"
            )
              break;
            const n =
              tt.length.kind === "count" ? countLen(tt.length.expr, lctx) : offsetsLen(lctx);
            c.line(`w.DeferBytes(${n}, ${phase}, ${compute(raw, "[]byte")})`);
            if (tt.length.kind === "until")
              c.line(`w.U8(${this.byteOf(this.expr(tt.length.terminator, lctx))})`);
            return null;
          }
          const n = this.model.staticSize(tt);
          if (n === undefined) break;
          const conv = (x: string): string =>
            tt.kind === "string"
              ? `yaffle.EncodeFixedString(${x}, ${n}, ${encConst(tt.encoding)}, ${tt.unit === 1 ? "true" : this.leOf(tt.endian, lctx)})`
              : x;
          c.line(`w.DeferBytes(${n}, ${phase}, ${compute(raw, "[]byte", conv)})`);
          return null;
        }
      }
      throw new BackendError(`cannot write a deferred derived value of type ${tt.kind}`);
    };
    return leaf(t, value, ctx);
  }

  /** A func literal returning an LEntry around what f emits. */
  private entryClosure(f: () => string | null): string {
    const { inner, value } = this.capture(f);
    const body = new Code();
    body.block("func() yaffle.LEntry", () => {
      body.append(inner);
      body.line(`return ${value ?? "nil"}`);
    });
    return body.toString();
  }

  /** The identity key of a value (struct/union pointers, slices) for target sharing. */
  private identity(t: IrType, value: string): string {
    const g = this.model.goType(t);
    if (g.startsWith("*")) return value;
    // byte arrays too: two pointers to one byte array are one target (D3)
    if (g.startsWith("[]")) return `yaffle.SliceID(${value})`;
    return "nil";
  }

  // ── types ─────────────────────────────────────────────────────────────────

  /** Emits the write of value with type t; returns code of the produced layout entry, or null. */
  private write(t: IrType, value: string, ctx: WCtx): string | null {
    if (!this.model.isRefTarget(t)) return this.writeInner(t, value, ctx);
    // A possible @ref target: its encoding is registered where it lands.
    const s = this.code.fresh("rs");
    this.code.line(`${s} := w.Offset()`);
    const e = this.writeInner(t, value, ctx);
    this.code.line(`w.RefSite(${goStr(this.model.typeKey(t))}, ${s}, ${this.identity(t, value)})`);
    return e;
  }

  private writeInner(t: IrType, value: string, ctx: WCtx): string | null {
    const c = this.code;
    switch (t.kind) {
      case "prim":
        c.line(this.primWrite(t.prim, value, this.leOf(t.endian, ctx)));
        return null;
      case "dynInt": {
        const conv = t.signed ? `int64(${value})` : `uint64(${value})`;
        c.line(
          `w.DynInt${t.signed ? "I" : "U"}(${this.len(t.width, ctx)}, ${conv}, ${this.leOf(t.endian, ctx)})`
        );
        return null;
      }
      case "bool":
        c.line(`w.Bool(${value})`);
        return null;
      case "string": {
        const le = t.unit === 1 ? "true" : this.leOf(t.endian, ctx);
        if (t.length.kind === "until") {
          const term = this.unitOf(this.expr(t.length.terminator, ctx));
          c.line(`w.StrUntilTerm(${value}, ${t.unit}, ${encConst(t.encoding)}, ${le}, ${term})`);
          return null;
        }
        if (
          t.length.kind === "count" &&
          this.deriveClass(ctx.s, t.length.expr, [], ctx.scope) !== "value"
        ) {
          // a count known only after the string is written (`u16 n = sizeof(name)  char name[n]`):
          // the string is written as it is, and its code units checked against the count after layout
          const so = c.fresh("so");
          c.line(`${so} := w.Offset()`);
          if (t.exact) c.line(`w.StrRestExact(${value}, ${encConst(t.encoding)}, ${le})`);
          else c.line(`w.Str(${value}, ${t.unit}, ${encConst(t.encoding)}, ${le}, 'r', 0)`);
          const su = c.fresh("su");
          c.line(`${su} := (w.Offset() - ${so}) / ${t.unit}`);
          this.lengthCheck(t.length.expr, ctx, value, su);
          return null;
        }
        const mode = t.length.kind === "count" ? "'c'" : "'r'";
        const n = t.length.kind === "count" ? this.len(t.length.expr, ctx) : "0";
        if (t.exact && t.length.kind === "count")
          c.line(`w.StrExact(${value}, ${t.unit}, ${encConst(t.encoding)}, ${le}, ${n})`);
        else if (t.exact) c.line(`w.StrRestExact(${value}, ${encConst(t.encoding)}, ${le})`);
        else c.line(`w.Str(${value}, ${t.unit}, ${encConst(t.encoding)}, ${le}, ${mode}, ${n})`);
        return null;
      }
      case "bytes": {
        const n =
          t.length.kind === "count" ? this.lengthCheck(t.length.expr, ctx, value) : undefined;
        if (n !== undefined) c.line(`w.BytesN(${value}, ${n})`);
        else if (t.length.kind === "until")
          c.line(`w.BytesUntil(${value}, ${this.byteOf(this.expr(t.length.terminator, ctx))})`);
        else if (t.length.kind === "untilPredicate") {
          // only the last byte may (and must) satisfy the predicate
          const pred = t.length.predicate;
          const b = c.fresh("b");
          const k = c.fresh("k");
          c.line(`${b} := ${value}`);
          c.block(`if len(${b}) == 0`, () =>
            c.line(
              `yaffle.Fail(yaffle.CHECK, "until: the byte array needs an element that ends it")`
            )
          );
          c.block(`for ${k} := range ${b}`, () => {
            const it = this.x.typed(`${b}[${k}]`, { kind: "int", bits: 8, signed: false });
            const cond = this.expr(pred, { ...ctx, it }).code;
            c.block(`if ${wrapP(cond)} != (${k} == len(${b})-1)`, () =>
              c.line(
                `yaffle.Fail(yaffle.CHECK, "until: only the last byte may (and must) end the array")`
              )
            );
          });
          c.line(`w.Bytes(${b})`);
        } else c.line(`w.Bytes(${value})`);
        return null;
      }
      case "array":
        return this.array(t, value, ctx);
      case "struct":
        return this.struct(t.struct, t.args, value, ctx);
      case "enum": {
        const st = this.model.enum(t.enum).storage;
        c.line(this.primWrite(st, `${primGo(st)}(${value})`, this.leOf(t.endian, ctx)));
        return null;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        if (x.kind !== "type") throw new BackendError(`extern ${x.name} is not a type`);
        const args = this.args(t.args, x.params, ctx);
        c.line(
          `yaffle.WriteExtern[${this.model.goValueType(x.valueType)}](w, ${this.mod.extern(t.extern)}, ${value}, []any{${args.join(", ")}}, ${x.fixedSize ?? -1})`
        );
        return null;
      }
      case "union":
        return this.union(t, value, ctx);
      case "transform":
        return this.transform(t, value, ctx);
      case "layered": {
        const inner = stripLayers(t.inner);
        return this.emitLayers(
          t.layers,
          t.layers.length - 1,
          { ...ctx, reuse: inner.kind === "struct" ? value : undefined },
          ctx.slot,
          ctx.extent,
          x => this.write(t.inner, value, x)
        );
      }
    }
  }

  private union(t: Extract<IrType, { kind: "union" }>, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const info = this.model.unionOf(t);
    const u = c.fresh("u");
    const hasL = this.model.hasPlaceables(t);
    const l = hasL ? c.fresh("l") : "";
    c.line(`${u} := ${value}`);
    c.block(`if ${u} == nil`, () => c.line(`yaffle.Fail(yaffle.INPUT, "missing union value")`));
    if (hasL) c.line(`var ${l} yaffle.LEntry`);
    c.line(`switch ${u}.Type {`);
    t.variants.forEach((vr, i) => {
      c.line(`case ${goStr(vr.name)}:`);
      c.indent(() => {
        const e = this.write(vr.type, `${u}.${info.variants[i]!.go}`, ctx);
        if (e && hasL) c.line(`${l} = ${e}`);
      });
    });
    c.line("default:");
    c.indent(() => c.line(`yaffle.Fail(yaffle.INPUT, "unknown union variant %q", ${u}.Type)`));
    c.line("}");
    return hasL ? l : null;
  }

  /** A two-way transform: the value is written through `write` and must read back. */
  private transform(
    t: Extract<IrType, { kind: "transform" }>,
    value: string,
    ctx: WCtx
  ): string | null {
    if (!t.write) return this.write(t.inner, value, ctx);
    const c = this.code;
    const val = c.fresh("tv");
    c.line(`${val} := ${value}`);
    const innerVt = valueTypeOf(this.model, t.inner);
    const ectx = this.exprCtx(ctx);
    const w = this.expr(t.write, { ...ctx, it: this.x.typed(val, t.valueType) });
    const raw = c.fresh("raw");
    const untyped = w.gt === "untyped";
    c.line(`${raw} := ${untyped ? `int64(${w.code})` : w.code}`);
    const rawC: CExpr = { code: raw, gt: untyped ? "int64" : w.gt, kind: w.kind, safe: true };
    if (w.range) rawC.range = w.range;
    const back = this.expr(t.read, { ...ctx, it: rawC });
    const value64 = this.x.asFloat(this.x.typed(val, t.valueType));
    if (t.valueType.kind === "float" && innerVt.kind === "int") {
      // A float stored as an integer must be within half a step of what reads back.
      const r = rawC.range ?? [-(1n << 63n), (1n << 63n) - 2n];
      const range: [bigint, bigint] = [r[0] + 1n, r[1] + 1n];
      const rawNext: CExpr =
        rawC.gt === "int64" && r[1] < (1n << 63n) - 1n
          ? { code: `(${raw} + 1)`, gt: "int64", kind: "int", range }
          : {
              code: `yaffle.BigAdd(${this.x.asBig(rawC, ectx)}, yaffle.BigI(1))`,
              gt: "big",
              kind: "int",
              range
            };
      const next = this.expr(t.read, { ...ctx, it: rawNext });
      c.line(
        `yaffle.CheckFloatRoundTrip(${value64}, ${this.x.asFloat(back)}, ${this.x.asFloat(next)})`
      );
    } else if (t.valueType.kind === "float") {
      c.line(
        `yaffle.CheckFloatRoundTrip(${value64}, ${this.x.asFloat(back)}, ${this.x.asFloat(back)})`
      );
    } else {
      c.line(`yaffle.CheckRoundTrip(${val}, ${this.x.to(back, t.valueType, ectx)})`);
    }
    return this.write(t.inner, this.x.to(rawC, innerVt, ectx, ctx.fieldName), ctx);
  }

  /**
   * The length a count expression gives, for checking the written value. When it depends on sizes
   * or positions (`u8 gap[tOfs - 0x19 - $offset]`), the check runs after layout instead and this
   * returns undefined.
   */
  private lengthCheck(e: IrExpr, ctx: WCtx, value: string, actual?: string): string | undefined {
    if (this.deriveClass(ctx.s, e, [], ctx.scope) === "value") return this.len(e, ctx);
    const d = this.deferredCtx(ctx);
    const n = d.used(this.len(e, d.ctx));
    const got = actual ?? `len(${value})`;
    // inside a codec region, the check may read sizes of the layers around it: run it last
    this.code.line(
      ctx.inCodec
        ? `w.DeferCheckLate(func() { yaffle.CheckLength(${got}, ${n}) })`
        : `w.DeferCheck(0, func() { yaffle.CheckLength(${got}, ${n}) })`
    );
    return undefined;
  }

  /**
   * A context for expressions evaluated after layout (in a fixup or deferred check) that read
   * `$offset` and `$end` as they are here: the current position and the end of the enclosing
   * `@size` window or region.
   */
  private deferredCtx(ctx: WCtx): { ctx: WCtx; used: (code: string) => string } {
    const c = this.code;
    const m = c.fresh("m");
    c.line(`${m} := w.Mark()`);
    const end = c.fresh("end");
    c.line(`${end} := w.EndAt()`);
    // marks the locals the compiled code doesn't read as used (Go rejects unused locals)
    const used = (code: string): string => {
      for (const x of [m, end]) if (!mentions(code, x)) c.line(`_ = ${x}`);
      return code;
    };
    return { ctx: { ...ctx, offsetCode: `${m}.Abs()`, endCode: `${end}()` }, used };
  }

  /**
   * Whether the input takes the then-branch of a conditional block, from the fields it gives
   * (for conditions only known after writing): any input field of the then-branch, else none of
   * the else-branch's.
   */
  private branchPresence(s: IrStruct, m: Extract<IrMember, { kind: "block" }>): string {
    const present = (ms: readonly IrMember[]): string[] => {
      const out: string[] = [];
      const add = (decl: IrField | IrBitField): void => {
        const g = this.model.goFieldOfDecl(s, decl);
        if (g.nilAbsent) out.push(`v.${g.go} != nil`);
      };
      for (const x of leafMembers(ms)) {
        if (x.kind === "field") {
          if (x.input !== "absent" && !x.hidden) add(x);
        } else for (const b of x.fields) if (b.name !== null && b.input !== "absent") add(b);
      }
      return out;
    };
    const then = present(m.members);
    if (then.length) return then.length > 1 ? `(${then.join(" || ")})` : then[0]!;
    const els = present(m.else ?? []);
    return els.length ? `!(${els.join(" || ")})` : "true";
  }

  private primWrite(p: string, value: string, le: string): string {
    switch (p) {
      case "u8":
        return `w.U8(${value})`;
      case "i8":
        return `w.I8(${value})`;
      case "f16":
        return `w.F16(float64(${value}), ${le})`;
      case "u24":
        return `w.Uint(yaffle.U24, uint64(${value}), ${le})`;
      case "i24":
        return `w.Int(yaffle.I24, int64(${value}), ${le})`;
      case "u40":
      case "u48":
      case "u56":
        return `w.Uint(${primConst(p)}, ${value}, ${le})`;
      case "i40":
      case "i48":
      case "i56":
        return `w.Int(${primConst(p)}, ${value}, ${le})`;
      default:
        return `w.${p.toUpperCase()}(${value}, ${le})`;
    }
  }

  private struct(
    id: string,
    args: readonly IrExpr[],
    value: string,
    ctx: WCtx,
    layersOverride?: readonly IrLayer[]
  ): string | null {
    const s = this.model.struct(id);
    // struct layers apply here, reading this use site's arguments
    const layers = boundStructLayers(
      s,
      args,
      layersOverride ?? (s.base ? s.layers.filter(l => l.kind !== "alignEnd") : s.layers)
    );
    const call = (inner: WCtx): string | null => {
      const callExpr = `write${this.model.structName(id)}(${["w", value, ...this.structArgs(s, args, inner)].join(", ")})`;
      // a value pointers or `at` fields may refer to: they point here instead of writing a copy
      const st: IrType = { kind: "struct", struct: id, args: [] };
      if (this.model.identityStructs.has(id) && !s.base)
        this.code.line(
          `w.Anchor(${this.identity(st, value)}, ${goStr(this.model.typeKey(st))}, ${goStr(inner.fieldName)})`
        );
      if (!this.model.structHasPlaceables(s.id)) {
        this.code.line(callExpr);
        return null;
      }
      const l = this.code.fresh("l");
      this.code.line(`${l} := ${callExpr}`);
      return l;
    };
    if (!layers.length) return call(ctx);
    return this.emitLayers(
      layers,
      layers.length - 1,
      { ...ctx, reuse: value },
      `${ctx.slot}#${s.name}`,
      undefined,
      call
    );
  }

  private array(t: Extract<IrType, { kind: "array" }>, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const a = c.fresh("a");
    const i = c.fresh("i");
    const el = c.fresh("el");
    const ix = c.fresh("ix");
    c.line(`${a} := ${value}`);
    if (t.length.kind === "count") {
      const n = this.lengthCheck(t.length.expr, ctx, a);
      if (n !== undefined && n !== `len(${value})` && n !== `len(${a})`)
        c.line(`yaffle.CheckLength(len(${a}), ${n})`);
    }
    const la = this.model.hasPlaceables(t) ? c.fresh("la") : undefined;
    if (la) c.line(`${la} := &yaffle.LArray{}`);
    const ep = t.elementPlacement;
    const setIndex =
      this.elementUsesIndex(t.element, true) ||
      (ep !== undefined &&
        someExpr(ep.offset, x => x.kind === "builtinValue" && x.name === "index"));
    const setCount = this.elementUsesCount(t.element);
    c.line(`${ix} := w.PushIndex()`);
    const saved = setIndex ? c.fresh("ri") : undefined;
    if (saved) c.line(`${saved} := w.Index`);
    const savedCount = setCount ? c.fresh("rc") : undefined;
    if (savedCount) {
      c.line(`${savedCount} := w.Count`);
      c.line(`w.Count = len(${a})`);
    }
    const avt = valueTypeOf(this.model, t);
    const elemVt = avt.kind === "array" ? avt.element : valueTypeOf(this.model, t.element);
    // the array itself, inside its elements (`arr[0..$index]`)
    const selfRef = !ctx.selfArray && arraySelfRefs(t, ctx.fieldName || undefined);
    // `elementSizes(arr)` in the elements: the bytes of each element written so far
    const sizes = selfRef && usesElementSizes(t, ctx.fieldName) ? c.fresh("z") : undefined;
    if (sizes && ep) throw new BackendError("elementSizes() needs inline elements");
    if (sizes) c.line(`${sizes} := []int64{}`);
    const ectx: WCtx = {
      ...ctx,
      index: i,
      count: `len(${a})`,
      extent: undefined,
      idx: [...ctx.idx, i],
      ...(selfRef
        ? {
            selfArray: {
              name: ctx.fieldName,
              code: a,
              gt: this.model.goType(t),
              elem: elemVt,
              sizes
            }
          }
        : {})
    };
    const term = t.length.kind === "until" ? this.expr(t.length.terminator, ctx) : undefined;
    const pred = t.length.kind === "untilPredicate" ? t.length.predicate : undefined;
    // `[while cond]`: each element must satisfy it (unless it looks ahead or at `$end`)
    const whileCond =
      t.length.kind === "while" &&
      !someExpr(
        t.length.condition,
        x => x.kind === "peek" || (x.kind === "builtinValue" && x.name === "end")
      )
        ? t.length.condition
        : undefined;
    const offsetList =
      ctx.fieldName && this.st.offsetLists.has(ctx.fieldName)
        ? offsetsVar(ctx.fieldName)
        : undefined;
    c.block(`for ${i}, ${el} := range ${a}`, () => {
      c.line(`w.SetIndex(${ix}, ${i})`);
      if (saved) c.line(`w.Index = ${i}`);
      const elC = this.x.typed(el, elemVt);
      if (whileCond) {
        const cond = this.expr(whileCond, ectx).code;
        c.block(`if !${wrapP(cond)}`, () =>
          c.line(`yaffle.Fail(yaffle.CHECK, "while condition failed on write")`)
        );
      }
      if (term) {
        const eq = this.x.equality("==", elC, term, this.exprCtx(ctx));
        c.block(`if ${stripParens(eq)}`, () =>
          c.line(`yaffle.Fail(yaffle.INPUT, "an element equals the terminator")`)
        );
      }
      if (ep) this.placeElement(t, ep, el, ctx, ectx, la, offsetList);
      else {
        const p = sizes ? c.fresh("p") : "";
        if (sizes) c.line(`${p} := w.Offset()`);
        const e = this.write(t.element, el, ectx);
        if (la) c.line(`${la}.Push(${e ?? "nil"})`);
        if (sizes) c.line(`${sizes} = append(${sizes}, int64(w.Offset()-${p}))`);
      }
      if (pred) {
        // `until <predicate>`: only the last element may satisfy it (and it must). Checked after
        // the element, which the predicate sees with `$offset` after it, as on read.
        const cond = this.expr(pred, { ...ctx, it: elC }).code;
        c.block(`if ${cond} != (${i} == len(${a})-1)`, () =>
          c.line(
            `yaffle.Fail(yaffle.CHECK, "until: only the last element may (and must) end the array")`
          )
        );
      }
    });
    if (pred)
      c.block(`if len(${a}) == 0`, () =>
        c.line(`yaffle.Fail(yaffle.CHECK, "until: the array needs an element that ends it")`)
      );
    if (term) {
      c.line(`w.SetIndex(${ix}, len(${a}))`);
      if (saved) c.line(`w.Index = len(${a})`);
      const e = this.write(t.element, this.x.to(term, elemVt, this.exprCtx(ctx)), ectx);
      if (la && e) c.line(`${la}.Push(${e})`);
    }
    if (savedCount) c.line(`w.Count = ${savedCount}`);
    if (saved) c.line(`w.Index = ${saved}`);
    c.line(`w.PopIndex(${ix})`);
    return la ?? null;
  }

  /**
   * An element of an array placed element-wise (`T items[n] at offs[$index]`, pointer tables):
   * exactly at its offset when the offset is given, else laid out; with `@ref` an equal value
   * placed elsewhere; nothing for a null element.
   */
  private placeElement(
    t: Extract<IrType, { kind: "array" }>,
    ep: IrElementPlacement,
    el: string,
    ctx: WCtx,
    ectx: WCtx,
    la: string | undefined,
    offsetList: string | undefined
  ): void {
    const c = this.code;
    const nullable = Boolean(ep.nullWhen && !ep.emptyIsNull);
    const typedEl = nullable && !isNilable(this.model.goType(t.element)) ? `(*${el})` : el;
    const key = goStr(this.model.typeKey(t.element));
    const name = goStr(`${pathName(ctx.fieldName)}[]`);
    const place = (): string => {
      const body = this.entryClosure(() => this.write(t.element, typedEl, ectx));
      const id = this.identity(t.element, typedEl);
      if (ep.ownership === "ref")
        return `w.RefTarget(${id}, ${key}, ${name}, ${funcLit("func() []byte", `w.EncodeAlone(${body})`)})`;
      const opts = c.fresh("po");
      c.line(`var ${opts} yaffle.PlaceOpts`);
      const fixed = (): string =>
        `${opts} = yaffle.PlaceOpts{Fixed: ${this.num(ep.offset, ectx)}, HasFixed: true}`;
      if (ep.givenBy?.length) {
        // optional offsets (`at offsets[$index]`): exactly there when given, else laid out
        const given = ep.givenBy.map(n => `v.${this.model.goField(ctx.s, n, ctx.scope).go} != nil`);
        c.block(`if ${given.join(" && ")}`, () => c.line(fixed()));
      } else if (!ep.laidOut) c.line(fixed());
      // laid out (the offsets are known after layout): one object is one target
      if (ep.laidOut) return `w.PlaceShared(${name}, ${id}, ${key}, ${body}, ${opts}, nil)`;
      return `w.Place(${name}, ${id}, ${body}, ${opts}, nil)`;
    };
    const placed = (): void => {
      const P = c.fresh("pl");
      c.line(`${P} := ${place()}`);
      if (la && ep.ownership !== "ref") c.line(`${la}.Push(${P})`);
      if (offsetList) c.line(`${offsetList} = append(${offsetList}, ${P})`);
    };
    if (!ep.nullWhen) {
      placed();
      return;
    }
    const isNull = ep.emptyIsNull ? `len(${el}) == 0` : `${el} == nil`;
    if (la || offsetList)
      c.chain([
        [
          `if ${isNull}`,
          () => {
            if (la) c.line(`${la}.Push(nil)`);
            if (offsetList) c.line(`${offsetList} = append(${offsetList}, nil)`);
          }
        ],
        ["else", placed]
      ]);
    else c.block(`if !(${isNull})`, placed);
    // the offset's null value must agree with the element's
    const isN = c.fresh("isn");
    c.line(`${isN} := ${isNull}`);
    const k = c.fresh("k");
    c.line(`${k} := ${ectx.index}`);
    const d = this.deferredCtx({ ...ectx, index: k });
    const cond = d.used(this.expr(ep.nullWhen, d.ctx).code);
    c.line(`w.DeferCheck(${ep.ownership === "ref" ? 1 : 0}, func() {`);
    c.indent(() =>
      c.block(`if ${wrapP(cond)} != ${isN}`, () =>
        c.line(`yaffle.FailMsg(yaffle.DERIVE, "nullable element offset disagrees with value")`)
      )
    );
    c.line("})");
  }

  // ── bits ──────────────────────────────────────────────────────────────────

  private emitBits(b: IrBits, ctx: WCtx): void {
    // A bit field derived from a size, position or content (`u8 n:4` with `B body @size(n)`):
    // the whole unit is computed after layout.
    let cls: DeriveClass = "value";
    for (const f of b.fields) {
      if (f.name === null || !f.derive || (f.input === "required" && !containsIt(f.derive)))
        continue;
      const fc = this.fieldClass(ctx.s, this.model.refOf(ctx.s, f));
      if (RANK[fc] > RANK[cls]) cls = fc;
    }
    const unit = (): string => {
      const c = this.code;
      const u = c.fresh("u");
      c.line(`var ${u} uint64`);
      for (const f of b.fields) {
        if (f.name === null) continue;
        c.line(`w.Field(fr, ${goStr(f.name)})`);
        const bits = this.bitsOf(f, this.bitFieldValue(f, ctx), ctx);
        c.line(f.shift ? `${u} |= ${bits} << ${f.shift}` : `${u} |= ${bits}`);
      }
      return u;
    };
    const le = primSize(b.storage) === 1 ? "true" : this.leOf(b.endian, ctx);
    if (cls === "value") {
      this.code.line(`w.Uint(${primConst(b.storage)}, ${unit()}, ${le})`);
      return;
    }
    const { inner, value } = this.capture(unit);
    const body = new Code();
    body.block("func() any", () => {
      body.append(inner);
      body.line(`return ${value}`);
    });
    this.code.line(
      `w.DeferPrim(${primConst(b.storage)}, ${le}, ${phaseOf(cls)}, ${body.toString()})`
    );
  }

  private bitFieldValue(f: IrBitField, ctx: WCtx): string {
    const vt = valueTypeOf(this.model, f.type);
    const g = this.model.goFieldOfDecl(ctx.s, f);
    // a normalizing formula (`= k == 1 ? d.length : it`) applies to the input
    const v =
      f.derive && (f.input !== "required" || containsIt(f.derive))
        ? this.x.to(this.fieldRef(f.name!, vt, ctx), vt, this.exprCtx(ctx), f.name!)
        : this.inputValue(g);
    const checks = f.checks.filter(ch => !ch.strictOnly);
    if (!checks.length) return v;
    const tmp = this.code.fresh("val");
    this.code.line(`${tmp} := ${v}`);
    this.emitWriteChecks(
      checks,
      this.x.typed(tmp, vt),
      ctx,
      f.input === "absent" ? "DERIVE" : "CHECK"
    );
    return tmp;
  }

  private bitsOf(f: IrBitField, value: string, ctx: WCtx): string {
    let t = f.type;
    if (t.kind === "layered") t = t.inner;
    if (t.kind === "transform" && t.write) {
      const w = this.expr(t.write, { ...ctx, it: this.x.typed(value, t.valueType) });
      const innerVt = valueTypeOf(this.model, t.inner);
      const ectx = this.exprCtx(ctx);
      const raw = this.code.fresh("raw");
      this.code.line(`${raw} := ${this.x.to(w, innerVt, ectx, f.name!)}`);
      // read(write(v)) must give v back
      if (t.valueType.kind !== "float") {
        const back = this.expr(t.read, { ...ctx, it: this.x.typed(raw, innerVt) });
        this.code.line(`yaffle.CheckRoundTrip(${value}, ${this.x.to(back, t.valueType, ectx)})`);
      }
      return this.bitsOfType(t.inner, raw, f.width);
    }
    if (t.kind === "transform") t = t.inner;
    return this.bitsOfType(t, value, f.width);
  }

  private bitsOfType(t: IrType, value: string, width: number): string {
    if (t.kind === "bool") return `yaffle.BoolBit(${value})`;
    const signed =
      (t.kind === "enum" && this.model.enum(t.enum).storage[0] === "i") ||
      (t.kind === "prim" && t.prim[0] === "i");
    return signed
      ? `yaffle.BitsI(int64(${value}), ${width})`
      : `yaffle.BitsU(uint64(${value}), ${width})`;
  }

  // ── layers ────────────────────────────────────────────────────────────────

  /**
   * Emits layers[idx] down to layers[0] (outermost first) around inner, recording the size after
   * each stage in extent (encodedSize). Returns the layout entry of the value, or null.
   */
  private emitLayers(
    layers: readonly IrLayer[],
    idx: number,
    ctx: WCtx,
    slot: string,
    extent: string | undefined,
    inner: (ctx: WCtx) => string | null
  ): string | null {
    if (idx < 0) return inner(ctx);
    const l = layers[idx]!;
    const c = this.code;
    const next = (x: WCtx): string | null => {
      const s = extent ? c.fresh("so") : undefined;
      if (s) c.line(`${s} := w.Offset()`);
      const e = this.emitLayers(layers, idx - 1, x, slot, extent, inner);
      if (s) c.line(`${extent}.Stage(${idx}, w.Offset()-${s})`);
      return e;
    };
    // Layers that measure what the inner ones wrote: close gets the start offset's local.
    const around = (close: (start: string) => string): string | null => {
      const s = c.fresh("s");
      c.line(`${s} := w.Offset()`);
      const e = next(ctx);
      c.line(close(s));
      return e;
    };
    switch (l.kind) {
      case "align":
        c.line(this.alignCall(l, ctx));
        return next(ctx);
      case "padBefore":
        c.line(`w.Pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)})`);
        return next(ctx);
      case "padAfter": {
        const e = next(ctx);
        c.line(`w.Pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)})`);
        return e;
      }
      case "alignEnd": {
        const e = next(ctx);
        c.line(this.alignCall(l, ctx));
        return e;
      }
      case "size": {
        // `$end` inside is the window's end
        const win = c.fresh("win");
        c.line(`${win} := w.OpenWindow()`);
        // content that reads to the window's end can't be padded (it would read back longer)
        if (l.fill && !(l.fill.kind === "byte" && l.fill.value === 0)) {
          const fill = l.fill;
          return around(
            s =>
              `w.SizeWindowFill(${s}, ${this.len(l.size, ctx)}, ${win}, ${Boolean(l.fills)}, ${this.fill(fill, ctx)})`
          );
        }
        const fn = l.fills ? "SizeWindowFilled" : "SizeWindow";
        return around(s => `w.${fn}(${s}, ${this.len(l.size, ctx)}, ${win})`);
      }
      case "via":
        this.emitVia(l, layers, idx, ctx, slot, extent, inner);
        return null;
      case "endian": {
        const e = c.fresh("e");
        const le = c.fresh("le");
        c.line(`${e} := ${this.expr(l.value, ctx).code}`);
        c.line(`${le} := ${e} == yaffle.LE`);
        return next({ ...ctx, endian: e, le });
      }
      case "strict":
        return next(ctx);
    }
  }

  /**
   * A codec layer: the inner layers are encoded on their own, then encoded by the codec, unless
   * the plain bytes are unchanged since the read (codec reuse: the original encoding is kept).
   */
  private emitVia(
    l: Extract<IrLayer, { kind: "via" }>,
    layers: readonly IrLayer[],
    idx: number,
    ctx: WCtx,
    slot: string,
    extent: string | undefined,
    inner: (ctx: WCtx) => string | null
  ): void {
    const c = this.code;
    const codec = this.model.codec(l.codec);
    const args = this.args(l.args, codec.params, ctx);
    const plain = c.fresh("pln");
    const body = this.entryClosure(() =>
      this.emitLayers(layers, idx - 1, { ...ctx, inCodec: true }, slot, extent, inner)
    );
    c.line(`${plain} := w.EncodeAlone(${body})`);
    if (extent) {
      c.line(`${extent}.Stage(${idx}, len(${plain}))`);
      c.line(`${extent}.SetPlain(${plain})`);
    }
    let outSize = "-1";
    for (let k = idx - 1; k >= 0; k--) {
      const ll = layers[k]!;
      if (ll.kind === "via") break;
      if (ll.kind === "size") {
        outSize = `len(${plain})`;
        break;
      }
    }
    const encode = `yaffle.Encode(${this.mod.extern(l.codec)}, ${goStr(codec.name)}, ${plain}, &yaffle.CodecCtx{Context: w.Ctx, Args: []any{${args.join(", ")}}, OutputSize: ${outSize}})`;
    if (ctx.noReuse) {
      // a value encoded on its own (`sizeof(expr)`): nothing was read to reuse
      c.line(`w.Bytes(${encode})`);
      return;
    }
    const slotKey = `${slot}#${idx}`;
    const meta = ctx.reuse ? `${ctx.reuse}.yfl` : "v.yfl";
    // reuse keys name the codec's arguments: content encoded with other ones isn't reused
    const base = ctx.reuse ? goStr(slotKey) : this.slotCode(slotKey, ctx);
    const slotCode = args.length ? `yaffle.CodecSlot(${base}, ${args.join(", ")})` : base;
    const enc = c.fresh("enc");
    c.line(`${enc} := ${meta}.ReuseCodec(${slotCode}, ${plain})`);
    c.block(`if ${enc} == nil`, () => c.line(`${enc} = ${encode}`));
    c.line(`w.Bytes(${enc})`);
  }

  /** An `align`/`alignEnd` layer on write: from the base or the file. */
  private alignCall(l: Extract<IrLayer, { kind: "align" | "alignEnd" }>, ctx: WCtx): string {
    const to = this.num(l.to, ctx);
    const fill = this.fill(l.fill, ctx);
    if (l.from === "file") return `w.AlignAt(${to}, true, ${fill})`;
    return `w.Align(${to}, ${fill})`;
  }

  /** A base struct's `@alignEnd`: the size of its whole region. */
  private alignEnd(l: Extract<IrLayer, { kind: "alignEnd" }>, ctx: WCtx): string {
    const to = this.num(l.to, ctx);
    if (l.fill.kind !== "byte" || l.fill.value !== 0)
      return `w.Region.AlignEndFill(${to}, ${l.from === "file"}, ${this.fill(l.fill, ctx)})`;
    if (l.from === "file") return `w.Region.AlignEndAt(${to}, true)`;
    return `w.Region.AlignEnd = yaffle.Lcm(w.Region.AlignEnd, ${to})`;
  }

  // ── streams ───────────────────────────────────────────────────────────────

  /** `from` fields: encode the value, then hand the bytes to the stream's source fields. */
  private emitStreamPrepass(s: IrStruct, ctx: WCtx): void {
    const c = this.code;
    const froms = this.model.fields(s).filter(f => f.field?.from);
    // Later `from` fields first: a stream's source may itself be a `from` field, whose value is
    // only known once its own readers are encoded.
    for (let k = froms.length - 1; k >= 0; k--) {
      const f = froms[k]!;
      const fld = f.field!;
      const from = fld.from!;
      const g = this.model.goFieldOf(s, f);
      const enc = c.fresh("str");
      // the `@endian` of the blocks the field sits in
      const gctx = this.blockEndian(blocksAround(s.members, fld) ?? [], ctx);
      const value = this.st.overrides.get(fld.name)?.code ?? this.inputValue(g);
      const body = this.entryClosure(() =>
        this.write(fld.type, value, { ...gctx, fieldName: fld.name, slot: `${s.id}.${fld.name}` })
      );
      // A `from` field in a conditional branch is encoded only when its branch is taken.
      const cond = this.branchCondition(f.frames, ctx);
      let ok: string | undefined;
      if (cond === undefined) {
        c.line(`w.Field(fr, ${goStr(fld.name)})`);
        c.line(`${enc} := w.EncodeAlone(${body})`);
      } else {
        ok = c.fresh("tk");
        c.line(`var ${enc} []byte`);
        c.line(`${ok} := ${stripParens(cond)}`);
        c.block(`if ${ok}`, () => {
          c.line(`w.Field(fr, ${goStr(fld.name)})`);
          c.line(`${enc} = w.EncodeAlone(${body})`);
        });
      }
      const st = from.stream;
      // where the consumer isn't taken, the stream's source is the input's value
      if (ok && st.kind === "field") {
        const source =
          this.st.overrides.get(st.field)?.code ?? this.inputValue(this.model.goField(s, st.field));
        c.block(`if !${ok}`, () => c.line(`${enc} = ${source}`));
      }
      this.streamTargets(st, enc, s, ctx, from.split, ok);
    }
  }

  /** The context inside the `@endian` layers of `blocks` (outermost first). */
  private blockEndian(blocks: readonly Extract<IrMember, { kind: "block" }>[], ctx: WCtx): WCtx {
    let x = ctx;
    for (const b of blocks) {
      for (let i = b.layers.length - 1; i >= 0; i--) {
        const l = b.layers[i]!;
        if (l.kind !== "endian") continue;
        const e = this.code.fresh("e");
        const le = this.code.fresh("le");
        this.code.line(`${e} := ${this.expr(l.value, x).code}`);
        this.code.line(`${le} := ${e} == yaffle.LE`);
        this.code.line(`_, _ = ${e}, ${le}`);
        x = { ...x, endian: e, le };
      }
    }
    return x;
  }

  /**
   * Go code testing that the branches `frames` are taken, evaluated in the write context;
   * undefined when there are none.
   */
  private branchCondition(frames: readonly Frame[], ctx: WCtx): string | undefined {
    if (!frames.length) return undefined;
    return frames
      .map((fr, i) => {
        const fctx: WCtx = { ...ctx, scope: frames.slice(0, i) };
        const m = fr.member;
        if (m.kind === "block") {
          const c = usesEnd(m.condition!)
            ? this.branchPresence(ctx.s, m)
            : this.expr(m.condition!, fctx).code;
          return fr.branch === 0 ? c : `!(${stripParens(c)})`;
        }
        if (m.kind !== "switch") throw new BackendError("internal: a frame that is not a branch");
        const d = this.expr(m.discriminant, fctx);
        const ectx = this.exprCtx(fctx);
        const eq = (vals: readonly IrSwitchCaseValue[]): string[] =>
          vals.map(v => stripParens(this.x.switchCaseCond(d, v, ectx)));
        if (fr.branch < m.cases.length) {
          const conds = eq(m.cases[fr.branch]!.values);
          return conds.length ? `(${conds.join(" || ")})` : "false";
        }
        const conds = eq(m.cases.flatMap(c => c.values));
        return conds.length ? `!(${conds.join(" || ")})` : "true";
      })
      .join(" && ");
  }

  /**
   * Hands a stream's encoding to its source: the carrier field, or the pieces of an array. `ok`:
   * whether the consumer's branch was taken (else the pieces are the input's).
   */
  private streamTargets(
    st: IrStreamExpr,
    bytes: string,
    s: IrStruct,
    ctx: WCtx,
    policy: IrFrom["split"],
    ok: string | undefined
  ): void {
    const c = this.code;
    if (st.kind === "field") {
      this.st.overrides.set(st.field, { code: bytes, gt: "[]byte", kind: "bytes", safe: true });
      // formulas of other structs read it with `written(v.field)`
      c.line(`w.Record(v, ${goStr(st.field)}, ${bytes})`);
      return;
    }
    const arr = this.model.field(s, st.array)?.field;
    if (!arr) throw new BackendError(`unknown stream array ${st.array}`);
    const at = stripLayers(arr.type);
    if (at.kind !== "array") throw new BackendError(`${st.array} is not an array`);
    const es = this.model.elementStruct(s, st.array);
    if (!es) throw new BackendError(`${st.array} elements are not structs`);
    const en = this.model.structName(es.id);
    const ag = this.model.goField(s, st.array);
    const pg = this.model.goField(es, st.field);
    const piece = this.model.field(es, st.field)?.field;
    const sizeField = piece ? innerSizeField(piece.type) : undefined;
    const sg = sizeField ? this.model.goField(es, sizeField) : undefined;
    const spec: [string, string][] = [
      ["Piece", `func(e *${en}) []byte { return e.${pg.go} }`],
      [
        "SetPiece",
        `func(e *${en}, b []byte) *${en} {\n\tx := ${en}{}\n\tif e != nil {\n\t\tx = *e\n\t}\n\tx.${pg.go} = b\n\treturn &x\n}`
      ],
      ["New", `func() *${en} { return &${en}{} }`]
    ];
    if (sg?.ptr) {
      spec.push([
        "Size",
        `func(e *${en}) (int, bool) {\n\tif e.${sg.go} == nil {\n\t\treturn 0, false\n\t}\n\treturn int(*e.${sg.go}), true\n}`
      ]);
      spec.push([
        "ClearSize",
        `func(e *${en}) *${en} {\n\tx := *e\n\tx.${sg.go} = nil\n\treturn &x\n}`
      ]);
    } else if (sg) {
      spec.push(["Size", `func(e *${en}) (int, bool) { return int(e.${sg.go}), true }`]);
    }
    if (policy?.policy === "every") spec.push(["Every", String(policy.every)]);
    if (policy?.policy === "fit" && at.elementPlacement) {
      const off = this.num(at.elementPlacement.offset, { ...ctx, index: "k" });
      const call = this.entryClosure(() =>
        this.write(at.element, "e", { ...ctx, index: "-1", fieldName: st.array, idx: [] })
      );
      spec.push(["Offset", `func(k int) int { return ${off} }`]);
      spec.push(["Measure", funcLit(`func(e *${en}) int`, `len(w.EncodeAlone(${call}))`)]);
    }
    const els = c.fresh("els");
    const spv = c.fresh("sp");
    c.line(`${spv} := yaffle.SplitSpec[*${en}]{}`);
    for (const [k, fn] of spec) c.line(`${spv}.${k} = ${fn}`);
    const split = `yaffle.SplitStream(v.${ag.go}, ${bytes}, ${spv})`;
    if (ok) {
      // a consumer in a branch not taken: the pieces are the input's
      const fallback = this.st.overrides.get(st.array)?.code ?? `v.${ag.go}`;
      c.line(`var ${els} []*${en}`);
      c.chain([
        [`if ${ok}`, () => c.line(`${els} = ${split}`)],
        ["else", () => c.line(`${els} = ${fallback}`)]
      ]);
    } else c.line(`${els} := ${split}`);
    this.st.overrides.set(st.array, { code: els, gt: `[]*${en}`, kind: "other", safe: true });
  }
}

/** Layout items as a Go literal. Layer arguments are constants, or compiled by `num`. */
export function layoutLiteral(
  items: readonly IrLayoutItem[],
  num?: (e: IrExpr, what: string) => string
): string {
  const n = (e: IrExpr, what = "alignment"): string => {
    const v = literalInt(e);
    if (v !== undefined) return String(v);
    if (!num)
      throw new BackendError("not implemented: layout item layers with non-constant arguments");
    return num(e, what);
  };
  const parts = items.map(it => {
    const fields: string[] = [];
    if (it.path === "this") fields.push("This: true");
    else
      fields.push(
        `Path: []string{${it.path.map(seg => (seg.kind === "each" ? `"*"` : goStr(seg.name))).join(", ")}}`
      );
    const layers: string[] = [];
    for (const l of it.layers) {
      if (l.kind === "align" || l.kind === "alignEnd") {
        const kind = l.kind === "align" ? "yaffle.LAlign" : "yaffle.LAlignEnd";
        const extra: string[] = [];
        if (l.from === "file") extra.push("File: true");
        layers.push(`{${[`Kind: ${kind}`, `N: ${n(l.to)}`, ...extra].join(", ")}}`);
      } else if (l.kind === "padBefore" || l.kind === "padAfter") {
        const kind = l.kind === "padBefore" ? "yaffle.LPadBefore" : "yaffle.LPadAfter";
        layers.push(`{Kind: ${kind}, N: ${n(l.count, "padding")}}`);
      }
    }
    if (layers.length) fields.push(`Layers: []yaffle.LayoutLayer{${layers.join(", ")}}`);
    return `{${fields.join(", ")}}`;
  });
  return `[]yaffle.LayoutItem{${parts.join(", ")}}`;
}

function wrapP(cond: string): string {
  return (/^\(.*\)$/.test(cond) && stripParens(cond) !== cond) || /^[A-Za-z0-9_.]+$/.test(cond)
    ? cond
    : `(${cond})`;
}

/** True if an expression reads `$end` (only known on write once the region is written). */
function usesEnd(e: IrExpr): boolean {
  let found = false;
  walkExpr(e, x => {
    if (x.kind === "builtinValue" && x.name === "end") found = true;
  });
  return found;
}

/** A field's name in error paths: a pointer's hidden slot `_ptr_<name>` goes by `<name>`. */
function pathName(name: string): string {
  return name.startsWith("_ptr_") ? name.slice(5) : name;
}

/** The array a value derived as `offsets(items)` measures (its length is that of items). */
function offsetsSource(derive: IrExpr | undefined): string | undefined {
  while (derive?.kind === "convert") derive = derive.operand;
  if (derive?.kind !== "call" || derive.callee.kind !== "builtin") return undefined;
  if (derive.callee.name !== "offsets") return undefined;
  const a = derive.args[0];
  return a?.kind === "field" ? a.name : undefined;
}

/** `offsets(items)`: the list of `items`' element placeables (nil for a null element). */
function offsetsVar(field: string): string {
  return `ol_${field.replace(/[^A-Za-z0-9_]/g, "_")}`;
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
