/**
 * Writer emitter: one `_write_X` function per struct (`_write_async_X` for async structs),
 * relocation-style code over `_rt.Writer` following docs/IR.md §3 and §4.
 *
 * Derived values are evaluated where they are written when they depend only on values; values
 * that depend on sizes, positions or encodings are written as placeholders and computed by
 * fixups after layout. References to a derived field inline its `derive` expression.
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
  IrStruct,
  IrType,
  IrValueType
} from "../../ir/index.ts";
import {
  blocksAround,
  boundStructLayers,
  flatFields,
  usesElementSizes,
  visitStruct
} from "../../ir/walk.ts";
import {
  alignEnds,
  decodedSize,
  elementUsesCount,
  elementUsesIndex,
  fieldValueTypeOf,
  findBits,
  inlineLayers,
  innerSizeField,
  patchableType,
  usesCount,
  usesIndex,
  usesIt,
  valueTypeOf,
  writeSideExtents
} from "./analysis.ts";
import { pyBool, pyStr, pyTuple, paren, stripParens, type Code } from "./code.ts";
import { Emitter, type EmitCtx, type EmitState, type SideCtx } from "./emitter.ts";
import type { CExpr, ExprCtx } from "./expr.ts";
import {
  allMembers,
  inBranch,
  literalInt,
  someExpr,
  stripType,
  unlayer,
  walkExpr,
  type FieldRef,
  type Frame
} from "./model.ts";
import { pathSlots, slotKey } from "./read.ts";
import { encoderScope, type EncoderScope } from "../backend.ts";

export interface WCtx extends EmitCtx {
  /** Extent variable of the field being written (stage sizes are recorded into it). */
  extent?: string | undefined;
  /** Inside a codec's decoded region (finished before the layers around the codec). */
  inCodec?: boolean | undefined;
  /** Field name being written (placeable names). */
  fieldName: string;
  /** The value inside the current layers (codec reuse key). */
  reuse?: string | undefined;
  /** Code of `$offset` (deferred checks capture the position where the field started). */
  offsetCode?: string | undefined;
  /** Code of `$end` (deferred checks: the end of the finished region). */
  endCode?: string | undefined;
  /** The struct value being written ("None" at the root). */
  owner?: string | undefined;
  /** Code of `$count` (the length of the innermost array being written). */
  count?: string | undefined;
  /** The array being written (its own elements read it: `arr[0..$index]`). */
  selfArray?: { name: string; local: string; sizes?: string | undefined } | undefined;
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

interface WriteState extends EmitState {
  /** Fields whose extents are recorded, and those whose stage sizes are recorded too. */
  extents: Set<string>;
  stages: Set<string>;
  maxDepth: number;
  /** Derived fields whose derive is being inlined (cycle detection). */
  inlining: string[];
  /** Fields whose values come from a local instead of the input (stream sources). */
  overrides: Map<string, string>;
  /** Virtual field → the local holding its validated input. */
  virtuals: Map<string, string>;
  /** Arrays placed element-wise whose element placeables `offsets()` reads. */
  offsetLists: Set<string>;
  /** Fields and blocks encoded ahead of the members measuring them. */
  preEncoded: Map<IrMember, PreEncodedInfo>;
}

function freshState(): WriteState {
  return {
    extents: new Set(),
    stages: new Set(),
    maxDepth: 0,
    inlining: [],
    overrides: new Map(),
    nonlocals: [],
    virtuals: new Map(),
    offsetLists: new Set(),
    preEncoded: new Map()
  };
}

export class WriteEmitter extends Emitter<WCtx, WriteState> {
  private readonly classMemo = new Map<FieldRef, DeriveClass>();

  private rootCtx(s: IrStruct, async: boolean, slot: string, fieldName = ""): WCtx {
    return {
      s,
      endian: "endian",
      le: "_le",
      async,
      index: "-1",
      count: "-1",
      depth: 0,
      slot,
      fieldName
    };
  }

  /**
   * The struct's layout as a module constant; `None` if it has none or its layer arguments are
   * evaluated on write (then the writer sets `_L.layout`, and a root or base region takes its
   * layout from its root struct's `LStruct`).
   */
  layoutConst(s: IrStruct): string {
    if (!s.layout || !s.layout.length || layoutIsDynamic(s.layout)) return "None";
    return this.mod.hoist(layoutLiteral(s.layout), `layout_${this.names.structClass(s.id)}_`);
  }

  /**
   * Evaluates the layout's layer arguments in the struct's write context (inputs, inlined
   * derives, params, `$index`). Emitted after the members, so every local that a field reference
   * may use exists; layout runs after the whole region is written anyway.
   */
  private emitDynamicLayout(s: IrStruct, ctx: WCtx): void {
    if (!s.layout || !s.layout.length || !layoutIsDynamic(s.layout)) return;
    const lit = layoutLiteral(s.layout, (e, what) => {
      const code = this.num(e, ctx);
      return what === "align" ? `_rt.layout_align(${code})` : `_rt.layout_pad(${code})`;
    });
    this.code.line(`_p[0] = ""`);
    this.code.line(`_L.layout = ${lit}`);
  }

  private extentVar(f: string): string {
    this.st.extents.add(f);
    return `_x_${f.replace(/\W/g, "_")}`;
  }

  emitStruct(out: Code, s: IrStruct, async: boolean): void {
    const cls = this.names.structClass(s.id);
    this.st = { ...freshState(), ...writeSideExtents(s), offsetLists: offsetLists(s) };
    const hasL = this.model.membersHavePlaceables(s.members);
    const body = out.child();
    this.code = body;
    const ctx: WCtx = { ...this.rootCtx(s, async, cls), index: "_index", count: "_count" };
    this.emitVirtualInputs(s, ctx);
    this.emitStreamPrepass(s, ctx);
    this.emitMembers(s.members, ctx, hasL ? "_L" : undefined);
    if (hasL) this.emitDynamicLayout(s, ctx);

    const params = this.types.params(s);
    const fn = async ? `_write_async_${cls}` : `_write_${cls}`;
    const ret = !s.base && hasL ? "_rt.LStruct" : "None";
    out.block(
      `${async ? "async " : ""}def ${fn}(${["_w: _rt.Writer", "_v: _t.Any", ...params].join(", ")}) -> ${ret}`,
      () => {
        if (s.params.some(p => p.origin === "endian")) out.line(`_le = endian == "le"`);
        out.line(`_rt.need(_v, ${needList(this.requiredFields(s.members, s))})`);
        // members of other structs this one fills in (B4), before anything reads them
        for (const f of flatFields(s.members)) {
          if (!("memberFills" in f)) continue;
          for (const fill of f.memberFills ?? []) {
            const v = this.expr(fill.value, ctx).code;
            const fn = fill.each ? "fill_each" : "fill_member";
            out.line(
              `_v = _rt.${fn}(_v, ${pyStr(this.attr(s, f.name))}, ${pyStr(this.memberAttr(f.type, fill.member, fill.each === true))}, lambda: ${v})`
            );
          }
        }
        if (usesIndex(s, true)) out.line(`_index = _w.index`);
        if (usesCount(s)) out.line(`_count = _w.count`);
        const emitBody = (): void => {
          // A base's `@alignEnd` pads its whole region, after its targets.
          if (s.base) for (const l of alignEnds(s.layers)) out.line(this.regionEnd(l, ctx));
          if (hasL) out.line(`_L = _rt.LStruct(${this.layoutConst(s)})`);
          for (const f of this.st.extents) {
            if (f === "this")
              out.line(`_x_this = ${s.base ? "_w.region_extent()" : "_w.extent()"}`);
            else out.line(`${this.extentVar(f)}: _t.Any = None`);
          }
          for (const f of this.st.offsetLists) out.line(`${offsetsVar(f)}: list[_t.Any] = []`);
          out.line(`_p: list[_t.Any] = ${pathSlots(this.st.maxDepth)}`);
          // The frame lets fixups that run after layout report this struct's path.
          out.line(`_w.enter(_p)`);
          out.block("try", () => {
            out.append(body);
            if (this.st.extents.has("this") && !s.base) out.line(`_w.close(_x_this)`);
          });
          out.block("except _rt.YaffleError as _e", () => {
            out.line(`_e.prefix(*_p)`);
            out.line("raise");
          });
          out.block("finally", () => out.line(`_w.leave()`));
          if (hasL) out.line("return _L");
        };
        if (!s.base) {
          emitBody();
          return;
        }
        // A base is written into its own region.
        const name = out.fresh("cb");
        out.line(`${async ? "async " : ""}def ${name}() -> _t.Any:`);
        out.indent(emitBody);
        if (!hasL) out.indent(() => out.line("return None"));
        out.line(
          `${async ? "await _w.base_async" : "_w.base"}(${this.layoutConst(s)}, ${name}, _v)`
        );
      }
    );
  }

  /** Emits the write of a root struct (params are locals); returns the layout entry or null. */
  rootWrite(out: Code, s: IrStruct, value: string, async: boolean): string | null {
    this.st = freshState();
    this.code = out;
    const ctx: WCtx = { ...this.rootCtx(s, async, this.names.structClass(s.id)), owner: "None" };
    const args: IrExpr[] = s.params.map(p => ({ kind: "param", name: p.name, type: p.type }));
    // The root is its file's base: `@alignEnd` pads the whole region, after the targets.
    if (!s.base) for (const l of alignEnds(s.layers)) out.line(this.regionEnd(l, ctx));
    const layers = s.layers.filter(l => l.kind !== "alignEnd");
    return this.struct(s.id, args, value, ctx, layers);
  }

  /**
   * Emits into `body` what `write` emits with a fresh state, unless it fails or needs extents
   * (then the value's encoding depends on sizes or positions). Returns whether it succeeded.
   */
  private isolated(body: Code, write: () => boolean): boolean {
    const savedCode = this.code;
    const savedSt = this.st;
    this.st = freshState();
    this.code = body;
    try {
      return write() && this.st.extents.size === 0;
    } catch {
      return false;
    } finally {
      this.code = savedCode;
      this.st = savedSt;
    }
  }

