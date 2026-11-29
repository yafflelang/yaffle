/**
 * Writer emitter: one `write_X(yaffle::Writer&, const X&, endian, params…)` function per struct,
 * relocation-style code over yaffle::Writer following docs/IR.md §3 and §4.
 *
 * Derived values are evaluated where they are written when they depend only on values; values that
 * depend on sizes, positions or encodings are written as placeholders and computed by fixups
 * (lambdas) after layout. References to a derived field inline its `derive` expression.
 */
import type {
  IrBitField,
  IrBits,
  IrCheck,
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
  blocksAround,
  boundStructLayers,
  flatFields,
  someExpr,
  usesElementSizes,
  visitStruct
} from "../../ir/walk.ts";
import {
  displayName,
  elementUsesCount,
  elementUsesIndex,
  exprUses,
  fieldValueTypeOf,
  literalInt,
  extentFields,
  findBits,
  forEachMember,
  innerSizeField,
  isOneWay,
  patchableType,
  constLayoutArg,
  dynamicLayout,
  primSize,
  strip,
  stripLayers,
  usesIt,
  valueTypeOf,
  walkExpr,
  type LayoutArg
} from "./analysis.ts";
import { Code, localName, str } from "./code.ts";
import { codecKey, Emitter, inBranch, sizeInside, type EmitCtx } from "./emitter.ts";
import type { CExpr, ExprCtx } from "./expr.ts";
import type { FieldRef, Frame } from "./model.ts";
import { rootType } from "./read.ts";
import { primCppType } from "./types.ts";
import { encoderScope, type EncoderScope } from "../backend.ts";

interface WCtx extends EmitCtx {
  /** The value is the raw (inner) value of a one-way transform (field level). */
  raw?: boolean | undefined;
  /** Inside a codec's decoded region (finished before the layers around the codec). */
  inCodec?: boolean | undefined;
  /** Inside a fixup lambda: positions and sizes are final. */
  deferred: boolean;
  /** Extent variable of the field being written (stage recording). */
  extent?: string | undefined;
  /** Field name being written (placeable names). */
  fieldName: string;
  /** Code of `$offset` (deferred checks capture the position where the field started). */
  offsetCode?: string | undefined;
  /** Code of `$end` (deferred checks: the end of the finished region). */
  endCode?: string | undefined;
  /** Array local being written (for self-prefix `arr[0..$index]`). */
  selfArray?: { name: string; local: string; sizes?: string | undefined } | undefined;
}

export type DeriveClass = "value" | "size" | "position" | "ref" | "content";

const CLASS_RANK: Record<DeriveClass, number> = {
  value: 0,
  size: 1,
  position: 2,
  ref: 3,
  content: 4
};

/** The fixup phase of a value of a derive class: positions, then `@ref` targets, then content. */
function classPhase(cls: DeriveClass): number {
  return cls === "content" ? 2 : cls === "ref" ? 1 : 0;
}

interface PreEncodedInfo {
  data: string;
  outerSizes: IrLayer[];
  cond?: string | undefined;
  innerExtents?: string[] | undefined;
}

interface StructState {
  /** Fields with an extent variable (sizes, positions, encodings used by expressions). */
  extents: Set<string>;
  /** Derived fields being inlined (cycle detection). */
  inlining: string[];
  /** Values that replace a field's input (stream sources, patch encoders). */
  overrides: Map<string, string>;
  /** Arrays placed element-wise whose element placeables `offsets()` reads. */
  offsetLists: Set<string>;
  /** Pre-encoded fields/blocks (measured by earlier variable-width fields). */
  preEncoded: Map<IrMember, PreEncodedInfo>;
}

/** The derive a reference to a declaration evaluates (fields that are not required inputs). */
function inlinedDerive(f: FieldRef): IrExpr | undefined {
  const d = f.field?.derive ?? f.bit?.derive;
  const input = f.field?.input ?? f.bit?.input;
  return input !== "required" ? d : undefined;
}

export class WriteEmitter extends Emitter<WCtx> {
  private st!: StructState;
  private readonly classMemo = new Map<FieldRef, DeriveClass>();
  /** Layout constants by struct id. */
  readonly layouts = new Map<string, string>();

  private reset(extents = new Set<string>()): void {
    this.st = {
      extents,
      inlining: [],
      overrides: new Map(),
      offsetLists: new Set(),
      preEncoded: new Map()
    };
  }

  /**
   * The struct's layout constant, or "nullptr" (no layout, or one whose item arguments read
   * fields: each instance builds its own, see instanceLayout).
   */
  layoutRef(s: IrStruct): string {
    if (!s.layout || !s.layout.length || dynamicLayout(s.layout)) return "nullptr";
    const name = `layout_${this.model.structName(s.id)}`;
    this.layouts.set(s.id, `static const yaffle::Layout ${name} = ${layoutLiteral(s.layout)};`);
    return `&${name}`;
  }

  /**
   * The layout of one instance when item arguments read fields: a `yaffle::Layout` initializer
   * whose arguments are evaluated like computed fields, or undefined (static layout).
   */
  private instanceLayout(s: IrStruct, ctx: WCtx): string | undefined {
    if (!s.layout || !s.layout.length || !dynamicLayout(s.layout)) return undefined;
    return layoutLiteral(s.layout, (e, what) => {
      if (this.deriveClass(s, e) !== "value")
        throw new Error("not implemented: layout item arguments that depend on sizes or positions");
      const n = this.x.asI64(this.x.compile(e, this.exprCtx(ctx)));
      if (what === "align") return `yaffle::layout_alignment(${n})`;
      if (what === "pad") return `yaffle::layout_padding(${n})`;
      return n;
    });
  }

  returnsL(s: IrStruct): boolean {
    return !s.base && this.model.membersHavePlaceables(s.members);
  }

  prototype(s: IrStruct): string {
    const name = this.model.structName(s.id);
    const ret = this.returnsL(s) ? "std::shared_ptr<yaffle::LStruct>" : "void";
    return `static ${ret} write_${name}(yaffle::Writer& w, const ${name}& v_${this.params(s)})`;
  }

  emitStruct(out: Code, s: IrStruct): void {
    this.reset(extentFields(s, true));
    this.st.offsetLists = offsetLists(s);
    const hasL = this.model.membersHavePlaceables(s.members);
    const body = out.child();
    this.code = body;
    const ctx: WCtx = {
      s,
      endian: "endian",
      le: "le",
      index: "index",
      count: "array_count_",
      depth: 0,
      deferred: false,
      slot: s.id,
      fieldName: "",
      meta: this.model.usesMeta(s) ? "self->yaffle_meta_" : undefined
    };
    this.emitStreamPrepass(s, ctx);
    // An instance layout is built before the members (stream sources are known by then).
    const own = hasL ? this.instanceLayout(s, ctx) : undefined;
    if (own) body.line(`L->own(${own});`);
    this.emitMembers(s.members, ctx, hasL ? "L" : undefined);

    const fills = this.memberFills(s, ctx);
    out.block(this.prototype(s), () => {
      if (!fills.length)
        out.line(`[[maybe_unused]] const ${this.model.structName(s.id)}* const self = &v_;`);
      else {
        // members of other structs this one fills in (B4), on a copy, before anything reads them
        out.line(`std::optional<${this.model.structName(s.id)}> filled_;`);
        out.line(`const ${this.model.structName(s.id)}* self = &v_;`);
        for (const l of fills) out.line(l);
      }
      out.line(`[[maybe_unused]] const bool le = endian == yaffle::Endian::le;`);
      out.line(`[[maybe_unused]] const std::int64_t index = w.index;`);
      out.line(`[[maybe_unused]] const std::int64_t array_count_ = w.count;`);
      const emitBody = (): void => {
        if (s.base) {
          // A base's `@alignEnd` pads its whole region, after its targets.
          for (const l of s.layers)
            if (l.kind === "alignEnd") out.line(this.regionAlignEnd(l, ctx));
        }
        if (hasL) out.line(`auto L = std::make_shared<yaffle::LStruct>(${this.layoutRef(s)});`);
        // shared: fixups capture it before the elements are placed
        for (const f of this.st.offsetLists)
          out.line(
            `const auto ${offsetsVar(f)} = std::make_shared<std::vector<yaffle::Placeable*>>();`
          );
        for (const f of this.st.extents) {
          if (f === "this")
            out.line(
              `[[maybe_unused]] const yaffle::ExtentPtr x_this_ = ${s.base ? "w.region_extent()" : "w.extent()"};`
            );
          else
            out.line(
              `const yaffle::ExtentPtr ${extentName(f)} = std::make_shared<yaffle::Extent>(nullptr, 0);`
            );
        }
        out.line(`yaffle::Frame fr;`);
        out.line(`yaffle::FrameScope fs_(w, fr);`);
        out.rethrow(() => {
          out.append(body);
          if (this.st.extents.has("this") && !s.base) out.line(`w.close(x_this_);`);
        }, "e.prefix(fr);");
      };
      if (s.base) {
        out.line(`w.base(${this.layoutRef(s)}, [&]() -> yaffle::LEntry {`);
        out.indent(() => {
          emitBody();
          out.line(hasL ? "return yaffle::lentry(L);" : "return yaffle::LEntry();");
        });
        out.line(`}, self);`);
      } else {
        emitBody();
        if (hasL) out.line("return L;");
      }
    });
  }

  /**
   * In-place patch encoder of a field (views): `static yaffle::Bytes enc_X_f(const T& val,
   * const X& v_, const X_Args& a)`, or undefined when the field's encoding depends on positions,
   * sizes or targets (setting it is then a structural edit).
   */
  encoderFor(s: IrStruct, fr: FieldRef): string | undefined {
    const name = fr.name;
    const slot = this.model.slotOf(s, fr);
    if (
      fr.field &&
      (fr.field.placement ||
        fr.field.from ||
        fr.field.virtual ||
        !patchableType(fr.field.type) ||
        isOneWay(fr.field.type))
    )
      return undefined;
    const savedCode = this.code;
    const savedSt = this.st;
    this.reset();
    const body = new Code();
    this.code = body;
    const ctx: WCtx = {
      s,
      endian: "endian",
      le: "le",
      index: "index",
      count: "-1",
      depth: 0,
      deferred: false,
      slot: `${s.id}.${name}`,
      fieldName: name,
      scope: fr.frames
    };
    let valType: string;
    try {
      if (fr.field) {
        const f = fr.field;
        valType = this.types.type(f.type);
        const checks = f.deriveKind === "constant" ? [] : f.checks.filter(ch => !ch.strictOnly);
        this.emitWriteChecks(checks, "val", valueTypeOf(this.model, f.type), ctx, "Check");
        if (this.write(f.type, "val", ctx)) return undefined;
      } else {
        const bits = findBits(s.members, fr.bit!);
        if (!bits) return undefined;
        valType = this.types.type(fr.bit!.type);
        this.st.overrides.set(name, "val");
        this.emitBits(bits, ctx);
      }
      if (this.st.extents.size) return undefined;
    } catch {
      return undefined;
    } finally {
      this.code = savedCode;
      this.st = savedSt;
    }
    const sname = this.model.structName(s.id);
    const out = new Code();
    out.block(
      `[[maybe_unused]] static yaffle::Bytes enc_${sname}_${this.model.member(slot)}(const ${valType}& val, const ${sname}& v_, [[maybe_unused]] const ${sname}_Args& a, [[maybe_unused]] std::int64_t index)`,
      () => {
        out.line(`[[maybe_unused]] const ${sname}* const self = &v_;`);
        out.line(`[[maybe_unused]] const yaffle::Endian endian = a.endian;`);
        out.line(`[[maybe_unused]] const bool le = endian == yaffle::Endian::le;`);
        for (const p of s.params)
          if (p.origin !== "endian")
            out.line(`[[maybe_unused]] const auto& ${localName(p.name)} = a.${localName(p.name)};`);
        out.line(`return yaffle::encode_standalone([&](yaffle::Writer& w) {`);
        out.indent(() => {
          out.line(`yaffle::Frame fr;`);
          out.line(`fr.field = ${str(name)};`);
          out.line(`yaffle::FrameScope fs_(w, fr);`);
          out.append(body);
        });
        out.line(`});`);
      }
    );
    return out.toString();
  }

