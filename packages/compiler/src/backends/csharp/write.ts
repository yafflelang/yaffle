/**
 * Writer emitter: one `Write_X` method per struct (`WriteAsync_X` when its members reach an async
 * codec), relocation-style code over `Rt.Writer` following docs/IR.md §3 and §4.
 *
 * Derived values are evaluated where they are written when they depend only on values; values
 * that depend on sizes, positions or encodings are written as placeholders and computed by fixups
 * after layout. References to a derived field inline its `derive` expression.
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
  elementUsesCount,
  elementUsesIndex,
  exprUses,
  extentFields,
  fieldValueTypeOf,
  literalInt,
  stripLayers,
  usesCount,
  usesIndex,
  usesIt,
  valueTypeOf,
  walkExpr
} from "./analysis.ts";
import { boundStructLayers, flatFields, usesElementSizes, visitStruct } from "../../ir/walk.ts";
import { Code, ident, str } from "./code.ts";
import { codecKey, Emitter, inBranch, slotKey, type EmitCtx } from "./emitter.ts";
import { encName, paren, stripParens, type CExpr, type ExprCtx } from "./expr.ts";
import type { FieldRef, Frame } from "./model.ts";
import { encoderScope, type EncoderScope } from "../backend.ts";

interface WCtx extends EmitCtx {
  /** Code of `$count` (the length of the innermost array being written). */
  count: string;
  /** The array being written (its own elements read it: `arr[0..$index]`). */
  selfArray?: { name: string; local: string; sizes?: string | undefined } | undefined;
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
  /** The value of a one-way transform is its raw value (fields keep it in a separate member). */
  raw?: boolean | undefined;
}

/**
 * What a derived value depends on, in increasing order of how late it can be computed: values,
 * sizes, positions, `@ref` target positions (resolved after layout), encoded content.
 */
type DeriveClass = "value" | "size" | "position" | "ref" | "content";
const RANK: Record<DeriveClass, number> = { value: 0, size: 1, position: 2, ref: 3, content: 4 };

/** The fixup phase of a deferred value of a class: layout, `@ref` resolution, content. */
function phaseOf(cls: DeriveClass): number {
  return cls === "content" ? 2 : cls === "ref" ? 1 : 0;
}

/** A field or block encoded before the members that measure it (`preEncode`). */
interface PreEncodedInfo {
  /** The local holding its bytes. */
  data: string;
  /** Its trailing `@size` layers measured by later-computed values, written around the bytes. */
  outerSizes: IrLayer[];
  /** A conditional block's condition (a local). */
  cond?: string | undefined;
  /** The extents of the fields inside a block (rebound to where the bytes land). */
  innerExtents?: string[] | undefined;
}

interface StructState {
  /** Fields (and "this") whose extents are recorded. */
  extents: Set<string>;
  maxDepth: number;
  /** Derived fields being inlined (cycle detection). */
  inlining: string[];
  /** Fields whose value the stream prepass computed: their local variable and C# type. */
  overrides: Map<string, { code: string; cs: string }>;
  /** Arrays placed element-wise whose element placeables `offsets()` reads. */
  offsetLists: Set<string>;
  /** Fields and blocks encoded ahead of the members measuring them. */
  preEncoded: Map<IrMember, PreEncodedInfo>;
}

export class WriteEmitter extends Emitter<WCtx> {
  private st!: StructState;
  private readonly classMemo = new Map<FieldRef, DeriveClass>();

  private begin(code: Code, extents = new Set<string>()): void {
    this.st = {
      extents,
      maxDepth: 0,
      inlining: [],
      overrides: new Map(),
      offsetLists: new Set(),
      preEncoded: new Map()
    };
    this.code = code;
  }

  private structCtx(
    s: IrStruct,
    opts: { async: boolean; index: string; count?: string; slot?: string; field?: string }
  ): WCtx {
    return {
      s,
      endian: "endian",
      le: "__le",
      async: opts.async,
      index: opts.index,
      count: opts.count ?? "-1L",
      depth: 0,
      deferred: false,
      slot: opts.slot ?? this.model.className(s.id),
      fieldName: opts.field ?? ""
    };
  }

  /**
   * The struct's layout as a hoisted constant, or `Rt.Layouts.Instance` when item arguments read
   * fields: each instance then builds its own (see instanceLayout).
   */
  layoutConst(s: IrStruct): string {
    if (!s.layout || !s.layout.length) return "null";
    if (dynamicLayout(s.layout)) return "Rt.Layouts.Instance";
    return this.mod.hoist(
      layoutLiteral(s.layout),
      "Rt.LayoutItem[]",
      `layout_${this.model.className(s.id)}_`
    );
  }

  /**
   * The layout of one instance whose item arguments read fields: evaluated like computed fields,
   * in the owning struct's write context.
   */
  private instanceLayout(s: IrStruct, ctx: WCtx): string {
    return layoutLiteral(s.layout!, e => {
      if (this.deriveClass(s, e) !== "value")
        throw new Error("not implemented: layout item arguments that depend on sizes or positions");
      return this.num(e, ctx);
    });
  }

  emitStruct(out: Code, s: IrStruct): void {
    const name = this.model.className(s.id);
    const async = this.model.bodyAsync(s.id);
    this.begin(out.child(), extentFields(s, true));
    this.st.offsetLists = offsetLists(s);
    const hasL = this.model.membersHavePlaceables(s.members);
    const ctx = {
      ...this.structCtx(s, { async, index: "__index", count: "__count" }),
      owner: "__v"
    };
    const pre = this.capture(() => this.emitStreamPrepass(s, ctx)).body;
    // Layouts that read fields are built per instance, before the members (errors carry the
    // struct's own path).
    const dynamic = hasL && s.layout !== undefined && dynamicLayout(s.layout);
    const lay = this.capture(() => {
      if (!dynamic) return;
      if (!pre.empty) this.code.line(`__f = "";`);
      this.code.line(`__L.Layout = ${this.instanceLayout(s, ctx)};`);
    }).body;
    const body = this.capture(() =>
      this.emitMembers(s.members, ctx, hasL ? "__L" : undefined)
    ).body;

    const params = s.params.map(p => `${this.types.valueType(p.type)} ${ident(p.name)}`);
    const fn = async ? `WriteAsync_${name}` : `Write_${name}`;
    const exported = !s.base && hasL;
    const retT = exported ? "Rt.LStruct" : "void";
    const ret = async ? (retT === "void" ? "async ValueTask" : `async ValueTask<${retT}>`) : retT;
    out.block(
      `internal static ${ret} ${fn}(${["Rt.Writer __w", `${name}? __in`, ...params].join(", ")})`,
      () => {
        out.line(`bool __le = endian == Rt.Endian.Le;`);
        out.line(
          `var __v = __in ?? throw new Rt.YaffleException(Rt.ErrorCode.INPUT, "expected an object, got null");`
        );
        // before the presence checks, so they hold for the copy
        this.memberFills(out, s, ctx);
        for (const [f, m] of this.requiredRefFields(s, s.members))
          out.line(`if (__v.${m} is null) throw Rt.Err.Missing(${str(f)});`);
        if (usesIndex(s, true)) out.line(`long __index = __w.Index;`);
        if (usesCount(s, true)) out.line(`long __count = __w.Count;`);
        const emitBody = (): void => {
          // A base's `@alignEnd` pads its whole region, after its targets.
          if (s.base)
            for (const l of s.layers)
              if (l.kind === "alignEnd") out.line(`${this.regionAlignEnd(l, ctx)};`);
          if (hasL)
            out.line(`var __L = new Rt.LStruct(${dynamic ? "null" : this.layoutConst(s)});`);
          for (const f of this.st.extents) {
            if (f === "this")
              out.line(`var __x_this = ${s.base ? "__w.RegionExtent()" : "__w.Extent()"};`);
            else out.line(`Rt.Extent ${extentName(f)} = null!;`);
          }
          for (const f of this.st.offsetLists)
            out.line(`var ${offsetsVar(f)} = new List<Rt.Placeable?>();`);
          out.line(`string __f = "";`);
          const idx = Array.from({ length: this.st.maxDepth }, (_, i) => `__i${i}`);
          if (idx.length) out.line(`long ${idx.map(i => `${i} = -1`).join(", ")};`);
          // The frame lets fixups that run after layout report this struct's path.
          out.line(`__w.Enter(() => new object[] { ${["__f", ...idx].join(", ")} });`);
          out.chain([
            [
              "try",
              () => {
                out.append(pre);
                out.append(lay);
                out.append(body);
                if (this.st.extents.has("this") && !s.base) out.line(`__w.Close(__x_this);`);
              }
            ],
            [
              `catch (Rt.YaffleException __e) when (__e.Prefix(${["__f", ...idx].join(", ")}))`,
              () => out.line("throw;")
            ],
            ["finally", () => out.line(`__w.Leave();`)]
          ]);
        };
        if (s.base) {
          const call = async ? "await __w.BaseAsync" : "__w.Base";
          out.line(`${call}(${this.layoutConst(s)}, ${async ? "async " : ""}__ww =>`);
          out.block(
            "",
            () => {
              emitBody();
              out.line(hasL ? "return __L;" : "return null;");
            },
            ", __v);"
          );
        } else {
          emitBody();
          if (exported) out.line("return __L;");
        }
      }
    );
  }

  /** Emits the write of a root struct (params are locals); returns the layout entry or null. */
  rootWrite(out: Code, s: IrStruct, value: string, async: boolean): string | null {
    this.begin(out);
    const ctx = this.structCtx(s, { async, index: "-1L" });
    const args: IrExpr[] = s.params.map(p => ({ kind: "param", name: p.name, type: p.type }));
    // The root is its file's base: `@alignEnd` pads the whole region, after the targets.
    const ends = s.base ? [] : s.layers.filter(l => l.kind === "alignEnd");
    for (const l of ends) if (l.kind === "alignEnd") out.line(`${this.regionAlignEnd(l, ctx)};`);
    const layers = ends.length ? s.layers.filter(l => l.kind !== "alignEnd") : undefined;
    return this.struct(s.id, args, value, ctx, layers);
  }

  /**
   * The body of a view's in-place encoder for a scalar field (statements over `__w` and `__v`), or
   * undefined if the field's encoding depends on sizes, positions or targets (then setting it is
   * structural).
   */
  encoderFor(s: IrStruct, name: string, decl?: FieldRef): Code | undefined {
    const fr = decl ?? this.model.field(s, name);
    if (!fr) return undefined;
    const f = fr.field;
    if (f && (f.placement || f.from || f.virtual || !patchableType(f.type))) return undefined;
    const savedCode = this.code;
    const savedSt = this.st;
    const body = new Code();
    this.begin(body);
    const ctx: WCtx = {
      ...this.structCtx(s, {
        async: false,
        index: "-1L",
        slot: `${this.model.className(s.id)}.${name}`,
        field: name
      }),
      scope: fr.frames
    };
    try {
      if (f) {
        const vt = valueTypeOf(this.model, f.type);
        const checks = f.deriveKind === "constant" ? [] : f.checks.filter(ch => !ch.strictOnly);
        const v = body.fresh("val");
        body.line(`var ${v} = ${this.inputCode(f.name, vt, ctx).code};`);
        this.emitWriteChecks(checks, v, vt, ctx, "CHECK");
        if (this.write(f.type, v, ctx)) return undefined;
      } else {
        const bits = findBits(s.members, fr.bit!);
        if (!bits) return undefined;
        body.line(`string __f = "";`);
        this.emitBits(bits, ctx);
        body.line(`_ = __f;`);
      }
      if (this.st.extents.size) return undefined;
    } catch {
      return undefined;
    } finally {
      this.code = savedCode;
      this.st = savedSt;
    }
    return body;
  }