  /**
   * A view patch encoder for a scalar field: emits a module-level function
   * `(_val, _v, *params) -> bytes` into `out` and returns its name, or undefined if the field's
   * encoding depends on sizes, positions or targets (then setting it is structural).
   */
  encoderFor(out: Code, s: IrStruct, name: string, decl?: FieldRef): string | undefined {
    const fr = decl ?? this.model.field(s, name);
    if (!fr) return undefined;
    const f = fr.field;
    if (f && (f.placement || f.from || !patchableType(f.type))) return undefined;
    const ctx: WCtx = {
      ...this.rootCtx(s, false, `${this.names.structClass(s.id)}.${name}`, name),
      scope: fr.frames
    };
    const body = out.child();
    const ok = this.isolated(body, () => {
      if (f) {
        const checks = f.deriveKind === "constant" ? [] : f.checks.filter(ch => !ch.strictOnly);
        this.emitWriteChecks(checks, "_val", valueTypeOf(this.model, f.type), ctx, "CHECK");
        return this.write(f.type, "_val", ctx) === null;
      }
      const bits = fr.bit && findBits(s.members, fr.bit);
      if (bits) this.emitBits(bits, ctx);
      return bits !== undefined;
    });
    if (!ok) return undefined;
    const fn = `_enc_${this.names.structClass(s.id)}_${this.attr(s, name)}`;
    const params = s.params.map(p => `${this.names.param(s, p.name)}: _t.Any`);
    out.block(`def ${fn}(${["_val: _t.Any", "_v: _t.Any", ...params].join(", ")}) -> bytes`, () => {
      if (s.params.some(p => p.origin === "endian")) out.line(`_le = endian == "le"`);
      out.line(`_p: list[_t.Any] = [${pyStr(name)}]`);
      out.block(`def _body(_w: _rt.Writer) -> None`, () => out.append(body));
      out.line(`return _rt.serialize_with(None, _body)`);
    });
    out.line("");
    return fn;
  }

  /**
   * Encoder of one element of a lazy scalar array: emits a nested function into `code` (the scan
   * function, whose `_le` it uses) and returns its name, or undefined.
   */
  elementEncoder(code: Code, s: IrStruct, t: IrType): string | undefined {
    if (!patchableType(t) || t.kind === "transform") return undefined;
    const body = code.child();
    const ok = this.isolated(
      body,
      () => this.write(t, "_val", this.rootCtx(s, false, "")) === null
    );
    if (!ok) return undefined;
    const fn = code.fresh("ee");
    code.block(`def ${fn}(_val: _t.Any) -> bytes`, () => {
      code.block(`def _body(_w: _rt.Writer) -> None`, () => code.append(body));
      code.line(`return _rt.serialize_with(None, _body)`);
    });
    return fn;
  }

  /**
   * Generalized `sizeof`/`bytesof`/`encode` of a value (not a field): emits into `code` a nested
   * function encoding a value of type `t` on its own (`plain`: without its layers) and returns
   * the code of its call on `valCode`.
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
    this.st = freshState();
    const body = code.child();
    this.code = body;
    const target = plain ? unlayer(t) : t;
    const sc: EncoderScope | undefined =
      scope && encoderScope(target, { ...scope, lambda: n => this.x.lambdaName(n, scope) });
    // lambda parameters are the encoder's own (its def sits outside the lambda)
    const extra = [...new Set(sc?.lambdas.values() ?? [])];
    let depth: number;
    try {
      this.write(target, "_val", {
        ...this.rootCtx(s, false, ""),
        endian,
        le,
        owner: "None",
        ...(sc ? { index: sc.index, count: sc.count, lambdas: sc.lambdas } : {})
      });
      depth = this.st.maxDepth;
    } finally {
      this.code = savedCode;
      this.st = savedSt;
    }
    const fn = code.fresh("ee");
    const params = ["_val", ...extra].map(p => `${p}: _t.Any`).join(", ");
    code.block(`def ${fn}(${params}) -> bytes`, () => {
      code.block(`def _body(_w: _rt.Writer) -> None`, () => {
        code.line(`_p: list[_t.Any] = ${pathSlots(depth)}`);
        code.append(body);
      });
      code.line(`return _rt.serialize_with(None, _body)`);
    });
    return `${fn}(${[stripParens(valCode), ...extra].join(", ")})`;
  }

  /** Required input fields of the unconditional part of a member list. */
  private requiredFields(ms: readonly IrMember[], s: IrStruct): { attr: string; name: string }[] {
    const out: { attr: string; name: string }[] = [];
    for (const m of ms) {
      if (m.kind === "field") {
        if (m.input === "required" && !m.hidden && !this.st.overrides.has(m.name))
          out.push({ attr: this.attr(s, m.name), name: m.name });
      } else if (m.kind === "bits") {
        for (const b of m.fields)
          if (b.name !== null && b.input === "required")
            out.push({ attr: this.attr(s, b.name), name: b.name });
      } else if (m.kind === "block" && !m.condition) out.push(...this.requiredFields(m.members, s));
    }
    return out;
  }

  /** Checks the required inputs of a conditional branch before it is written. */
  private needFields(ms: readonly IrMember[], s: IrStruct): void {
    const req = this.requiredFields(ms, s);
    if (!req.length) return;
    this.code.line(`_p[0] = ""`);
    this.code.line(`_rt.need(_v, ${needList(req)})`);
  }

  /**
   * A context for expressions evaluated after layout (in a fixup or deferred check) that read
   * `$offset` and `$end` as they are here: the current position and the end of the enclosing
   * `@size` window or region.
   */
  private deferredCtx(ctx: WCtx): WCtx {
    const m = this.code.fresh("m");
    this.code.line(`${m} = _w.mark()`);
    const end = this.code.fresh("end");
    this.code.line(`${end} = _w.end_at()`);
    return { ...ctx, offsetCode: `(${m}.block.pos + ${m}.at)`, endCode: `${end}()` };
  }