  /** Emits the write of a root struct (params are locals); returns the layout entry code. */
  rootWrite(out: Code, s: IrStruct, value: string): string | null {
    this.reset();
    this.code = out;
    const ctx: WCtx = {
      s,
      endian: "endian",
      le: "le",
      index: "-1",
      count: "-1",
      depth: 0,
      deferred: false,
      slot: s.id,
      fieldName: "",
      meta: this.model.usesMeta(s) ? `yaffle::obj(${value}).yaffle_meta_` : undefined
    };
    const t = rootType(s);
    if (s.base) return this.struct(t, value, ctx);
    // The root is its file's base: `@alignEnd` pads the whole region, after the targets.
    for (const l of s.layers) if (l.kind === "alignEnd") out.line(this.regionAlignEnd(l, ctx));
    const inline = s.layers.filter(l => l.kind !== "alignEnd");
    return this.struct(t, value, ctx, inline.length < s.layers.length ? inline : undefined);
  }

  // ── derive classification ─────────────────────────────────────────────────

  deriveClass(
    s: IrStruct,
    e: IrExpr,
    seen: string[] = [],
    scope: readonly Frame[] = []
  ): DeriveClass {
    let cls: DeriveClass = "value";
    const bump = (c: DeriveClass): void => {
      if (CLASS_RANK[c] > CLASS_RANK[cls]) cls = c;
    };
    // `offsetof`/`offsets` of a `@ref` placement: known once refs are resolved
    const isRefField = (name: string): boolean =>
      this.model.fieldsNamed(s, name, scope).some(f => {
        if (f.field?.placement?.ownership === "ref") return true;
        const arr = f.field && stripLayers(f.field.type);
        return arr?.kind === "array" && arr.elementPlacement?.ownership === "ref";
      });
    walkExpr(e, x => {
      if (x.kind === "call" && x.callee.kind === "builtin") {
        // `sizeof(expr)` and the like encode a value: no layout needed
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
      else if (x.kind === "field" && !seen.includes(x.name)) {
        // every declaration the reference may mean (one per exclusive branch)
        for (const f of this.model.fieldsNamed(s, x.name, scope))
          if (inlinedDerive(f)) bump(this.fieldClass(s, f, [...seen, x.name]));
      }
    });
    return cls;
  }

  /** The derive a reference to field `name` (seen from `scope`) evaluates, if any. */
  private inlinedDerive(
    s: IrStruct,
    name: string,
    scope: readonly Frame[] = []
  ): IrExpr | undefined {
    const f = this.model.field(s, name, scope);
    return f && inlinedDerive(f);
  }

  fieldClass(s: IrStruct, f: FieldRef, seen: string[] = []): DeriveClass {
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
      ...this.baseExprCtx(ctx),
      elementSizes: name => {
        if (ctx.selfArray?.name !== name || !ctx.selfArray.sizes)
          throw new Error(`elementSizes(${name}) outside its array`);
        return ctx.selfArray.sizes;
      },
      field: (name, type) =>
        ctx.selfArray?.name === name
          ? this.x.typed(ctx.selfArray.local, type)
          : this.fieldRef(name, type, ctx),
      given: name => {
        const ref = this.model.field(ctx.s, name, ctx.scope ?? []);
        if (!ref) throw new Error(`unknown field ${name} in ${ctx.s.name}`);
        return `static_cast<bool>(self->${this.model.member(this.model.slotOf(ctx.s, ref))})`;
      },
      builtin: name => {
        if (name === "offset") return ctx.offsetCode ?? "w.position()";
        if (name === "end") return ctx.endCode ?? "yaffle::end_unavailable()";
        if (name === "count") return ctx.count;
        return ctx.index;
      },
      encodeExpr: (valCode, t, plain, scope) =>
        this.exprEncoder(ctx.s, t, valCode, ctx.endian, ctx.le, plain, undefined, scope),
      sizeof: f => `${this.extentVar(f)}->size()`,
      offsetof: f => `${this.extentVar(f)}->pos()`,
      offsets: f => `*${offsetsVar(f)}`,
      encodedSize: (f, k) => `${this.extentVar(f)}->stage(${k})`,
      bytesof: f => `yaffle::to_bytes(${this.extentVar(f)}->bytes())`,
      encode: f => `yaffle::to_bytes(${this.extentVar(f)}->plain_bytes())`
    };
  }

  /**
   * The encoding of an arbitrary value (generalized `sizeof`/`bytesof`/`encode`), as an
   * expression: `plain` leaves out the type's layers.
   */
  exprEncoder(
    s: IrStruct,
    t: IrType,
    valCode: string,
    endian: string,
    le: string,
    plain: boolean,
    /** Read side: the fields the type refers to, as the values read (there is no `self`). */
    readValues?: ReadonlyMap<string, string>,
    /** The context of the call: the type's expressions see its `$index`, `$count` and lambdas. */
    scope?: ExprCtx
  ): string {
    const saved = { code: this.code, st: this.st };
    const counter = (this.code ?? new Code()).child();
    this.reset();
    for (const [name, value] of readValues ?? []) this.st.overrides.set(name, value);
    const inner = counter.child();
    this.code = inner;
    const val = counter.fresh("ev");
    const target = plain ? stripLayers(t) : t;
    const sc: EncoderScope | undefined = scope && encoderScope(target, scope);
    const ctx: WCtx = {
      s,
      endian,
      le,
      index: sc?.index ?? "-1",
      count: sc?.count ?? "-1",
      ...(sc ? { lambdas: sc.lambdas } : {}),
      depth: 0,
      deferred: false,
      slot: "",
      fieldName: ""
    };
    try {
      this.write(target, val, ctx);
    } finally {
      this.code = saved.code;
      this.st = saved.st;
    }
    const body = new Code();
    body.block(`yaffle::encode_standalone([&](yaffle::Writer& w)`, () => {
      body.line(`[[maybe_unused]] const auto& ${val} = ${valCode};`);
      body.line(`yaffle::Frame fr;`);
      body.line(`yaffle::FrameScope fs_(w, fr);`);
      body.append(inner);
    });
    return `${body.toString().trim()})`;
  }

  private extentVar(f: string): string {
    this.st.extents.add(f);
    return extentName(f);
  }

  /** Access to the input member of a slot (dereferenced when it is a std::optional). */
  inputMember(s: IrStruct, slot: string): string {
    const m = `self->${this.model.member(slot)}`;
    return this.model.isOptionalMember(s, slot) ? `(*${m})` : m;
  }

  /** A field reference in the write context: the input value, or the inlined derive. */
  /** B4: statements filling in members of field values the input leaves out (on `filled_`). */
  private memberFills(s: IrStruct, ctx: WCtx): string[] {
    const out: string[] = [];
    for (const f of flatFields(s.members)) {
      if (!("memberFills" in f)) continue;
      for (const fill of f.memberFills ?? []) {
        let t = stripLayers(f.type);
        if (fill.each && t.kind === "array") t = stripLayers(t.element);
        if (t.kind !== "struct" || this.model.isShared(t.struct)) continue;
        const ms = this.model.struct(t.struct);
        const ref = this.model.field(ms, fill.member, []);
        if (!ref?.field) continue;
        const holder = this.model.member(this.model.slotOf(s, this.model.field(s, f.name, [])!));
        const m = this.model.member(this.model.slotOf(ms, ref));
        const mt = this.types.type(ref.field.type);
        const v = this.expr(fill.value, ctx);
        const copy = `if (!filled_) { filled_ = *self; self = &*filled_; }`;
        if (!fill.each) {
          out.push(
            `if (!self->${holder}.${m}) { const auto v_fill = ${this.x.asI128(v)}; ${copy} filled_->${holder}.${m} = static_cast<${mt}>(v_fill); }`
          );
          continue;
        }
        out.push(
          `if (std::any_of(self->${holder}.begin(), self->${holder}.end(), [](const auto& e_) { return !e_.${m}; })) { const auto vals_ = ${v.code}; ${copy} for (std::size_t i_ = 0; i_ < filled_->${holder}.size() && i_ < vals_.size(); i_++) if (!filled_->${holder}[i_].${m}) filled_->${holder}[i_].${m} = static_cast<${mt}>(vals_[i_]); }`
        );
      }
    }
    return out;
  }

  fieldRef(name: string, type: IrValueType, ctx: WCtx): CExpr {
    const override = this.st.overrides.get(name);
    if (override) return this.x.typed(override, type);
    const f = this.model.field(ctx.s, name, ctx.scope ?? []);
    if (!f) throw new Error(`unknown field ${name} in ${ctx.s.name}`);
    const slot = this.model.slotOf(ctx.s, f);
    const input = f.field ? f.field.input : f.bit!.input;
    const derive = f.field ? f.field.derive : f.bit!.derive;
    const hidden = f.field?.hidden ?? false;
    const inputCode = (): CExpr => this.x.typed(this.inputMember(ctx.s, slot), type);
    if (input === "required" && !hidden) {
      if (derive && usesIt(derive)) {
        const i = inputCode();
        return this.x.compile(derive, this.exprCtx({ ...ctx, it: { code: i.code, type } }));
      }
      return inputCode();
    }
    if (!derive) return inputCode();
    if (this.st.inlining.includes(name))
      throw new Error(`derive cycle through ${name} in ${ctx.s.name}`);
    this.st.inlining.push(name);
    // `it` in an optional input's derive: where nothing measures it, the input is required
    const it =
      input === "optional"
        ? { code: `yaffle::required(self->${this.model.member(slot)}, ${str(name)})`, type }
        : undefined;
    const d = this.x.compile(derive, this.exprCtx({ ...ctx, it }));
    this.st.inlining.pop();
    if (input === "optional") {
      const m = `self->${this.model.member(slot)}`;
      const i = this.x.typed(`(*${m})`, type);
      if (d.repr === "int" && i.repr === "int") {
        const range: [bigint, bigint] = [
          d.range![0] < i.range![0] ? d.range![0] : i.range![0],
          d.range![1] > i.range![1] ? d.range![1] : i.range![1]
        ];
        return {
          code: `(${m} ? ${this.x.asI128(i)} : ${this.x.asI128(d)})`,
          repr: "int",
          range,
          it: "i128"
        };
      }
      return { ...d, code: `(${m} ? ${this.x.to(i, type)} : ${this.x.to(d, type)})` };
    }
    return d;
  }

  // ── members ───────────────────────────────────────────────────────────────

  /** Presence checks of the required inputs of a conditional branch. */
  protected override enterBranch(ms: readonly IrMember[], ctx: WCtx): void {
    const req: (IrField | IrBitField)[] = [];
    const collect = (list: readonly IrMember[]): void => {
      for (const m of list) {
        if (m.kind === "field") {
          if (m.input === "required" && !m.hidden && !this.st.overrides.has(m.name)) req.push(m);
        } else if (m.kind === "bits") {
          for (const b of m.fields) if (b.name !== null && b.input === "required") req.push(b);
        } else if (m.kind === "block" && !m.condition) collect(m.members);
      }
    };
    collect(ms);
    const opt = req
      .map(f => ({ name: f.name!, slot: this.model.slotOfDecl(ctx.s, f) }))
      .filter(f => this.model.isOptionalMember(ctx.s, f.slot));
    if (!opt.length) return;
    this.code.line(`fr.field = "";`);
    for (const f of opt)
      this.code.line(`if (!self->${this.model.member(f.slot)}) yaffle::missing(${str(f.name)});`);
  }