  /**
   * Generalized `sizeof`/`bytesof`/`encode` of a value (not a field): the code of an expression
   * encoding `valCode`, a value of type `t`, on its own (`plain`: without its layers) with a fresh
   * writer. `code` is the builder the expression goes into (its temp counter keeps names apart).
   */
  exprEncoder(
    code: Code,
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
    const body = code.child();
    this.begin(body);
    const target = plain ? stripLayers(t) : t;
    const sc: EncoderScope | undefined = scope && encoderScope(target, scope);
    let depth: number;
    try {
      this.write(target, "__ev", {
        ...this.structCtx(s, { async: false, index: sc?.index ?? "-1L" }),
        ...(sc ? { count: sc.count, lambdas: sc.lambdas } : {}),
        endian,
        le,
        slot: `${this.model.className(s.id)}#expr`
      });
      depth = this.st.maxDepth;
    } finally {
      this.code = savedCode;
      this.st = savedSt;
    }
    const lam = new Code();
    lam.line("(__w, __ev) =>");
    lam.block("", () => {
      lam.line(`string __f = "";`);
      lam.line(`_ = __f;`);
      for (let i = 0; i < depth; i++) {
        lam.line(`long __i${i} = -1;`);
        lam.line(`_ = __i${i};`);
      }
      lam.append(body);
    });
    return `Rt.Writer.EncodeWith(${stripParens(valCode)}, ${lam})`;
  }

  /**
   * Unconditional required input fields that can be missing (reference types, and the raw values
   * of one-way transforms), checked for null on entry: `[field name, member]`.
   */
  private requiredRefFields(s: IrStruct, ms: readonly IrMember[]): [string, string][] {
    const out: [string, string][] = [];
    for (const m of ms) {
      if (m.kind === "field") {
        if (m.input !== "required" || m.hidden || this.st.overrides.has(m.name) || m.from) continue;
        const f = this.model.field(s, m.name);
        if (!f) continue;
        const info = this.types.field(s, f);
        if (this.types.oneWay(m) && m.output) out.push([m.name, this.model.rawMember(s, m.name)]);
        else if (!info.valueType && !info.nullable) out.push([m.name, info.member]);
      } else if (m.kind === "block" && !m.condition)
        out.push(...this.requiredRefFields(s, m.members));
    }
    return out;
  }

  /** Required input fields of a conditional branch (checked when the branch is taken). */
  private requiredFields(ms: readonly IrMember[]): string[] {
    const out: string[] = [];
    for (const m of ms) {
      if (m.kind === "field") {
        // a nullable placed field (`T x at off` with a null offset): null is a value
        const nullable = m.placement?.nullWhen !== undefined && !m.placement.emptyIsNull;
        if (
          m.input === "required" &&
          !m.hidden &&
          !nullable &&
          !this.st.overrides.has(m.name) &&
          !m.from
        )
          out.push(m.name);
      } else if (m.kind === "bits") {
        for (const b of m.fields) if (b.name !== null && b.input === "required") out.push(b.name);
      } else if (m.kind === "block" && !m.condition) out.push(...this.requiredFields(m.members));
    }
    return out;
  }

  /**
   * B4: members of field values the input leaves out, filled in by this struct before anything
   * reads them, on copies (the input is not changed).
   */
  private memberFills(c: Code, s: IrStruct, ctx: WCtx): void {
    for (const f of flatFields(s.members)) {
      if (!("memberFills" in f)) continue;
      for (const fill of f.memberFills ?? []) {
        let t = stripLayers(f.type);
        if (fill.each && t.kind === "array") t = stripLayers(t.element);
        if (t.kind !== "struct") continue;
        const ms = this.model.struct(t.struct);
        const ref = this.model.field(ms, fill.member, []);
        if (!ref?.field) continue;
        const holder = this.model.member(s, f.name);
        const info = this.types.field(ms, ref);
        const cls = this.model.className(t.struct);
        const v = this.expr(fill.value, ctx);
        if (!fill.each) {
          const val = this.x.to(v, valueTypeOf(this.model, ref.field.type), fill.member);
          c.block(`if (__v.${holder} is not null && __v.${holder}.${info.member} is null)`, () => {
            c.line(`var __vc = __v.__Clone();`);
            c.line(`var __hc = __v.${holder}!.__Clone();`);
            c.line(`__hc.${info.member} = (${info.base})(${val});`);
            c.line(`__vc.${holder} = __hc;`);
            c.line(`__v = __vc;`);
          });
          continue;
        }
        c.block(
          `if (__v.${holder} is not null && System.Linq.Enumerable.Any(__v.${holder}, __e => __e is not null && __e.${info.member} is null))`,
          () => {
            c.line(`var __vals = ${v.code};`);
            c.line(`var __vc = __v.__Clone();`);
            c.line(`var __src = __v.${holder}!;`);
            c.line(`var __es = new System.Collections.Generic.List<${cls}>(__src.Count);`);
            c.block(`for (int __i = 0; __i < __src.Count; __i++)`, () => {
              c.line(`var __e = __src[__i];`);
              c.block(
                `if (__e is not null && __e.${info.member} is null && __i < __vals.Count)`,
                () => {
                  c.line(`__e = __e.__Clone();`);
                  c.line(`__e.${info.member} = (${info.base})__vals[__i];`);
                }
              );
              c.line(`__es.Add(__e!);`);
            });
            c.line(`__vc.${holder} = __es;`);
            c.line(`__v = __vc;`);
          }
        );
      }
    }
  }