  /**
   * Whether the input takes the then-branch of a conditional block, from the fields it gives
   * (for conditions only known after writing): any input field of the then-branch, else none of
   * the else-branch's.
   */
  private branchPresence(m: Extract<IrMember, { kind: "block" }>, s: IrStruct): string {
    const inputs = (ms: readonly IrMember[]): string[] => {
      const out: string[] = [];
      for (const x of allMembers(ms)) {
        if (x.kind === "field" && x.input !== "absent" && !x.hidden) out.push(x.name);
        else if (x.kind === "bits")
          for (const b of x.fields) if (b.name !== null && b.input !== "absent") out.push(b.name);
      }
      return out;
    };
    const present = (names: string[]): string =>
      names.map(n => `getattr(_v, ${pyStr(this.attr(s, n))}, None) is not None`).join(" or ");
    const then = inputs(m.members);
    if (then.length) return `(${present(then)})`;
    const els = inputs(m.else ?? []);
    return els.length ? `not (${present(els)})` : "True";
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
        const arr = f.field && unlayer(f.field.type);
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
          const d = f.field?.derive ?? f.bit?.derive;
          const input = f.field?.input ?? f.bit?.input;
          if (d && input !== "required" && !seen.includes(x.name)) {
            bump(this.fieldClass(s, f, [...seen, x.name]));
          }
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

  protected sideCtx(ctx: WCtx): SideCtx {
    return {
      elementSizes: name => {
        if (ctx.selfArray?.name !== name || !ctx.selfArray.sizes)
          throw new Error(`elementSizes(${name}) outside its array`);
        return ctx.selfArray.sizes;
      },
      field: (name, type) => {
        if (ctx.selfArray?.name === name) return this.x.typed(ctx.selfArray.local, type);
        return this.fieldRef(name, type, ctx);
      },
      given: name => `(getattr(_v, ${pyStr(this.attr(ctx.s, name))}, None) is not None)`,
      builtin: name => {
        if (name === "offset") return ctx.offsetCode ?? "_w.position";
        if (name === "end")
          return ctx.endCode ?? '_rt.fail("DERIVE", "$end is not available on write")';
        if (name === "count") return ctx.count ?? "-1";
        return ctx.index;
      },
      encodeExpr: (valCode, t, plain, scope) =>
        this.exprEncoder(this.code, ctx.s, t, valCode, ctx.endian, ctx.le, plain, scope),
      sizeof: f => `${this.extentVar(f)}.size`,
      offsetof: f => `${this.extentVar(f)}.pos`,
      offsets: f => offsetsVar(f),
      encodedSize: (f, k) => `${this.extentVar(f)}.stage(${k})`,
      bytesof: f => `${this.extentVar(f)}.bytes()`,
      encode: f => `${this.extentVar(f)}.plain_bytes()`
    };
  }

  /** A field reference in the write context: the input value, or the inlined derive. */
  /**
   * The input of a declaration of a name declared in several branches with different types: the
   * value converted from JSON as this declaration (`_rt.decl_value`).
   */
  private declInput(s: IrStruct, f: IrField, attr: string): string {
    const di = this.model.declIndex(s, f);
    return di === undefined ? `_v.${attr}` : `_rt.decl_value(_v, ${pyStr(attr)}, ${di})`;
  }

  private fieldRef(name: string, type: IrValueType, ctx: WCtx): CExpr {
    const override = this.st.overrides.get(name);
    if (override) return this.x.typed(override, type);
    const f = this.model.field(ctx.s, name, ctx.scope ?? []);
    if (!f) throw new Error(`unknown field ${name} in ${ctx.s.name}`);
    const { input, derive } = f.field ?? f.bit!;
    const hidden = f.field?.hidden ?? false;
    const attr = this.attr(ctx.s, name);
    const inputExpr = hidden
      ? `_rt.field_value(_v, ${pyStr(attr)})`
      : input === "optional"
        ? `getattr(_v, ${pyStr(attr)}, None)`
        : f.field
          ? this.declInput(ctx.s, f.field, attr)
          : `_v.${attr}`;
    const inputCode = (): CExpr => this.x.typed(inputExpr, type);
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
        ? { code: `_rt.required(${inputExpr}, ${pyStr(name)})`, type }
        : undefined;
    const d = this.x.compile(derive, this.exprCtx({ ...ctx, it }));
    this.st.inlining.pop();
    if (input === "optional") {
      // Not a temporary's name (`_g_N`): it is bound inside the expression itself, so closures
      // must not bind it as a default argument.
      const g = `_g_${++this.code.counter.n}`;
      // a derived array (`offsets(items)` computes ints) as the field holds it
      const dc = type.kind === "bytes" && d.kind === "other" ? this.x.to(d, type) : d.code;
      return { ...d, code: `(${g} if (${g} := ${inputExpr}) is not None else ${dc})` };
    }
    return d;
  }

  /** The attribute of member `name` of the struct type `t` holds (`each`: of its elements). */
  private memberAttr(t: IrType, name: string, each: boolean): string {
    let x = stripType(t);
    if (each && x.kind === "array") x = stripType(x.element);
    if (x.kind !== "struct") throw new Error("member fills need a struct field");
    return this.attr(this.model.struct(x.struct), name);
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
          const elseBranch = (): void => {
            const els = m.else;
            if (!els) return;
            this.needFields(els, ctx.s);
            this.emitMembers(els, inBranch(ctx, m, 1), L);
          };
          const pe = this.st.preEncoded.get(m);
          if (pe) {
            // encoded ahead (`preEncode`): its bytes go here, inside its trailing `@size` layers
            const emitPre = (bctx: WCtx): void => {
              const raw = (): string | null => {
                const ps = c.fresh("ps");
                c.line(`${ps} = _w.offset`);
                c.line(`_w.raw(${pe.data})`);
                for (const ex of pe.innerExtents ?? []) {
                  c.line(
                    `if ${ex} is not None: _w.rebind_extent(${ex}, ${ps} + ${ex}.start, ${ps} + ${ex}.end)`
                  );
                }
                return null;
              };
              if (pe.outerSizes.length)
                this.emitLayers(pe.outerSizes, pe.outerSizes.length - 1, bctx, raw);
              else raw();
            };
            if (m.condition) {
              const parts: [string, () => void][] = [
                [`if ${pe.cond}`, () => emitPre(inBranch(ctx, m, 0))]
              ];
              if (m.else) parts.push(["else", elseBranch]);
              c.chain(parts);
            } else emitPre(ctx);
            break;
          }
          const body = (bctx: WCtx = ctx): void => {
            this.emitLayers(m.layers, m.layers.length - 1, bctx, inner => {
              this.emitMembers(m.members, inner, L);
              return null;
            });
          };
          if (!m.condition) {
            body();
            break;
          }
          const test = this.blockCondExpr(m, ctx);
          const parts: [string, () => void][] = [
            [
              `if ${test}`,
              () => {
                this.needFields(m.members, ctx.s);
                body(inBranch(ctx, m, 0));
              }
            ]
          ];
          if (m.else) parts.push(["else", elseBranch]);
          c.chain(parts);
          break;
        }
        case "switch": {
          const d = c.fresh("d");
          c.line(`${d} = ${stripParens(this.expr(m.discriminant, ctx).code)}`);
          const branch = (members: readonly IrMember[], i: number): void => {
            this.needFields(members, ctx.s);
            this.emitMembers(members, inBranch(ctx, m, i), L);
          };
          const parts = m.cases.map((cs, i): [string, () => void] => {
            const cond = this.x.caseCond(d, m.discriminant.type, cs.values, this.exprCtx(ctx));
            return [`${i ? "elif" : "if"} ${cond}`, () => branch(cs.members, i)];
          });
          const def = m.default;
          const last = def
            ? () => branch(def, m.cases.length)
            : () => c.line(`_rt.fail("CHECK", f"no case matches {${d}!r}")`);
          if (parts.length) c.chain([...parts, ["else", last]]);
          else last();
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
    if (!someExpr(m.condition!, e => e.kind === "builtinValue" && e.name === "end"))
      return stripParens(this.expr(m.condition!, ctx).code);
    const taken = c.fresh("taken");
    c.line(`${taken} = ${this.branchPresence(m, ctx.s)}`);
    const dctx = this.deferredCtx(ctx);
    const cond = this.expr(m.condition!, dctx).code;
    const msg = "a condition on $end disagrees with the fields given";
    this.deferCheck(() =>
      this.code.line(`if bool(${stripParens(cond)}) != ${taken}: _rt.fail("DERIVE", ${pyStr(msg)})`)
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
    const subRegion = (fn: string): string =>
      `${ctx.async ? "await _w.sub_region_async" : "_w.sub_region"}(None, ${fn})`;
    for (const m of ms) {
      if (m.kind === "field" && m.preEncode && !m.from && !m.virtual) {
        c.line(`_p[0] = ${pyStr(displayName(m.name))}`);
        const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${m.name}`, fieldName: m.name };
        const ext = this.st.extents.has(m.name) ? this.extentVar(m.name) : undefined;
        const vt = valueTypeOf(this.model, m.type);
        const attr = this.attr(ctx.s, m.name);
        let value: string;
        const override = this.st.overrides.get(m.name);
        if (override) value = override;
        else if (m.input === "required" && !m.hidden) {
          value =
            m.derive && usesIt(m.derive)
              ? this.x.to(this.fieldRef(m.name, vt, fctx), vt)
              : this.declInput(ctx.s, m, attr);
        } else if (m.derive) value = this.x.to(this.fieldRef(m.name, vt, fctx), vt);
        else value = m.hidden ? `_rt.field_value(_v, ${pyStr(attr)})` : `_v.${attr}`;
        const checks = m.deriveKind === "constant" ? [] : m.checks.filter(ch => !ch.strictOnly);
        if (checks.length || !/^[A-Za-z0-9_.]+$/.test(value)) {
          const tmp = c.fresh("val");
          c.line(`${tmp} = ${stripParens(value)}`);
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
        if (ext) this.assignState(ext, "_w.extent()");
        const v = value;
        const fn = this.closure(ctx.async, () =>
          this.write(innerType, v, { ...fctx, extent: ext })
        );
        const pre = c.fresh("pre");
        c.line(`${pre} = ${subRegion(fn)}`);
        if (ext) c.line(`_w.set_pre_encoded(${ext}, ${pre})`);
        this.st.preEncoded.set(m, { data: pre, outerSizes });
      } else if (m.kind === "block" && m.preEncode) {
        const { innerLayers, outerSizes } = splitTrailingSizes(m.layers);
        const pre = c.fresh("pre");
        const bctx = m.condition ? inBranch(ctx, m, 0) : ctx;
        const innerExtents = new Set<string>();
        for (const sub of allMembers(m.members)) {
          if (sub.kind === "field" && this.st.extents.has(sub.name))
            innerExtents.add(this.extentVar(sub.name));
        }
        const encode = (): void => {
          const fn = this.closure(ctx.async, () => {
            this.emitLayers(innerLayers, innerLayers.length - 1, bctx, inner => {
              this.emitMembers(m.members, inner, L);
              return null;
            });
            return null;
          });
          c.line(`${pre} = ${subRegion(fn)}`);
        };
        let cond: string | undefined;
        if (m.condition) {
          cond = c.fresh("cv");
          c.line(`${cond} = ${this.blockCondExpr(m, ctx)}`);
          c.line(`${pre}: _t.Any = None`);
          c.block(`if ${cond}`, () => {
            this.needFields(m.members, ctx.s);
            encode();
          });
        } else encode();
        this.st.preEncoded.set(m, { data: pre, outerSizes, cond, innerExtents: [...innerExtents] });
      }
    }
  }

  /** The value written for a field: input, or derive (immediately or as a fixup). */
  private emitField(f: IrField, ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    if (f.from) return; // encoded by the stream prepass into its source fields
    c.line(`_p[0] = ${pyStr(displayName(f.name))}`);
    if (f.virtual) {
      this.emitVirtual(f, ctx);
      return;
    }
    const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, fieldName: f.name };
    const ext = this.st.extents.has(f.name) ? this.extentVar(f.name) : undefined;
    const pe = this.st.preEncoded.get(f);
    if (pe) {
      // encoded ahead (`preEncode`): its bytes go here, inside its trailing `@size` layers
      const start = ext ? c.fresh("ps") : undefined;
      if (start) c.line(`${start} = _w.offset`);
      const raw = (): string | null => {
        c.line(`_w.raw(${pe.data})`);
        return null;
      };
      if (pe.outerSizes.length) this.emitLayers(pe.outerSizes, pe.outerSizes.length - 1, fctx, raw);
      else raw();
      if (ext && start) c.line(`_w.rebind_extent(${ext}, ${start}, _w.offset)`);
      return;
    }
    const vt = fieldValueTypeOf(this.model, f);
    const attr = this.attr(ctx.s, f.name);
    let value: string;
    let cls: DeriveClass = "value";
    const override = this.st.overrides.get(f.name);
    if (override) value = override;
    else if (f.input === "required" && !f.hidden) {
      // `u8 flags = it | 0x80`: the input is normalized by the formula on write.
      value =
        f.derive && usesIt(f.derive)
          ? this.x.to(this.fieldRef(f.name, vt, fctx), vt)
          : this.declInput(ctx.s, f, attr);
      // A normalizing formula that measures sizes, positions or content is computed after layout.
      // (A value of variable size can't wait for layout: it is computed where it is written.)
      if (f.derive && usesIt(f.derive) && this.deferrable(f.type, f.derive, ctx))
        cls = this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!);
    } else if (f.derive) {
      const fc = this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!);
      cls = this.deferrable(f.type, f.derive, ctx) ? fc : "value";
      if (f.input === "optional" && cls !== "value") {
        // The input when given, else computed after layout.
        c.block(`if getattr(_v, ${pyStr(attr)}, None) is not None`, () =>
          this.emitFieldValue(f, `_v.${attr}`, fctx, L, ext, "value")
        );
        c.block("else", () => {
          // `it` where nothing measures the field: the input is required there
          const it = {
            code: `_rt.required(getattr(_v, ${pyStr(attr)}, None), ${pyStr(f.name)})`,
            type: vt
          };
          const d = this.expr(f.derive!, { ...fctx, it });
          this.emitFieldValue(f, this.x.to(d, vt), fctx, L, ext, cls);
        });
        return;
      }
      value = this.x.to(this.fieldRef(f.name, vt, fctx), vt);
    } else value = f.hidden ? `_rt.field_value(_v, ${pyStr(attr)})` : `_v.${attr}`;
    this.emitFieldValue(f, value, fctx, L, ext, cls);
  }

  /**
   * A virtual field writes no bytes. Its input value is validated, and the fields it is computed
   * from (derived from it) must give it back: `read` over their derived values equals the input,
   * else DERIVE.
   */
  /** A virtual field derived from a size or position: its value is known after layout. */
  /** A virtual field derived from sizes or positions (an optional input: when left out). */
  private lateVirtual(s: IrStruct, f: IrField): boolean {
    return (
      !!f.derive &&
      f.input !== "required" &&
      this.fieldClass(s, this.model.field(s, f.name)!) !== "value"
    );
  }

  private emitVirtual(f: IrField, ctx: WCtx): void {
    const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, fieldName: f.name };
    if (this.lateVirtual(ctx.s, f)) {
      // `virtual u8 next = nextHigh * 4` used `at next`: value and checks after layout
      const cls = this.fieldClass(ctx.s, this.model.field(ctx.s, f.name)!);
      const later = (): void =>
        this.deferCheck(() => {
          const val = this.virtualInput(f, fctx);
          const back = stripParens(this.expr(f.virtual!.read, fctx).code);
          const msg = `virtual field ${f.name}: its parts don't read back as the value`;
          this.code.line(`if not _rt.equals(${back}, ${val}): _rt.fail("DERIVE", ${pyStr(msg)})`);
        }, phaseOf(cls));
      if (f.input !== "optional") {
        later();
        return;
      }
      // an optional input: checked now when given
      const attr = this.attr(ctx.s, f.name);
      this.code.block(`if getattr(_v, ${pyStr(attr)}, None) is not None`, () =>
        this.emitVirtualNow(f, fctx, this.virtualInput(f, fctx))
      );
      this.code.block("else", later);
      return;
    }
    // Unconditional virtual inputs were validated up front (emitVirtualInputs).
    this.emitVirtualNow(f, fctx, this.st.virtuals.get(f.name) ?? this.virtualInput(f, fctx));
  }

  /** Checks that a virtual field's parts read back as its value `val` (after layout if they must). */
  private emitVirtualNow(f: IrField, fctx: WCtx, val: string): void {
    const read = f.virtual!.read;
    const msg = `virtual field ${f.name}: its parts don't read back as the value`;
    const emitCheck = (): void => {
      const back = stripParens(this.expr(read, fctx).code);
      this.code.line(`if not _rt.equals(${back}, ${val}): _rt.fail("DERIVE", ${pyStr(msg)})`);
    };
    if (this.deriveClass(fctx.s, read, [], fctx.scope) === "value") {
      emitCheck();
      return;
    }
    // The parts depend on sizes or positions: checked once they are known.
    this.deferCheck(emitCheck);
  }

  /** `_w.defer_check(…)` of a closure whose body `emit` emits, in fixup phase `phase`. */
  private deferCheck(emit: () => void, phase = 0): void {
    const chk = this.closure(false, () => {
      emit();
      return null;
    });
    this.code.line(`_w.defer_check(${chk}${phase ? `, ${phase}` : ""})`);
  }

  /** Validates a virtual field's input value (type and checks); returns the local holding it. */
  private virtualInput(f: IrField, fctx: WCtx): string {
    const c = this.code;
    const vt = valueTypeOf(this.model, f.type);
    const val = c.fresh("val");
    c.line(`${val} = ${stripParens(this.x.to(this.fieldRef(f.name, vt, fctx), vt))}`);
    const t = unlayer(f.type);
    if (t.kind === "prim") c.line(`${val} = _rt.check_value(${val}, ${pyStr(t.prim)})`);
    else if (t.kind === "enum") c.line(this.enumValue(t.enum, val));
    else if (t.kind === "bool") c.line(`_rt.bool_bit(${val})`);
    const checks = f.checks.filter(ch => !ch.strictOnly);
    this.emitWriteChecks(checks, val, vt, fctx, "CHECK");
    return val;
  }

  /**
   * Virtual inputs are validated before anything is written: the fields derived from them come
   * first in the struct, and a bad input is reported at the virtual field.
   */
  private emitVirtualInputs(s: IrStruct, ctx: WCtx): void {
    for (const m of s.members) {
      if (m.kind !== "field" || !m.virtual || this.lateVirtual(s, m)) continue;
      this.code.line(`_p[0] = ${pyStr(m.name)}`);
      const fctx: WCtx = { ...ctx, slot: `${s.id}.${m.name}`, fieldName: m.name };
      this.st.virtuals.set(m.name, this.virtualInput(m, fctx));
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
    // Derived values are checked when computed (DERIVE), inputs before writing (CHECK).
    // Constants are correct by construction; their checks only matter on read.
    const checks = f.deriveKind === "constant" ? [] : f.checks.filter(ch => !ch.strictOnly);
    const vt = fieldValueTypeOf(this.model, f);
    // fixup phase: a self-zeroing checksum (`zeroSelf`) after the content it covers
    // content formulas in dependency order (`contentRank`)
    const phase =
      f.zeroSelf !== undefined || cls === "content"
        ? 2 + (f.contentRank ?? f.zeroSelf ?? 0)
        : phaseOf(cls);
    let v = value;
    if (!deferred && (checks.length || f.placement?.nullWhen || !/^[A-Za-z0-9_.]+$/.test(value))) {
      v = c.fresh("val");
      c.line(`${v} = ${stripParens(value)}`);
      this.emitWriteChecks(checks, v, vt, ctx, f.input !== "absent" ? "CHECK" : "DERIVE");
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
    if (ext) this.assignState(ext, "_w.extent()");
    const vctx = { ...ctx, extent: ext };
    const entry = deferred
      ? this.writeDeferred(f.type, value, vctx, phase, checks, f.derive)
      : this.write(f.type, v, vctx);
    if (ext) c.line(`_w.close(${ext})`);
    if (entry && L) c.line(`${L}.set(${pyStr(f.name)}, ${entry})`);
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
    const key = pyStr(this.model.typeKey(f.type));
    const wctx = { ...ctx, extent: ext };
    const target = (): string => {
      if (pl.ownership === "ref") {
        // `@ref`: an equal value placed in this base (or an enclosing one), found after layout
        const body = this.closure(false, () => this.write(f.type, v, wctx));
        const enc = this.closure(false, () => `_w.encode_alone(${body})`);
        return `_w.ref_target(${key}, ${v}, ${pyStr(f.name)}, ${enc})`;
      }
      const opts: string[] = [];
      if (pl.trailer) opts.push(`trailer=${this.len(pl.trailer, ctx)}`);
      else if (pl.fixed) opts.push(`fixed=${this.num(pl.offset, ctx)}`);
      else if (pl.givenBy) {
        // optional offset fields: exactly at the offset when the input gives them
        const given = pl.givenBy
          .map(n => `getattr(_v, ${pyStr(this.attr(ctx.s, n))}, None) is not None`)
          .join(" and ");
        opts.push(`fixed=(${this.num(pl.offset, ctx)}) if ${given} else None`);
      }
      if (pl.min) opts.push(`min_offset=${this.num(pl.min, ctx)}`);
      if (pl.constraint) {
        const { modulus, remainder } = pl.constraint;
        opts.push(`constraint=(${modulus}, ${remainder})`);
      }
      const fn = this.closure(ctx.async, () => {
        // the extent starts in the placeable's block (its own size layers measure it while written)
        if (ext) this.code.line(`_w.anchor_extent(${ext})`);
        return deferred
          ? this.writeDeferred(
              f.type,
              deferred.value,
              wctx,
              deferred.phase,
              deferred.checks,
              f.derive
            )
          : this.write(f.type, v, wctx);
      });
      opts.push(`owner=${ctx.owner ?? "_v"}`);
      // The same object placed twice (shared identity on read) is one target. (A value computed
      // after layout isn't known yet: no sharing by value.)
      opts.push(`key=${key}`);
      const place = ctx.async ? "await _w.place_async" : "_w.place";
      return `${place}(${pyStr(f.name)}, ${deferred ? "None" : v}, ${fn}, ${opts.join(", ")})`;
    };
    // A pointer slot table of a `@ref` pointer array is laid out under the pointer's name.
    const layoutKey = ((): string => {
      if (!f.name.startsWith("_ptr_")) return f.name;
      const base = f.name.slice("_ptr_".length);
      const bf = this.model.field(ctx.s, base, ctx.scope)?.field;
      const bt = bf && unlayer(bf.type);
      return bf?.placement?.ownership === "ref" ||
        (bt?.kind === "array" && bt.elementPlacement?.ownership === "ref")
        ? base
        : f.name;
    })();
    const P = c.fresh("P");
    const placed = (): void => {
      c.line(`${P} = ${target()}`);
      if (ext) c.line(`_w.bind_extent(${ext}, ${P}${pl.emptyIsNull ? ", True" : ""})`);
      if (pl.ownership === "ref") return;
      if (L) c.line(`${L}.set(${pyStr(layoutKey)}, ${P})`);
      if (pl.fixed || pl.trailer) return;
      // The read-side offset expression must agree with where layout put the value.
      const off = this.expr(pl.offset, ctx);
      if (off.code === `${this.extentVar(f.name)}.pos`) return;
      this.deferCheck(() =>
        this.code.line(
          `_rt.check_placement(${stripParens(this.x.asOffset(off))}, ${P}, ${pyStr(f.name)})`
        )
      );
    };
    // The extent exists before the content is written: its layers record stage sizes into it.
    if (ext) this.assignState(ext, "_w.extent()");
    if (!pl.nullWhen) {
      placed();
      return;
    }
    const isNull = c.fresh("isn");
    c.line(`${isNull} = ${pl.emptyIsNull ? `_rt.is_empty(${v})` : `${v} is None`}`);
    c.line(`${P}: _t.Any = None`);
    c.chain([
      [
        `if ${isNull}`,
        () => {
          if (ext) c.line(`_w.close(${ext})`);
        }
      ],
      ["else", placed]
    ]);
    // The offset field's null test must agree with the value once offsets are known.
    const nullCond = this.expr(pl.nullWhen, this.deferredCtx(ctx)).code;
    this.deferCheck(
      () =>
        this.code.line(
          `if bool(${stripParens(nullCond)}) != ${isNull}: _rt.fail("DERIVE", "nullable offset disagrees with target value")`
        ),
      pl.ownership === "ref" ? 1 : 0
    );
  }

  /** `if not cond: fail(code, …)` per check; `it` is `value`. */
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
      // `$end` is unknown while writing: such checks only apply on read.
      if (someExpr(ch.expr, e => e.kind === "builtinValue" && e.name === "end")) continue;
      const cond = this.expr(ch.expr, { ...ctx, it: { code: value, type: vt } }).code;
      this.code.line(
        `if not ${paren(cond)}: _rt.fail(${pyStr(code)}, ${pyStr(`check failed: ${ch.message}`)})`
      );
    }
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

  /** Writes a derived value whose computation needs sizes, positions or content (a fixup). */
  private writeDeferred(
    t: IrType,
    value: string,
    ctx: WCtx,
    phase: number,
    checks: readonly IrCheck[],
    derive?: IrExpr
  ): string | null {
    const vt = valueTypeOf(this.model, t);
    // the array an `offsets(items)` value measures: items
    const offsetsArr = (): string => {
      const name = offsetsArg(derive);
      const arr = name !== undefined ? this.model.field(ctx.s, name, ctx.scope)?.field : undefined;
      if (!name || !arr) throw new Error("internal: a deferred length that is not offsets()");
      return stripParens(this.fieldRef(name, valueTypeOf(this.model, arr.type), ctx).code);
    };
    // `x[] = offsets(items)` with a `rest`/`until` length: as many elements as `items` has
    const offsetsCount = (): string => `len(_rt.array_value(${offsetsArr()}))`;
    // a count known only after layout (`let n = bytesof(h)[2]` over a size the layout fills in)
    // can't reserve the room now: `offsets(items)` has one element per element of items, and the
    // count is checked against that after layout
    const countLen = (e: IrExpr, lctx: WCtx): string => {
      if (offsetsArg(derive) === undefined || this.deriveClass(ctx.s, e, [], ctx.scope) === "value")
        return this.len(e, lctx);
      this.lengthCheck(e, lctx, `_rt.array_value(${offsetsArr()})`);
      return offsetsCount();
    };
    const compute = (raw: string): string =>
      this.closure(false, () => {
        if (!checks.some(ch => !ch.deferred)) return stripParens(raw);
        const it = this.code.fresh("it");
        this.code.line(`${it} = ${stripParens(raw)}`);
        for (const ch of checks) {
          if (ch.deferred) continue;
          const cond = this.expr(ch.expr, { ...ctx, it: { code: it, type: vt } }).code;
          this.code.line(
            `if not ${paren(cond)}: _rt.fail("DERIVE", ${pyStr(`check failed: ${ch.message}`)})`
          );
        }
        return it;
      });
    const leaf = (tt: IrType, raw: string, lctx: WCtx): string | null => {
      const c = this.code;
      switch (tt.kind) {
        case "prim":
          c.line(
            `_w.defer_prim(${pyStr(tt.prim)}, ${this.leOf(tt.endian, lctx)}, ${compute(raw)}, ${phase})`
          );
          return null;
        case "dynInt":
          c.line(
            `_w.defer_dyn_int(${this.len(tt.width, lctx)}, ${pyBool(tt.signed)}, ${this.leOf(tt.endian, lctx)}, ${compute(raw)}, ${phase})`
          );
          return null;
        case "extern": {
          const ex = this.model.extern(tt.extern);
          if (ex.kind !== "type" || ex.fixedSize === undefined) break;
          const args = this.args(tt.args, ex.params, lctx);
          c.line(
            `_w.defer_extern(${this.mod.extern(tt.extern)}, ${pyTuple(args)}, ${ex.fixedSize}, ${compute(raw)}, ${phase})`
          );
          return null;
        }
        case "bool":
          c.line(`_w.defer_prim("u8", True, ${compute(`(1 if ${raw} else 0)`)}, ${phase})`);
          return null;
        case "enum": {
          const storage = pyStr(this.model.enum(tt.enum).storage);
          c.line(
            `_w.defer_prim(${storage}, ${this.leOf(tt.endian, lctx)}, ${compute(this.enumValue(tt.enum, raw))}, ${phase})`
          );
          return null;
        }
        case "transform": {
          if (!tt.write) return leaf(tt.inner, raw, lctx);
          const w = this.expr(tt.write, { ...lctx, it: { code: paren(raw), type: tt.valueType } });
          return leaf(tt.inner, this.x.to(w, valueTypeOf(this.model, tt.inner)), lctx);
        }
        case "layered":
          return this.emitLayers(tt.layers, tt.layers.length - 1, lctx, inner =>
            leaf(tt.inner, raw, inner)
          );
        case "array": {
          // `u32 offsets[n] = offsets(items)`: n known now, the elements after layout
          const el = unlayer(tt.element);
          const len = tt.length;
          if (len.kind !== "count" && len.kind !== "rest" && len.kind !== "until") break;
          const n = c.fresh("n");
          c.line(`${n} = ${len.kind === "count" ? countLen(len.expr, lctx) : offsetsCount()}`);
          const get = c.fresh("dv");
          const k = c.fresh("k");
          c.line(`${get} = _rt.memo(${compute(raw)})`);
          c.block(`for ${k} in range(${n})`, () => {
            const one = this.closure(false, () => `${get}()[${k}]`);
            if (el.kind === "prim") {
              c.line(
                `_w.defer_prim(${pyStr(el.prim)}, ${this.leOf(el.endian, lctx)}, ${one}, ${phase})`
              );
            } else if (el.kind === "dynInt") {
              c.line(
                `_w.defer_dyn_int(${this.len(el.width, lctx)}, ${pyBool(el.signed)}, ${this.leOf(el.endian, lctx)}, ${one}, ${phase})`
              );
            } else if (el.kind === "extern") {
              const ex = this.model.extern(el.extern);
              if (ex.kind !== "type" || ex.fixedSize === undefined)
                throw new Error(`cannot write a deferred array element of extern ${ex.name}`);
              const args = this.args(el.args, ex.params, lctx);
              c.line(
                `_w.defer_extern(${this.mod.extern(el.extern)}, ${pyTuple(args)}, ${ex.fixedSize}, ${one}, ${phase})`
              );
            } else throw new Error(`cannot write a deferred array element of type ${el.kind}`);
          });
          if (len.kind === "until") {
            const term = this.expr(len.terminator, lctx);
            this.write(tt.element, this.x.to(term, valueTypeOf(this.model, tt.element)), lctx);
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
            const n = len.kind === "count" ? countLen(len.expr, lctx) : offsetsCount();
            c.line(`_w.defer_bytes(${n}, ${compute(raw)}, ${phase})`);
            if (len.kind === "until") c.line(`_w.u8(${this.num(len.terminator, lctx)})`);
            return null;
          }
          const n = this.model.staticSize(tt);
          if (n === undefined) break;
          const conv =
            tt.kind === "string"
              ? `_rt.encode_fixed_string(${stripParens(raw)}, ${n}, ${tt.unit}, ${pyStr(tt.encoding)}, ${this.leOf(tt.endian, lctx)})`
              : raw;
          c.line(`_w.defer_bytes(${n}, ${compute(conv)}, ${phase})`);
          return null;
        }
      }
      throw new Error(`cannot write a deferred derived value of type ${tt.kind}`);
    };
    return leaf(t, value, ctx);
  }

  private enumValue(id: string, v: string): string {
    const en = this.model.enum(id);
    return `_rt.enum_value(${this.mod.enumRef(id, "values")}, ${this.mod.enumRef(id, "members")}, ${pyBool(en.open)}, ${stripParens(v)})`;
  }

  // ── types ─────────────────────────────────────────────────────────────────

  /** Emits the write of `value` with type `t`; returns code of the produced layout entry, or null. */
  private write(t: IrType, value: string, ctx: WCtx): string | null {
    if (!this.model.isRefTarget(t)) return this.writeInner(t, value, ctx);
    // A possible `@ref` target: its encoding is registered as a ref site.
    const s = this.code.fresh("rs");
    this.code.line(`${s} = _w.offset`);
    const e = this.writeInner(t, value, ctx);
    this.code.line(`_w.ref_site(${pyStr(this.model.typeKey(t))}, ${s}, ${stripParens(value)})`);
    return e;
  }

  private writeInner(t: IrType, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const v = stripParens(value);
    switch (t.kind) {
      case "prim":
        c.line(primWrite(t.prim, v, this.leOf(t.endian, ctx)));
        return null;
      case "dynInt":
        c.line(
          `_w.dyn_int(${this.len(t.width, ctx)}, ${pyBool(t.signed)}, ${v}, ${this.leOf(t.endian, ctx)})`
        );
        return null;
      case "bool":
        c.line(`_w.bool(${v})`);
        return null;
      case "string": {
        const le = t.unit === 1 ? "True" : this.leOf(t.endian, ctx);
        if (t.length.kind === "until") {
          // a custom terminator code unit (0 by default)
          const term = this.num(t.length.terminator, ctx);
          const tail =
            term === "0" ? (t.exact ? ", 0, True" : "") : `, 0, ${pyBool(!!t.exact)}, ${term}`;
          c.line(`_w.str(${v}, ${t.unit}, ${pyStr(t.encoding)}, ${le}, "until"${tail})`);
          return null;
        }
        const exact = t.exact ? ", True" : "";
        if (
          t.length.kind === "count" &&
          this.deriveClass(ctx.s, t.length.expr, [], ctx.scope) !== "value"
        ) {
          // a count known only after the string is written (`u16 n = sizeof(name)  char name[n]`):
          // the string is written as it is, and its code units checked against the count after layout
          const so = c.fresh("so");
          c.line(`${so} = _w.offset`);
          c.line(`_w.str(${v}, ${t.unit}, ${pyStr(t.encoding)}, ${le}, "rest", 0${exact})`);
          const su = c.fresh("su");
          c.line(`${su} = (_w.offset - ${so}) // ${t.unit}`);
          this.lengthCheck(t.length.expr, ctx, value, su);
          return null;
        }
        const n =
          t.length.kind === "count" ? `, ${this.len(t.length.expr, ctx)}` : t.exact ? ", 0" : "";
        c.line(
          `_w.str(${v}, ${t.unit}, ${pyStr(t.encoding)}, ${le}, ${pyStr(t.length.kind)}${n}${exact})`
        );
        return null;
      }
      case "bytes": {
        if (t.length.kind === "count") {
          const n = this.lengthCheck(t.length.expr, ctx, value);
          c.line(n === undefined ? `_w.bytes(${v})` : `_w.bytes_n(${v}, ${n})`);
        } else if (t.length.kind === "until") {
          c.line(`_w.bytes_until(${v}, ${this.num(t.length.terminator, ctx)})`);
        } else if (t.length.kind === "untilPredicate") {
          // only the last byte may (and must) satisfy the predicate
          const b = c.fresh("b");
          const k = c.fresh("k");
          c.line(`${b} = ${v}`);
          c.line(`_w.bytes(${b})`);
          c.line(
            `if len(${b}) == 0: _rt.fail("CHECK", "until: the byte array needs an element that ends it")`
          );
          const it = { code: `${b}[${k}]`, type: { kind: "int", bits: 8, signed: false } as const };
          const cond = this.expr(t.length.predicate, { ...ctx, it }).code;
          c.block(`for ${k} in range(len(${b}))`, () =>
            c.line(
              `if bool(${stripParens(cond)}) != (${k} == len(${b}) - 1): _rt.fail("CHECK", "until: only the last byte may (and must) end the array")`
            )
          );
        } else c.line(`_w.bytes(${v})`);
        return null;
      }
      case "array":
        return this.array(t, value, ctx);
      case "struct":
        return this.struct(t.struct, t.args, value, ctx);
      case "enum": {
        const storage = this.model.enum(t.enum).storage;
        c.line(primWrite(storage, this.enumValue(t.enum, v), this.leOf(t.endian, ctx)));
        return null;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        const args = this.args(t.args, x.params, ctx);
        const fixed = x.kind === "type" && x.fixedSize !== undefined ? x.fixedSize : -1;
        c.line(`_w.extern(${this.mod.extern(t.extern)}, ${v}, ${pyTuple(args)}, ${fixed})`);
        return null;
      }
      case "union": {
        const u = c.fresh("u");
        const l = c.fresh("l");
        const hasL = this.model.hasPlaceables(t);
        c.line(`${u} = _rt.union_value(${v})`);
        if (hasL) c.line(`${l}: _t.Any = None`);
        const parts = t.variants.map((vr, i): [string, () => void] => [
          `${i ? "elif" : "if"} ${u}.type == ${pyStr(vr.name)}`,
          () => {
            const e = this.write(vr.type, `${u}.value`, ctx);
            if (e && hasL) c.line(`${l} = ${e}`);
          }
        ]);
        parts.push([
          "else",
          () => c.line(`_rt.fail("INPUT", f"unknown union variant {${u}.type!r}")`)
        ]);
        c.chain(parts);
        return hasL ? l : null;
      }
      case "transform": {
        if (!t.write) return this.write(t.inner, value, ctx);
        const val = c.fresh("tv");
        c.line(`${val} = ${v}`);
        const raw = c.fresh("raw");
        const innerVt = valueTypeOf(this.model, t.inner);
        const w = this.expr(t.write, { ...ctx, it: { code: val, type: t.valueType } });
        c.line(`${raw} = ${stripParens(this.x.to(w, innerVt))}`);
        // Round trip: read(write(v)) must give v back (floats: within half a storage step).
        const readBack = (it: string): string =>
          stripParens(
            this.x.to(this.expr(t.read, { ...ctx, it: { code: it, type: innerVt } }), t.valueType)
          );
        if (t.valueType.kind === "float" && innerVt.kind === "int") {
          c.line(
            `_rt.check_float_round_trip(${val}, ${readBack(raw)}, ${readBack(`(${raw} + 1)`)})`
          );
        } else c.line(`_rt.check_round_trip(${val}, ${readBack(raw)})`);
        return this.write(t.inner, raw, ctx);
      }
      case "layered":
        return this.emitLayers(t.layers, t.layers.length - 1, { ...ctx, reuse: value }, inner =>
          this.write(t.inner, value, inner)
        );
    }
  }

  /**
   * The length a count expression gives, for checking the written value. When it depends on
   * sizes or positions (`u8 gap[tOfs - 0x19 - $offset]`), the check runs after layout instead and
   * this returns undefined.
   */
  private lengthCheck(e: IrExpr, ctx: WCtx, value: string, actual?: string): string | undefined {
    if (this.deriveClass(ctx.s, e, [], ctx.scope) === "value") return this.len(e, ctx);
    const n = this.len(e, this.deferredCtx(ctx));
    const got = actual ?? `_rt.size_of(${stripParens(value)})`;
    // inside a codec region, the check may read sizes of the layers around it: run it last
    if (ctx.inCodec) {
      const chk = this.closure(false, () => {
        this.code.line(`_rt.check_length(${got}, ${n})`);
        return null;
      });
      this.code.line(`_w.defer_check_late(${chk})`);
      return undefined;
    }
    this.deferCheck(() => this.code.line(`_rt.check_length(${got}, ${n})`));
    return undefined;
  }

  private struct(
    id: string,
    args: readonly IrExpr[],
    value: string,
    ctx: WCtx,
    structLayers: readonly IrLayer[] = inlineLayers(this.model.struct(id))
  ): string | null {
    const s = this.model.struct(id);
    // struct layers apply here, reading this use site's arguments
    const layers = boundStructLayers(s, args, structLayers);
    const call = (inner: WCtx): string | null => {
      const isAsync = s.async && inner.async;
      const fn = this.mod.structFn(id, isAsync ? "write_async" : "write");
      const argCode = this.args(args, s.params, inner);
      const callExpr = `${isAsync ? "await " : ""}${fn}(${["_w", stripParens(value), ...argCode].join(", ")})`;
      // a value pointers or `at` fields may refer to: they point here instead of writing a copy
      if (this.model.identityStructs.has(id) && !s.base)
        this.code.line(
          `_w.anchor(${stripParens(value)}, ${pyStr(this.model.typeKey({ kind: "struct", struct: id, args: [] }))}, ${pyStr(inner.fieldName)})`
        );
      if (!this.model.structHasPlaceables(id)) {
        this.code.line(callExpr);
        return null;
      }
      const l = this.code.fresh("l");
      this.code.line(`${l} = ${callExpr}`);
      return l;
    };
    if (!layers.length) return call(ctx);
    return this.emitLayers(
      layers,
      layers.length - 1,
      { ...ctx, reuse: value, extent: undefined, slot: `${ctx.slot}#${s.name}` },
      call
    );
  }

  private array(t: Extract<IrType, { kind: "array" }>, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const depth = ctx.depth;
    this.st.maxDepth = Math.max(this.st.maxDepth, depth + 1);
    const slot = `_p[${depth + 1}]`;
    const a = c.fresh("a");
    const i = c.fresh("i");
    const hasL = this.model.hasPlaceables(t);
    c.line(`${a} = _rt.array_value(${stripParens(value)})`);
    if (t.length.kind === "count") {
      const n = this.lengthCheck(t.length.expr, ctx, a);
      if (n !== undefined && n !== `len(${a})`) c.line(`_rt.check_length(len(${a}), ${n})`);
    }
    const la = hasL ? c.fresh("la") : undefined;
    if (la) c.line(`${la} = _rt.LArray()`);
    const ep = t.elementPlacement;
    const setIndex =
      elementUsesIndex(this.model, t.element, true) ||
      (ep !== undefined &&
        someExpr(ep.offset, x => x.kind === "builtinValue" && x.name === "index"));
    const saved = setIndex ? c.fresh("ix") : undefined;
    if (saved) c.line(`${saved} = _w.index`);
    // `$count` in the elements: this array's length
    const savedCount = elementUsesCount(this.model, t.element) ? c.fresh("cx") : undefined;
    if (savedCount) {
      c.line(`${savedCount} = _w.count`);
      c.line(`_w.count = len(${a})`);
    }
    // `elementSizes(arr)` in the elements: the bytes of each element written so far
    const sizes =
      !ctx.selfArray && usesElementSizes(t, ctx.fieldName || undefined) ? c.fresh("z") : undefined;
    if (sizes && ep) throw new Error("elementSizes() needs inline elements");
    if (sizes) c.line(`${sizes}: list[int] = []`);
    const ectx: WCtx = {
      ...ctx,
      index: i,
      count: `len(${a})`,
      depth: depth + 1,
      extent: undefined,
      // the elements see the array itself as written so far (`arr[0..$index]`)
      ...(ctx.fieldName && !ctx.selfArray
        ? { selfArray: { name: ctx.fieldName, local: a, sizes } }
        : {})
    };
    const term = t.length.kind === "until" ? t.length.terminator : undefined;
    const termCode = term ? this.expr(term, ctx) : undefined;
    const pred = t.length.kind === "untilPredicate" ? t.length.predicate : undefined;
    // `[while cond]`: every element written must satisfy it (unless it looks ahead or at `$end`)
    const whileCond =
      t.length.kind === "while" &&
      !someExpr(
        t.length.condition,
        x => x.kind === "peek" || (x.kind === "builtinValue" && x.name === "end")
      )
        ? t.length.condition
        : undefined;
    const evt = valueTypeOf(this.model, t.element);
    const el = c.fresh("el");
    c.block(`for ${i}, ${el} in enumerate(${a})`, () => {
      c.line(`${slot} = ${i}`);
      if (saved) c.line(`_w.index = ${i}`);
      if (whileCond) {
        const cond = this.expr(whileCond, ectx).code;
        c.line(`if not ${paren(cond)}: _rt.fail("CHECK", "while condition failed on write")`);
      }
      if (term && termCode) {
        const eq = this.x.equality("==", el, termCode.code, evt, this.exprCtx(ctx), term.type);
        c.line(`if ${stripParens(eq)}: _rt.fail("INPUT", "an element equals the terminator")`);
      }
      if (ep) this.placeElement(t, ep, el, i, ctx, ectx, la);
      else {
        const p = sizes ? c.fresh("p") : "";
        if (sizes) c.line(`${p} = _w.offset`);
        const e = this.write(t.element, el, ectx);
        if (la) c.line(`${la}.push(${e ?? "None"})`);
        if (sizes) c.line(`${sizes}.append(_w.offset - ${p})`);
      }
      if (pred) {
        // `until <predicate>`: only the last element may satisfy it (and it must). Checked after
        // the element, which the predicate sees with `$offset` after it, as on read.
        const cond = this.expr(pred, { ...ctx, it: { code: el, type: evt } }).code;
        c.line(
          `if bool(${stripParens(cond)}) != (${i} == len(${a}) - 1): _rt.fail("CHECK", "until: only the last element may (and must) end the array")`
        );
      }
    });
    if (pred)
      c.line(`if not ${a}: _rt.fail("CHECK", "until: the array needs an element that ends it")`);
    if (termCode) {
      c.line(`${slot} = len(${a})`);
      if (saved) c.line(`_w.index = len(${a})`);
      const e = this.write(t.element, this.x.to(termCode, evt), ectx);
      if (la && e) c.line(`${la}.push(${e})`);
    }
    if (savedCount) c.line(`_w.count = ${savedCount}`);
    if (saved) c.line(`_w.index = ${saved}`);
    c.line(`${slot} = -1`);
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
    const key = pyStr(this.model.typeKey(t.element));
    const name = pyStr(`${ctx.fieldName}[]`);
    const offsets =
      ctx.fieldName && this.st.offsetLists.has(ctx.fieldName)
        ? offsetsVar(ctx.fieldName)
        : undefined;
    const target = (): string => {
      if (ep.ownership === "ref") {
        const body = this.closure(false, () => this.write(t.element, el, ectx));
        const enc = this.closure(false, () => `_w.encode_alone(${body})`);
        return `_w.ref_target(${key}, ${el}, ${name}, ${enc})`;
      }
      const fn = this.closure(ctx.async, () => this.write(t.element, el, ectx));
      const opts: string[] = [];
      if (ep.givenBy?.length) {
        // optional offsets (`at offsets[$index]`): exactly there when given, else laid out
        const given = ep.givenBy
          .map(n => `getattr(_v, ${pyStr(this.attr(ctx.s, n))}, None) is not None`)
          .join(" and ");
        opts.push(`fixed=(${this.num(ep.offset, ectx)}) if ${given} else None`);
      } else if (!ep.laidOut) opts.push(`fixed=${this.num(ep.offset, ectx)}`);
      else {
        // laid out: the same object placed twice is one target
        opts.push(`owner=${ctx.owner ?? "_v"}`);
        opts.push(`key=${key}`);
      }
      const place = ctx.async ? "await _w.place_async" : "_w.place";
      return `${place}(${name}, ${el}, ${fn}, ${opts.join(", ")})`;
    };
    const placed = (): void => {
      const P = c.fresh("P");
      c.line(`${P} = ${target()}`);
      if (la && ep.ownership !== "ref") c.line(`${la}.push(${P})`);
      if (offsets) c.line(`${offsets}.append(${P})`);
    };
    if (!ep.nullWhen) {
      placed();
      return;
    }
    const isNull = c.fresh("isn");
    c.line(`${isNull} = ${ep.emptyIsNull ? `_rt.is_empty(${el})` : `${el} is None`}`);
    c.chain([
      [
        `if ${isNull}`,
        () => {
          if (la) c.line(`${la}.push(None)`);
          if (offsets) c.line(`${offsets}.append(None)`);
        }
      ],
      ["else", placed]
    ]);
    // The offset's null test must agree with the element once offsets are known.
    const nullCond = this.expr(ep.nullWhen, { ...this.deferredCtx(ectx), index: i }).code;
    this.deferCheck(
      () =>
        this.code.line(
          `if bool(${stripParens(nullCond)}) != ${isNull}: _rt.fail("DERIVE", "nullable element offset disagrees with value")`
        ),
      ep.ownership === "ref" ? 1 : 0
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
    const unit = (): string => {
      const c = this.code;
      const u = c.fresh("u");
      c.line(`${u} = 0`);
      for (const f of b.fields) {
        if (f.name === null) continue;
        c.line(`_p[0] = ${pyStr(f.name)}`);
        const bits = this.bitsOf(f, this.bitFieldValue(f, ctx), ctx);
        c.line(f.shift ? `${u} |= ${bits} << ${f.shift}` : `${u} |= ${bits}`);
      }
      return u;
    };
    const le = this.leOf(b.endian, ctx);
    if (cls === "value") {
      this.code.line(primWrite(b.storage, unit(), le));
      return;
    }
    const fn = this.closure(false, unit);
    this.code.line(`_w.defer_prim(${pyStr(b.storage)}, ${le}, ${fn}, ${phaseOf(cls)})`);
  }

  private bitFieldValue(f: IrBitField, ctx: WCtx): string {
    const vt = valueTypeOf(this.model, f.type);
    // a normalizing formula (`= k == 1 ? d.length : it`) applies to the input
    const v =
      f.derive && (f.input !== "required" || usesIt(f.derive))
        ? this.x.to(this.fieldRef(f.name!, vt, ctx), vt)
        : `_v.${this.attr(ctx.s, f.name!)}`;
    const checks = f.checks.filter(ch => !ch.strictOnly);
    if (!checks.length) return v;
    const tmp = this.code.fresh("val");
    this.code.line(`${tmp} = ${stripParens(v)}`);
    this.emitWriteChecks(checks, tmp, vt, ctx, f.input === "absent" ? "DERIVE" : "CHECK");
    return tmp;
  }

  /** A bitfield value as unsigned bits of its width. */
  private bitsOf(f: IrBitField, value: string, ctx: WCtx): string {
    let t = f.type.kind === "layered" ? f.type.inner : f.type;
    let v = value;
    if (t.kind === "transform") {
      if (t.write) {
        const innerVt = valueTypeOf(this.model, t.inner);
        const w = this.expr(t.write, { ...ctx, it: { code: value, type: t.valueType } });
        const raw = this.code.fresh("raw");
        this.code.line(`${raw} = ${stripParens(this.x.to(w, innerVt))}`);
        // read(write(v)) must give v back
        const back = this.expr(t.read, { ...ctx, it: { code: raw, type: innerVt } });
        if (t.valueType.kind !== "float")
          this.code.line(
            `_rt.check_round_trip(${stripParens(value)}, ${stripParens(this.x.to(back, t.valueType))})`
          );
        v = raw;
      }
      t = t.inner;
    }
    v = stripParens(v);
    if (t.kind === "bool") return `_rt.bool_bit(${v})`;
    if (t.kind === "enum") return `_rt.bits_of(${this.enumValue(t.enum, v)}, ${f.width}, False)`;
    const signed = t.kind === "prim" && t.prim[0] === "i";
    return `_rt.bits_of(${v}, ${f.width}, ${pyBool(signed)})`;
  }

  // ── layers ────────────────────────────────────────────────────────────────

  /**
   * Emits layers `layers[idx]` (outermost) down to `layers[0]` around `inner`; returns the layout
   * entry `inner` produced. `ctx.extent` (if set) records the size after each stage.
   */
  private emitLayers(
    layers: readonly IrLayer[],
    idx: number,
    ctx: WCtx,
    inner: (ctx: WCtx) => string | null
  ): string | null {
    if (idx < 0) return inner(ctx);
    const l = layers[idx]!;
    const c = this.code;
    const extent = ctx.extent;
    const recordStage = (sizeExpr: string): void => {
      if (extent) c.line(`${extent}.stages[${idx}] = ${sizeExpr}`);
    };
    const next = (x: WCtx): string | null => {
      const s = extent ? c.fresh("so") : undefined;
      if (s) c.line(`${s} = _w.offset`);
      const e = this.emitLayers(layers, idx - 1, x, inner);
      if (s) recordStage(`_w.offset - ${s}`);
      return e;
    };
    switch (l.kind) {
      case "align":
        c.line(`_w.align(${this.num(l.to, ctx)}, ${this.fill(l.fill, ctx)}${this.alignArgs(l)})`);
        return next(ctx);
      case "padBefore":
        c.line(`_w.pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)})`);
        return next(ctx);
      case "padAfter": {
        const e = next(ctx);
        c.line(`_w.pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)})`);
        return e;
      }
      case "alignEnd": {
        const e = next(ctx);
        c.line(`_w.align(${this.num(l.to, ctx)}, ${this.fill(l.fill, ctx)}${this.alignArgs(l)})`);
        return e;
      }
      case "size": {
        const s = c.fresh("s");
        c.line(`${s} = _w.offset`);
        // `$end` inside is the window's end
        const win = c.fresh("win");
        c.line(`${win} = _w.open_window()`);
        const e = next(ctx);
        // content that reads to the window's end can't be padded (it would read back longer)
        const fill = l.fill ? `, ${this.fill(l.fill, ctx)}` : "";
        c.line(
          `_w.size_window(${s}, ${this.len(l.size, ctx)}, ${win}${l.fills || fill ? `, ${pyBool(!!l.fills)}` : ""}${fill})`
        );
        return e;
      }
      case "via": {
        const codec = this.model.codec(l.codec);
        const args = this.args(l.args, codec.params, ctx);
        const plain = c.fresh("plain");
        const fn = this.closure(ctx.async, () =>
          this.emitLayers(layers, idx - 1, { ...ctx, inCodec: true }, inner)
        );
        const sub = ctx.async ? "await _w.sub_region_async" : "_w.sub_region";
        c.line(`${plain} = ${sub}(None, ${fn})`);
        recordStage(`len(${plain})`);
        if (extent) c.line(`if ${extent}.plain is None: ${extent}.plain = bytes(${plain})`);
        const size = decodedSize(layers, idx) ? `, len(${plain})` : "";
        const ctxObj = `_rt.CodecContext([${args.join(", ")}]${size})`;
        if (codec.async && !ctx.async)
          throw new Error(`async codec ${codec.name} in a sync writer`);
        const enc = c.fresh("enc");
        // reuse keys name the codec's arguments: content encoded with other ones isn't reused
        const key = (k: string): string =>
          args.length ? `_rt.codec_slot(${k}, [${args.join(", ")}])` : k;
        // by the struct holding the field (slot and array indices), then by the value
        const owner =
          ctx.owner === "None"
            ? ""
            : `, ${ctx.owner ?? "_v"}, ${key(slotKey(`${ctx.slot}#${idx}`, ctx.depth))}`;
        c.line(
          `${enc} = _rt.reuse_codec(${stripParens(ctx.reuse ?? "None")}, ${key(pyStr(`${ctx.slot}#${idx}`))}, ${plain}${owner})`
        );
        const encode = codec.async ? "await _rt.encode_async" : "_rt.encode";
        c.block(`if ${enc} is None`, () =>
          c.line(
            `${enc} = ${encode}(${this.mod.extern(l.codec)}, ${pyStr(codec.name)}, ${plain}, ${ctxObj})`
          )
        );
        c.line(`_w.raw(${enc})`);
        return null;
      }
      case "endian": {
        const e = c.fresh("en");
        const le = c.fresh("le");
        c.line(`${e} = ${stripParens(this.expr(l.value, ctx).code)}`);
        c.line(`${le} = ${e} == "le"`);
        return next({ ...ctx, endian: e, le });
      }
      case "strict":
        return next(ctx);
    }
  }

  /** A base's (or the root's) `@alignEnd`: pads the end of its whole region. */
  private regionEnd(l: Extract<IrLayer, { kind: "alignEnd" }>, ctx: WCtx): string {
    if (l.fill.kind === "byte" && l.fill.value === 0)
      return `_w.region.end_align(${this.num(l.to, ctx)}${this.alignArgs(l)})`;
    const file = l.from === "file" ? "True" : "False";
    return `_w.region.end_align(${this.num(l.to, ctx)}, ${file}, ${this.fill(l.fill, ctx)})`;
  }

  // ── streams ───────────────────────────────────────────────────────────────

  /**
   * `from` fields: encode the value, then hand the bytes to the stream's source fields (they are
   * written with these overrides).
   */
  /** The context inside the `@endian` layers of `blocks` (outermost first). */
  private blockEndian(blocks: readonly Extract<IrMember, { kind: "block" }>[], ctx: WCtx): WCtx {
    let x = ctx;
    for (const b of blocks) {
      for (let i = b.layers.length - 1; i >= 0; i--) {
        const l = b.layers[i]!;
        if (l.kind !== "endian") continue;
        const e = this.code.fresh("en");
        const le = this.code.fresh("le");
        this.code.line(`${e} = ${stripParens(this.expr(l.value, x).code)}`);
        this.code.line(`${le} = ${e} == "le"`);
        x = { ...x, endian: e, le };
      }
    }
    return x;
  }

  private emitStreamPrepass(s: IrStruct, ctx: WCtx): void {
    const c = this.code;
    for (const f of this.model.fields(s)) {
      const fld = f.field;
      if (!fld?.from) continue;
      const st = fld.from.stream;
      c.line(`_p[0] = ${pyStr(fld.name)}`);
      // the `@endian` of the blocks the field sits in
      const gctx = this.blockEndian(blocksAround(s.members, fld) ?? [], ctx);
      const fn = this.closure(ctx.async, () =>
        this.write(fld.type, `_v.${this.attr(s, fld.name)}`, {
          ...gctx,
          fieldName: fld.name,
          slot: `${s.id}.${fld.name}`
        })
      );
      const enc = c.fresh("stream");
      // A `from` field in a conditional branch is encoded only when its branch is taken.
      const taken = this.branchCondition(f.frames, ctx);
      const sub = `${ctx.async ? "await _w.sub_region_async" : "_w.sub_region"}(None, ${fn})`;
      c.line(`${enc} = ${taken ? `${sub} if ${taken} else None` : sub}`);
      if (st.kind === "field") {
        const local = c.fresh("sf");
        // where no consumer is taken, the stream's source is the input's value
        const prev =
          this.st.overrides.get(st.field) ??
          `_t.cast(bytes, getattr(_v, ${pyStr(this.attr(s, st.field))}, None))`;
        c.line(
          taken
            ? `${local} = bytes(${enc}) if ${enc} is not None else ${prev}`
            : `${local} = bytes(${enc})`
        );
        this.st.overrides.set(st.field, local);
        // formulas of other structs read it with `written(v.field)`
        c.line(`_w.record(_v, ${pyStr(st.field)}, ${local})`);
      } else this.splitStream(st, enc, s, ctx, fld.from.split);
    }
  }

  /**
   * Code testing that the branches `frames` are taken, evaluated in the write context; undefined
   * when there are none.
   */
  private branchCondition(frames: readonly Frame[], ctx: WCtx): string | undefined {
    if (!frames.length) return undefined;
    const parts = frames.map(fr => {
      const m = fr.member;
      if (m.kind === "block") {
        const c = m.condition!;
        const t = someExpr(c, e => e.kind === "builtinValue" && e.name === "end")
          ? this.branchPresence(m, ctx.s)
          : paren(this.expr(c, ctx).code);
        return fr.branch === 0 ? t : `not ${t}`;
      }
      if (m.kind !== "switch") throw new Error("internal: a frame that is not a branch");
      const d = paren(this.expr(m.discriminant, ctx).code);
      const eq = (vals: (typeof m.cases)[number]["values"]): string =>
        this.x.caseCond(d, m.discriminant.type, vals, this.exprCtx(ctx));
      if (fr.branch < m.cases.length) return `(${eq(m.cases[fr.branch]!.values)})`;
      const all = m.cases.flatMap(c => c.values);
      return all.length ? `not (${eq(all)})` : "True";
    });
    return `(${parts.join(" and ")})`;
  }

  /**
   * `from arr[*].field`: the stream's bytes split into the elements' bytes fields, by the
   * pieces' size fields in the input, else by the `@split` policy (fit: the longest piece whose
   * element fits before the next one).
   */
  private splitStream(
    st: Extract<IrFrom["stream"], { kind: "each" }>,
    bytes: string,
    s: IrStruct,
    ctx: WCtx,
    policy: IrFrom["split"]
  ): void {
    const c = this.code;
    const arr = this.model.field(s, st.array)?.field;
    if (!arr) throw new Error(`unknown stream array ${st.array}`);
    const el = unlayer(arr.type);
    if (el.kind !== "array") throw new Error(`${st.array} is not an array`);
    const et = unlayer(el.element);
    if (et.kind !== "struct") throw new Error(`${st.array} elements are not structs`);
    const es = this.model.struct(et.struct);
    const piece = this.model.field(es, st.field)?.field;
    const sizeField = piece ? innerSizeField(piece.type) : undefined;
    const local = c.fresh("els");
    let fit = "None";
    if (policy?.policy === "every") fit = String(policy.every);
    if (policy?.policy === "fit" && el.elementPlacement) {
      const off = this.num(el.elementPlacement.offset, { ...ctx, index: "_k" });
      const elemT = el.element;
      const size = this.closure(
        false,
        () => {
          const write = this.closure(false, () =>
            this.write(elemT, "_x", { ...ctx, index: "-1", fieldName: st.array })
          );
          return `len(_w.encode_alone(${write}))`;
        },
        ["_x"]
      );
      fit = `((lambda _k: ${off}), ${size})`;
    }
    const cls = this.mod.structClass(et.struct);
    const sizeAttr = sizeField ? pyStr(this.attr(es, sizeField)) : "None";
    c.line(
      `${local} = _rt.split_stream(getattr(_v, ${pyStr(this.attr(s, st.array))}, None), ${pyStr(this.attr(es, st.field))}, bytes(${bytes}), ${sizeAttr}, ${fit}, lambda: ${cls}.__new__(${cls}))`
    );
    this.st.overrides.set(st.array, local);
  }
}

/** `_rt.need`'s field list: attribute names, or `(attribute, name)` when they differ. */
function needList(fields: { attr: string; name: string }[]): string {
  return pyTuple(
    fields.map(f => (f.attr === f.name ? pyStr(f.attr) : `(${pyStr(f.attr)}, ${pyStr(f.name)})`))
  );
}

function primWrite(p: string, value: string, le: string): string {
  if (p === "u8") return `_w.u8(${value})`;
  if (p === "u16" || p === "u32" || p === "u64") return `_w.${p}(${value}, ${le})`;
  return `_w.prim(${pyStr(p)}, ${value}, ${le})`;
}

// ── layout literals ─────────────────────────────────────────────────────────

/** How `layoutLiteral` turns a layer argument into code: alignments and pad counts. */
type LayoutArg = (e: IrExpr, what: "align" | "pad") => string;

/** A constant that `_rt.layout_align` / `_rt.layout_pad` would reject (checked on write). */
function badConst(v: number, what: "align" | "pad"): boolean {
  return (what === "align" && v < 1) || (what === "pad" && v < 0);
}

const constLayoutArg: LayoutArg = (e, what) => {
  const v = literalInt(e);
  if (v === undefined || badConst(v, what))
    throw new Error("layout item layers must have valid constant arguments");
  return String(v);
};

/**
 * True if a layout's layer arguments are evaluated when the struct is written (they read fields,
 * parameters or `$index`; a constant alignment below 1 is a `RANGE` error on write too).
 */
function layoutIsDynamic(items: readonly IrLayoutItem[]): boolean {
  let dynamic = false;
  layoutLiteral(items, (e, what) => {
    const v = literalInt(e);
    if (v === undefined || badConst(v, what)) dynamic = true;
    return "0";
  });
  return dynamic;
}

/**
 * Layout items as a Python literal: `((path, layers), …)` where a path is `"this"` or a tuple of
 * field names (`"*"` for `[*]`) and layers are `(kind, n)`, or `(kind, n, True)` for an
 * alignment from the file start. `arg` compiles each layer argument (by default constants only).
 */
function layoutLiteral(items: readonly IrLayoutItem[], arg: LayoutArg = constLayoutArg): string {
  const parts = items.map(it => {
    const path =
      it.path === "this"
        ? `"this"`
        : pyTuple(it.path.map(seg => (seg.kind === "each" ? `"*"` : pyStr(seg.name))));
    const layers: string[] = [];
    for (const l of it.layers) {
      if (l.kind === "align" || l.kind === "alignEnd") {
        const tail = l.from === "file" ? ", True" : "";
        layers.push(`(${pyStr(l.kind)}, ${arg(l.to, "align")}${tail})`);
      } else if (l.kind === "padBefore" || l.kind === "padAfter") {
        layers.push(`(${pyStr(l.kind)}, ${arg(l.count, "pad")})`);
      }
    }
    return `(${path}, ${pyTuple(layers)})`;
  });
  return pyTuple(parts);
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

/** `offsets(items)`: the list of `items`' element placeables (None for a null element). */
function offsetsVar(field: string): string {
  return `_ol_${field.replace(/[^A-Za-z0-9_]/g, "_")}`;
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