  emitMembers(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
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
          const pe = this.st.preEncoded.get(m);
          if (pe) {
            this.emitPreEncodedBlock(m, pe, ctx, L);
            break;
          }
          if (
            m.condition &&
            exprUses(m.condition, e => e.kind === "builtinValue" && e.name === "end")
          ) {
            this.emitEndBlock(m, ctx, L);
            break;
          }
          this.emitBlock(
            m,
            ctx,
            bctx =>
              this.emitLayers(
                m.layers,
                bctx,
                inner => {
                  this.emitMembers(m.members, inner, L);
                  return null;
                },
                `${ctx.slot}.block`,
                undefined
              ),
            (els, bctx) => this.emitMembers(els, bctx, L)
          );
          break;
        }
        case "switch":
          this.emitSwitch(
            m,
            ctx,
            (ms, bctx) => this.emitMembers(ms, bctx, L),
            `yaffle::fail(yaffle::ErrorCode::Check, "no case matches");`
          );
          break;
      }
    }
  }

  /** A block's condition; one reading `$end` is taken from the fields given (see emitEndBlock). */
  private blockCondExpr(m: Extract<IrMember, { kind: "block" }>, ctx: WCtx): string {
    const c = this.code;
    if (exprUses(m.condition!, e => e.kind === "builtinValue" && e.name === "end")) {
      const taken = c.fresh("taken");
      c.line(`const bool ${taken} = ${this.branchPresence(ctx.s, m)};`);
      const cond = this.expr(m.condition!, this.deferredCtx(ctx)).code;
      c.line(
        `w.defer_check([=, &w]() { if (static_cast<bool>(${cond}) != ${taken}) yaffle::fail(yaffle::ErrorCode::Derive, ${str("a condition on $end disagrees with the fields given")}); });`
      );
      return taken;
    }
    return this.expr(m.condition!, ctx).code;
  }

  /**
   * The layers of `layers` split into the inner ones and trailing `@size` layers whose size is
   * measured (written around pre-encoded bytes).
   */
  private splitTrailingSizes(
    layers: readonly IrLayer[],
    ctx: WCtx
  ): { innerLayers: IrLayer[]; outerSizes: IrLayer[] } {
    let cut = layers.length;
    while (cut > 0) {
      const l = layers[cut - 1]!;
      if (l.kind === "size" && this.deriveClass(ctx.s, l.size, [], ctx.scope) !== "value") cut--;
      else break;
    }
    return { innerLayers: layers.slice(0, cut), outerSizes: layers.slice(cut) };
  }

  /**
   * Pre-encodes the fields and blocks marked `preEncode` (measured by an earlier variable-width
   * field, such as a `uleb128` `@size` length), so their sizes are known in time.
   */
  private preEncodeMembers(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    for (const m of ms) {
      if (m.kind === "field" && m.preEncode && !m.from && !m.virtual) {
        const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${m.name}`, fieldName: m.name };
        const ext = this.st.extents.has(m.name) ? extentName(m.name) : undefined;
        const vt = fieldValueTypeOf(this.model, m);
        const slot = this.model.slotOfDecl(ctx.s, m);
        let value = this.inputMember(ctx.s, slot);
        const override = this.st.overrides.get(m.name);
        if (override) value = override;
        else if (isOneWay(m.type) && m.input !== "absent")
          value = `yaffle::val(self->${this.names.rawMember(ctx.s, slot)}, "raw value of ${m.name}")`;
        else if (m.input === "required" && !m.hidden) {
          if (m.derive && usesIt(m.derive)) value = this.x.to(this.fieldRef(m.name, vt, fctx), vt);
        } else if (m.derive) value = this.x.to(this.fieldRef(m.name, vt, fctx), vt);
        c.line(`fr.field = ${str(displayName(m.name))};`);
        const checks = m.deriveKind === "constant" ? [] : m.checks.filter(ch => !ch.strictOnly);
        const tmp = c.fresh("val");
        c.line(`const auto& ${tmp} = ${value};`);
        this.emitWriteChecks(checks, tmp, vt, fctx, m.input !== "absent" ? "Check" : "Derive");
        let innerType = m.type;
        let outerSizes: IrLayer[] = [];
        if (m.type.kind === "layered") {
          const split = this.splitTrailingSizes(m.type.layers, ctx);
          outerSizes = split.outerSizes;
          innerType = split.innerLayers.length
            ? { kind: "layered", inner: m.type.inner, layers: split.innerLayers }
            : m.type.inner;
        }
        if (ext) c.line(`w.open(${ext});`);
        const body = this.lambdaBody(() =>
          this.write(innerType, tmp, { ...fctx, extent: ext, raw: isOneWay(m.type) })
        );
        const pre = c.fresh("pre");
        c.line(
          `const yaffle::Bytes ${pre} = w.sub_region(nullptr, [&]() -> yaffle::LEntry ${body});`
        );
        if (ext) c.line(`w.set_pre_encoded(${ext}, ${pre});`);
        this.st.preEncoded.set(m, { data: pre, outerSizes });
      } else if (m.kind === "block" && m.preEncode) {
        const { innerLayers, outerSizes } = this.splitTrailingSizes(m.layers, ctx);
        const pre = c.fresh("pre");
        const bctx = m.condition ? inBranch(ctx, m, 0) : ctx;
        const innerExtents: string[] = [];
        forEachMember(m.members, x => {
          if (x.kind === "field" && this.st.extents.has(x.name))
            innerExtents.push(extentName(x.name));
        });
        const sub = (): string => {
          const body = this.lambdaBody(() =>
            this.emitLayers(
              innerLayers,
              bctx,
              inner => {
                this.emitMembers(m.members, inner, L);
                return null;
              },
              `${ctx.slot}.block`,
              undefined
            )
          );
          return `w.sub_region(nullptr, [&]() -> yaffle::LEntry ${body})`;
        };
        if (m.condition) {
          const cv = c.fresh("c");
          c.line(`const bool ${cv} = ${this.blockCondExpr(m, ctx)};`);
          c.line(`std::optional<yaffle::Bytes> ${pre};`);
          c.block(`if (${cv})`, () => {
            this.enterBranch(m.members, bctx);
            c.line(`${pre} = ${sub()};`);
          });
          this.st.preEncoded.set(m, {
            data: `(*${pre})`,
            outerSizes,
            cond: cv,
            innerExtents
          });
        } else {
          c.line(`const yaffle::Bytes ${pre} = ${sub()};`);
          this.st.preEncoded.set(m, { data: pre, outerSizes, innerExtents });
        }
      }
    }
  }

  /** A pre-encoded block: its bytes (inside its measured `@size` layers), extents moved there. */
  private emitPreEncodedBlock(
    m: Extract<IrMember, { kind: "block" }>,
    pe: PreEncodedInfo,
    ctx: WCtx,
    L: string | undefined
  ): void {
    const c = this.code;
    const emitPre = (bctx: WCtx): void => {
      const runInner = (): null => {
        const ps = c.fresh("ps");
        c.line(`const std::int64_t ${ps} = w.offset();`);
        c.line(`w.raw(${pe.data});`);
        for (const ex of pe.innerExtents ?? [])
          c.line(
            `if (${ex}->block) w.rebind_extent(${ex}, ${ps} + ${ex}->start, ${ps} + ${ex}->end);`
          );
        return null;
      };
      if (pe.outerSizes.length)
        this.emitLayers(pe.outerSizes, bctx, runInner, `${ctx.slot}.block`, undefined);
      else runInner();
    };
    if (!m.condition) {
      c.block("", () => emitPre(ctx));
      return;
    }
    const parts: [string, () => void][] = [[`if (${pe.cond})`, () => emitPre(inBranch(ctx, m, 0))]];
    const els = m.else;
    if (els)
      parts.push([
        "else",
        () => {
          const bctx = inBranch(ctx, m, 1);
          this.enterBranch(els, bctx);
          this.emitMembers(els, bctx, L);
        }
      ]);
    c.chain(parts);
  }

  /**
   * `virtual u40 size = …`: no bytes. The value comes from the input (its parts
   * derive from it); its checks apply, and the read expression over the parts must give it back.
   */
  private emitVirtual(f: IrField, ctx: WCtx): void {
    this.code.line(`fr.field = ${str(f.name)};`);
    // derived from a size or position (`virtual u8 next = nextHigh * 4` used `at next`): the
    // value and its checks come after layout
    // (an optional input: when the input leaves it out)
    const cls =
      f.derive && f.input !== "required"
        ? this.fieldClass(ctx.s, this.model.refOf(ctx.s, f))
        : "value";
    if (cls !== "value") {
      const later = (): void => {
        const saved = this.code;
        const body = saved.child();
        this.code = body;
        try {
          body.block("[=, &w]()", () => this.emitVirtualChecks(f, { ...ctx, deferred: true }));
        } finally {
          this.code = saved;
        }
        saved.line(`w.defer_check(${body.toString().trim()}, ${classPhase(cls)});`);
      };
      if (f.input === "optional") {
        const m = `self->${this.model.member(this.model.slotOf(ctx.s, this.model.refOf(ctx.s, f)))}`;
        this.code.chain([
          [`if (${m})`, () => this.emitVirtualChecks(f, ctx)],
          ["else", later]
        ]);
      } else later();
      return;
    }
    this.emitVirtualChecks(f, ctx);
  }

  private emitVirtualChecks(f: IrField, ctx: WCtx): void {
    const c = this.code;
    const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, fieldName: f.name };
    const vt = valueTypeOf(this.model, f.type);
    const value = this.x.to(this.fieldRef(f.name, vt, fctx), vt);
    const tmp = c.fresh("val");
    c.line(`const auto ${tmp} = ${value};`);
    this.emitWriteChecks(
      f.checks.filter(ch => !ch.strictOnly),
      tmp,
      vt,
      fctx,
      f.input !== "absent" ? "Check" : "Derive"
    );
    const back = this.expr(f.virtual!.read, fctx);
    const eq = this.x.equality("==", back, this.x.typed(tmp, vt));
    c.line(
      `if (!${eq}) yaffle::fail(yaffle::ErrorCode::Derive, ${str(`${f.name} does not read back from the fields it is stored in`)});`
    );
  }

  emitField(f: IrField, ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    if (f.from) return; // encoded by the stream prepass into its source fields
    const pe = this.st.preEncoded.get(f);
    if (pe) {
      // encoded before an earlier field measured it: its bytes, inside its measured layers
      c.line(`fr.field = ${str(displayName(f.name))};`);
      const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, fieldName: f.name };
      const ext = this.st.extents.has(f.name) ? extentName(f.name) : undefined;
      const ps = ext ? c.fresh("ps") : undefined;
      if (ps) c.line(`const std::int64_t ${ps} = w.offset();`);
      if (pe.outerSizes.length)
        this.emitLayers(
          pe.outerSizes,
          fctx,
          () => {
            c.line(`w.raw(${pe.data});`);
            return null;
          },
          fctx.slot,
          ext
        );
      else c.line(`w.raw(${pe.data});`);
      if (ext && ps) c.line(`w.rebind_extent(${ext}, ${ps}, w.offset());`);
      return;
    }
    if (f.virtual) {
      this.emitVirtual(f, ctx);
      return;
    }
    c.line(`fr.field = ${str(displayName(f.name))};`);
    const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, fieldName: f.name };
    const ext = this.st.extents.has(f.name) ? extentName(f.name) : undefined;
    const vt = fieldValueTypeOf(this.model, f);
    let value: string;
    let cls: DeriveClass = "value";
    const ref = this.model.refOf(ctx.s, f);
    const slot = this.model.slotOf(ctx.s, ref);
    const override = this.st.overrides.get(f.name);
    if (override) value = override;
    else if (isOneWay(f.type) && f.input !== "absent") {
      // One-way transform: the input is the raw value.
      value = `yaffle::val(self->${this.names.rawMember(ctx.s, slot)}, "raw value of ${f.name}")`;
    } else if (f.input === "required" && !f.hidden) {
      value =
        f.derive && usesIt(f.derive)
          ? this.x.to(this.fieldRef(f.name, vt, fctx), vt)
          : this.inputMember(ctx.s, slot);
      // A normalizing formula that measures sizes, positions or content is computed after layout.
      // (A value of variable size can't wait for layout: it is computed where it is written.)
      if (f.derive && usesIt(f.derive) && this.deferrable(f.type, f.derive, ctx))
        cls = this.fieldClass(ctx.s, ref);
    } else if (f.derive) {
      cls = this.deferrable(f.type, f.derive, ctx) ? this.fieldClass(ctx.s, ref) : "value";
      if (f.input === "optional" && cls !== "value") {
        // Use the input when given, else compute after layout.
        const m = `self->${this.model.member(slot)}`;
        c.chain([
          [`if (${m})`, () => this.emitFieldValue(f, `(*${m})`, fctx, L, ext, "value")],
          [
            "else",
            () => {
              // `it` where nothing measures the field: the input is required there
              const it = { code: `yaffle::required(${m}, ${str(f.name)})`, type: vt };
              const d = this.expr(f.derive!, { ...fctx, it });
              this.emitFieldValue(f, this.x.to(d, vt), fctx, L, ext, cls);
            }
          ]
        ]);
        return;
      }
      value = this.x.to(this.fieldRef(f.name, vt, fctx), vt);
    } else value = this.inputMember(ctx.s, slot);
    this.emitFieldValue(f, value, fctx, L, ext, cls);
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
    // Derived values are checked when computed (DERIVE), inputs before writing (CHECK). Constants
    // are correct by construction; their checks only matter on read.
    const checks = f.deriveKind === "constant" ? [] : f.checks.filter(ch => !ch.strictOnly);
    const vt = fieldValueTypeOf(this.model, f);
    // fixups: positions, `@ref` targets, then content in self-zeroing order
    // content formulas in dependency order (`contentRank`)
    const phase =
      f.zeroSelf !== undefined || cls === "content"
        ? 2 + (f.contentRank ?? f.zeroSelf ?? 0)
        : classPhase(cls);
    let v = value;
    if (!deferred && (checks.length || !/^[A-Za-z0-9_>.()*-]+$/.test(value))) {
      const tmp = c.fresh("val");
      c.line(`const auto& ${tmp} = ${value};`);
      v = tmp;
      this.emitWriteChecks(checks, v, vt, ctx, f.input !== "absent" ? "Check" : "Derive");
    }
    if (f.placement) {
      this.emitPlaced(f, v, value, ctx, L, ext, deferred, phase, checks);
      return;
    }
    if (ext) c.line(`w.open(${ext});`);
    const entry = deferred
      ? this.writeDeferred(f.type, value, { ...ctx, extent: ext }, phase, checks, f.derive)
      : this.write(f.type, v, { ...ctx, extent: ext, raw: isOneWay(f.type) });
    if (ext) c.line(`w.close(${ext});`);
    if (entry && L) c.line(`${L}->set(${str(f.name)}, ${entry});`);
  }

  /**
   * A field with `placement` (`at`, a pointer's target): a placeable of the base (or, for
   * `@ref`, a reference to an equal value placed elsewhere); none where the value is null.
   */
  private emitPlaced(
    f: IrField,
    v: string,
    value: string,
    ctx: WCtx,
    L: string | undefined,
    ext: string | undefined,
    deferred: boolean,
    phase: number,
    checks: readonly IrCheck[]
  ): void {
    const c = this.code;
    const pl = f.placement!;
    const s = ctx.s;
    const x = stripLayers(f.type);
    const key = str(this.model.typeKey(f.type));
    const shared = this.types.isSharedPtrField(s, f, ctx.scope);
    const fieldT = this.types.fieldType(s, f, ctx.scope);
    const optional = fieldT.startsWith("std::optional<");
    // the target value: shared objects other than structs and optionals are dereferenced
    const target = !deferred && ((shared && x.kind !== "struct") || optional) ? `(*${v})` : v;
    const identity = !deferred && shared ? `${v}.get()` : "nullptr";
    const isNull = pl.nullWhen
      ? pl.emptyIsNull
        ? `(yaffle::size_of(${v}) == 0)`
        : shared || optional || x.kind === "struct"
          ? `!${v}`
          : "false"
      : undefined;
    const P = c.fresh("P");
    const placeTarget = (): void => {
      if (pl.ownership === "ref") {
        const body = this.lambdaBody(() => this.write(f.type, target, { ...ctx, extent: ext }));
        const enc = `[=, &w]() mutable { yaffle::Frame fr; return w.encode_alone([&]() -> yaffle::LEntry ${body}); }`;
        c.line(`${P} = w.ref_target(${key}, ${identity}, ${str(f.name)}, ${enc});`);
      } else {
        const po = c.fresh("po");
        c.line(`yaffle::PlaceOptions ${po};`);
        if (pl.trailer) c.line(`${po}.trailer = ${this.x.asOffset(this.expr(pl.trailer, ctx))};`);
        else if (pl.fixed) c.line(`${po}.fixed = ${this.x.asOffset(this.expr(pl.offset, ctx))};`);
        else if (pl.givenBy) {
          // optional offset fields: exactly at the offset when the input gives them
          const { given, off } = this.givenOffset(pl.givenBy, pl.offset, ctx);
          c.line(`if (${given}) ${po}.fixed = ${off};`);
        }
        if (pl.min) c.line(`${po}.min = ${this.x.asOffset(this.expr(pl.min, ctx))};`);
        if (pl.constraint)
          c.line(
            `${po}.constraint = yaffle::Constraint{${pl.constraint.modulus}, ${pl.constraint.remainder}};`
          );
        const body = this.lambdaBody(() => {
          // the extent starts in the placeable's block (its own size layers measure it while
          // written)
          if (ext) this.code.line(`w.anchor_extent(${ext});`);
          // A value computed after layout (`u8 h[16] = md5(bytesof(t)) at pos`) is reserved in
          // the target and filled in then.
          return deferred
            ? this.writeDeferred(f.type, value, { ...ctx, extent: ext }, phase, checks, f.derive)
            : this.write(f.type, target, { ...ctx, extent: ext, raw: isOneWay(f.type) });
        });
        // The same object placed twice (shared identity on read) is one target.
        c.line(
          `${P} = w.place(${str(f.name)}, [&]() -> yaffle::LEntry ${body}, ${po}, self, ${identity}, ${key});`
        );
      }
      if (ext) c.line(`w.bind_extent(${ext}, ${P}${pl.emptyIsNull ? ", true" : ""});`);
      if (L && pl.ownership !== "ref")
        c.line(`${L}->set(${str(this.layoutKey(f, ctx))}, yaffle::lentry(${P}));`);
      if (!pl.fixed && !pl.trailer && pl.ownership !== "ref") {
        const off = this.expr(pl.offset, { ...ctx, deferred: true });
        if (off.code !== `${extentName(f.name)}->pos()`)
          c.line(
            `w.defer_check([=, &w]() { yaffle::check_placement(${this.x.asOffset(off)}, ${P}, ${str(displayName(f.name))}); });`
          );
      }
    };
    if (ext) c.line(`w.open(${ext});`);
    c.line(`[[maybe_unused]] yaffle::Placeable* ${P} = nullptr;`);
    if (!isNull) {
      placeTarget();
      return;
    }
    // `nullWhen`: no target for a null (or, with `@nullable(empty)`, empty) value
    const n = c.fresh("isnull");
    c.line(`const bool ${n} = ${isNull};`);
    c.chain([
      [`if (${n})`, () => (ext ? c.line(`w.close(${ext});`) : undefined)],
      ["else", placeTarget]
    ]);
    // and the stored offset must say so
    const nullCond = this.expr(pl.nullWhen!, this.deferredCtx(ctx)).code;
    c.line(
      `w.defer_check([=, &w]() { if (static_cast<bool>(${nullCond}) != ${n}) yaffle::fail(yaffle::ErrorCode::Derive, "nullable offset disagrees with target value"); }, ${pl.ownership === "ref" ? 1 : 0});`
    );
  }

  /**
   * `at base + start` with optional offset fields (`givenBy`): whether the input gives them all,
   * and the offset computed from the given values.
   */
  private givenOffset(
    givenBy: readonly string[],
    offset: IrExpr,
    ctx: WCtx
  ): { given: string; off: string } {
    const members = givenBy.map(n => {
      const ref = this.model.field(ctx.s, n, ctx.scope ?? [])!;
      return `self->${this.model.member(this.model.slotOf(ctx.s, ref))}`;
    });
    const saved = new Map(this.st.overrides);
    givenBy.forEach((n, i) => {
      const ref = this.model.field(ctx.s, n, ctx.scope ?? [])!;
      const opt = this.model.isOptionalMember(ctx.s, this.model.slotOf(ctx.s, ref));
      this.st.overrides.set(n, opt ? `(*${members[i]})` : members[i]!);
    });
    try {
      return {
        given:
          members
            .filter((_m, i) => {
              const ref = this.model.field(ctx.s, givenBy[i]!, ctx.scope ?? [])!;
              return this.model.isOptionalMember(ctx.s, this.model.slotOf(ctx.s, ref));
            })
            .map(m => `${m}.has_value()`)
            .join(" && ") || "true",
        off: this.x.asOffset(this.expr(offset, ctx))
      };
    } finally {
      this.st.overrides = saved;
    }
  }

  /**
   * The layout key of a placed field: its name, except a placed pointer table `_ptr_x` of a
   * `@ref` pointer or array `x`, which `layout { x }` names.
   */
  private layoutKey(f: IrField, ctx: WCtx): string {
    if (!f.name.startsWith("_ptr_")) return f.name;
    const baseName = f.name.slice(5);
    const bf = this.model.field(ctx.s, baseName, ctx.scope)?.field;
    const bt = bf ? stripLayers(bf.type) : undefined;
    return bf?.placement?.ownership === "ref" ||
      (bt?.kind === "array" && bt.elementPlacement?.ownership === "ref")
      ? baseName
      : f.name;
  }

  private emitWriteChecks(
    checks: readonly IrCheck[],
    value: string,
    vt: IrValueType,
    ctx: WCtx,
    code: "Check" | "Derive"
  ): void {
    for (const ch of checks) {
      // `@verify` holds: the writer stores the formula
      if (ch.deferred) continue;
      // `$end` is unknown while writing; such checks only apply on read.
      if (exprUses(ch.expr, e => e.kind === "builtinValue" && e.name === "end")) continue;
      const cond = this.expr(ch.expr, { ...ctx, it: { code: value, type: vt } }).code;
      this.code.line(
        `if (!(${cond})) yaffle::fail(yaffle::ErrorCode::${code}, ${str(`check failed: ${ch.message}`)});`
      );
    }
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
    const vt = valueTypeOf(this.model, t);
    const compute = (raw: string, ret: string, conv: (v: string) => string): string => {
      const body = new Code();
      body.block(`[=, &w]() -> ${ret}`, () => {
        body.line(`const auto it_ = ${raw};`);
        for (const ch of checks) {
          // `@verify` holds: the writer stores the formula
          if (ch.deferred) continue;
          const cond = this.expr(ch.expr, {
            ...ctx,
            deferred: true,
            it: { code: "it_", type: vt }
          }).code;
          body.line(
            `if (!(${cond})) yaffle::fail(yaffle::ErrorCode::Derive, ${str(`check failed: ${ch.message}`)});`
          );
        }
        body.line(`return ${conv("it_")};`);
      });
      return body.toString();
    };
    // the array an `offsets(items)` value measures: items
    const offsetsArr = (): string => {
      const name = offsetsArg(derive);
      if (name === undefined) throw new Error("internal: a deferred length that is not offsets()");
      const ref = this.model.field(ctx.s, name, ctx.scope ?? []);
      if (!ref) throw new Error(`unknown field ${name}`);
      return this.inputMember(ctx.s, this.model.slotOf(ctx.s, ref));
    };
    // `x[] = offsets(items)` with a `rest`/`until` length: as many elements as `items` has
    const offsetsCount = (): string => `yaffle::size_of(${offsetsArr()})`;
    // a count known only after layout (`let n = bytesof(h)[2]` over a size the layout fills in)
    // can't reserve the room now: `offsets(items)` has one element per element of items, and the
    // count is checked against that after layout
    const countLen = (e: IrExpr, lctx: WCtx): string => {
      if (offsetsArg(derive) === undefined || this.deriveClass(ctx.s, e, [], ctx.scope) === "value")
        return this.len(e, lctx);
      this.lengthCheck(e, lctx, offsetsArr());
      return offsetsCount();
    };
    const leaf = (tt: IrType, raw: string, lctx: WCtx): string | null => {
      const c = this.code;
      switch (tt.kind) {
        case "prim":
        case "enum": {
          const prim = tt.kind === "enum" ? this.model.enum(tt.enum).storage : tt.prim;
          const le = this.leOf(tt.endian, lctx);
          if (prim[0] === "f")
            c.line(
              `w.defer_float(yaffle::Prim::${prim}, ${le}, ${compute(raw, "double", v => `static_cast<double>(${v})`)}, ${phase});`
            );
          else
            c.line(
              `w.defer_prim(yaffle::Prim::${prim}, ${le}, ${compute(raw, "yaffle::i128", v => `static_cast<yaffle::i128>(${v})`)}, ${phase});`
            );
          return null;
        }
        case "dynInt": {
          const le = this.leOf(tt.endian, lctx);
          const width = this.int(tt.width, lctx);
          c.line(
            `w.defer_dyn_int(${width}, ${tt.signed}, ${le}, ${compute(raw, "yaffle::i128", v => `static_cast<yaffle::i128>(${v})`)}, ${phase});`
          );
          return null;
        }
        case "bool":
          c.line(
            `w.defer_prim(yaffle::Prim::u8, true, ${compute(raw, "yaffle::i128", v => `(${v} ? 1 : 0)`)}, ${phase});`
          );
          return null;
        case "extern": {
          const ex = this.model.extern(tt.extern);
          if (ex.kind !== "type" || ex.fixedSize === undefined) break;
          const args = this.args(ex.params, tt.args, lctx);
          c.line(
            `w.defer_extern(${this.names.extern(tt.extern)}, ${ex.fixedSize}, ${compute(raw, this.types.valueType(ex.valueType), v => v)}, ${phase}${args.map(a => `, ${a}`).join("")});`
          );
          return null;
        }
        case "transform": {
          if (tt.write) {
            const w = this.expr(tt.write, {
              ...lctx,
              deferred: true,
              it: { code: `(${raw})`, type: tt.valueType }
            });
            return leaf(tt.inner, this.x.to(w, valueTypeOf(this.model, tt.inner)), lctx);
          }
          return leaf(tt.inner, raw, lctx);
        }
        case "layered":
          return this.emitLayers(
            tt.layers,
            lctx,
            inner => leaf(tt.inner, raw, inner),
            lctx.slot,
            lctx.extent
          );
        case "array": {
          // `u32 offsets[n] = offsets(items)`: n known now, the elements after layout
          const el = stripLayers(tt.element);
          if (tt.length.kind !== "count" && tt.length.kind !== "rest" && tt.length.kind !== "until")
            break;
          const n = c.fresh("n");
          c.line(
            `const std::int64_t ${n} = ${tt.length.kind === "count" ? countLen(tt.length.expr, lctx) : offsetsCount()};`
          );
          const get = c.fresh("dv");
          const k = c.fresh("k");
          c.line(`const auto ${get} = yaffle::memo(${compute(raw, this.types.type(tt), v => v)});`);
          const elem = `[=]() -> yaffle::i128 { return static_cast<yaffle::i128>(${get}()[static_cast<std::size_t>(${k})]); }`;
          c.block(`for (std::int64_t ${k} = 0; ${k} < ${n}; ${k}++)`, () => {
            if (el.kind === "prim" && el.prim[0] !== "f")
              c.line(
                `w.defer_prim(yaffle::Prim::${el.prim}, ${this.leOf(el.endian, lctx)}, ${elem}, ${phase});`
              );
            else if (el.kind === "dynInt")
              c.line(
                `w.defer_dyn_int(${this.int(el.width, lctx)}, ${el.signed}, ${this.leOf(el.endian, lctx)}, ${elem}, ${phase});`
              );
            else if (el.kind === "extern") {
              const ex = this.model.extern(el.extern);
              if (ex.kind !== "type" || ex.fixedSize === undefined)
                throw new Error(`cannot write a deferred array element of extern ${ex.name}`);
              const args = this.args(ex.params, el.args, lctx);
              c.line(
                `w.defer_extern(${this.names.extern(el.extern)}, ${ex.fixedSize}, [=]() { return ${get}()[static_cast<std::size_t>(${k})]; }, ${phase}${args.map(a => `, ${a}`).join("")});`
              );
            } else throw new Error(`cannot write a deferred array element of type ${el.kind}`);
          });
          if (tt.length.kind === "until") {
            const term = c.fresh("term");
            c.line(
              `const ${this.types.type(tt.element)} ${term} = ${this.x.to(this.expr(tt.length.terminator, lctx), valueTypeOf(this.model, tt.element))};`
            );
            this.write(tt.element, term, lctx);
          }
          return null;
        }
        case "bytes":
        case "string": {
          if (
            tt.kind === "bytes" &&
            (tt.length.kind === "count" ||
              tt.length.kind === "rest" ||
              tt.length.kind === "until") &&
            this.model.staticSize(tt) === undefined
          ) {
            const n = tt.length.kind === "count" ? countLen(tt.length.expr, lctx) : offsetsCount();
            c.line(
              `w.defer_bytes(${n}, ${compute(raw, "yaffle::Bytes", v => `yaffle::Bytes(${v})`)}, ${phase});`
            );
            if (tt.length.kind === "until")
              c.line(`w.u8(${this.int(tt.length.terminator, lctx)});`);
            return null;
          }
          const n = this.model.staticSize(tt);
          if (n !== undefined) {
            const conv =
              tt.kind === "string"
                ? (v: string) =>
                    `yaffle::encode_fixed_string(${v}, ${n}, ${tt.unit}, yaffle::Encoding::${tt.encoding}, ${this.leOf(tt.endian, lctx)})`
                : (v: string) => `yaffle::Bytes(${v})`;
            c.line(`w.defer_bytes(${n}, ${compute(raw, "yaffle::Bytes", conv)}, ${phase});`);
            return null;
          }
          break;
        }
        default:
          break;
      }
      throw new Error(`cannot write a deferred derived value of type ${tt.kind}`);
    };
    return leaf(t, value, ctx);
  }

  /** `{ …statements…; return entry; }` for `[&]() -> yaffle::LEntry` lambdas. */
  private lambdaBody(f: () => string | null): string {
    const saved = this.code;
    const inner = saved.child();
    this.code = inner;
    const entry = f();
    this.code = saved;
    const body = new Code();
    body.block("", () => {
      body.append(inner);
      body.line(entry ? `return yaffle::lentry(${entry});` : "return yaffle::LEntry();");
    });
    return body.toString();
  }

  // ── types ─────────────────────────────────────────────────────────────────

  /** Emits the write of `value` with type `t`; returns code of the produced layout entry, or null. */
  write(t: IrType, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const refKey = this.model.isRefTarget(t) ? this.model.typeKey(t) : undefined;
    if (refKey) {
      const s = c.fresh("rs");
      c.line(`const std::int64_t ${s} = w.offset();`);
      const e = this.writeInner(t, value, ctx);
      c.line(`w.ref_site(${str(refKey)}, ${s}, yaffle::identity_of(${value}));`);
      return e;
    }
    return this.writeInner(t, value, ctx);
  }

  private writeInner(t: IrType, value: string, ctx: WCtx): string | null {
    const c = this.code;
    switch (t.kind) {
      case "prim":
        c.line(this.primWrite(t.prim, value, this.leOf(t.endian, ctx)));
        return null;
      case "dynInt":
        c.line(
          `w.dyn_int(${this.len(t.width, ctx)}, ${t.signed}, ${value}, ${this.leOf(t.endian, ctx)});`
        );
        return null;
      case "bool":
        c.line(`w.boolean(${value});`);
        return null;
      case "string": {
        const le = t.unit === 1 ? "true" : this.leOf(t.endian, ctx);
        const enc = `yaffle::Encoding::${t.encoding}`;
        if (
          t.length.kind === "count" &&
          this.deriveClass(ctx.s, t.length.expr, [], ctx.scope) !== "value"
        ) {
          // a count known only after the string is written (`u16 n = sizeof(name)  char name[n]`):
          // the string is written as it is, and its code units checked against the count after layout
          const so = c.fresh("so");
          c.line(`const std::int64_t ${so} = w.offset();`);
          c.line(
            `w.str(${value}, ${t.unit}, ${enc}, ${le}, yaffle::Writer::StrMode::Rest, 0${t.exact ? ", true" : ""});`
          );
          this.lengthCheck(t.length.expr, ctx, value, `(w.offset() - ${so}) / ${t.unit}`);
        } else if (t.length.kind === "count") {
          c.line(
            `w.str(${value}, ${t.unit}, ${enc}, ${le}, yaffle::Writer::StrMode::Count, ${this.len(t.length.expr, ctx)}${t.exact ? ", true" : ""});`
          );
        } else if (t.length.kind === "until") {
          const term = this.x.asI128(this.expr(t.length.terminator, ctx));
          c.line(
            `w.str(${value}, ${t.unit}, ${enc}, ${le}, yaffle::Writer::StrMode::Until, 0, false, ${term});`
          );
        } else {
          c.line(
            `w.str(${value}, ${t.unit}, ${enc}, ${le}, yaffle::Writer::StrMode::Rest, 0${t.exact ? ", true" : ""});`
          );
        }
        return null;
      }
      case "bytes": {
        if (t.length.kind === "count") {
          const n = this.lengthCheck(t.length.expr, ctx, value);
          if (n === undefined) c.line(`w.bytes(${value});`);
          else c.line(`w.bytes_n(${value}, ${n});`);
        } else if (t.length.kind === "until") {
          c.line(`w.bytes_until(${value}, ${this.int(t.length.terminator, ctx)});`);
        } else if (t.length.kind === "while" || t.length.kind === "untilPredicate") {
          const b = c.fresh("bv");
          c.line(`const auto& ${b} = ${value};`);
          if (t.length.kind === "untilPredicate") {
            const pred = t.length.predicate;
            const i = c.fresh("i");
            const el = c.fresh("el");
            c.block(`for (std::size_t ${i} = 0; ${i} < ${b}.size(); ${i}++)`, () => {
              c.line(`const std::uint8_t ${el} = ${b}[${i}];`);
              const cond = this.expr(pred, {
                ...ctx,
                it: { code: el, type: { kind: "int", bits: 8, signed: false } }
              }).code;
              c.line(
                `if (static_cast<bool>(${cond}) != (${i} + 1 == ${b}.size())) yaffle::fail(yaffle::ErrorCode::Check, "until: only the last byte may (and must) end the bytes");`
              );
            });
            c.line(
              `if (${b}.empty()) yaffle::fail(yaffle::ErrorCode::Check, "until: the bytes need an element that ends them");`
            );
          }
          c.line(`w.bytes(${b});`);
        } else c.line(`w.bytes(${value});`);
        return null;
      }
      case "array":
        return this.array(t, value, ctx);
      case "struct":
        return this.struct(t, value, ctx);
      case "enum": {
        const en = this.model.enum(t.enum);
        const name = this.model.enumName(t.enum);
        if (!en.open)
          c.line(
            `if (!valid_${name}(${value})) yaffle::fail(yaffle::ErrorCode::Check, "value is not a member of the enum");`
          );
        c.line(
          this.primWrite(
            en.storage,
            `static_cast<${primCppType(en.storage)}>(${value})`,
            this.leOf(t.endian, ctx)
          )
        );
        return null;
      }
      case "extern": {
        const xd = this.model.extern(t.extern);
        const args = this.args(xd.params, t.args, ctx);
        const fixed = xd.kind === "type" && xd.fixedSize !== undefined ? xd.fixedSize : -1;
        c.line(
          `w.extern_write(${this.names.extern(t.extern)}, ${value}, ${fixed}${args.map(a => ", " + a).join("")});`
        );
        return null;
      }
      case "union": {
        const u = c.fresh("u");
        const l = c.fresh("l");
        const hasL = this.model.hasPlaceables(t);
        c.line(`const auto& ${u} = ${value};`);
        if (hasL) c.line(`yaffle::LEntry ${l};`);
        c.block(`switch (${u}.index())`, () => {
          t.variants.forEach((vr, i) => {
            c.line(`case ${i}: {`);
            c.indent(() => {
              const e = this.write(vr.type, `std::get<${i}>(${u})`, ctx);
              if (e && hasL) c.line(`${l} = yaffle::lentry(${e});`);
              c.line("break;");
            });
            c.line("}");
          });
          c.line(`default:`);
          c.indent(() =>
            c.line(`yaffle::fail(yaffle::ErrorCode::Input, "unknown union variant");`)
          );
        });
        return hasL ? l : null;
      }
      case "transform": {
        if (!t.write) {
          if (ctx.raw) return this.write(t.inner, value, { ...ctx, raw: false });
          // Below the field level the raw value of a one-way transform is not kept.
          c.line(
            `yaffle::fail(yaffle::ErrorCode::Input, "not implemented: writing a one-way transform below the field level");`
          );
          return null;
        }
        const val = c.fresh("tv");
        c.line(`const auto& ${val} = ${value};`);
        const raw = c.fresh("raw");
        const innerVt = valueTypeOf(this.model, t.inner);
        const w = this.expr(t.write, { ...ctx, it: { code: val, type: t.valueType } });
        c.line(`const ${this.types.type(t.inner)} ${raw} = ${this.x.to(w, innerVt)};`);
        // Round trip: read(write(v)) must give v back (floats: within half a storage step).
        const back = this.expr(t.read, { ...ctx, it: { code: raw, type: innerVt } });
        if (t.valueType.kind === "float" && innerVt.kind === "int") {
          const rawNext = `(static_cast<yaffle::i128>(${raw}) + 1)`;
          const next = this.expr(t.read, {
            ...ctx,
            it: { code: rawNext, type: { kind: "bigint" } }
          });
          c.line(
            `yaffle::check_float_round_trip(static_cast<double>(${val}), ${this.x.asF64(back)}, ${this.x.asF64(next)});`
          );
        } else {
          c.line(`yaffle::check_round_trip(${val}, ${this.x.to(back, t.valueType)});`);
        }
        return this.write(t.inner, raw, ctx);
      }
      case "layered":
        return this.emitLayers(
          t.layers,
          ctx,
          inner => this.write(t.inner, value, inner),
          ctx.slot,
          ctx.extent
        );
    }
  }

  /**
   * The length a count expression gives, for checking the written value. When it depends on sizes
   * or positions, the check runs after layout instead and this returns undefined.
   */
  lengthCheck(e: IrExpr, ctx: WCtx, value: string, actual?: string): string | undefined {
    if (this.deriveClass(ctx.s, e, [], ctx.scope) === "value") return this.len(e, ctx);
    const sz = this.code.fresh("sz");
    this.code.line(`const std::int64_t ${sz} = ${actual ?? `yaffle::size_of(${value})`};`);
    const n = this.int(e, this.deferredCtx(ctx));
    // inside a codec region, the check may read sizes of the layers around it: run it last
    const defer = ctx.inCodec ? "w.defer_check_late" : "w.defer_check";
    this.code.line(`${defer}([=, &w]() { yaffle::check_length(${sz}, ${n}); });`);
    return undefined;
  }

  /**
   * A context for expressions evaluated after layout (in a fixup or deferred check) that read
   * `$offset` and `$end` as they are here: the current position and the end of the enclosing
   * `@size` window or region.
   */
  private deferredCtx(ctx: WCtx): WCtx {
    const m = this.code.fresh("m");
    this.code.line(`[[maybe_unused]] const yaffle::Mark ${m} = w.mark();`);
    const end = this.code.fresh("end");
    this.code.line(`[[maybe_unused]] const auto ${end} = w.end_at();`);
    return { ...ctx, deferred: true, offsetCode: `${m}.abs()`, endCode: `${end}()` };
  }

  /**
   * Whether the input takes the then-branch of a conditional block, from the fields it gives
   * (for conditions only known after writing): any input field of the then-branch, else none of
   * the else-branch's.
   */
  private branchPresence(s: IrStruct, m: Extract<IrMember, { kind: "block" }>): string {
    const present = (ms: readonly IrMember[]): string[] => {
      const out: string[] = [];
      const add = (f: IrField | IrBitField): void => {
        const slot = this.model.slotOfDecl(s, f);
        if (this.model.isOptionalMember(s, slot))
          out.push(`self->${this.model.member(slot)}.has_value()`);
      };
      forEachMember(ms, x => {
        if (x.kind === "field" && x.input !== "absent" && !x.hidden) add(x);
        else if (x.kind === "bits")
          for (const b of x.fields) if (b.name !== null && b.input !== "absent") add(b);
      });
      return out;
    };
    const then = present(m.members);
    if (then.length) return `(${then.join(" || ")})`;
    const els = present(m.else ?? []);
    return els.length ? `!(${els.join(" || ")})` : "true";
  }

  /**
   * A block whose condition reads `$end` (only known once the region is written): the input's
   * fields choose the branch, and the condition must agree once it is known (DERIVE otherwise).
   */
  private emitEndBlock(
    m: Extract<IrMember, { kind: "block" }>,
    ctx: WCtx,
    L: string | undefined
  ): void {
    const c = this.code;
    const taken = c.fresh("taken");
    c.line(`const bool ${taken} = ${this.branchPresence(ctx.s, m)};`);
    const cond = this.expr(m.condition!, this.deferredCtx(ctx)).code;
    c.line(
      `w.defer_check([=, &w]() { if (static_cast<bool>(${cond}) != ${taken}) yaffle::fail(yaffle::ErrorCode::Derive, ${str("a condition on $end disagrees with the fields given")}); });`
    );
    const parts: [string, () => void][] = [
      [
        `if (${taken})`,
        () => {
          const bctx = inBranch(ctx, m, 0);
          this.enterBranch(m.members, bctx);
          this.emitLayers(
            m.layers,
            bctx,
            inner => {
              this.emitMembers(m.members, inner, L);
              return null;
            },
            `${ctx.slot}.block`,
            undefined
          );
        }
      ]
    ];
    const els = m.else;
    if (els)
      parts.push([
        "else",
        () => {
          const bctx = inBranch(ctx, m, 1);
          this.enterBranch(els, bctx);
          this.emitMembers(els, bctx, L);
        }
      ]);
    c.chain(parts);
  }

  primWrite(p: string, value: string, le: string): string {
    switch (p) {
      case "u8":
        return `w.u8(${value});`;
      case "u16":
      case "u32":
      case "u64":
        return `w.uint(${primSize(p)}, ${value}, ${le});`;
      case "i8":
      case "i16":
      case "i32":
      case "i64":
        return `w.uint(${primSize(p)}, static_cast<std::uint64_t>(${value}), ${le});`;
      case "f16":
        return `w.f16(${value}, ${le});`;
      case "f32":
        return `w.f32(${value}, ${le});`;
      case "f64":
        return `w.f64(${value}, ${le});`;
      default:
        return `w.prim(yaffle::Prim::${p}, static_cast<yaffle::i128>(${value}), ${le});`;
    }
  }

  struct(
    t: Extract<IrType, { kind: "struct" }>,
    value: string,
    ctx: WCtx,
    layersOverride?: readonly IrLayer[]
  ): string | null {
    const s = this.model.struct(t.struct);
    // struct layers apply here, reading this use site's arguments
    const layers = boundStructLayers(
      s,
      t.args,
      layersOverride ?? (s.base ? s.layers.filter(l => l.kind !== "alignEnd") : s.layers)
    );
    const obj = this.model.isShared(t.struct) ? `yaffle::obj(${value})` : value;
    const call = (inner: WCtx): string | null => {
      const c = this.code;
      const args = this.structArgs(t.struct, t.args, inner);
      const callExpr = `write_${this.model.structName(t.struct)}(${["w", obj, ...args].join(", ")})`;
      // a value pointers or `at` fields may refer to: they point here instead of writing a copy
      if (this.model.isShared(t.struct) && !s.base)
        c.line(
          `w.anchor((${value}).get(), ${str(this.model.typeKey({ kind: "struct", struct: t.struct, args: [] }))}, ${str(inner.fieldName)});`
        );
      if (this.returnsL(s)) {
        const l = c.fresh("l");
        c.line(`auto ${l} = ${callExpr};`);
        return l;
      }
      c.line(`${callExpr};`);
      return null;
    };
    if (!layers.length) return call(ctx);
    // Codec origins of struct-level layers are kept on the struct value itself.
    const lctx: WCtx = { ...ctx, meta: this.model.usesMeta(s) ? `${obj}.yaffle_meta_` : undefined };
    return this.emitLayers(
      layers,
      lctx,
      inner => call({ ...inner, meta: ctx.meta }),
      `${ctx.slot}#${s.name}`,
      undefined
    );
  }

  private array(t: Extract<IrType, { kind: "array" }>, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const depth = ctx.depth;
    const a = c.fresh("a");
    const i = c.fresh("i");
    const hasL = this.model.hasPlaceables(t);
    c.line(`const auto& ${a} = ${value};`);
    let countExpr = `static_cast<std::int64_t>(yaffle::size_of(${a}))`;
    const setCount = elementUsesCount(this.model, t.element);
    if (setCount) c.line(`yaffle::Restore<std::int64_t> ${c.fresh("rct")}(w.count);`);
    if (t.length.kind === "count") {
      const n = this.lengthCheck(t.length.expr, ctx, a);
      if (n !== undefined) {
        const cnt = c.fresh("cnt");
        c.line(`const std::int64_t ${cnt} = ${n};`);
        c.line(`yaffle::check_length(yaffle::size_of(${a}), ${cnt});`);
        countExpr = cnt;
      }
    }
    if (setCount) c.line(`w.count = ${countExpr};`);
    const la = hasL ? c.fresh("la") : undefined;
    if (la) c.line(`auto ${la} = std::make_shared<yaffle::LArray>();`);
    const setIndex = elementUsesIndex(this.model, t.element);
    if (setIndex) c.line(`yaffle::Restore<std::int64_t> ${c.fresh("rix")}(w.index);`);
    // `elementSizes(arr)` in the elements: the bytes of each element written so far
    const sizes = ctx.fieldName && usesElementSizes(t, ctx.fieldName) ? c.fresh("z") : undefined;
    if (sizes && t.elementPlacement) throw new Error("elementSizes() needs inline elements");
    if (sizes) c.line(`std::vector<std::int64_t> ${sizes};`);
    const ectx: WCtx = {
      ...ctx,
      raw: false,
      index: `static_cast<std::int64_t>(${i})`,
      count: countExpr,
      depth: depth + 1,
      extent: undefined,
      selfArray: ctx.fieldName ? { name: ctx.fieldName, local: a, sizes } : ctx.selfArray
    };
    const vt = valueTypeOf(this.model, t.element);
    let term: CExpr | undefined;
    if (t.length.kind === "until") term = this.expr(t.length.terminator, ctx);
    const pred = t.length.kind === "untilPredicate" ? t.length.predicate : undefined;
    // each element must satisfy a `while` condition (one that doesn't look ahead or at `$end`)
    const whileCond =
      t.length.kind === "while" &&
      !someExpr(
        t.length.condition,
        x => x.kind === "peek" || (x.kind === "builtinValue" && x.name === "end")
      )
        ? t.length.condition
        : undefined;
    const ep = t.elementPlacement;
    const hasPtr = ctx.fieldName ? this.model.hasPtrSlot(ctx.s, ctx.fieldName, ctx.scope) : false;
    c.block(`for (std::size_t ${i} = 0; ${i} < ${a}.size(); ${i}++)`, () => {
      c.line(`fr.idx[${depth}] = static_cast<std::int64_t>(${i});`);
      if (setIndex) c.line(`w.index = static_cast<std::int64_t>(${i});`);
      const el = c.fresh("el");
      c.line(`const auto& ${el} = ${a}[${i}];`);
      if (whileCond) {
        const cond = this.expr(whileCond, ectx).code;
        c.line(
          `if (!static_cast<bool>(${cond})) yaffle::fail(yaffle::ErrorCode::Check, "while condition failed before end of array");`
        );
      }
      if (term) {
        const eq = this.x.equality("==", this.x.typed(el, vt), term);
        c.line(
          `if (${eq}) yaffle::fail(yaffle::ErrorCode::Input, "an element equals the terminator");`
        );
      }
      if (ep) this.placeElement(t, el, i, ctx, ectx, la, hasPtr);
      else {
        const p = sizes ? c.fresh("p") : "";
        if (sizes) c.line(`const std::int64_t ${p} = w.offset();`);
        const e = this.write(t.element, el, ectx);
        if (la) c.line(`${la}->push(${e ? `yaffle::lentry(${e})` : "yaffle::LEntry()"});`);
        if (sizes) c.line(`${sizes}.push_back(w.offset() - ${p});`);
      }
      if (pred) {
        // `until <predicate>`: only the last element may satisfy it (and it must). Checked after
        // the element, which the predicate sees with `$offset` after it, as on read.
        const cond = this.expr(pred, { ...ctx, it: { code: el, type: vt } }).code;
        c.line(
          `if (static_cast<bool>(${cond}) != (${i} + 1 == ${a}.size())) yaffle::fail(yaffle::ErrorCode::Check, "until: only the last element may (and must) end the array");`
        );
      }
    });
    if (pred)
      c.line(
        `if (${a}.empty()) yaffle::fail(yaffle::ErrorCode::Check, "until: the array needs an element that ends it");`
      );
    if (term && t.length.kind === "until") {
      c.line(`fr.idx[${depth}] = static_cast<std::int64_t>(${a}.size());`);
      if (setIndex) c.line(`w.index = static_cast<std::int64_t>(${a}.size());`);
      const tv = c.fresh("term");
      c.line(`const ${this.types.type(t.element)} ${tv} = ${this.x.to(term, vt)};`);
      const e = this.write(t.element, tv, {
        ...ectx,
        index: `static_cast<std::int64_t>(${a}.size())`
      });
      if (la && e) c.line(`${la}->push(yaffle::lentry(${e}));`);
    }
    c.line(`fr.idx[${depth}] = -1;`);
    return la ?? null;
  }

  /**
   * Element `el` (index `i`) of an array placed element-wise: a placeable (exactly at its offset
   * when that is a plain value or given), a `@ref` reference, or nothing for a null element.
   */
  private placeElement(
    t: Extract<IrType, { kind: "array" }>,
    el: string,
    i: string,
    ctx: WCtx,
    ectx: WCtx,
    la: string | undefined,
    hasPtr: boolean
  ): void {
    const c = this.code;
    const ep = t.elementPlacement!;
    const x = stripLayers(t.element);
    const shared = x.kind !== "struct" && hasPtr && this.types.sharedTarget(t.element);
    const elemT = this.types.placedType(t.element, hasPtr, ep);
    const optional = elemT.startsWith("std::optional<");
    const target = shared || optional ? `(*${el})` : el;
    const identity = shared || x.kind === "struct" ? `${el}.get()` : "nullptr";
    const key = str(this.model.typeKey(t.element));
    const name = str(`${ctx.fieldName}[]`);
    const ref = ep.ownership === "ref";
    const offCls = ref ? "ref" : this.deriveClass(ctx.s, ep.offset, [], ctx.scope);
    const needList = Boolean(ctx.fieldName && this.st.offsetLists.has(ctx.fieldName));
    const given = ep.givenBy?.length ? this.givenOffset(ep.givenBy, ep.offset, ectx) : undefined;
    const P = c.fresh("P");
    c.line(`[[maybe_unused]] yaffle::Placeable* ${P} = nullptr;`);
    const place = (): void => {
      const body = this.lambdaBody(() => this.write(t.element, target, ectx));
      if (ref) {
        const enc = `[=, &w]() mutable { yaffle::Frame fr; return w.encode_alone([&]() -> yaffle::LEntry ${body}); }`;
        c.line(`${P} = w.ref_target(${key}, ${identity}, ${name}, ${enc});`);
      } else {
        const po = c.fresh("po");
        c.line(`yaffle::PlaceOptions ${po};`);
        // exactly at the offset: given, or a plain value; else laid out (and shared by identity)
        if (given) c.line(`if (${given.given}) ${po}.fixed = ${given.off};`);
        else if (!ep.laidOut)
          c.line(`${po}.fixed = ${this.x.asOffset(this.expr(ep.offset, ectx))};`);
        const share = ep.laidOut ? `, ${identity}, ${key}` : "";
        c.line(`${P} = w.place(${name}, [&]() -> yaffle::LEntry ${body}, ${po}, self${share});`);
      }
    };
    if (ep.nullWhen) {
      const n = c.fresh("isnull");
      const isNull = ep.emptyIsNull
        ? `(yaffle::size_of(${el}) == 0)`
        : shared || optional || x.kind === "struct"
          ? `!${el}`
          : "false";
      c.line(`const bool ${n} = ${isNull};`);
      c.chain([[`if (!${n})`, place]]);
      // the stored offset must say null exactly where the element is
      const k = c.fresh("k");
      const nullCond = this.expr(ep.nullWhen, { ...this.deferredCtx(ectx), index: k }).code;
      c.line(
        `w.defer_check([=, &w, ${k} = static_cast<std::int64_t>(${i})]() { if (static_cast<bool>(${nullCond}) != ${n}) yaffle::fail(yaffle::ErrorCode::Derive, "nullable element offset disagrees with value"); }, ${ref ? 1 : 0});`
      );
    } else place();
    if (!ref && (ep.laidOut || given)) {
      const off = this.expr(ep.offset, this.deferredCtx(ectx));
      const guard = given ? `if (!(${given.given}) && ${P})` : `if (${P})`;
      c.line(
        `w.defer_check([=, &w]() { ${guard} yaffle::check_placement(${this.x.asOffset(off)}, ${P}, ${str(ctx.fieldName ?? "")}); }, ${classPhase(offCls)});`
      );
    }
    if (la && !ref) c.line(`${la}->push(yaffle::lentry(${P}));`);
    if (needList) c.line(`${offsetsVar(ctx.fieldName!)}->push_back(${P});`);
  }

  // ── bits ──────────────────────────────────────────────────────────────────

  emitBits(b: IrBits, ctx: WCtx): void {
    // A bit field derived from a size, position or content (`u8 n:4` with `B body @size(n)`):
    // the whole unit is computed after layout.
    let cls: DeriveClass = "value";
    for (const f of b.fields) {
      if (f.name === null || !f.derive || (f.input === "required" && !usesIt(f.derive))) continue;
      const fc = this.fieldClass(ctx.s, this.model.refOf(ctx.s, f));
      if (CLASS_RANK[fc] > CLASS_RANK[cls]) cls = fc;
    }
    const unit = (u: string, uctx: WCtx): void => {
      const c = this.code;
      c.line(`std::uint64_t ${u} = 0;`);
      for (const f of b.fields) {
        if (f.name === null) continue;
        if (!uctx.deferred) c.line(`fr.field = ${str(f.name)};`);
        const value = this.bitFieldValue(f, uctx);
        const bits = this.bitsOf(f, value, uctx);
        c.line(f.shift ? `${u} |= ${bits} << ${f.shift};` : `${u} |= ${bits};`);
      }
    };
    const le = this.leOf(b.endian, ctx);
    if (cls === "value") {
      const u = this.code.fresh("u");
      unit(u, ctx);
      this.code.line(`w.uint(${primSize(b.storage)}, ${u}, ${le});`);
      return;
    }
    const saved = this.code;
    const body = saved.child();
    this.code = body;
    try {
      body.block("[=, &w]() -> yaffle::i128", () => {
        const u = body.fresh("u");
        unit(u, { ...ctx, deferred: true });
        body.line(`return static_cast<yaffle::i128>(${u});`);
      });
    } finally {
      this.code = saved;
    }
    saved.line(
      `w.defer_prim(yaffle::Prim::${b.storage}, ${le}, ${body.toString().trim()}, ${classPhase(cls)});`
    );
  }

  private bitFieldValue(f: IrBitField, ctx: WCtx): string {
    const vt = valueTypeOf(this.model, f.type);
    let v: string;
    const override = this.st.overrides.get(f.name!);
    if (override) v = override;
    // a normalizing formula (`= k == 1 ? d.length : it`) applies to the input
    else if (f.input === "required" && !(f.derive && usesIt(f.derive)))
      v = this.inputMember(ctx.s, this.model.slotOfDecl(ctx.s, f));
    else if (f.derive) v = this.x.to(this.fieldRef(f.name!, vt, ctx), vt);
    else v = this.inputMember(ctx.s, this.model.slotOfDecl(ctx.s, f));
    const checks = f.checks.filter(ch => !ch.strictOnly);
    if (checks.length) {
      const tmp = this.code.fresh("val");
      this.code.line(`const auto ${tmp} = ${v};`);
      this.emitWriteChecks(checks, tmp, vt, ctx, f.input === "absent" ? "Derive" : "Check");
      return tmp;
    }
    return v;
  }

  private bitsOf(f: IrBitField, value: string, ctx: WCtx): string {
    let t = f.type;
    if (t.kind === "layered") t = t.inner;
    if (t.kind === "transform" && t.write) {
      const innerVt = valueTypeOf(this.model, t.inner);
      const w = this.expr(t.write, { ...ctx, it: { code: value, type: t.valueType } });
      const raw = this.code.fresh("raw");
      this.code.line(`const ${this.types.type(t.inner)} ${raw} = ${this.x.to(w, innerVt)};`);
      // read(write(v)) must give v back
      if (t.valueType.kind !== "float") {
        const back = this.expr(t.read, { ...ctx, it: { code: raw, type: innerVt } });
        this.code.line(`yaffle::check_round_trip(${value}, ${this.x.to(back, t.valueType)});`);
      }
      return this.bitsOfType(t.inner, raw, f.width);
    }
    if (t.kind === "transform") t = t.inner;
    return this.bitsOfType(t, value, f.width);
  }

  private bitsOfType(t: IrType, value: string, width: number): string {
    if (t.kind === "bool") return `static_cast<std::uint64_t>(${value} ? 1 : 0)`;
    if (t.kind === "enum")
      return `yaffle::bits_of(static_cast<yaffle::i128>(${value}), ${width}, false)`;
    if (t.kind === "prim")
      return `yaffle::bits_of(static_cast<yaffle::i128>(${value}), ${width}, ${t.prim[0] === "i"})`;
    return `yaffle::bits_of(static_cast<yaffle::i128>(${value}), ${width}, false)`;
  }

  // ── layers ────────────────────────────────────────────────────────────────

  /** An alignment call: `w.align(to, fill)`, or with a file origin `w.align_at(…)`. */
  alignCall(l: Extract<IrLayer, { kind: "align" | "alignEnd" }>, ctx: WCtx): string {
    if (l.from !== "file") return `w.align(${this.int(l.to, ctx)}, ${this.fill(l.fill, ctx)})`;
    return `w.align_at(${this.int(l.to, ctx)}, ${this.fill(l.fill, ctx)}, true)`;
  }

  /** A base's or the root's `@alignEnd`: pads the whole region. */
  regionAlignEnd(l: Extract<IrLayer, { kind: "alignEnd" }>, ctx: WCtx): string {
    if (l.fill.kind !== "byte" || l.fill.value !== 0)
      return `w.region_align_end(${this.int(l.to, ctx)}, ${l.from === "file"}, ${this.fill(l.fill, ctx)});`;
    if (l.from !== "file")
      return `w.region->align_end = yaffle::lcm(w.region->align_end, ${this.x.asI64(this.expr(l.to, ctx))});`;
    return `w.region_align_end(${this.int(l.to, ctx)}, true);`;
  }

  /** Emits `layers` (the last is outermost) around `inner`; returns its layout entry. */
  emitLayers(
    layers: readonly IrLayer[],
    ctx: WCtx,
    inner: (ctx: WCtx) => string | null,
    slot: string,
    extent: string | undefined,
    idx = layers.length - 1
  ): string | null {
    if (idx < 0) return inner(ctx);
    const l = layers[idx]!;
    const c = this.code;
    const next = (x: WCtx): string | null => {
      const s = extent ? c.fresh("so") : undefined;
      if (s) c.line(`const std::int64_t ${s} = w.offset();`);
      const e = this.emitLayers(layers, x, inner, slot, extent, idx - 1);
      if (s) c.line(`${extent}->set_stage(${idx}, w.offset() - ${s});`);
      return e;
    };
    switch (l.kind) {
      case "align":
        c.line(`${this.alignCall(l, ctx)};`);
        return next(ctx);
      case "padBefore":
        c.line(`w.pad(${this.int(l.count, ctx)}, ${this.fill(l.fill, ctx)});`);
        return next(ctx);
      case "padAfter": {
        const e = next(ctx);
        c.line(`w.pad(${this.int(l.count, ctx)}, ${this.fill(l.fill, ctx)});`);
        return e;
      }
      case "alignEnd": {
        const e = next(ctx);
        c.line(`${this.alignCall(l, ctx)};`);
        return e;
      }
      case "size": {
        const s = c.fresh("s");
        c.line(`const std::int64_t ${s} = w.offset();`);
        // `$end` inside is the window's end
        const win = c.fresh("win");
        c.line(`const yaffle::WindowPtr ${win} = w.open_window();`);
        const e = next(ctx);
        // content that reads to the window's end can't be padded (it would read back longer)
        const fillArg = l.fill
          ? `, ${Boolean(l.fills)}, ${this.fill(l.fill, ctx)}`
          : l.fills
            ? ", true"
            : "";
        c.line(`w.size_window(${s}, ${this.int(l.size, ctx)}, ${win}${fillArg});`);
        return e;
      }
      case "via": {
        const codec = this.model.codec(l.codec);
        const args = this.args(codec.params, l.args, ctx);
        const plain = c.fresh("plain");
        const body = this.lambdaBody(() =>
          this.emitLayers(layers, { ...ctx, inCodec: true }, inner, slot, extent, idx - 1)
        );
        c.line(
          `const yaffle::Bytes ${plain} = w.sub_region(nullptr, [&]() -> yaffle::LEntry ${body});`
        );
        if (extent) {
          c.line(`${extent}->set_stage(${idx}, static_cast<std::int64_t>(${plain}.size()));`);
          c.line(`if (!${extent}->plain) ${extent}->plain = ${plain};`);
        }
        const cc = c.fresh("cc");
        this.codecCtx(cc, args, sizeInside(layers, idx) ? `${plain}.size()` : undefined);
        const reuse = c.fresh("reuse");
        c.line(
          `const yaffle::Bytes* ${reuse} = ${ctx.meta ? `${ctx.meta}.reuse(${codecKey(`yaffle::slot_key(${str(`${slot}#${idx}`)}, fr)`, cc, args)}, ${plain})` : "nullptr"};`
        );
        c.line(`if (${reuse}) w.bytes(*${reuse});`);
        c.line(
          `else w.bytes(yaffle::codec_encode(${this.names.extern(l.codec)}, ${str(codec.name)}, ${plain}, ${cc}));`
        );
        return null;
      }
      case "endian": {
        const e = c.fresh("e");
        const le = c.fresh("le");
        c.line(`const yaffle::Endian ${e} = ${this.expr(l.value, ctx).code};`);
        c.line(`[[maybe_unused]] const bool ${le} = ${e} == yaffle::Endian::le;`);
        return next({ ...ctx, endian: e, le });
      }
      case "strict":
        return next(ctx);
    }
  }

  // ── streams ───────────────────────────────────────────────────────────────

  /** `from` fields: encode the value, then hand the bytes to the stream's source fields. */
  /** The context inside the `@endian` layers of `blocks` (outermost first). */
  private blockEndian(blocks: readonly Extract<IrMember, { kind: "block" }>[], ctx: WCtx): WCtx {
    let x = ctx;
    for (const b of blocks) {
      for (let i = b.layers.length - 1; i >= 0; i--) {
        const l = b.layers[i]!;
        if (l.kind !== "endian") continue;
        const e = this.code.fresh("e");
        const le = this.code.fresh("le");
        this.code.line(
          `[[maybe_unused]] const yaffle::Endian ${e} = ${this.expr(l.value, x).code};`
        );
        this.code.line(`[[maybe_unused]] const bool ${le} = ${e} == yaffle::Endian::le;`);
        x = { ...x, endian: e, le };
      }
    }
    return x;
  }

  private emitStreamPrepass(s: IrStruct, ctx: WCtx): void {
    const c = this.code;
    const refs = this.model.fields(s).filter(f => f.field?.from !== undefined);
    const froms = refs.map(f => f.field!);
    // A `from` field in a conditional branch is encoded only when its branch is taken.
    const taken = new Map<IrField, string | undefined>(
      refs.map(f => [f.field!, this.branchCondition(s, f.frames, ctx)])
    );
    // Later `from` fields first: a stream's source may itself be a `from` field whose value is
    // only known once its own readers are encoded.
    const done = new Set<string>();
    for (let k = froms.length - 1; k >= 0; k--) {
      const fld = froms[k]!;
      if (done.has(fld.name)) continue;
      done.add(fld.name);
      /** The encoding of `g`: a `yaffle::Bytes`, or a `std::optional` of one in a branch. */
      const encode = (g: IrField): string => {
        const enc = c.fresh("stream");
        const value =
          this.st.overrides.get(g.name) ?? this.inputMember(s, this.model.slotOfDecl(s, g));
        c.line(`fr.field = ${str(g.name)};`);
        // the `@endian` of the blocks the field sits in
        const gctx = this.blockEndian(blocksAround(s.members, g) ?? [], ctx);
        const body = this.lambdaBody(() =>
          this.write(g.type, value, { ...gctx, fieldName: g.name, slot: `${s.id}.${g.name}` })
        );
        const sub = `w.sub_region(nullptr, [&]() -> yaffle::LEntry ${body})`;
        const cond = taken.get(g);
        if (cond === undefined) c.line(`const yaffle::Bytes ${enc} = ${sub};`);
        else {
          c.line(`std::optional<yaffle::Bytes> ${enc};`);
          c.line(`if (${cond}) ${enc} = ${sub};`);
        }
        return enc;
      };
      // where no consumer is taken, the stream's source is the input's value
      const conditional = taken.get(fld) !== undefined;
      const sourceInput = (st: IrStreamExpr): string => {
        if (st.kind !== "field") throw new Error("internal: a stream source that is not a field");
        const ov = this.st.overrides.get(st.field);
        if (ov) return ov;
        const slot = this.model.slotKey(s, st.field);
        return this.model.isOptionalMember(s, slot)
          ? `yaffle::val(self->${this.model.member(slot)}, ${str(st.field)})`
          : `self->${this.model.member(slot)}`;
      };
      const policy = fld.from!.split;
      const src = fld.from!.stream;
      const bytes = encode(fld);
      if (src.kind === "field") {
        const v = conditional
          ? `(${bytes} ? *${bytes} : yaffle::Bytes(${sourceInput(src)}))`
          : bytes;
        this.streamTargets(src, v, s, ctx, policy, false);
      } else {
        this.streamTargets(src, bytes, s, ctx, policy, conditional);
      }
    }
  }

  /**
   * Code testing that the branches `frames` are taken, evaluated in the write context; undefined
   * when there are none.
   */
  private branchCondition(s: IrStruct, frames: readonly Frame[], ctx: WCtx): string | undefined {
    if (!frames.length) return undefined;
    return frames
      .map((fr, i) => {
        const fctx: WCtx = { ...ctx, scope: frames.slice(0, i) };
        const m = fr.member;
        if (m.kind === "block") {
          if (exprUses(m.condition!, e => e.kind === "builtinValue" && e.name === "end")) {
            const p = this.branchPresence(s, m);
            return fr.branch === 0 ? p : `!(${p})`;
          }
          const c = this.expr(m.condition!, fctx).code;
          return fr.branch === 0 ? `(${c})` : `!(${c})`;
        }
        if (m.kind !== "switch") throw new Error("internal: a frame that is not a branch");
        const d = this.expr(m.discriminant, fctx);
        const eq = (vals: (typeof m.cases)[number]["values"]): string =>
          vals.map(v => this.x.switchCaseCond(d, v, m.discriminant.type)).join(" || ");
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
    maybe = false
  ): void {
    const c = this.code;
    if (st.kind === "field") {
      const local = c.fresh("sf");
      c.line(`const auto ${local} = std::make_shared<const yaffle::Bytes>(${bytes});`);
      this.st.overrides.set(st.field, `(*${local})`);
      // formulas of other structs read it with `written(v.field)`
      c.line(`w.record(self, ${str(st.field)}, *${local});`);
      return;
    }
    // each: split into the elements' bytes fields, by the pieces' size fields from the input,
    // else by the @split policy (fit: the longest piece whose element fits before the next one).
    const arr = this.model.field(s, st.array)?.field;
    if (!arr) throw new Error(`unknown stream array ${st.array}`);
    const el = stripLayers(arr.type);
    if (el.kind !== "array") throw new Error(`${st.array} is not an array`);
    const et = strip(el.element);
    if (et.kind !== "struct") throw new Error(`${st.array} elements are not structs`);
    const es = this.model.struct(et.struct);
    const piece = this.model.field(es, st.field)?.field;
    const sizeField = piece ? innerSizeField(piece.type) : undefined;
    const E = this.types.type(el.element);
    const ename = this.model.structName(et.struct);
    const shared = this.model.isShared(et.struct);
    const pieceSlot = this.model.slotKey(es, st.field);
    const sizeSlot = sizeField !== undefined ? this.model.slotKey(es, sizeField) : undefined;
    const pm = this.model.member(pieceSlot);
    const pieceOpt = this.model.isOptionalMember(es, pieceSlot);
    const sizeOpt = sizeSlot !== undefined && this.model.isOptionalMember(es, sizeSlot);
    const local = c.fresh("els");
    const fit = c.fresh("fit");
    c.line(`std::optional<yaffle::FitPolicy<${E}>> ${fit};`);
    if (policy?.policy === "every")
      c.line(`${fit} = yaffle::FitPolicy<${E}>{{}, {}, ${policy.every}};`);
    if (policy?.policy === "fit" && el.elementPlacement) {
      const off = this.x.asOffset(this.expr(el.elementPlacement.offset, { ...ctx, index: "k_" }));
      const body = this.lambdaBody(() =>
        this.write(el.element, "e_", { ...ctx, index: "-1", fieldName: st.array })
      );
      const sizeFn = new Code();
      sizeFn.block(`[&](const ${E}& e_) -> std::int64_t`, () =>
        sizeFn.line(
          `return static_cast<std::int64_t>(w.encode_alone([&]() -> yaffle::LEntry ${body}).size());`
        )
      );
      c.line(
        `${fit} = yaffle::FitPolicy<${E}>{[&](std::int64_t k_) -> std::int64_t { return ${off}; }, ${sizeFn.toString()}};`
      );
    }
    const given = sizeField
      ? `[&](const ${E}& e_) -> std::optional<std::int64_t> { ${
          sizeOpt
            ? `const auto& s_ = yaffle::obj(e_).${this.model.member(sizeSlot!)}; if (!s_) return std::nullopt; return static_cast<std::int64_t>(*s_);`
            : `return static_cast<std::int64_t>(yaffle::obj(e_).${this.model.member(sizeSlot!)});`
        } }`
      : `[&](const ${E}&) -> std::optional<std::int64_t> { return std::nullopt; }`;
    const pieceOf = `[&](const ${E}& e_) -> const yaffle::Bytes& { return ${pieceOpt ? `yaffle::obj(yaffle::obj(e_).${pm})` : `yaffle::obj(e_).${pm}`}; }`;
    const mut = shared
      ? `auto c_ = e_ ? std::make_shared<${ename}>(*e_) : std::make_shared<${ename}>(); auto& o_ = *c_;`
      : `${E} c_ = e_; auto& o_ = c_;`;
    const clear = sizeOpt ? ` if (clear_) o_.${this.model.member(sizeSlot!)}.reset();` : "";
    const withPiece = `[&](const ${E}& e_, yaffle::Bytes p_, [[maybe_unused]] bool clear_) -> ${E} { ${mut} o_.${pm} = std::move(p_);${clear} return c_; }`;
    const elems =
      this.st.overrides.get(st.array) ?? this.inputMember(s, this.model.slotKey(s, st.array));
    const srcBytes = maybe ? `(*${bytes})` : bytes;
    const split = `yaffle::split_stream<${E}>(${elems}, ${srcBytes}, ${sizeField !== undefined}, ${given}, ${pieceOf}, ${withPiece}, ${fit})`;
    c.line(
      `const auto ${local} = std::make_shared<const std::vector<${E}>>(${maybe ? `(${bytes} ? ${split} : std::vector<${E}>(${elems}))` : split});`
    );
    this.st.overrides.set(st.array, `(*${local})`);
  }
}

function extentName(f: string): string {
  return f === "this" ? "x_this_" : `x_${f.replace(/[^A-Za-z0-9_]/g, "_")}_`;
}

/** Layout items as a C++ initializer: constant arguments, or compiled by `num` (instance layouts). */
function layoutLiteral(
  items: readonly IrLayoutItem[],
  num?: (e: IrExpr, what: LayoutArg) => string
): string {
  const parts = items.map(it => layoutItemLiteral(it, num));
  // Instance layouts are a statement in a writer: one line.
  return num ? `{${parts.join(", ")}}` : `{\n    ${parts.join(",\n    ")}\n}`;
}

function layoutItemLiteral(it: IrLayoutItem, num?: (e: IrExpr, what: LayoutArg) => string): string {
  const n = (e: IrExpr, what: LayoutArg): string => {
    const v = constLayoutArg(e, what);
    if (v !== undefined) return String(v);
    if (!num) throw new Error("not implemented: layout item layers with non-constant arguments");
    return num(e, what);
  };
  const layers = it.layers
    .map(l => {
      switch (l.kind) {
        case "align":
          if (l.from === "file") return `yaffle::layout_align_at(${n(l.to, "align")}, true)`;
          return `yaffle::layout_align(${n(l.to, "align")})`;
        case "alignEnd":
          return `yaffle::layout_align_end(${n(l.to, "align")})`;
        case "padBefore":
          return `yaffle::layout_pad_before(${n(l.count, "pad")})`;
        case "padAfter":
          return `yaffle::layout_pad_after(${n(l.count, "pad")})`;
        default:
          return undefined;
      }
    })
    .filter(Boolean);
  const ls = `{${layers.join(", ")}}`;
  if (it.path === "this") return `yaffle::layout_this(${ls})`;
  const path = it.path.map(seg => (seg.kind === "each" ? `"*"` : str(seg.name))).join(", ");
  return `yaffle::layout_item({${path}}, ${ls})`;
}

/** The array field of a derive `offsets(items, …)`, if it is one. */
function offsetsArg(derive: IrExpr | undefined): string | undefined {
  if (derive?.kind !== "call" || derive.callee.kind !== "builtin") return undefined;
  if (derive.callee.name !== "offsets") return undefined;
  const a = derive.args[0];
  return a?.kind === "field" ? a.name : undefined;
}

/** `offsets(items)`: the (shared) list of `items`' element placeables. */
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