  /** Emits presence checks for the required fields of a taken branch. */
  private need(s: IrStruct, ms: readonly IrMember[], scope: readonly Frame[] | undefined): void {
    const req = this.requiredFields(ms);
    if (!req.length) return;
    this.code.line(`__f = "";`);
    for (const name of req) {
      const f = this.model.field(s, name, scope ?? [])!;
      const info = this.types.field(s, f);
      let member: string | undefined;
      if (f.field && this.types.oneWay(f.field)) member = this.model.rawMember(s, name);
      else if (info.nullable || !info.valueType) member = info.member;
      if (member) this.code.line(`if (__v.${member} is null) throw Rt.Err.Missing(${str(name)});`);
    }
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
    // positions of `@ref` targets are known once refs are resolved, after layout
    const isRefField = (name: string): boolean =>
      this.model.fieldsNamed(s, name, scope).some(f => {
        if (f.field?.placement?.ownership === "ref") return true;
        const arr = f.field && stripLayers(f.field.type);
        return arr?.kind === "array" && arr.elementPlacement?.ownership === "ref";
      });
    walkExpr(e, x => {
      if (x.kind === "call" && x.callee.kind === "builtin") {
        // `sizeof(expr)`, `bytesof(expr)`, `encode(expr)` of a value: known from the value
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
          const decl = f.field ?? f.bit!;
          if (decl.derive && decl.input !== "required" && !seen.includes(x.name))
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
      elementSizes: name => {
        if (ctx.selfArray?.name !== name || !ctx.selfArray.sizes)
          throw new Error(`elementSizes(${name}) outside its array`);
        return ctx.selfArray.sizes;
      },
      field: (name, type) => {
        if (ctx.selfArray?.name === name) return this.x.typed(ctx.selfArray.local, type);
        return this.fieldRef(name, type, ctx);
      },
      given: name => `(${this.given(ctx.s, name)})`,
      builtin: name => {
        if (name === "offset") return ctx.offsetCode ?? "__w.Position";
        if (name === "end")
          return (
            ctx.endCode ??
            `Rt.Err.Fail<long>(Rt.ErrorCode.DERIVE, "$end is not available on write")`
          );
        if (name === "count") return ctx.count;
        return ctx.index;
      },
      encodeExpr: (valCode, t, plain, scope) =>
        this.exprEncoder(this.code, ctx.s, t, valCode, ctx.endian, ctx.le, plain, scope),
      sizeof: f => `${this.extentVar(f)}.Size`,
      offsetof: f => `${this.extentVar(f)}.Pos`,
      offsets: f => offsetsVar(f),
      encodedSize: (f, k) => `${this.extentVar(f)}.Stage(${k})`,
      bytesof: f => `${this.extentVar(f)}.Bytes()`,
      encode: f => `${this.extentVar(f)}.PlainBytes()`
    };
  }

  private extentVar(f: string): string {
    this.st.extents.add(f);
    return extentName(f);
  }

  /** The input value of a field (non-null value code). */
  private inputCode(name: string, type: IrValueType, ctx: WCtx): CExpr {
    const s = ctx.s;
    const f = this.model.field(s, name, ctx.scope ?? []);
    if (!f) throw new Error(`unknown field ${name} in ${s.name}`);
    const info = this.types.field(s, f);
    const cs = this.types.valueType(type);
    let code = `__v.${info.member}`;
    if (f.field && this.types.oneWay(f.field) && ctx.raw) {
      code = `__v.${this.model.rawMember(s, name)}.GetValueOrDefault()`;
    } else if (info.base === "object") {
      // a name declared with different types: its conversion from JSON as this declaration
      const di = f.field && this.types.declIndex(s, f.field);
      const alts = this.types.altsMember(s, name);
      if (di !== undefined && alts) code = `Rt.Values.Decl(__v.${alts}, ${code}, ${di})`;
      code = `Rt.Values.As<${cs}>(${code})`;
    } else if (info.nullable) code = info.valueType ? `${code}.GetValueOrDefault()` : `${code}!`;
    const c = this.x.typed(code, type);
    if (info.base !== "object" && info.base !== c.cs && c.kind !== "other") c.cs = info.base;
    return c;
  }

  /** `__v.X.HasValue` / `__v.X is not null`: an optional input was given. */
  private given(s: IrStruct, name: string): string {
    const info = this.types.field(s, this.model.field(s, name)!);
    return info.valueType ? `__v.${info.member}.HasValue` : `__v.${info.member} is not null`;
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
    const i = this.inputCode(name, type, ctx);
    return {
      code: `(${this.given(ctx.s, name)} ? ${i.code} : Rt.Check.Missing<${i.cs}>(${str(name)}))`,
      type
    };
  }

  /** A field reference in the write context: input value, or the inlined derive. */
  private fieldRef(name: string, type: IrValueType, ctx: WCtx): CExpr {
    const override = this.st.overrides.get(name);
    if (override) return { ...this.x.typed(override.code, type), cs: override.cs };
    const f = this.model.field(ctx.s, name, ctx.scope ?? []);
    if (!f) throw new Error(`unknown field ${name} in ${ctx.s.name}`);
    const decl = f.field ?? f.bit!;
    const derive = decl.derive;
    if (decl.input === "required" && !(f.field?.hidden ?? false)) {
      if (derive && usesIt(derive)) {
        const i = this.inputCode(name, type, ctx);
        return this.x.compile(derive, this.exprCtx({ ...ctx, it: { code: i.code, type } }));
      }
      return this.inputCode(name, type, ctx);
    }
    if (!derive) return this.inputCode(name, type, ctx);
    if (this.st.inlining.includes(name))
      throw new Error(`derive cycle through ${name} in ${ctx.s.name}`);
    this.st.inlining.push(name);
    const raw = this.x.compile(
      derive,
      this.exprCtx({ ...ctx, it: this.missingIt(decl.input, name, type, ctx) })
    );
    this.st.inlining.pop();
    // a derived array as the field holds it (`u8 lens[2] = map(…)`: its element type)
    const conv =
      type.kind === "array" || type.kind === "bytes" ? this.x.to(raw, type, name) : raw.code;
    const d = conv === raw.code ? raw : this.x.typed(conv, type);
    if (decl.input !== "optional") return d;
    const i = this.inputCode(name, type, ctx);
    const has = this.given(ctx.s, name);
    if (d.kind === "int" && i.kind === "int") {
      const range: [bigint, bigint] = [
        d.range![0] < i.range![0] ? d.range![0] : i.range![0],
        d.range![1] > i.range![1] ? d.range![1] : i.range![1]
      ];
      const cs = range[0] >= -(1n << 63n) && range[1] < 1n << 63n ? "long" : "Int128";
      return {
        code: `(${has} ? ${this.x.conv(i, cs)} : ${this.x.conv(d, cs)})`,
        kind: "int",
        cs,
        range
      };
    }
    return { ...d, code: `(${has} ? ${i.code} : ${d.code})` };
  }

  // ── members ───────────────────────────────────────────────────────────────

  private emitMembers(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    this.preEncodeMembers(ms, ctx, L);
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
          const elseBranch = (): void => {
            if (!els) return;
            const bctx = inBranch(ctx, m, 1);
            this.need(ctx.s, els, bctx.scope);
            this.emitMembers(els, bctx, L);
          };
          const pe = this.st.preEncoded.get(m);
          if (pe) {
            // encoded ahead (`preEncode`): its bytes go here, inside its trailing `@size` layers
            const emitPre = (bctx: WCtx): void => {
              const raw = (): string | null => {
                const ps = c.fresh("ps");
                c.line(`int ${ps} = __w.Offset;`);
                c.line(`__w.Raw(${pe.data}${pe.cond ? "!" : ""});`);
                for (const ex of pe.innerExtents ?? []) c.line(`__w.ShiftExtent(${ex}, ${ps});`);
                return null;
              };
              if (pe.outerSizes.length)
                this.emitLayers(
                  pe.outerSizes,
                  pe.outerSizes.length - 1,
                  bctx,
                  raw,
                  bctx.slot,
                  undefined
                );
              else raw();
            };
            if (m.condition) {
              const parts: [string, () => void][] = [
                [`if (${pe.cond})`, () => emitPre(inBranch(ctx, m, 0))]
              ];
              if (els) parts.push(["else", elseBranch]);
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
              undefined,
              this.model.membersAsync(m.members)
            );
          };
          if (m.condition) {
            const cond = this.blockCondExpr(m, ctx);
            const parts: [string, () => void][] = [
              [
                `if (${cond})`,
                () => {
                  const bctx = inBranch(ctx, m, 0);
                  this.need(ctx.s, m.members, bctx.scope);
                  body(bctx);
                }
              ]
            ];
            if (els) parts.push(["else", elseBranch]);
            c.chain(parts);
          } else c.block("", () => body(ctx));
          break;
        }
        case "switch": {
          const d = c.fresh("d");
          const disc = this.expr(m.discriminant, ctx);
          c.line(`var ${d} = ${disc.code};`);
          const dExpr: CExpr = { ...disc, code: d };
          const branch = (members: readonly IrMember[], k: number): void => {
            const bctx = inBranch(ctx, m, k);
            this.need(ctx.s, members, bctx.scope);
            this.emitMembers(members, bctx, L);
          };
          const ectx = this.exprCtx(ctx);
          const parts: [string, () => void][] = m.cases.map((cs, k) => {
            const conds = cs.values.map(v =>
              this.x.switchCaseCond(dExpr, v, m.discriminant.type, ectx)
            );
            return [`${k ? "else if" : "if"} (${conds.join(" || ")})`, () => branch(cs.members, k)];
          });
          const def = m.default;
          const last = def
            ? () => branch(def, m.cases.length)
            : () =>
                c.line(
                  `throw new Rt.YaffleException(Rt.ErrorCode.CHECK, $"no case matches {${d}}");`
                );
          if (parts.length) c.chain([...parts, ["else", last]]);
          else c.block("", last);
          break;
        }
      }
    }
  }

  /**
   * A block's condition. One reading `$end` is only known once the region is written: the
   * input's fields choose the branch, and the condition must agree once it is known.
   */
  private blockCondExpr(m: Extract<IrMember, { kind: "block" }>, ctx: WCtx): string {
    const c = this.code;
    if (!exprUses(m.condition!, x => x.kind === "builtinValue" && x.name === "end"))
      return stripParens(this.expr(m.condition!, ctx).code);
    const taken = c.fresh("taken");
    c.line(`bool ${taken} = ${this.branchPresence(ctx.s, m)};`);
    const later = this.expr(m.condition!, this.deferredCtx(ctx)).code;
    c.line(
      `__w.DeferCheck(() => { if (${paren(later)} != ${taken}) throw new Rt.YaffleException(Rt.ErrorCode.DERIVE, ${str("a condition on $end disagrees with the fields given")}); });`
    );
    return taken;
  }

  /**
   * The value of a field written where it is declared (input, normalized input or derive), for
   * fields that are never computed after layout (pre-encoded ones).
   */
  private plainFieldValue(f: IrField, fctx: WCtx): string {
    const vt = valueTypeOf(this.model, f.type);
    const override = this.st.overrides.get(f.name);
    if (override) return override.code;
    if (f.input === "required" && !f.hidden) {
      return f.derive && usesIt(f.derive)
        ? this.x.to(this.fieldRef(f.name, vt, fctx), vt, f.name)
        : this.inputCode(f.name, vt, fctx).code;
    }
    if (f.derive) return this.x.to(this.fieldRef(f.name, vt, fctx), vt, f.name);
    return this.inputCode(f.name, vt, fctx).code;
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
    const subRegion = (lam: string): string =>
      `${ctx.async ? "await __w.SubRegionAsync" : "__w.SubRegion"}(${lam})`;
    for (const m of ms) {
      if (m.kind === "field" && m.preEncode && !m.from && !m.virtual) {
        c.line(`__f = ${str(displayName(m.name))};`);
        const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${m.name}`, fieldName: m.name };
        const ext = this.st.extents.has(m.name) ? extentName(m.name) : undefined;
        const vt = valueTypeOf(this.model, m.type);
        let value = this.plainFieldValue(m, fctx);
        const checks = m.deriveKind === "constant" ? [] : m.checks.filter(ch => !ch.strictOnly);
        if (checks.length || !/^[A-Za-z0-9_.]+$/.test(value)) {
          const tmp = c.fresh("val");
          c.line(`var ${tmp} = ${value};`);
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
        if (ext) c.line(`${ext} = __w.Extent();`);
        const v = value;
        const lam = this.entryLambda(
          ctx.async,
          () => this.write(innerType, v, { ...fctx, extent: ext }),
          "_"
        );
        const pre = c.fresh("pre");
        c.line(`var ${pre} = ${subRegion(lam)};`);
        if (ext) c.line(`__w.SetPreEncoded(${ext}, ${pre});`);
        this.st.preEncoded.set(m, { data: pre, outerSizes });
      } else if (m.kind === "block" && m.preEncode) {
        const { innerLayers, outerSizes } = splitTrailingSizes(m.layers);
        const pre = c.fresh("pre");
        const bctx = m.condition ? inBranch(ctx, m, 0) : ctx;
        const innerExtents = new Set<string>();
        for (const sub of flatFields(m.members)) {
          if (sub.kind === "field" && this.st.extents.has(sub.name))
            innerExtents.add(extentName(sub.name));
        }
        const lam = (): string =>
          this.entryLambda(
            ctx.async,
            () => {
              this.emitLayers(
                innerLayers,
                innerLayers.length - 1,
                bctx,
                inner => {
                  this.emitMembers(m.members, inner, L);
                  return null;
                },
                "",
                undefined,
                this.model.membersAsync(m.members)
              );
              return null;
            },
            "_"
          );
        let cond: string | undefined;
        if (m.condition) {
          cond = c.fresh("cv");
          c.line(`bool ${cond} = ${this.blockCondExpr(m, ctx)};`);
          c.line(`byte[]? ${pre} = null;`);
          c.block(`if (${cond})`, () => {
            this.need(ctx.s, m.members, bctx.scope);
            c.line(`${pre} = ${subRegion(lam())};`);
          });
        } else c.line(`var ${pre} = ${subRegion(lam())};`);
        this.st.preEncoded.set(m, { data: pre, outerSizes, cond, innerExtents: [...innerExtents] });
      }
    }
  }

  /** The value written for a field: input, or derive (immediately or as a fixup). */
  private emitField(f: IrField, ctx: WCtx, L: string | undefined): void {
    if (f.from) return; // Encoded by the stream prepass into its source fields.
    const c = this.code;
    c.line(`__f = ${str(displayName(f.name))};`);
    const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, fieldName: f.name };
    const ext = this.st.extents.has(f.name) ? extentName(f.name) : undefined;
    const pe = this.st.preEncoded.get(f);
    if (pe) {
      // encoded ahead (`preEncode`): its bytes go here, inside its trailing `@size` layers
      const start = ext ? c.fresh("ps") : undefined;
      if (start) c.line(`int ${start} = __w.Offset;`);
      const raw = (): string | null => {
        c.line(`__w.Raw(${pe.data});`);
        return null;
      };
      if (pe.outerSizes.length)
        this.emitLayers(pe.outerSizes, pe.outerSizes.length - 1, fctx, raw, fctx.slot, ext);
      else raw();
      if (ext && start) c.line(`__w.RebindExtent(${ext}, ${start}, __w.Offset);`);
      return;
    }
    if (f.virtual) {
      this.emitVirtual(f, fctx);
      return;
    }
    const vt = fieldValueTypeOf(this.model, f);
    const override = this.st.overrides.get(f.name);
    // a nullable placed field (`T x at off` with a null offset): null places nothing
    const nullable = f.placement?.nullWhen !== undefined && !f.placement.emptyIsNull;
    if (override) {
      this.emitFieldValue(f, override.code, fctx, L, ext, "value");
    } else if (this.types.oneWay(f) && f.output && f.input === "required") {
      // One-way transform: the writer stores the raw value (the input type keeps it).
      const raw = `__v.${this.model.rawMember(ctx.s, f.name)}`;
      const value = `(${raw} ?? throw Rt.Err.Missing(${str(f.name)}))`;
      this.emitFieldValue(f, value, { ...fctx, raw: true }, L, ext, "value");
    } else if (f.input === "required" && !f.hidden) {
      // `u8 flags = it | 0x80`: the input is normalized by the formula on write.
      const normalized = f.derive !== undefined && usesIt(f.derive);
      const value = normalized
        ? this.x.to(this.fieldRef(f.name, vt, fctx), vt, f.name)
        : nullable
          ? `__v.${this.types.field(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!).member}`
          : this.inputCode(f.name, vt, fctx).code;
      // A normalizing formula that measures sizes, positions or content is computed after layout.
      // (A value of variable size can't wait for layout: it is computed where it is written.)
      const cls =
        normalized && this.deferrable(f.type, f.derive, ctx)
          ? this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!)
          : "value";
      this.emitFieldValue(f, value, fctx, L, ext, cls);
    } else if (f.derive) {
      const fc = this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!);
      const cls = this.deferrable(f.type, f.derive, ctx) ? fc : "value";
      if (f.input === "optional" && cls !== "value") {
        // Use the input when given, else compute after layout.
        c.block(`if (${this.given(ctx.s, f.name)})`, () =>
          this.emitFieldValue(f, this.inputCode(f.name, vt, fctx).code, fctx, L, ext, "value")
        );
        c.block("else", () => {
          const d = this.expr(f.derive!, {
            ...fctx,
            it: this.missingIt(f.input, f.name, vt, fctx)
          });
          this.emitFieldValue(f, this.x.to(d, vt, f.name), fctx, L, ext, cls);
        });
        return;
      }
      this.emitFieldValue(
        f,
        this.x.to(this.fieldRef(f.name, vt, fctx), vt, f.name),
        fctx,
        L,
        ext,
        cls
      );
    } else this.emitFieldValue(f, this.inputCode(f.name, vt, fctx).code, fctx, L, ext, "value");
  }

  /**
   * A virtual field: no bytes. The value comes from the input (or its default), and the fields it
   * is computed from derive themselves from it. Here the value is validated, and its read
   * expression must give it back (DERIVE otherwise).
   */
  private emitVirtual(f: IrField, ctx: WCtx): void {
    // derived from a size or position (`virtual u8 next = nextHigh * 4` used `at next`): the
    // value and its checks come after layout
    // (an optional input: when the input leaves it out)
    const cls =
      f.derive && f.input !== "required"
        ? this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!)
        : "value";
    if (cls !== "value") {
      const later = (): void => {
        const { body } = this.capture(() => {
          this.emitVirtualChecks(f, { ...ctx, deferred: true }, true);
          return "";
        });
        const lam = new Code();
        lam.line("() =>");
        lam.block("", () => lam.append(body));
        const phase = phaseOf(cls);
        this.code.line(`__w.DeferCheck(${lam}${phase ? `, ${phase}` : ""});`);
      };
      if (f.input === "optional") {
        this.code.block(`if (${this.given(ctx.s, f.name)})`, () =>
          this.emitVirtualChecks(f, ctx, false)
        );
        this.code.block("else", later);
      } else later();
      return;
    }
    this.emitVirtualChecks(f, ctx, false);
  }

  private emitVirtualChecks(f: IrField, ctx: WCtx, late: boolean): void {
    const c = this.code;
    const vt = valueTypeOf(this.model, f.type);
    const val = c.fresh("vv");
    c.line(`var ${val} = ${this.x.to(this.fieldRef(f.name, vt, ctx), vt, f.name)};`);
    const t = stripLayers(f.type);
    if (t.kind === "prim" && t.prim[0] !== "f")
      c.line(`Rt.Ck.Prim((Int128)${val}, Rt.Prim.${t.prim.toUpperCase()}, ${str(f.name)});`);
    const checks = f.checks.filter(ch => !ch.strictOnly);
    this.emitWriteChecks(checks, val, vt, ctx, f.input === "absent" ? "DERIVE" : "CHECK");
    const later = !late && this.deriveClass(ctx.s, f.virtual!.read, [], ctx.scope) !== "value";
    const back = this.expr(f.virtual!.read, { ...ctx, deferred: later || late });
    const cs = this.types.valueType(vt);
    const check = `Rt.Check.Virtual<${cs}>(${val}, ${this.x.to(back, vt, f.name)}, ${str(f.name)})`;
    c.line(later ? `__w.DeferCheck(() => ${check});` : `${check};`);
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
    // Checks: derived values are checked when computed (DERIVE), inputs before writing (CHECK).
    // Constants are correct by construction; their checks only matter on read.
    const checks = f.deriveKind === "constant" ? [] : f.checks.filter(ch => !ch.strictOnly);
    // fixup phase: a self-zeroing checksum (`zeroSelf`) after the content it covers
    // content formulas in dependency order (`contentRank`)
    const phase =
      f.zeroSelf !== undefined || cls === "content"
        ? 2 + (f.contentRank ?? f.zeroSelf ?? 0)
        : phaseOf(cls);
    let v = value;
    if (!deferred && (checks.length || f.placement?.nullWhen || !/^[A-Za-z0-9_.]+$/.test(value))) {
      v = c.fresh("val");
      c.line(`var ${v} = ${value};`);
      if (!ctx.raw)
        this.emitWriteChecks(
          checks,
          v,
          fieldValueTypeOf(this.model, f),
          ctx,
          f.input !== "absent" ? "CHECK" : "DERIVE"
        );
    }
    if (f.placement) {
      this.emitPlaced(
        f,
        f.placement,
        v,
        ctx,
        L,
        ext,
        deferred ? { value, phase, checks } : undefined
      );
      return;
    }
    if (ext) c.line(`${ext} = __w.Extent();`);
    const entry = deferred
      ? this.writeDeferred(f.type, value, { ...ctx, extent: ext }, phase, checks, f.derive)
      : this.write(f.type, v, { ...ctx, extent: ext });
    if (ext) c.line(`__w.Close(${ext});`);
    if (entry && L) c.line(`${L}.Set(${str(f.name)}, ${entry});`);
  }

  /** A value of a nullable element or field once it is known not to be null. */
  private nonNullValue(t: IrType, v: string): string {
    const cs = this.types.nonNull(this.types.type(t));
    return this.types.isValueType(cs) ? `${v}.GetValueOrDefault()` : `${v}!`;
  }

  /**
   * An `at` field (or a pointer's target): its value goes into a placeable of the base region,
   * or with `@ref`, points at an equal value placed elsewhere. With `nullWhen`, a null (or with
   * `@nullable(empty)`, empty) value places nothing, and the condition must agree after layout.
   */
  private emitPlaced(
    f: IrField,
    pl: NonNullable<IrField["placement"]>,
    v: string,
    ctx: WCtx,
    L: string | undefined,
    ext: string | undefined,
    /** A value computed after layout (`u8 h[16] = md5(bytesof(t)) at pos`): reserved, filled then. */
    deferred?: { value: string; phase: number; checks: readonly IrCheck[] }
  ): void {
    const c = this.code;
    const key = str(this.model.typeKey(f.type));
    const nullable = pl.nullWhen !== undefined && !pl.emptyIsNull;
    // the value as its type holds it (not null once placed)
    const typedV = nullable ? this.nonNullValue(f.type, v) : v;
    const async = ctx.async && this.model.isAsyncType(f.type);
    const wctx: WCtx = { ...ctx, extent: ext };
    const target = (): string => {
      if (pl.ownership === "ref") {
        // `@ref`: an equal value placed in this base (or an enclosing one), found after layout
        const body = this.entryLambda(
          false,
          () => this.write(f.type, typedV, { ...wctx, async: false }),
          "_"
        );
        return `__w.RefTarget(${key}, ${typedV}, ${str(f.name)}, () => __w.EncodeAlone(${body}))`;
      }
      const opts: string[] = [];
      if (pl.trailer) opts.push(`Trailer = ${this.len(pl.trailer, ctx)}`);
      else if (pl.fixed) opts.push(`Fixed = ${this.num(pl.offset, ctx)}`);
      else if (pl.givenBy) {
        // optional offset fields: exactly at the offset when the input gives them
        const given = pl.givenBy.map(n => this.given(ctx.s, n)).join(" && ");
        opts.push(`Fixed = ${given} ? ${this.num(pl.offset, ctx)} : null`);
      }
      if (pl.min) opts.push(`Min = ${this.num(pl.min, ctx)}`);
      if (pl.constraint)
        opts.push(`Constraint = (${pl.constraint.modulus}L, ${pl.constraint.remainder}L)`);
      const body = this.entryLambda(async, () => {
        // the extent starts in the placeable's block (its own size layers measure it while written)
        if (ext) this.code.line(`__w.AnchorExtent(${ext});`);
        const pctx = { ...wctx, async };
        return deferred
          ? this.writeDeferred(
              f.type,
              deferred.value,
              pctx,
              deferred.phase,
              deferred.checks,
              f.derive
            )
          : this.write(f.type, typedV, pctx);
      });
      const optText = opts.length ? `new Rt.PlaceOptions { ${opts.join(", ")} }` : "null";
      const place = async ? "await __w.PlaceAsync" : "__w.Place";
      // The same object placed twice (shared identity on read) is one target. (A value computed
      // after layout isn't known yet: no sharing by value.)
      const pv = deferred ? "null" : typedV;
      return `${place}(${str(f.name)}, ${pv}, ${body}, ${optText}, ${ctx.owner ?? "__v"}, ${key})`;
    };
    // A pointer slot table of a `@ref` pointer array is laid out under the pointer's name.
    const layoutKey = ((): string => {
      if (!f.name.startsWith("_ptr_")) return f.name;
      const base = f.name.slice("_ptr_".length);
      const bf = this.model.field(ctx.s, base, ctx.scope)?.field;
      const bt = bf && stripLayers(bf.type);
      return bf?.placement?.ownership === "ref" ||
        (bt?.kind === "array" && bt.elementPlacement?.ownership === "ref")
        ? base
        : f.name;
    })();
    const placed = (): void => {
      const P = c.fresh("P");
      c.line(`var ${P} = ${target()};`);
      if (ext) c.line(`__w.BindExtent(${ext}, ${P}${pl.emptyIsNull ? ", true" : ""});`);
      if (pl.ownership === "ref") return;
      if (L) c.line(`${L}.Set(${str(layoutKey)}, ${P});`);
      if (pl.fixed || pl.trailer) return;
      // The read-side offset expression must agree with where layout put the value.
      const off = this.expr(pl.offset, { ...ctx, deferred: true });
      if (off.code === `${extentName(f.name)}.Pos`) return;
      c.line(
        `__w.DeferCheck(() => Rt.Check.Placement(${this.x.asLong(off)}, ${P}, ${str(f.name)}));`
      );
    };
    // The extent exists before the content is written: its layers record stage sizes into it.
    if (ext) c.line(`${ext} = __w.PendingExtent();`);
    if (!pl.nullWhen) {
      placed();
      return;
    }
    const isNull = c.fresh("isn");
    c.line(`bool ${isNull} = ${pl.emptyIsNull ? `Rt.Check.IsEmpty(${v})` : `${v} is null`};`);
    c.chain([
      [
        `if (${isNull})`,
        () => {
          if (ext) c.line(`__w.Close(${ext});`);
        }
      ],
      ["else", placed]
    ]);
    // The offset field's null test must agree with the value once offsets are known.
    const nullCond = this.expr(pl.nullWhen, this.deferredCtx(ctx)).code;
    c.line(
      `__w.DeferCheck(() => { if (${paren(nullCond)} != ${isNull}) throw new Rt.YaffleException(Rt.ErrorCode.DERIVE, "nullable offset disagrees with target value"); }${pl.ownership === "ref" ? ", 1" : ""});`
    );
  }

  /** `if (!cond) throw …` for each check (`it` = `value`). */
  private emitWriteChecks(
    checks: readonly IrCheck[],
    value: string,
    vt: IrValueType,
    ctx: WCtx,
    code: "CHECK" | "DERIVE"
  ): void {
    for (const ch of checks) {
      // `@verify` holds: the writer stores the formula
      if (ch.deferred) continue;
      // `$end` is unknown while writing; such checks only apply on read.
      if (exprUses(ch.expr, e => e.kind === "builtinValue" && e.name === "end")) continue;
      this.code.line(this.checkLine(ch, { ...ctx, it: { code: value, type: vt } }, code));
    }
  }

  private checkLine(ch: IrCheck, ctx: WCtx, code: "CHECK" | "DERIVE"): string {
    const cond = this.expr(ch.expr, ctx).code;
    return `if (!${paren(cond)}) throw new Rt.YaffleException(Rt.ErrorCode.${code}, ${str(`check failed: ${ch.message}`)});`;
  }

  /**
   * Whether a value of type `t` can be written as a fixup (its size known without its value): a
   * `uint(w)` whose width is known where it is written (not after layout).
   */
  private deferrable(t: IrType, derive: IrExpr | undefined, ctx: WCtx): boolean {
    const x = stripLayers(t);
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
    const fvt = valueTypeOf(this.model, t);
    // `x[] = offsets(items)` with a `rest`/`until` length: as many elements as `items` has
    const offsetsCount = (lctx: WCtx): string => {
      const name = offsetsArg(derive);
      const arr = name !== undefined ? this.model.field(ctx.s, name, ctx.scope)?.field : undefined;
      if (!name || !arr) throw new Error("internal: a deferred length that is not offsets()");
      const items = this.fieldRef(name, valueTypeOf(this.model, arr.type), lctx).code;
      return `(long)Rt.Check.Array(${items}).Count`;
    };
    // a count known only after layout (`let n = bytesof(h)[2]` over a size the layout fills in)
    // can't reserve the room now: `offsets(items)` has one element per element of items, and the
    // count is checked against that after layout
    const countLen = (e: IrExpr, lctx: WCtx): string => {
      if (offsetsArg(derive) === undefined || this.deriveClass(ctx.s, e, [], ctx.scope) === "value")
        return this.len(e, lctx);
      const n = offsetsCount(lctx);
      this.lengthCheck(e, lctx, n);
      return n;
    };
    const compute = (raw: string, out: (it: string) => string, withChecks: boolean): string => {
      const body = new Code();
      body.line("() =>");
      body.block("", () => {
        body.line(`var __it = ${raw};`);
        if (withChecks)
          for (const ch of checks) {
            if (ch.deferred) continue;
            body.line(
              this.checkLine(
                ch,
                { ...ctx, deferred: true, it: { code: "__it", type: fvt } },
                "DERIVE"
              )
            );
          }
        body.line(`return ${out("__it")};`);
      });
      return body.toString();
    };
    const leaf = (tt: IrType, raw: string, lctx: WCtx, withChecks: boolean): string | null => {
      const c = this.code;
      const fn = (out: (it: string) => string): string => compute(raw, out, withChecks);
      switch (tt.kind) {
        case "prim": {
          const prim = `Rt.Prim.${tt.prim.toUpperCase()}`;
          const le = this.leOf(tt.endian, lctx);
          if (tt.prim[0] === "f")
            c.line(`__w.DeferFloat(${prim}, ${le}, ${fn(it => `(double)${it}`)}, ${phase});`);
          else c.line(`__w.DeferInt(${prim}, ${le}, ${fn(it => `(Int128)${it}`)}, ${phase});`);
          return null;
        }
        case "dynInt":
          c.line(
            `__w.DeferDynInt(${this.len(tt.width, lctx)}, ${tt.signed}, ${this.leOf(tt.endian, lctx)}, ${fn(it => `(Int128)${it}`)}, ${phase});`
          );
          return null;
        case "extern": {
          const ex = this.model.extern(tt.extern);
          if (ex.kind !== "type" || ex.fixedSize === undefined) break;
          const args = this.args(tt.args, ex.params, lctx);
          const cs = this.types.valueType(ex.valueType);
          c.line(
            `__w.DeferExtern(${this.mod.extern(tt.extern)}, new object[] { ${args.join(", ")} }, ${ex.fixedSize}, ${fn(it => `(${cs})${it}`)}, ${phase});`
          );
          return null;
        }
        case "bool":
          c.line(
            `__w.DeferInt(Rt.Prim.U8, true, ${fn(it => `(Int128)(${it} ? 1 : 0)`)}, ${phase});`
          );
          return null;
        case "enum": {
          const en = this.model.enum(tt.enum);
          c.line(
            `__w.DeferInt(Rt.Prim.${en.storage.toUpperCase()}, ${this.leOf(tt.endian, lctx)}, ${fn(it => `(Int128)${this.mod.enumFn(tt.enum, "Value")}(${it})`)}, ${phase});`
          );
          return null;
        }
        case "transform": {
          if (!tt.write) return leaf(tt.inner, raw, lctx, withChecks);
          const w = this.expr(tt.write, {
            ...lctx,
            deferred: true,
            it: { code: `(${raw})`, type: tt.valueType }
          });
          return leaf(tt.inner, this.x.to(w, valueTypeOf(this.model, tt.inner)), lctx, withChecks);
        }
        case "layered":
          return this.emitLayers(
            tt.layers,
            tt.layers.length - 1,
            lctx,
            inner => leaf(tt.inner, raw, inner, withChecks),
            lctx.slot,
            lctx.extent
          );
        case "array": {
          // `u32 offsets[n] = offsets(items)`: n known now, the elements after layout
          const len = tt.length;
          if (len.kind !== "count" && len.kind !== "rest" && len.kind !== "until") break;
          const n = c.fresh("n");
          c.line(
            `long ${n} = ${len.kind === "count" ? countLen(len.expr, lctx) : offsetsCount(lctx)};`
          );
          const get = c.fresh("dv");
          const k = c.fresh("k");
          c.line(`var ${get} = Rt.Values.Memo(${fn(it => it)});`);
          c.block(`for (long ${k} = 0; ${k} < ${n}; ${k}++)`, () => {
            const kk = c.fresh("kk");
            c.line(`var ${kk} = (int)${k};`);
            leaf(tt.element, `${get}()[${kk}]`, { ...lctx, extent: undefined }, false);
          });
          if (len.kind === "until") {
            const term = this.expr(len.terminator, lctx);
            this.write(tt.element, this.x.to(term, valueTypeOf(this.model, tt.element)), {
              ...lctx,
              extent: undefined
            });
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
            c.line(`__w.DeferBytes(${n}, ${fn(it => it)}, ${phase});`);
            if (len.kind === "until")
              c.line(`__w.Int(Rt.Prim.U8, ${this.num(len.terminator, lctx)}, true);`);
            return null;
          }
          const n = this.model.staticSize(tt);
          if (n === undefined) break;
          const conv = (it: string): string =>
            tt.kind === "string"
              ? `Rt.Strings.EncodeFixed(${it}, ${n}, ${tt.unit}, Rt.TextEncoding.${encName(tt.encoding)}, ${this.leOf(tt.endian, lctx)})`
              : it;
          c.line(`__w.DeferBytes(${n}, ${fn(conv)}, ${phase});`);
          return null;
        }
      }
      throw new Error(`cannot write a deferred derived value of type ${tt.kind}`);
    };
    return leaf(t, value, ctx, true);
  }

  /** A `Func<Rt.LEntry?>` (or async) lambda around `f`'s statements, returning its entry. */
  private entryLambda(async: boolean, f: () => string | null, param?: string): string {
    const { body: inner, value: entry } = this.capture(f);
    const body = new Code();
    body.line(`${async ? "async " : ""}${param ? `${param} =>` : "() =>"}`);
    body.block("", () => {
      body.append(inner);
      body.line(`return ${entry ?? "null"};`);
    });
    return body.toString();
  }

  // ── types ─────────────────────────────────────────────────────────────────

  /** Emits the write of `value` with type `t`; returns code of the produced layout entry, or null. */
  private write(t: IrType, value: string, ctx: WCtx): string | null {
    if (!this.model.isRefTarget(t)) return this.writeInner(t, value, ctx);
    const s = this.code.fresh("rs");
    this.code.line(`int ${s} = __w.Offset;`);
    const e = this.writeInner(t, value, ctx);
    this.code.line(`__w.RefSite(${str(this.model.typeKey(t))}, ${s}, ${value});`);
    return e;
  }

  private writeInner(t: IrType, value: string, ctx: WCtx): string | null {
    const c = this.code;
    switch (t.kind) {
      case "prim":
        c.line(primWrite(t.prim, value, this.leOf(t.endian, ctx)));
        return null;
      case "dynInt":
        c.line(
          `__w.DynInt(${this.len(t.width, ctx)}, ${t.signed}, ${value}, ${this.leOf(t.endian, ctx)});`
        );
        return null;
      case "bool":
        c.line(`__w.Bool(${value});`);
        return null;
      case "string": {
        const le = t.unit === 1 ? "true" : this.leOf(t.endian, ctx);
        if (t.length.kind !== "count" && t.length.kind !== "until" && t.length.kind !== "rest")
          throw new Error(`not implemented: ${t.length.kind} strings`);
        if (
          t.length.kind === "count" &&
          this.deriveClass(ctx.s, t.length.expr, [], ctx.scope) !== "value"
        ) {
          // a count known only after the string is written (`u16 n = sizeof(name)  char name[n]`):
          // the string is written as it is, and its code units checked against the count after layout
          const so = c.fresh("so");
          c.line(`int ${so} = __w.Offset;`);
          c.line(
            `__w.Str(${value}, ${t.unit}, Rt.TextEncoding.${encName(t.encoding)}, ${le}, Rt.StrMode.Rest${t.exact ? ", exact: true" : ""});`
          );
          const su = c.fresh("su");
          c.line(`long ${su} = (__w.Offset - ${so}) / ${t.unit};`);
          this.lengthCheck(t.length.expr, ctx, su);
          return null;
        }
        const mode = { count: "Count", until: "Until", rest: "Rest" }[t.length.kind];
        const n = t.length.kind === "count" ? `, ${this.len(t.length.expr, ctx)}` : "";
        // a custom terminator code unit (0 by default)
        const term = t.length.kind === "until" ? this.num(t.length.terminator, ctx) : "0";
        const termArg = term === "0" || term === "0L" ? "" : `, term: ${term}`;
        c.line(
          `__w.Str(${value}, ${t.unit}, Rt.TextEncoding.${encName(t.encoding)}, ${le}, Rt.StrMode.${mode}${n}${t.exact ? ", exact: true" : ""}${termArg});`
        );
        return null;
      }
      case "bytes": {
        if (t.length.kind === "count") {
          const n = this.lengthCheck(t.length.expr, ctx, `Rt.Check.Bytes(${value}).Length`);
          c.line(n === undefined ? `__w.Bytes(${value});` : `__w.BytesN(${value}, ${n});`);
        } else if (t.length.kind === "until") {
          c.line(`__w.BytesUntil(${value}, ${this.num(t.length.terminator, ctx)});`);
        } else if (t.length.kind === "untilPredicate") {
          // only the last byte may (and must) satisfy the predicate
          const b = c.fresh("b");
          const k = c.fresh("k");
          c.line(`var ${b} = Rt.Check.Bytes(${value});`);
          c.line(`__w.Bytes(${b});`);
          c.line(
            `if (${b}.Length == 0) throw new Rt.YaffleException(Rt.ErrorCode.CHECK, "until: the byte array needs an element that ends it");`
          );
          const it = { code: `${b}[${k}]`, type: { kind: "int", bits: 8, signed: false } as const };
          const cond = this.expr(t.length.predicate, { ...ctx, it }).code;
          c.block(`for (int ${k} = 0; ${k} < ${b}.Length; ${k}++)`, () =>
            c.line(
              `if (${paren(cond)} != (${k} == ${b}.Length - 1)) throw new Rt.YaffleException(Rt.ErrorCode.CHECK, "until: only the last byte may (and must) end the array");`
            )
          );
        } else c.line(`__w.Bytes(${value});`);
        return null;
      }
      case "array":
        return this.array(t, value, ctx);
      case "struct":
        return this.struct(t.struct, t.args, value, ctx);
      case "enum": {
        const en = this.model.enum(t.enum);
        const raw = `${this.mod.enumFn(t.enum, "Value")}(${value})`;
        c.line(primWrite(en.storage, raw, this.leOf(t.endian, ctx)));
        return null;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        const args = this.args(t.args, x.params, ctx);
        const fixed = x.kind === "type" && x.fixedSize !== undefined ? x.fixedSize : -1;
        c.line(
          `__w.Extern(${this.mod.extern(t.extern)}, ${value}, new object[] { ${args.join(", ")} }, ${fixed});`
        );
        return null;
      }
      case "union":
        return this.union(t, value, ctx);
      case "transform":
        return this.transform(t, value, ctx);
      case "layered":
        return this.emitLayers(
          t.layers,
          t.layers.length - 1,
          { ...ctx, reuse: value },
          inner => this.write(t.inner, value, inner),
          ctx.slot,
          ctx.extent,
          this.model.isAsyncType(t.inner)
        );
    }
  }

  private union(t: Extract<IrType, { kind: "union" }>, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const u = c.fresh("u");
    const l = c.fresh("l");
    const hasL = this.model.hasPlaceables(t);
    c.line(`var ${u} = Rt.Check.Union(${value});`);
    if (hasL) c.line(`Rt.LEntry? ${l} = null;`);
    c.line(`switch (${u}.Type)`);
    c.block("", () => {
      for (const vr of t.variants) {
        c.line(`case ${str(vr.name)}:`);
        c.block("", () => {
          const cs = this.types.nonNull(this.types.type(vr.type));
          const e = this.write(vr.type, `Rt.Check.Variant<${cs}>(${u})`, ctx);
          if (e && hasL) c.line(`${l} = ${e};`);
          c.line("break;");
        });
      }
      c.line("default:");
      c.indent(() =>
        c.line(
          `throw new Rt.YaffleException(Rt.ErrorCode.INPUT, $"unknown union variant {${u}.Type}");`
        )
      );
    });
    return hasL ? l : null;
  }

  private transform(
    t: Extract<IrType, { kind: "transform" }>,
    value: string,
    ctx: WCtx
  ): string | null {
    const c = this.code;
    if (!t.write) {
      if (ctx.raw) return this.write(t.inner, value, { ...ctx, raw: false });
      c.line(
        `throw new Rt.YaffleException(Rt.ErrorCode.INPUT, "not implemented: writing a one-way transform outside a field");`
      );
      return null;
    }
    const val = c.fresh("tv");
    c.line(`var ${val} = ${value};`);
    const raw = c.fresh("raw");
    const innerVt = valueTypeOf(this.model, t.inner);
    const w = this.expr(t.write, { ...ctx, it: { code: val, type: t.valueType } });
    c.line(`var ${raw} = ${this.x.to(w, innerVt)};`);
    // Round trip: read(write(v)) must give v back (floats: within half a storage step).
    const back = this.expr(t.read, { ...ctx, it: { code: raw, type: innerVt } });
    if (t.valueType.kind === "float" && innerVt.kind === "int") {
      const rawCs = this.types.valueType(innerVt);
      const rawNext = `((${rawCs})(${raw} + 1))`;
      const nextExpr = this.expr(t.read, { ...ctx, it: { code: rawNext, type: innerVt } });
      c.line(
        `Rt.Check.FloatRoundTrip((double)${val}, ${this.x.asDouble(back)}, ${this.x.asDouble(nextExpr)});`
      );
    } else {
      c.line(`Rt.Check.RoundTrip<object?>(${val}, ${this.x.to(back, t.valueType)});`);
    }
    return this.write(t.inner, raw, ctx);
  }

  /**
   * The length a count expression gives, for checking the written value. When it depends on sizes
   * or positions (`u8 gap[tOfs - 0x19 - $offset]`), the check runs after layout instead and this
   * returns undefined.
   */
  private lengthCheck(e: IrExpr, ctx: WCtx, actual: string): string | undefined {
    if (this.deriveClass(ctx.s, e, [], ctx.scope) === "value") return this.len(e, ctx);
    const n = this.len(e, this.deferredCtx(ctx));
    // inside a codec region, the check may read sizes of the layers around it: run it last
    const defer = ctx.inCodec ? "__w.DeferCheckLate" : "__w.DeferCheck";
    this.code.line(`${defer}(() => Rt.Check.Length(${actual}, ${n}));`);
    return undefined;
  }

  /**
   * A context for expressions evaluated after layout (in a deferred check) that read `$offset`
   * and `$end` as they are here: the current position and the end of the enclosing `@size`
   * window or region.
   */
  private deferredCtx(ctx: WCtx): WCtx {
    const m = this.code.fresh("m");
    this.code.line(`var ${m} = __w.Mark();`);
    const end = this.code.fresh("end");
    this.code.line(`var ${end} = __w.EndAt();`);
    return { ...ctx, deferred: true, offsetCode: `${m}.Abs`, endCode: `${end}()` };
  }

  /**
   * Whether the input takes the then-branch of a conditional block, from the fields it gives
   * (for conditions only known after writing): any input field of the then-branch, else none of
   * the else-branch's.
   */
  private branchPresence(s: IrStruct, m: Extract<IrMember, { kind: "block" }>): string {
    const inputs = (ms: readonly IrMember[]): string[] =>
      flatFields([...ms]).flatMap(x =>
        x.kind === "field"
          ? x.input !== "absent" && !x.hidden
            ? [x.name]
            : []
          : x.name !== null && x.input !== "absent"
            ? [x.name]
            : []
      );
    const present = (names: string[]): string =>
      names
        .map(n => {
          const info = this.types.field(s, this.model.field(s, n)!);
          return info.nullable ? `__v.${info.member} is not null` : "true";
        })
        .join(" || ");
    const then = inputs(m.members);
    if (then.length) return `(${present(then)})`;
    const els = inputs(m.else ?? []);
    return els.length ? `!(${present(els)})` : "true";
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
    const async = this.model.bodyAsync(id);
    const call = (inner: WCtx): string | null => {
      // Layers may run this inside a closure (codec regions): emit into the current builder.
      const c = this.code;
      const argCode = this.args(args, s.params, inner);
      if (async && !inner.async)
        throw new Error(`async struct ${s.name} written in a sync context`);
      const fn = this.mod.structFn(id, async ? "WriteAsync" : "Write");
      const callExpr = `${async ? "await " : ""}${fn}(${["__w", value, ...argCode].join(", ")})`;
      // a value pointers or `at` fields may refer to: they point here instead of writing a copy
      if (this.model.identityStructs.has(id) && !s.base)
        c.line(
          `__w.Anchor(${value}, ${str(this.model.typeKey({ kind: "struct", struct: id, args: [] }))}, ${str(inner.fieldName)});`
        );
      if (!this.model.structHasPlaceables(id)) {
        c.line(`${callExpr};`);
        return null;
      }
      const l = c.fresh("l");
      c.line(`var ${l} = ${callExpr};`);
      return l;
    };
    if (!layers.length) return call(ctx);
    return this.emitLayers(
      layers,
      layers.length - 1,
      { ...ctx, reuse: value },
      call,
      `${ctx.slot}#${s.name}`,
      undefined,
      async
    );
  }

  private array(t: Extract<IrType, { kind: "array" }>, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const depth = ctx.depth;
    this.st.maxDepth = Math.max(this.st.maxDepth, depth + 1);
    const a = c.fresh("a");
    const iv = c.fresh("iv");
    const i = c.fresh("i");
    const hasL = this.model.hasPlaceables(t);
    c.line(`var ${a} = Rt.Check.Array(${value});`);
    if (t.length.kind === "count") {
      const n = this.lengthCheck(t.length.expr, ctx, `${a}.Count`);
      if (n !== undefined) c.line(`Rt.Check.Length(${a}.Count, ${n});`);
    }
    const la = hasL ? c.fresh("la") : undefined;
    if (la) c.line(`var ${la} = new Rt.LArray();`);
    const ep = t.elementPlacement;
    const setIndex =
      elementUsesIndex(this.model, t.element, true) ||
      (ep !== undefined &&
        exprUses(ep.offset, x => x.kind === "builtinValue" && x.name === "index"));
    const saved = setIndex ? c.fresh("ix") : undefined;
    if (saved) c.line(`long ${saved} = __w.Index;`);
    // `$count` in the elements: this array's length
    const savedCount = elementUsesCount(this.model, t.element, true) ? c.fresh("cx") : undefined;
    if (savedCount) {
      c.line(`long ${savedCount} = __w.Count;`);
      c.line(`__w.Count = ${a}.Count;`);
    }
    // `elementSizes(arr)` in the elements: the bytes of each element written so far
    const sizes =
      !ctx.selfArray && usesElementSizes(t, ctx.fieldName || undefined) ? c.fresh("z") : undefined;
    if (sizes && t.elementPlacement) throw new Error("elementSizes() needs inline elements");
    if (sizes) c.line(`var ${sizes} = new List<System.Int128>();`);
    const ectx: WCtx = {
      ...ctx,
      index: i,
      count: `(long)${a}.Count`,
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
      !exprUses(
        t.length.condition,
        x => x.kind === "peek" || (x.kind === "builtinValue" && x.name === "end")
      )
        ? t.length.condition
        : undefined;
    const evt = valueTypeOf(this.model, t.element);
    c.block(`for (int ${iv} = 0; ${iv} < ${a}.Count; ${iv}++)`, () => {
      // a copy per element: fixups that run after layout capture it
      c.line(`int ${i} = ${iv};`);
      c.line(`__i${depth} = ${i};`);
      if (saved) c.line(`__w.Index = ${i};`);
      const el = c.fresh("el");
      c.line(`var ${el} = ${a}[${i}];`);
      if (whileCond) {
        const cond = this.expr(whileCond, ectx).code;
        c.line(
          `if (!${paren(cond)}) throw new Rt.YaffleException(Rt.ErrorCode.CHECK, "while condition failed on write");`
        );
      }
      if (term) {
        const eq = this.x.equality("==", this.x.typed(el, evt), term);
        c.line(
          `if (${stripParens(eq)}) throw new Rt.YaffleException(Rt.ErrorCode.INPUT, "an element equals the terminator");`
        );
      }
      if (ep) this.placeElement(t, ep, el, i, ctx, ectx, la);
      else {
        const p = sizes ? c.fresh("p") : "";
        if (sizes) c.line(`int ${p} = __w.Offset;`);
        const e = this.write(t.element, elementValue(t.element, el), ectx);
        if (la) c.line(`${la}.Push(${e ?? "null"});`);
        if (sizes) c.line(`${sizes}.Add((System.Int128)(__w.Offset - ${p}));`);
      }
      if (pred) {
        // `until <predicate>`: only the last element may satisfy it (and it must). Checked after
        // the element, which the predicate sees with `$offset` after it, as on read.
        const cond = this.expr(pred, { ...ctx, it: { code: el, type: evt } }).code;
        c.line(
          `if (${paren(cond)} != (${i} == ${a}.Count - 1)) throw new Rt.YaffleException(Rt.ErrorCode.CHECK, "until: only the last element may (and must) end the array");`
        );
      }
    });
    if (pred) {
      c.line(
        `if (${a}.Count == 0) throw new Rt.YaffleException(Rt.ErrorCode.CHECK, "until: the array needs an element that ends it");`
      );
    }
    if (term) {
      c.line(`__i${depth} = ${a}.Count;`);
      if (saved) c.line(`__w.Index = ${a}.Count;`);
      const e = this.write(t.element, this.x.to(term, evt), { ...ectx, index: `${a}.Count` });
      if (la && e) c.line(`${la}.Push(${e});`);
    }
    if (savedCount) c.line(`__w.Count = ${savedCount};`);
    if (saved) c.line(`__w.Index = ${saved};`);
    c.line(`__i${depth} = -1;`);
    return la ?? null;
  }

  /**
   * An element of an array placed element-wise (`T items[n] at offsets[$index]`): a placeable
   * (exactly at its offset unless that offset is computed), or with `@ref`, a pointer to an equal
   * value placed elsewhere. With `nullWhen`, a null (or empty) element places nothing, and the
   * condition must agree after layout.
   */
  private placeElement(
    t: Extract<IrType, { kind: "array" }>,
    ep: IrElementPlacement,
    el: string,
    i: string,
    ctx: WCtx,
    ectx: WCtx,
    la: string | undefined
  ): void {
    const c = this.code;
    const key = str(this.model.typeKey(t.element));
    const name = str(`${ctx.fieldName}[]`);
    const offsets =
      ctx.fieldName && this.st.offsetLists.has(ctx.fieldName)
        ? offsetsVar(ctx.fieldName)
        : undefined;
    const nullable = ep.nullWhen !== undefined && !ep.emptyIsNull;
    const typedEl = nullable ? this.nonNullValue(t.element, el) : elementValue(t.element, el);
    const async = ctx.async && this.model.isAsyncType(t.element);
    const target = (): string => {
      if (ep.ownership === "ref") {
        const body = this.entryLambda(
          false,
          () => this.write(t.element, typedEl, { ...ectx, async: false }),
          "_"
        );
        return `__w.RefTarget(${key}, ${typedEl}, ${name}, () => __w.EncodeAlone(${body}))`;
      }
      const body = this.entryLambda(async, () =>
        this.write(t.element, typedEl, { ...ectx, async })
      );
      let opts = "null";
      let share = "";
      if (ep.givenBy?.length) {
        // optional offsets (`at offsets[$index]`): exactly there when given, else laid out
        const given = ep.givenBy.map(n => this.given(ctx.s, n)).join(" && ");
        opts = `new Rt.PlaceOptions { Fixed = ${given} ? ${this.num(ep.offset, ectx)} : null }`;
      } else if (!ep.laidOut) {
        opts = `new Rt.PlaceOptions { Fixed = ${this.num(ep.offset, ectx)} }`;
      } else {
        // laid out: the same object placed twice is one target
        share = `, ${ctx.owner ?? "__v"}, ${key}`;
      }
      const place = async ? "await __w.PlaceAsync" : "__w.Place";
      return `${place}(${name}, ${typedEl}, ${body}, ${opts}${share})`;
    };
    const placed = (): void => {
      const P = c.fresh("P");
      c.line(`var ${P} = ${target()};`);
      if (la && ep.ownership !== "ref") c.line(`${la}.Push(${P});`);
      if (offsets) c.line(`${offsets}.Add(${P});`);
    };
    if (!ep.nullWhen) {
      placed();
      return;
    }
    const isNull = c.fresh("isn");
    c.line(`bool ${isNull} = ${ep.emptyIsNull ? `Rt.Check.IsEmpty(${el})` : `${el} is null`};`);
    c.chain([
      [
        `if (${isNull})`,
        () => {
          if (la) c.line(`${la}.Push(null);`);
          if (offsets) c.line(`${offsets}.Add(null);`);
        }
      ],
      ["else", placed]
    ]);
    // The offset's null test must agree with the element once offsets are known.
    const nullCond = this.expr(ep.nullWhen, { ...this.deferredCtx(ectx), index: i }).code;
    c.line(
      `__w.DeferCheck(() => { if (${paren(nullCond)} != ${isNull}) throw new Rt.YaffleException(Rt.ErrorCode.DERIVE, "nullable element offset disagrees with value"); }${ep.ownership === "ref" ? ", 1" : ""});`
    );
  }

  // ── bits ──────────────────────────────────────────────────────────────────

  private emitBits(b: IrBits, ctx: WCtx): void {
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
      c.line(`ulong ${u} = 0;`);
      for (const f of b.fields) {
        if (f.name === null) continue;
        c.line(`__f = ${str(f.name)};`);
        const bits = this.bitsOf(f, this.bitFieldValue(f, fctx), fctx);
        c.line(f.shift ? `${u} |= ${bits} << ${f.shift};` : `${u} |= ${bits};`);
      }
    };
    const kind = `Rt.Prim.${b.storage.toUpperCase()}`;
    const le = this.leOf(b.endian, ctx);
    if (cls !== "value") {
      const { body, value } = this.capture(() => {
        const u = this.code.fresh("u");
        unit(u, { ...ctx, deferred: true });
        return u;
      });
      const lam = new Code();
      lam.line("() =>");
      lam.block("", () => {
        lam.append(body);
        lam.line(`return (Int128)${value};`);
      });
      this.code.line(`__w.DeferInt(${kind}, ${le}, ${lam}, ${phaseOf(cls)});`);
      return;
    }
    const u = this.code.fresh("u");
    unit(u, ctx);
    this.code.line(`__w.Bits(${kind}, ${u}, ${le});`);
  }

  private bitFieldValue(f: IrBitField, ctx: WCtx): string {
    const vt = valueTypeOf(this.model, f.type);
    // a normalizing formula (`= k == 1 ? d.length : it`) applies to the input
    const v =
      f.derive && (f.input !== "required" || usesIt(f.derive))
        ? this.x.to(this.fieldRef(f.name!, vt, ctx), vt, f.name!)
        : this.inputCode(f.name!, vt, ctx).code;
    const checks = f.checks.filter(ch => !ch.strictOnly);
    if (!checks.length) return v;
    const tmp = this.code.fresh("val");
    this.code.line(`var ${tmp} = ${v};`);
    this.emitWriteChecks(checks, tmp, vt, ctx, f.input === "absent" ? "DERIVE" : "CHECK");
    return tmp;
  }

  private bitsOf(f: IrBitField, value: string, ctx: WCtx): string {
    let t = f.type;
    if (t.kind === "layered") t = t.inner;
    if (t.kind === "transform" && t.write) {
      const innerVt = valueTypeOf(this.model, t.inner);
      const w = this.expr(t.write, { ...ctx, it: { code: value, type: t.valueType } });
      const raw = this.code.fresh("raw");
      this.code.line(`var ${raw} = ${this.x.to(w, innerVt)};`);
      // read(write(v)) must give v back
      if (t.valueType.kind !== "float") {
        const back = this.expr(t.read, { ...ctx, it: { code: raw, type: innerVt } });
        this.code.line(`Rt.Check.RoundTrip<object?>(${value}, ${this.x.to(back, t.valueType)});`);
      }
      return this.bitsOfType(t.inner, raw, f.width);
    }
    if (t.kind === "transform") t = t.inner;
    return this.bitsOfType(t, value, f.width);
  }

  /** The bits of a bitfield's value (`Rt.Ck.Bits` checks that it fits the width). */
  private bitsOfType(t: IrType, value: string, width: number): string {
    if (t.kind === "bool") return `Rt.Ck.Bits(${value})`;
    if (t.kind === "enum")
      return `Rt.Ck.Bits(${this.mod.enumFn(t.enum, "Value")}(${value}), ${width}, false)`;
    if (t.kind === "prim") return `Rt.Ck.Bits(${value}, ${width}, ${t.prim[0] === "i"})`;
    return `Rt.Ck.Bits(${value}, ${width}, false)`;
  }

  // ── layers ────────────────────────────────────────────────────────────────

  private emitLayers(
    layers: readonly IrLayer[],
    idx: number,
    ctx: WCtx,
    inner: (ctx: WCtx) => string | null,
    slot: string,
    extent: string | undefined,
    valueAsync = false
  ): string | null {
    if (idx < 0) return inner(ctx);
    const l = layers[idx]!;
    const c = this.code;
    const recordStage = (k: number, sizeExpr: string): void => {
      if (extent) c.line(`${extent}.SetStage(${k}, ${sizeExpr});`);
    };
    const next = (x: WCtx): string | null => {
      const s = extent ? c.fresh("so") : undefined;
      if (s) c.line(`int ${s} = __w.Offset;`);
      const e = this.emitLayers(layers, idx - 1, x, inner, slot, extent, valueAsync);
      if (s) recordStage(idx, `__w.Offset - ${s}`);
      return e;
    };
    switch (l.kind) {
      case "align":
        c.line(`${this.alignCall(l, ctx)};`);
        return next(ctx);
      case "padBefore":
        c.line(`__w.Pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)});`);
        return next(ctx);
      case "padAfter": {
        const e = next(ctx);
        c.line(`__w.Pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)});`);
        return e;
      }
      case "alignEnd": {
        const e = next(ctx);
        c.line(`${this.alignCall(l, ctx)};`);
        return e;
      }
      case "size": {
        const s = c.fresh("s");
        c.line(`int ${s} = __w.Offset;`);
        // `$end` inside is the window's end
        const win = c.fresh("win");
        c.line(`var ${win} = __w.OpenSizeWindow();`);
        const e = next(ctx);
        // content that reads to the window's end can't be padded (it would read back longer)
        const fill = l.fill ? `, fill: ${this.fill(l.fill, ctx)}` : "";
        c.line(
          `__w.SizeWindow(${s}, ${this.len(l.size, ctx)}, ${win}${l.fills ? ", true" : ""}${fill});`
        );
        return e;
      }
      case "via": {
        const codec = this.model.codec(l.codec);
        const args = this.args(l.args, codec.params, ctx);
        const plain = c.fresh("plain");
        // Whether what the codec wraps (inner layers and the value) awaits.
        const innerAsync =
          ctx.async &&
          (layers.slice(0, idx).some(ll => ll.kind === "via" && this.model.codec(ll.codec).async) ||
            valueAsync);
        const body = this.entryLambda(
          innerAsync,
          () =>
            this.emitLayers(
              layers,
              idx - 1,
              { ...ctx, async: innerAsync, inCodec: true },
              inner,
              slot,
              extent,
              valueAsync
            ),
          "_"
        );
        c.line(
          `var ${plain} = ${innerAsync ? "await __w.SubRegionAsync" : "__w.SubRegion"}(${body});`
        );
        recordStage(idx, `${plain}.Length`);
        if (extent) c.line(`${extent}.Plain ??= ${plain};`);
        // An inner size layer gives the decoded size.
        const sized = layers
          .slice(0, idx)
          .reverse()
          .find(ll => ll.kind === "via" || ll.kind === "size");
        const outSize = sized?.kind === "size" ? `, ${plain}.Length` : "";
        const cctx = `new Rt.CodecContext(new object[] { ${args.join(", ")} }${outSize})`;
        const indices = Array.from({ length: ctx.depth }, (_, k) => `__i${k}`);
        // reuse keys name the codec's arguments: content encoded with other ones isn't reused
        const owner = ctx.owner
          ? `, ${ctx.owner}, ${codecKey(slotKey(`${slot}#${idx}`, indices), args)}`
          : "";
        const reuse = `Rt.Codecs.Reuse(${ctx.reuse ?? "null"}, ${codecKey(str(`${slot}#${idx}`), args)}, ${plain}${owner})`;
        if (codec.async && !ctx.async)
          throw new Error(`async codec ${codec.name} in a sync writer`);
        const enc = `Rt.Codecs.Encode${codec.async ? "Async" : ""}(${this.mod.extern(l.codec)}, ${str(codec.name)}, ${plain}, ${cctx})`;
        c.line(`__w.Raw(${reuse} ?? ${codec.async ? "await " : ""}${enc});`);
        return null;
      }
      case "endian": {
        const e = c.fresh("en");
        const le = c.fresh("le");
        c.line(`var ${e} = ${this.expr(l.value, ctx).code};`);
        c.line(`bool ${le} = ${e} == Rt.Endian.Le;`);
        return next({ ...ctx, endian: e, le });
      }
      case "strict":
        return next(ctx);
    }
  }

  /** `align`/`alignEnd` padding; from the file start through `AlignAt`. */
  private alignCall(l: Extract<IrLayer, { kind: "align" | "alignEnd" }>, ctx: WCtx): string {
    const to = this.num(l.to, ctx);
    const fill = this.fill(l.fill, ctx);
    if (l.from !== "file") return `__w.Align(${to}, ${fill})`;
    return `__w.AlignAt(${to}, ${fill}, true)`;
  }

  /** A base's (or the root's) `@alignEnd`: pads its whole region, after its targets. */
  private regionAlignEnd(l: Extract<IrLayer, { kind: "alignEnd" }>, ctx: WCtx): string {
    const fill = l.fill.kind === "byte" && l.fill.value === 0 ? "" : `, ${this.fill(l.fill, ctx)}`;
    return `__w.RegionAlignEnd(${this.num(l.to, ctx)}, ${l.from === "file"}${fill})`;
  }

  // ── streams ───────────────────────────────────────────────────────────────

  /**
   * `from` fields: encode the value, then hand the bytes to the stream's source fields. Later
   * `from` fields go first: a stream's source may itself be a `from` field whose value is only
   * known once its own readers are encoded.
   */
  private emitStreamPrepass(s: IrStruct, ctx: WCtx): void {
    const c = this.code;
    const froms: IrField[] = [];
    // A `from` field in a conditional branch is encoded only when its branch is taken.
    const taken = new Map<IrField, string | undefined>();
    const blocksOf = new Map<IrField, readonly IrBlock[]>();
    for (const f of this.model.fields(s)) {
      if (f.field?.from && !froms.some(g => g.name === f.name)) {
        froms.push(f.field);
        taken.set(f.field, this.branchCondition(f.frames, ctx));
        blocksOf.set(f.field, f.blocks);
      }
    }
    const encode = (g: IrField): string => {
      const enc = c.fresh("stream");
      const vt = valueTypeOf(this.model, g.type);
      const async = ctx.async && this.model.isAsyncType(g.type);
      const override = this.st.overrides.get(g.name);
      const value = override ? override.code : this.inputCode(g.name, vt, ctx).code;
      // the `@endian` of the blocks the field sits in
      const gctx = this.blockEndian(blocksOf.get(g) ?? [], ctx);
      const body = this.entryLambda(
        async,
        () =>
          this.write(g.type, value, {
            ...gctx,
            async,
            fieldName: g.name,
            slot: `${s.id}.${g.name}`
          }),
        "_"
      );
      c.line(`__f = ${str(g.name)};`);
      const info = this.types.field(s, this.model.field(s, g.name)!);
      const sub = `${async ? "await __w.SubRegionAsync" : "__w.SubRegion"}(${body})`;
      const missing =
        !override && !info.valueType
          ? `if (__v.${info.member} is null) throw Rt.Err.Missing(${str(g.name)});`
          : undefined;
      const cond = taken.get(g);
      if (cond) {
        c.line(`byte[]? ${enc} = null;`);
        c.block(`if (${stripParens(cond)})`, () => {
          if (missing) c.line(missing);
          c.line(`${enc} = ${sub};`);
        });
      } else {
        if (missing) c.line(missing);
        c.line(`var ${enc} = ${sub};`);
      }
      return enc;
    };
    // Where no reader of a stream is taken, its field is the input's value.
    const input = (name: string): string => {
      const info = this.types.field(s, this.model.field(s, name)!);
      return `(__v.${info.member} ?? throw Rt.Err.Missing(${str(name)}))`;
    };
    const done = new Set<string>();
    for (let k = froms.length - 1; k >= 0; k--) {
      const fld = froms[k]!;
      if (done.has(fld.name)) continue;
      const src = fld.from!.stream;
      // Readers of one stream in exclusive branches: the one taken gives its bytes.
      const group = froms
        .filter(g => !done.has(g.name) && rootKey(g.from!.stream) === rootKey(src))
        .reverse();
      for (const g of group) done.add(g.name);
      const conditional = group.every(g => taken.get(g) !== undefined);
      const policy = group.find(g => g.from!.split)?.from!.split;
      const parts: string[] = [];
      for (const g of group) {
        parts.push(encode(g));
        if (taken.get(g) === undefined) break;
      }
      let v = parts.length > 1 ? `(${parts.join(" ?? ")})` : parts[0]!;
      if (conditional && src.kind === "field") v = `(${v} ?? ${input(src.field)})`;
      this.streamTargets(src, v, s, ctx, policy);
    }
  }

  /** The context inside the `@endian` layers of `blocks` (outermost first). */
  private blockEndian(blocks: readonly IrBlock[], ctx: WCtx): WCtx {
    let x = ctx;
    for (const b of blocks) {
      for (let i = b.layers.length - 1; i >= 0; i--) {
        const l = b.layers[i]!;
        if (l.kind !== "endian") continue;
        const e = this.code.fresh("en");
        const le = this.code.fresh("le");
        this.code.line(`var ${e} = ${this.expr(l.value, x).code};`);
        this.code.line(`bool ${le} = ${e} == Rt.Endian.Le;`);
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
          const c = exprUses(m.condition!, e => e.kind === "builtinValue" && e.name === "end")
            ? this.branchPresence(ctx.s, m)
            : paren(this.expr(m.condition!, fctx).code);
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

  /**
   * Hands a stream's encoded bytes to its source: a bytes field (written from them), or with
   * `arr[*].field`, split into the elements' bytes fields.
   */
  private streamTargets(
    st: IrStreamExpr,
    bytes: string,
    s: IrStruct,
    ctx: WCtx,
    policy: IrFrom["split"]
  ): void {
    const c = this.code;
    if (st.kind === "field") {
      const local = c.fresh("sf");
      c.line(`var ${local} = ${bytes};`);
      this.st.overrides.set(st.field, { code: local, cs: "byte[]" });
      // formulas of other structs read it with `written(v.field)`
      c.line(`__w.Record(__v, ${str(st.field)}, ${local});`);
      return;
    }
    // each: split into the elements' bytes fields, by the pieces' size fields from the input,
    // else by the @split policy (fit: the longest piece whose element fits before the next one).
    const { array: el, element: es } = this.model.structArray(s, st.array);
    const elemCls = this.model.className(es.id);
    const pieceMember = this.model.member(es, st.field);
    const piece = this.model.field(es, st.field)?.field;
    const sizeField = piece ? innerSizeField(piece.type) : undefined;
    const local = c.fresh("els");
    let fitOffset = "null";
    let fitSize = "null";
    if (policy?.policy === "fit" && el.elementPlacement) {
      const k = c.fresh("k");
      fitOffset = `(long ${k}) => ${this.num(el.elementPlacement.offset, { ...ctx, index: k })}`;
      const e = c.fresh("fe");
      const elemT = el.element;
      const lam = this.entryLambda(
        false,
        () => this.write(elemT, e, { ...ctx, async: false, index: "-1L", fieldName: st.array }),
        "_"
      );
      fitSize = `(${elemCls} ${e}) => (long)__w.SubRegion(${lam}).Length`;
    }
    const sizeRef = sizeField ? this.model.field(es, sizeField) : undefined;
    const sizeInfo = sizeRef ? this.types.field(es, sizeRef) : undefined;
    const arrValue = `__v.${this.types.field(s, this.model.field(s, st.array)!).member}`;
    const pe = c.fresh("pe");
    const pd = c.fresh("pd");
    const getSize = sizeInfo ? `(${elemCls} ${pe}) => (long?)${pe}.${sizeInfo.member}` : "null";
    // A derived size field the writer recomputes needs no clearing (it ignores the input).
    const clearSize = sizeInfo?.nullable
      ? `(${elemCls} ${pe}) => ${pe}.${sizeInfo.member} = null`
      : "null";
    c.line(
      `var ${local} = Rt.StreamSplit.Split<${elemCls}>(${arrValue}, ${bytes}, (${elemCls} ${pe}) => ${pe}.${pieceMember}, (${elemCls} ${pe}, byte[] ${pd}) => ${pe}.${pieceMember} = ${pd}, ` +
        `${getSize}, ${clearSize}, () => new ${elemCls}(), (${elemCls} ${pe}) => ${pe}.__Clone(), ${fitOffset}, ${fitSize}${policy?.policy === "every" ? `, ${policy.every}` : ""});`
    );
    this.st.overrides.set(st.array, { code: local, cs: `List<${elemCls}>` });
  }
}

function primWrite(p: string, value: string, le: string, w = "__w"): string {
  if (p === "u8" || p === "i8") return `${w}.${p.toUpperCase()}(${value});`;
  return `${w}.${p.toUpperCase()}(${value}, ${le});`;
}

/** An element value of a list (reference-typed elements may be null: INPUT). */
function elementValue(t: IrType, el: string): string {
  const x = stripLayers(t);
  if (x.kind === "string" || x.kind === "bytes" || x.kind === "array")
    return `(${el} ?? throw new Rt.YaffleException(Rt.ErrorCode.INPUT, "null element"))`;
  return el;
}

function rootKey(st: IrStreamExpr): string {
  return st.kind === "field"
    ? `f:${st.field}`
    : st.kind === "each"
      ? `e:${st.array}.${st.field}`
      : "";
}

function extentName(f: string): string {
  return f === "this" ? "__x_this" : `__x_${ident(f).replace(/^@/, "")}`;
}

/** The field a stream piece's length comes from (its count, or its outer `@size`), if any. */
function innerSizeField(t: IrType): string | undefined {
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
 * True if a layout item layer argument is not a valid constant: it is evaluated when the struct is
 * written (an alignment below 1 or a negative padding is a `RANGE` error then).
 */
function dynamicLayout(items: readonly IrLayoutItem[]): boolean {
  return items.some(it =>
    it.layers.some(l => {
      if (l.kind === "align" || l.kind === "alignEnd") {
        const v = literalInt(l.to);
        return v === undefined || v < 1;
      }
      if (l.kind === "padBefore" || l.kind === "padAfter") {
        const v = literalInt(l.count);
        return v === undefined || v < 0;
      }
      return false;
    })
  );
}

/**
 * Layout items as a C# array literal. Layer arguments are constants, or compiled by `num`
 * (instance layouts).
 */
function layoutLiteral(items: readonly IrLayoutItem[], num?: (e: IrExpr) => string): string {
  const n = (e: IrExpr): string => {
    const v = literalInt(e);
    if (v !== undefined && !num) return String(v);
    if (!num) throw new Error("layout item layers with non-constant arguments need an instance");
    return num(e);
  };
  const layer = (l: IrLayer): string | undefined => {
    switch (l.kind) {
      case "align":
        return l.from === "file"
          ? `Rt.LayoutLayer.Align(${n(l.to)}, true)`
          : `Rt.LayoutLayer.Align(${n(l.to)})`;
      case "alignEnd":
        return `Rt.LayoutLayer.AlignEnd(${n(l.to)})`;
      case "padBefore":
        return `Rt.LayoutLayer.PadBefore(${n(l.count)})`;
      case "padAfter":
        return `Rt.LayoutLayer.PadAfter(${n(l.count)})`;
      default:
        return undefined;
    }
  };
  const parts = items.map(it => {
    const path =
      it.path === "this"
        ? "null"
        : `new string[] { ${it.path.map(seg => (seg.kind === "each" ? `"*"` : str(seg.name))).join(", ")} }`;
    const layers = it.layers.map(layer).filter(Boolean);
    return `new Rt.LayoutItem(${[path, ...layers].join(", ")})`;
  });
  return `new Rt.LayoutItem[] { ${parts.join(", ")} }`;
}

/** Types whose encoding has a size independent of position and context (patchable in views). */
function patchableType(t: IrType): boolean {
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

/** The bits member holding the named bitfield. */
function findBits(ms: readonly IrMember[], bit: IrBitField): IrBits | undefined {
  for (const m of ms) {
    if (m.kind === "bits" && m.fields.includes(bit)) return m;
    const nested =
      m.kind === "block"
        ? [m.members, m.else ?? []]
        : m.kind === "switch"
          ? [...m.cases.map(c => c.members), m.default ?? []]
          : [];
    for (const n of nested) {
      const x = findBits(n, bit);
      if (x) return x;
    }
  }
  return undefined;
}

/** `offsets(items)`: the list of `items`' element placeables. */
function offsetsVar(field: string): string {
  return `__ol_${field.replace(/[^A-Za-z0-9_]/g, "_")}`;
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
