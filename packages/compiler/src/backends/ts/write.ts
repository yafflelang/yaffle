/**
 * Writer emitter: one `write_X` function per struct (plus `writeAsync_X` for async structs),
 * relocation-style code over `$rt.Writer` following docs/IR.md §3 and §4.
 *
 * Derived values are evaluated where they are written when they depend only on values; values
 * that depend on sizes, positions or encodings are written as placeholders and computed by
 * fixups after layout. References to a derived field inline its `derive` expression.
 */
import type {
  IrBitField,
  IrBits,
  IrCheck,
  IrExpr,
  IrField,
  IrFill,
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
  boundStructLayers,
  flatFields,
  usesElementSizes,
  visitStruct,
  visitType
} from "../../ir/walk.ts";
import { Code, group, ident, prop, slotKey, str, ungroup } from "./code.ts";
import { ExprCompiler, formatInt, type CExpr, type ExprCtx } from "./expr.ts";
import {
  Model,
  allMembers,
  decodedSizeLayer,
  fieldValueTypeOf,
  forEachDerive,
  forEachExtentRef,
  forEachLayoutArg,
  forEachReadExpr,
  isOneWay,
  layoutUsesIndex,
  literalInt,
  primIsBig,
  someExpr,
  stripLayers,
  usesCount,
  usesIndex,
  valueTypeOf,
  walkExpr,
  type FieldRef,
  type Frame,
  type LayoutArgKind
} from "./model.ts";
import type { ModuleCtx } from "./module.ts";
import type { TypeEmitter } from "./types.ts";

interface WCtx {
  s: IrStruct;
  endian: string;
  le: string;
  async: boolean;
  index: string;
  count: string;
  depth: number;
  it?: { code: string; type: IrValueType } | undefined;
  lambdas?: Map<string, string> | undefined;
  /** Inside a fixup closure: positions and sizes are final. */
  deferred: boolean;
  slot: string;
  /** Extent variable of the field being written (stage recording). */
  extent?: string | undefined;
  /** Field name being written (for placeable names). */
  fieldName: string;
  /** The value inside the current layers (codec reuse key). */
  reuse?: string | undefined;
  /** The struct value being written, which also keys codec reuse (by slot and indices). */
  owner?: string | undefined;
  /** Code of `$offset` (deferred checks capture the position where the field started). */
  offsetCode?: string | undefined;
  /** Code of `$end` (deferred checks: the end of the finished region). */
  endCode?: string | undefined;
  /** Array local being written (for self-prefix references). */
  selfArray?: { name: string; local: string; sizes?: string | undefined } | undefined;
  /** The conditional branches being written (which declaration a field name means). */
  scope?: readonly Frame[] | undefined;
  /** Inside a codec's decoded region (finished before the layers around the codec). */
  inCodec?: boolean | undefined;
}

type DeriveClass = "value" | "size" | "position" | "ref" | "content";

interface PreEncodedInfo {
  data: string;
  outerSizes: IrLayer[];
  cond?: string | undefined;
  innerExtents?: string[] | undefined;
}

interface StructState {
  /** Fields (or "this") whose extent the struct's expressions use. */
  extents: Set<string>;
  /** Arrays placed element-wise whose element placeables `offsets()` reads. */
  offsetLists: Set<string>;
  /** Array nesting depth reached (path index variables `$i0`, `$i1`, …). */
  maxDepth: number;
  /** Derived fields being inlined (cycle detection). */
  inlining: string[];
  /** Fields whose value is a local computed earlier (stream pieces). */
  overrides: Map<string, string>;
  /** Pre-encoded fields/blocks (measured by earlier variable-width fields). */
  preEncoded: Map<IrMember, PreEncodedInfo>;
}

/** A value type holding struct values (a struct, or arrays or nullables of them). */
function holdsStruct(t: IrValueType): boolean {
  if (t.kind === "struct") return true;
  if (t.kind === "array") return holdsStruct(t.element);
  if (t.kind === "nullable") return holdsStruct(t.inner);
  return false;
}

/** The context inside branch `branch` of a conditional block or switch. */
function inBranch<C extends { scope?: readonly Frame[] | undefined }>(
  ctx: C,
  member: IrMember,
  branch: number
): C {
  return { ...ctx, scope: [...(ctx.scope ?? []), { member, branch }] };
}

function freshState(): StructState {
  return {
    extents: new Set(),
    offsetLists: new Set(),
    maxDepth: 0,
    inlining: [],
    overrides: new Map(),
    preEncoded: new Map()
  };
}

function rootCtx(s: IrStruct, async: boolean, slot: string, fieldName: string): WCtx {
  return {
    s,
    endian: "endian",
    le: "$le",
    async,
    index: "-1",
    count: "-1",
    depth: 0,
    deferred: false,
    slot,
    fieldName
  };
}

/** `(head) => $rt.encodeWith(($w) => { prelude; body })`. */
function encoderFn(head: string, prelude: readonly string[], body: Code): string {
  const out = new Code();
  out.line(`${head} =>`);
  out.indent(() => {
    out.line("$rt.encodeWith(($w) => {");
    out.indent(() => {
      for (const l of prelude) out.line(l);
      out.append(body);
    });
    out.line("})");
  });
  return out.toString();
}

export class WriteEmitter {
  readonly model: Model;
  readonly x: ExprCompiler;
  readonly types: TypeEmitter;
  readonly mod: ModuleCtx;
  private st!: StructState;
  private code!: Code;
  private readonly classMemo = new Map<FieldRef, DeriveClass>();

  constructor(model: Model, x: ExprCompiler, types: TypeEmitter, mod: ModuleCtx) {
    this.model = model;
    this.x = x;
    this.types = types;
    this.mod = mod;
  }

  /**
   * The struct's layout items as a hoisted constant, or "undefined" when it has none or when they
   * read fields (the struct's writer then sets them per instance on its `LStruct`, which the
   * layout engine prefers over the region's).
   */
  layoutConst(s: IrStruct): string {
    if (!s.layout || !s.layout.length || !layoutIsConstant(s.layout)) return "undefined";
    return this.mod.hoist(
      `${layoutLiteral(s.layout, constantLayoutArg)} as const`,
      `layout_${ident(s.name)}_`
    );
  }

  /**
   * Layout items that read fields as a TS expression evaluated in the struct's
   * write context (fields, params, `$index`), like its computed fields; undefined if constant.
   */
  private dynamicLayout(s: IrStruct, ctx: WCtx): string | undefined {
    if (!s.layout || !s.layout.length || layoutIsConstant(s.layout)) return undefined;
    return layoutLiteral(s.layout, (e, what) => {
      const v = literalInt(e);
      if (v !== undefined && v >= (what === "align" ? 1 : 0)) return `${v}`;
      const c = this.expr(e, ctx);
      return what === "align" ? `$rt.layoutAlign(${c.code})` : `$rt.len(${c.code}, "padding")`;
    });
  }

  /**
   * Encodes an arbitrary expression's value as bytes for generalized `sizeof`/`bytesof`/`encode`.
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
    const saved = { code: this.code, st: this.st };
    this.st = freshState();
    const inner = new Code();
    this.code = inner;
    const target = plain ? stripLayers(t) : t;
    const lambdas = new Map<string, string>();
    if (scope)
      visitType(target, {
        expr: x => {
          if (x.kind === "lambdaParam") lambdas.set(x.name, scope.lambda(x.name));
        }
      });
    const ctx: WCtx = {
      ...rootCtx(s, false, "", ""),
      endian,
      le,
      ...(scope ? { index: scope.builtin("index"), count: scope.builtin("count"), lambdas } : {})
    };
    try {
      this.write(target, "$val", ctx);
    } finally {
      this.code = saved.code;
      this.st = saved.st;
    }
    const body = new Code();
    body.line(`(($val: ${this.types.type(target, "in")}) => $rt.encodeWith(($w) => {`);
    body.indent(() => body.append(inner));
    body.line(`}))(${valCode})`);
    return body.toString();
  }

  emitStruct(out: Code, s: IrStruct, async: boolean): void {
    const name = this.model.structName(s.id);
    this.st = freshState();
    collectExtents(s, this.st.extents);
    collectOffsetLists(s, this.st.offsetLists);
    const hasL = this.model.membersHavePlaceables(s.members);
    const body = new Code();
    this.code = body;
    const ctx = { ...rootCtx(s, async, name, ""), index: "$index", count: "$count", owner: "$v" };
    this.emitStreamPrepass(s, ctx);
    this.emitMembers(s.members, ctx, hasL ? "$L" : undefined);
    const dynLayout = hasL ? this.dynamicLayout(s, ctx) : undefined;

    // struct-typed parameters get what the caller writes: an input value (a parse result works too)
    const params = s.params.map(
      p => `${ident(p.name)}: ${this.types.valueType(p.type, holdsStruct(p.type) ? "in" : "out")}`
    );
    const fn = async ? `writeAsync_${name}` : `write_${name}`;
    const exported = !s.base && hasL;
    const ret = exported ? "$rt.LStruct" : "void";
    out.block(
      `export ${async ? "async " : ""}function ${fn}($w: $rt.Writer, $in: ${name}Input${params.map(p => ", " + p).join("")}): ${async ? `Promise<${ret}>` : ret}`,
      () => {
        if (s.params.some(p => p.origin === "endian")) out.line(`const $le = endian === "le";`);
        const fills = this.memberFills(s, ctx);
        out.line(`${fills.length ? "let" : "const"} $v = $in as unknown as ${name}$W;`);
        const req = this.requiredFields(s.members);
        out.line(`$rt.need($v, [${req.map(str).join(", ")}]);`);
        // members of other structs this one fills in (B4), before anything reads them
        for (const l of fills) out.line(l);
        if (usesIndex(s) || (dynLayout && layoutUsesIndex(s.layout!)))
          out.line(`const $index = $w.index;`);
        if (usesCount(s)) out.line(`const $count = $w.count;`);
        const emitBody = (): void => {
          if (s.base) {
            // A base's `@alignEnd` pads its whole region, after its targets.
            for (const l of s.layers) {
              if (l.kind === "alignEnd") out.line(`${this.regionAlignEnd(l, ctx)};`);
            }
          }
          if (hasL) out.line(`const $L = new $rt.LStruct(${this.layoutConst(s)});`);
          for (const f of this.st.extents) {
            if (f === "this") {
              // `sizeof(this)` / `offsetof(this)`: the struct itself (a base: its whole region).
              out.line(`const $x_this_ = ${s.base ? "$w.regionExtent()" : "$w.extent()"};`);
            } else out.line(`let $x_${ident(f)}!: $rt.Extent;`);
          }
          for (const f of this.st.offsetLists)
            // (null: an element of a `@nullable` pointer array left out)
            out.line(`const ${offsetsVar(f)}: ($rt.Placeable | null)[] = [];`);
          out.line(`let $f = "";`);
          for (let i = 0; i < this.st.maxDepth; i++) out.line(`let $i${i} = -1;`);
          const idx = Array.from({ length: this.st.maxDepth }, (_, i) => `, $i${i}`).join("");
          // The frame lets fixups that run after layout report this struct's path.
          out.line(`$w.enter(() => [$f${idx}]);`);
          out.chain([
            [
              "try",
              () => {
                out.append(body);
                if (this.st.extents.has("this") && !s.base) out.line(`$w.close($x_this_);`);
                if (dynLayout) {
                  // Item arguments read the struct's fields, once all of them are written.
                  out.line(`$f = "";`);
                  out.line(`$L.layout = ${dynLayout};`);
                }
              }
            ],
            ["catch ($e)", () => out.line(`$rt.rethrowAt($e, $f${idx});`)],
            ["finally", () => out.line(`$w.leave();`)]
          ]);
          if (hasL) out.line("return $L;");
        };
        if (s.base) {
          const call = async ? "await $w.baseAsync" : "$w.base";
          out.line(`${call}(${this.layoutConst(s)}, ${async ? "async " : ""}() => {`);
          out.indent(emitBody);
          out.line(`}, $in);`);
        } else emitBody();
      }
    );
  }

  /** Emits the write of a root struct (params are locals); returns the layout entry or null. */
  rootWrite(out: Code, s: IrStruct, value: string, async: boolean): string | null {
    this.st = freshState();
    this.code = out;
    const ctx = rootCtx(s, async, this.model.structName(s.id), "");
    const args: IrExpr[] = s.params.map(p => ({ kind: "param", name: p.name, type: p.type }));
    if (!s.base) {
      // The root is its file's base: `@alignEnd` pads the whole region, after the targets.
      const ends = s.layers.filter(l => l.kind === "alignEnd");
      for (const l of ends) {
        if (l.kind === "alignEnd") out.line(`${this.regionAlignEnd(l, ctx)};`);
      }
      if (ends.length) {
        return this.struct(
          s.id,
          args,
          value,
          ctx,
          s.layers.filter(l => l.kind !== "alignEnd")
        );
      }
    }
    return this.struct(s.id, args, value, ctx);
  }

  /**
   * A view patch encoder for a scalar field: `($val, $v, ...params) => bytes`, or undefined if the
   * field's encoding depends on sizes, positions or targets (then setting it is structural).
   */
  encoderFor(s: IrStruct, name: string, decl?: FieldRef): string | undefined {
    const fr = decl ?? this.model.field(s, name);
    if (!fr) return undefined;
    const f = fr.field;
    if (f && (f.placement || f.from || f.virtual || !patchableType(f.type))) return undefined;
    const sname = this.model.structName(s.id);
    const ctx = { ...rootCtx(s, false, `${sname}.${name}`, name), scope: fr.frames };
    let valType = "";
    const body = this.encoderBody(() => {
      if (f) {
        valType = this.types.fieldType(f, "in");
        const checks = f.deriveKind === "constant" ? [] : f.checks.filter(ch => !ch.strictOnly);
        this.emitWriteChecks(checks, "$val", valueTypeOf(this.model, f.type), ctx, "CHECK");
        return !this.write(f.type, "$val", ctx);
      }
      const bits = [...allMembers(s.members)].find(
        (m): m is IrBits => m.kind === "bits" && m.fields.includes(fr.bit!)
      );
      if (!bits) return false;
      valType = this.types.type(fr.bit!.type, "in");
      this.emitBits(bits, ctx);
      return true;
    });
    if (!body) return undefined;
    const params = s.params.map(p => `, ${ident(p.name)}: ${this.types.valueType(p.type, "out")}`);
    const prelude = s.params.some(p => p.origin === "endian")
      ? [`const $le = endian === "le";`]
      : [];
    prelude.push(`let $f = ${str(name)};`, `void $f;`);
    return encoderFn(`($val: ${valType}, $v: ${sname}$W${params.join("")})`, prelude, body);
  }

  /** Encoder for one element of a lazy scalar array (uses the scan function's `$le`). */
  elementEncoder(s: IrStruct, t: IrType): string | undefined {
    if (!patchableType(t) || t.kind === "transform") return undefined;
    const ctx = rootCtx(s, false, "", "");
    const body = this.encoderBody(() => !this.write(t, "$val", ctx));
    return body && encoderFn(`($val: ${this.types.type(t, "in")})`, [], body);
  }

  /**
   * The code `emit` writes with a fresh struct state, or undefined if it returned false, threw, or
   * needed extents (sizes or positions).
   */
  private encoderBody(emit: () => boolean): Code | undefined {
    const saved = { code: this.code, st: this.st };
    this.st = freshState();
    const body = new Code();
    this.code = body;
    try {
      return emit() && !this.st.extents.size ? body : undefined;
    } catch {
      return undefined;
    } finally {
      this.code = saved.code;
      this.st = saved.st;
    }
  }

  /** Checks that the input has the fields a conditional branch requires. */
  private needBranchFields(ms: readonly IrMember[]): void {
    const req = this.requiredFields(ms);
    if (req.length) this.code.line(`$f = "";`).line(`$rt.need($v, [${req.map(str).join(", ")}]);`);
  }

  private emitBranch(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
    this.needBranchFields(ms);
    this.emitMembers(ms, ctx, L);
  }

  /**
   * Whether the input takes the then-branch of a conditional block, from the fields it gives
   * (for conditions only known after writing): any input field of the then-branch, else none of
   * the else-branch's.
   */
  private branchPresence(m: Extract<IrMember, { kind: "block" }>): string {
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
      names.map(n => `${prop("$v", n)} !== undefined`).join(" || ");
    const then = inputs(m.members);
    if (then.length) return group(present(then));
    const els = inputs(m.else ?? []);
    return els.length ? `!(${present(els)})` : "true";
  }

  /** Required input fields of the unconditional part of a member list. */
  requiredFields(ms: readonly IrMember[]): string[] {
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

  // ── derive classification ─────────────────────────────────────────────────

  deriveClass(
    s: IrStruct,
    e: IrExpr,
    seen: string[] = [],
    scope: readonly Frame[] = []
  ): DeriveClass {
    let cls: DeriveClass = "value";
    const bump = (c: DeriveClass): void => {
      const rank = { value: 0, size: 1, position: 2, ref: 3, content: 4 };
      if (rank[c] > rank[cls]) cls = c;
    };
    const isRefField = (name: string): boolean => {
      for (const f of this.model.fieldsNamed(s, name, scope)) {
        if (f.field?.placement?.ownership === "ref") return true;
        const arr = f.field && stripLayers(f.field.type);
        if (arr?.kind === "array" && arr.elementPlacement?.ownership === "ref") return true;
      }
      return false;
    };
    walkExpr(e, x => {
      if (x.kind === "call" && x.callee.kind === "builtin") {
        if (x.argType) return;
        const n = x.callee.name;
        if (n === "sizeof" || n === "encodedSize") bump("size");
        else if (n === "offsetof" || n === "offsets") {
          const a = x.args[0];
          if (a?.kind === "field" && isRefField(a.name)) bump("ref");
          else bump("position");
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
    const s = ctx.s;
    return {
      mode: "write",
      field: (name, type) => {
        if (ctx.selfArray?.name === name) return this.x.typed(ctx.selfArray.local, type);
        return this.fieldRef(name, type, ctx);
      },
      given: name => `(${prop("$v", name)} !== undefined)`,
      elementSizes: name => {
        if (ctx.selfArray?.name !== name || !ctx.selfArray.sizes)
          throw new Error(`elementSizes(${name}) outside its array`);
        return ctx.selfArray.sizes;
      },
      param: (name, type) => {
        const p = s.params.find(q => q.name === name);
        if (p?.origin === "endian" || name === "endian") return { code: ctx.endian, repr: "other" };
        return this.x.typed(ident(name), type);
      },
      it: type => {
        if (!ctx.it) throw new Error("`it` used outside a check or transform");
        return this.x.typed(ctx.it.code, ctx.it.type ?? type);
      },
      lambda: name => ctx.lambdas?.get(name) ?? ident(name),
      builtin: name => {
        if (name === "offset") return ctx.offsetCode ?? "$w.position";
        if (name === "end")
          return ctx.endCode ?? '$rt.fail("DERIVE", "$end is not available on write")';
        if (name === "count") return ctx.count;
        return ctx.index;
      },
      encodeExpr: (valCode, t, plain, scope) =>
        this.exprEncoder(ctx.s, t, valCode, ctx.endian, ctx.le, plain, scope),
      sizeof: f => `${this.extentVar(f)}.size`,
      offsetof: f => `${this.extentVar(f)}.pos`,
      encodedSize: (f, k) => `${this.extentVar(f)}.stage(${k})`,
      bytesof: f => `${this.extentVar(f)}.bytes()`,
      encode: f => `${this.extentVar(f)}.plainBytes()`,
      offsets: f => offsetsVar(f),
      externFn: id => this.mod.extern(id),
      hoist: (code, hint) => this.mod.hoist(code, hint),
      fieldType: name => this.model.field(s, name, ctx.scope)?.field?.type
    };
  }

  /**
   * The input of a declaration of a name declared in several branches: the value converted from
   * JSON as this declaration when its type differs from the others' (`$rt.declValue`).
   */
  private declInput(s: IrStruct, f: IrField): string {
    const di = this.model.declIndex(s, f);
    return di === undefined ? prop("$v", f.name) : `$rt.declValue($v, ${str(f.name)}, ${di})`;
  }

  private extentVar(f: string): string {
    if (!this.st.extents.has(f)) this.st.extents.add(f);
    return `$x_${ident(f)}`;
  }

  /** A field reference in the write context: input value, or the inlined derive. */
  fieldRef(name: string, type: IrValueType, ctx: WCtx): CExpr {
    const override = this.st.overrides.get(name);
    if (override) return this.x.typed(override, type);
    const f = this.model.field(ctx.s, name, ctx.scope ?? []);
    if (!f) throw new Error(`unknown field ${name} in ${ctx.s.name}`);
    const input = f.field ? f.field.input : f.bit!.input;
    const derive = f.field ? f.field.derive : f.bit!.derive;
    const hidden = f.field?.hidden ?? false;
    const inputCode = (): CExpr => {
      // a name declared in several branches has the union of their types in `$v`
      const code =
        f.field && this.model.fieldsNamed(ctx.s, name).length > 1
          ? `(${this.declInput(ctx.s, f.field)} as ${this.types.fieldType(f.field, "in")})`
          : prop("$v", name);
      const c = this.x.typed(code, type);
      if (c.repr === "big") return { ...c, code: `$rt.big(${code})` };
      return c;
    };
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
    // an optional input's derive reads `it` where nothing measures the field: the input is
    // required there (IR.md §3.1)
    const it =
      input === "optional"
        ? { code: `$rt.req(${prop("$v", name)}, ${str(name)})`, type }
        : undefined;
    const raw = this.x.compile(derive, this.exprCtx({ ...ctx, it }));
    this.st.inlining.pop();
    // the formula's value as the field holds it (`u8 lens[2] = map(…)`: numbers, not bigints)
    const conv = this.x.toType(raw, derive.type, type);
    const d = conv === raw.code ? raw : this.x.typed(conv, type);
    if (input === "optional") {
      const i = inputCode();
      if (d.repr === "big" || i.repr === "big") {
        return {
          code: `(${prop("$v", name)} !== undefined ? ${this.x.asBig(i)} : ${this.x.asBig(d)})`,
          repr: "big",
          range: d.range ?? i.range!
        };
      }
      return { ...d, code: `(${prop("$v", name)} !== undefined ? ${i.code} : ${d.code})` };
    }
    return d;
  }

  /** B4: statements filling in the members of field values the input leaves out. */
  private memberFills(s: IrStruct, ctx: WCtx): string[] {
    const out: string[] = [];
    for (const f of flatFields(s.members)) {
      if (!("memberFills" in f) || !f.memberFills?.length) continue;
      for (const fill of f.memberFills) {
        let t = stripLayers(f.type);
        if (fill.each && t.kind === "array") t = stripLayers(t.element);
        if (t.kind !== "struct") continue;
        const m = this.model
          .struct(t.struct)
          .members.find((x): x is IrField => x.kind === "field" && x.name === fill.member);
        const mt = m && valueTypeOf(this.model, m.type);
        const v = this.expr(fill.value, ctx);
        const cur = prop("$v", f.name);
        // numbers or bigints, as the member holds them
        const conv = mt?.kind === "int" && mt.bits > 48 ? "BigInt" : "Number";
        const code = fill.each
          ? `$rt.fillEach(${cur}, ${str(fill.member)}, () => Array.from(${v.code} as ArrayLike<number | bigint>, x => ${conv}(x)))`
          : `$rt.fillMember(${cur}, ${str(fill.member)}, () => ${mt ? this.x.to(v, mt) : v.code})`;
        out.push(`$v = { ...$v, ${JSON.stringify(f.name)}: ${code} } as typeof $v;`);
      }
    }
    return out;
  }

  expr(e: IrExpr, ctx: WCtx): CExpr {
    return this.x.compile(e, this.exprCtx(ctx));
  }

  len(e: IrExpr, ctx: WCtx): string {
    return this.x.asLen(this.expr(e, ctx));
  }

  num(e: IrExpr, ctx: WCtx): string {
    return this.x.asOffset(this.expr(e, ctx));
  }

  // ── members ───────────────────────────────────────────────────────────────

  emitMembers(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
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
          const pe = this.st.preEncoded.get(m);
          if (pe) {
            const emitPre = (bctx: WCtx): void => {
              const runInner = (_ictx: WCtx): string | null => {
                const ps = c.fresh("$ps");
                c.line(`const ${ps} = $w.offset;`);
                c.line(`$w.raw(${pe.data}${pe.cond ? "!" : ""});`);
                for (const ex of pe.innerExtents ?? [])
                  c.line(
                    `if (${ex}) $w.rebindExtent(${ex}, ${ps} + ${ex}.start, ${ps} + ${ex}.end);`
                  );
                return null;
              };
              if (pe.outerSizes.length) {
                this.emitLayers(
                  pe.outerSizes,
                  pe.outerSizes.length - 1,
                  bctx,
                  runInner,
                  "",
                  undefined
                );
              } else runInner(bctx);
            };
            if (m.condition) {
              const parts: [string, () => void][] = [
                [
                  `if (${pe.cond})`,
                  () => {
                    this.needBranchFields(m.members);
                    emitPre(inBranch(ctx, m, 0));
                  }
                ]
              ];
              const els = m.else;
              if (els) parts.push(["else", () => this.emitBranch(els, inBranch(ctx, m, 1), L)]);
              c.chain(parts);
            } else {
              c.block("", () => emitPre(ctx));
            }
            break;
          }
          const body = (bctx: WCtx = ctx): void => {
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
                `if (${ungroup(cond)})`,
                () => {
                  this.needBranchFields(m.members);
                  body(inBranch(ctx, m, 0));
                }
              ]
            ];
            const els = m.else;
            if (els) parts.push(["else", () => this.emitBranch(els, inBranch(ctx, m, 1), L)]);
            c.chain(parts);
          } else c.block("", () => body());
          break;
        }
        case "switch": {
          const d = c.fresh("$d");
          const disc = this.expr(m.discriminant, ctx);
          c.line(`const ${d} = ${disc.code};`);
          const dExpr: CExpr = { ...disc, code: d };
          const branch = (members: readonly IrMember[], i: number): void =>
            this.emitBranch(members, inBranch(ctx, m, i), L);
          const parts: [string, () => void][] = [];
          for (const [i, cs] of m.cases.entries()) {
            const conds = cs.values.map(v =>
              this.x.switchCaseCond(dExpr, v, m.discriminant.type, this.exprCtx(ctx))
            );
            parts.push([
              `${parts.length ? "else if" : "if"} (${conds.join(" || ")})`,
              () => branch(cs.members, i)
            ]);
          }
          const def = m.default;
          const last = def
            ? () => branch(def, m.cases.length)
            : () => c.line(`$rt.fail("CHECK", \`no case matches \${String(${d})}\`);`);
          if (parts.length) c.chain([...parts, ["else", last]]);
          else if (def) c.block("", last);
          else last();
          break;
        }
      }
    }
  }

  private blockCondExpr(m: Extract<IrMember, { kind: "block" }>, ctx: WCtx): string {
    const c = this.code;
    if (someExpr(m.condition!, e => e.kind === "builtinValue" && e.name === "end")) {
      const taken = c.fresh("$taken");
      c.line(`const ${taken} = ${this.branchPresence(m)};`);
      const dctx = this.deferredCtx(ctx);
      const cond = this.expr(m.condition!, dctx).code;
      c.line(
        `$w.deferCheck(() => { if (${group(cond)} !== ${taken}) $rt.fail("DERIVE", ${str("a condition on $end disagrees with the fields given")}); });`
      );
      return taken;
    }
    return this.expr(m.condition!, ctx).code;
  }

  /**
   * Pre-encodes any fields or blocks marked `preEncode` (measured by earlier variable-width
   * fields, such as a `uleb128` `@size` length) before those earlier fields are evaluated.
   */
  private preEncodeMembers(ms: readonly IrMember[], ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    const splitTrailingSizes = (layers: readonly IrLayer[]) => {
      let cut = layers.length;
      while (cut > 0) {
        const l = layers[cut - 1]!;
        if (l.kind === "size" && this.deriveClass(ctx.s, l.size, [], ctx.scope) !== "value") {
          cut--;
        } else break;
      }
      return {
        innerLayers: layers.slice(0, cut),
        outerSizes: layers.slice(cut)
      };
    };
    for (const m of ms) {
      if (m.kind === "field" && m.preEncode && !m.from && !m.virtual) {
        const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${m.name}`, fieldName: m.name };
        const ext = this.st.extents.has(m.name) ? `$x_${ident(m.name)}` : undefined;
        const vt = valueTypeOf(this.model, m.type);
        const redeclared = this.model.fieldsNamed(ctx.s, m.name).length > 1;
        const inType = redeclared ? this.types.fieldType(m, "in") : undefined;
        const own = inType ? `(${this.declInput(ctx.s, m)} as ${inType})` : prop("$v", m.name);
        let value = own;
        const override = this.st.overrides.get(m.name);
        if (override) value = override;
        else if (m.input === "required" && !m.hidden) {
          value =
            m.derive && usesIt(m.derive) ? this.x.to(this.fieldRef(m.name, vt, fctx), vt) : own;
          if (isOneWay(m.type) && value === own) {
            const raw = prop("$v", m.name);
            value = `($rt.rawInput($v, ${str(m.name)}, ${raw}) as ${inType ?? `typeof ${raw}`})`;
          }
        } else if (m.derive) {
          value = this.x.to(this.fieldRef(m.name, vt, fctx), vt);
        }
        const checks = m.deriveKind === "constant" ? [] : m.checks.filter(ch => !ch.strictOnly);
        if (checks.length || /[^A-Za-z0-9_$.]/.test(value)) {
          const tmp = c.fresh("$val");
          c.line(`const ${tmp} = ${value};`);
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
        if (ext) c.line(`${ext} = $w.pendingExtent();`);
        const body = this.inClosure(() => this.write(innerType, value, { ...fctx, extent: ext }));
        const pre = c.fresh("$pre");
        c.line(`$f = ${str(m.name)};`);
        c.line(
          `const ${pre} = ${ctx.async ? "await $w.subRegionAsync" : "$w.subRegion"}(undefined, ${ctx.async ? "async " : ""}() => ${body});`
        );
        if (ext) c.line(`$w.setPreEncoded(${ext}, ${pre});`);
        this.st.preEncoded.set(m, { data: pre, outerSizes });
      } else if (m.kind === "block" && m.preEncode) {
        const split = splitTrailingSizes(m.layers);
        const innerLayers = split.innerLayers;
        const outerSizes = split.outerSizes;
        const pre = c.fresh("$pre");
        const cond = m.condition ? this.blockCondExpr(m, ctx) : undefined;
        const bctx = m.condition ? inBranch(ctx, m, 0) : ctx;
        const innerExts = new Set<string>();
        for (const sub of allMembers(m.members)) {
          if (sub.kind === "field" && this.st.extents.has(sub.name))
            innerExts.add(`$x_${ident(sub.name)}`);
        }
        const subCall = (): string => {
          const body = this.inClosure(() => {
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
          return `${ctx.async ? "await $w.subRegionAsync" : "$w.subRegion"}(undefined, ${ctx.async ? "async " : ""}() => ${body})`;
        };
        let condCode = cond;
        if (condCode) {
          const cv = c.fresh("$c");
          c.line(`const ${cv} = ${group(condCode)};`);
          condCode = cv;
          c.line(`let ${pre}: Uint8Array | undefined;`);
          c.block(`if (${cv})`, () => {
            this.needBranchFields(m.members);
            c.line(`${pre} = ${subCall()};`);
          });
        } else {
          c.line(`const ${pre} = ${subCall()};`);
        }
        this.st.preEncoded.set(m, {
          data: pre,
          outerSizes,
          cond: condCode,
          innerExtents: [...innerExts]
        });
      }
    }
  }

  /** The value written for a field: input, or derive (immediately or as a fixup). */
  emitField(f: IrField, ctx: WCtx, L: string | undefined): void {
    const c = this.code;
    if (f.from) {
      // Encoded by the stream prepass into its source fields; takes no space here.
      return;
    }
    const fname = f.name.startsWith("_ptr_") ? f.name.slice(5) : f.name;
    const pe = this.st.preEncoded.get(f);
    if (pe) {
      c.line(`$f = ${str(fname)};`);
      const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, fieldName: f.name };
      const ext = this.st.extents.has(f.name) ? `$x_${ident(f.name)}` : undefined;
      const rs = ext ? c.fresh("$ps") : undefined;
      if (rs) c.line(`const ${rs} = $w.offset;`);
      if (pe.outerSizes.length) {
        this.emitLayers(
          pe.outerSizes,
          pe.outerSizes.length - 1,
          fctx,
          () => {
            c.line(`$w.raw(${pe.data});`);
            return null;
          },
          fctx.slot,
          ext
        );
      } else {
        c.line(`$w.raw(${pe.data});`);
      }
      if (ext && rs) c.line(`$w.rebindExtent(${ext}, ${rs}, $w.offset);`);
      return;
    }
    c.line(`$f = ${str(fname)};`);
    const fctx: WCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, fieldName: f.name };
    if (f.virtual) {
      this.emitVirtual(f, fctx);
      return;
    }
    const ext = this.st.extents.has(f.name) ? `$x_${ident(f.name)}` : undefined;
    const vt = fieldValueTypeOf(this.model, f);
    let value: string;
    let deferredClass: DeriveClass = "value";
    const override = this.st.overrides.get(f.name);
    // A name declared in several branches has the union of their types in `$v`.
    const redeclared = this.model.fieldsNamed(ctx.s, f.name).length > 1;
    const inType = redeclared ? this.types.fieldType(f, "in") : undefined;
    const own = inType ? `(${this.declInput(ctx.s, f)} as ${inType})` : prop("$v", f.name);
    if (override) value = override;
    else if (f.input === "required" && !f.hidden) {
      // `u8 flags = it | 0x80`: the input is normalized by the formula on write.
      value = f.derive && usesIt(f.derive) ? this.x.to(this.fieldRef(f.name, vt, fctx), vt) : own;
      // A normalizing formula that measures sizes, positions or content is computed after layout.
      // (A value of variable size can't wait for layout: it is computed where it is written.)
      if (f.derive && usesIt(f.derive) && this.deferrable(f.type, f.derive, ctx))
        deferredClass = this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!);
      // One-way transforms take the raw value: a parse result or a view holds the transformed
      // one and remembers the raw value it was read from.
      if (isOneWay(f.type) && value === own) {
        const raw = prop("$v", f.name);
        value = `($rt.rawInput($v, ${str(f.name)}, ${raw}) as ${inType ?? `typeof ${raw}`})`;
      }
    } else if (f.derive) {
      const cls = this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!);
      deferredClass = this.deferrable(f.type, f.derive, ctx) ? cls : "value";
      if (f.input === "optional" && deferredClass !== "value") {
        // Use the input when given, else compute after layout.
        const present = `${prop("$v", f.name)} !== undefined`;
        c.block(`if (${present})`, () => this.emitFieldValue(f, own, fctx, L, ext, "value"));
        c.block("else", () => {
          // `it` where nothing measures the field: the input is required there
          const it = { code: `$rt.req(${prop("$v", f.name)}, ${str(f.name)})`, type: vt };
          const d = this.expr(f.derive!, { ...fctx, it });
          this.emitFieldValue(f, this.x.to(d, vt), fctx, L, ext, deferredClass);
        });
        return;
      }
      const d = this.fieldRef(f.name, vt, fctx);
      value = this.x.to(d, vt);
    } else value = own;
    this.emitFieldValue(f, value, fctx, L, ext, deferredClass);
  }

  /**
   * `virtual u40 size = (sizeHigh << 32) | sizeLow`: no bytes. The value comes from
   * the input (or its default); the fields it is computed from derive themselves from it. Here the
   * value is validated and the read expression must give it back (DERIVE otherwise).
   */
  private emitVirtual(f: IrField, ctx: WCtx): void {
    const c = this.code;
    const vt = valueTypeOf(this.model, f.type);
    // derived from a size or position (`virtual u8 next = nextHigh * 4` used `at next`): the
    // value and its checks come after layout (an optional input: when the input leaves it out)
    if (f.derive && f.input !== "required") {
      const cls = this.fieldClass(ctx.s, this.model.field(ctx.s, f.name, ctx.scope ?? [])!);
      if (cls !== "value") {
        const later = (): void => {
          const body = this.closureOf(() => {
            this.emitVirtualChecks(f, vt, { ...this.deferredCtx(ctx), deferred: true }, true);
            return "undefined";
          });
          c.line(`$w.deferCheck(() => ${body}, ${cls === "content" ? 2 : cls === "ref" ? 1 : 0});`);
        };
        if (f.input === "optional") {
          c.block(`if (${prop("$v", f.name)} !== undefined)`, () =>
            this.emitVirtualChecks(f, vt, ctx, false)
          );
          c.block("else", later);
        } else later();
        return;
      }
    }
    this.emitVirtualChecks(f, vt, ctx, false);
  }

  private emitVirtualChecks(f: IrField, vt: IrValueType, ctx: WCtx, deferred: boolean): void {
    const c = this.code;
    const val = c.fresh("$val");
    c.line(`const ${val} = ${this.x.to(this.fieldRef(f.name, vt, ctx), vt)};`);
    const t = stripLayers(f.type);
    if (t.kind === "prim" && t.prim[0] !== "f") c.line(`$rt.checkPrim(${val}, ${str(t.prim)});`);
    const checks = f.checks.filter(ch => !ch.strictOnly);
    this.emitWriteChecks(checks, val, vt, ctx, f.input === "absent" ? "DERIVE" : "CHECK");
    const later = !deferred && this.deriveClass(ctx.s, f.virtual!.read, [], ctx.scope) !== "value";
    const back = this.expr(f.virtual!.read, { ...ctx, deferred: later || deferred });
    const check = `$rt.checkVirtual(${val}, ${this.x.to(back, vt)}, ${str(f.name)})`;
    c.line(later ? `$w.deferCheck(() => ${check});` : `${check};`);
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
    const vt = fieldValueTypeOf(this.model, f);
    // content formulas in dependency order (`contentRank`)
    const phase =
      f.zeroSelf !== undefined || cls === "content"
        ? 2 + (f.contentRank ?? f.zeroSelf ?? 0)
        : cls === "ref"
          ? 1
          : 0;
    let v = value;
    if (!deferred && (checks.length || f.placement?.nullWhen || /[^A-Za-z0-9_$.]/.test(value))) {
      const tmp = c.fresh("$val");
      c.line(`const ${tmp} = ${value};`);
      v = tmp;
      this.emitWriteChecks(checks, v, vt, ctx, f.input !== "absent" ? "CHECK" : "DERIVE");
    }
    if (f.placement) {
      const pl = f.placement;
      const P = c.fresh("$P");
      const key = str(this.model.typeKey(f.type));
      const nonNullType = this.types.type(f.type, "in");
      const typedV = pl.nullWhen ? `(${v} as ${nonNullType})` : v;
      const nullExpr = pl.nullWhen
        ? pl.emptyIsNull
          ? `$rt.isEmpty(${v})`
          : `${v} === null`
        : undefined;
      const emitPlaceTarget = (): string => {
        if (pl.ownership === "ref") {
          const inner = this.inClosure(() => this.write(f.type, typedV, { ...ctx, extent: ext }));
          return `$w.refTarget(${key}, ${typedV}, ${str(f.name)}, () => $w.encodeAlone(() => ${inner}))`;
        }
        const opts: string[] = [];
        if (pl.trailer) {
          opts.push(`trailer: ${this.len(pl.trailer, ctx)}`);
        } else if (pl.fixed) {
          opts.push(`fixed: ${this.num(pl.offset, ctx)}`);
        } else if (pl.givenBy) {
          // optional offset fields: exactly at the offset when the input gives them
          const given = pl.givenBy.map(n => `${prop("$v", n)} !== undefined`).join(" && ");
          opts.push(`fixed: ${given} ? ${this.num(pl.offset, ctx)} : undefined`);
        }
        if (pl.min) opts.push(`min: ${this.num(pl.min, ctx)}`);
        if (pl.constraint) {
          opts.push(
            `constraint: { modulus: ${pl.constraint.modulus}, remainder: ${pl.constraint.remainder} }`
          );
        }
        const inner = this.inClosure(() =>
          deferred
            ? this.writeDeferred(f.type, typedV, { ...ctx, extent: ext }, phase, checks)
            : this.write(f.type, typedV, { ...ctx, extent: ext })
        );
        const body = ext ? `{ $w.anchorExtent(${ext}); return (() => ${inner})(); }` : inner;
        const optText = `, ${opts.length ? `{ ${opts.join(", ")} }` : "undefined"}, $in, ${key}`;
        const pv = deferred ? "undefined" : typedV;
        return ctx.async
          ? `await $w.placeAsync(${str(f.name)}, ${pv}, async () => ${body}${optText})`
          : `$w.place(${str(f.name)}, ${pv}, () => ${body}${optText})`;
      };
      const layoutKey = (() => {
        if (!f.name.startsWith("_ptr_")) return f.name;
        const baseName = f.name.slice(5);
        const bf = this.model.field(ctx.s, baseName, ctx.scope)?.field;
        const bt = bf ? stripLayers(bf.type) : undefined;
        return bf?.placement?.ownership === "ref" ||
          (bt?.kind === "array" && bt.elementPlacement?.ownership === "ref")
          ? baseName
          : f.name;
      })();
      if (ext) c.line(`${ext} = $w.pendingExtent();`);
      if (nullExpr) {
        c.line(`let ${P}: $rt.Placeable | null = null;`);
        c.chain([
          [
            `if (${nullExpr})`,
            () => {
              if (ext) c.line(`$w.close(${ext});`);
            }
          ],
          [
            "else",
            () => {
              c.line(`${P} = ${emitPlaceTarget()};`);
              if (ext) c.line(`$w.bindExtent(${ext}, ${P}${pl.emptyIsNull ? ", true" : ""});`);
              if (L && pl.ownership !== "ref") c.line(`${L}.set(${str(layoutKey)}, ${P});`);
              if (!pl.fixed && !pl.trailer && pl.ownership !== "ref") {
                const off = this.expr(pl.offset, { ...ctx, deferred: true });
                if (!isTrivialOffset(off.code, f.name)) {
                  c.line(
                    `$w.deferCheck(() => $rt.checkPlacement(${this.x.asNum(off)}, ${P}!, ${str(f.name)}));`
                  );
                }
              }
            }
          ]
        ]);
        const dctx = this.deferredCtx(ctx);
        const nullCond = this.expr(pl.nullWhen!, dctx).code;
        const nPhase = pl.ownership === "ref" ? 1 : 0;
        c.line(
          `$w.deferCheck(() => { if (${group(nullCond)} !== ${group(nullExpr)}) $rt.fail("DERIVE", "nullable offset disagrees with target value"); }, ${nPhase});`
        );
      } else {
        c.line(`const ${P} = ${emitPlaceTarget()};`);
        if (ext) c.line(`$w.bindExtent(${ext}, ${P}${pl.emptyIsNull ? ", true" : ""});`);
        if (L && pl.ownership !== "ref") c.line(`${L}.set(${str(layoutKey)}, ${P});`);
        if (!pl.fixed && !pl.trailer && pl.ownership !== "ref") {
          const off = this.expr(pl.offset, { ...ctx, deferred: true });
          if (!isTrivialOffset(off.code, f.name)) {
            c.line(
              `$w.deferCheck(() => $rt.checkPlacement(${this.x.asNum(off)}, ${P}, ${str(f.name)}));`
            );
          }
        }
      }
      return;
    }
    if (ext) c.line(`${ext} = $w.extent();`);
    const entry = deferred
      ? this.writeDeferred(f.type, value, { ...ctx, extent: ext }, phase, checks)
      : this.write(f.type, v, { ...ctx, extent: ext });
    if (ext) c.line(`$w.close(${ext});`);
    if (entry && L) c.line(`${L}.set(${str(f.name)}, ${entry});`);
  }

  private emitWriteChecks(
    checks: readonly IrCheck[],
    value: string,
    vt: IrValueType,
    ctx: WCtx,
    code: "CHECK" | "DERIVE"
  ): void {
    for (const ch of checks) {
      // `$end` is unknown while writing; such checks only apply on read. `@verify` holds: the
      // writer stores the formula.
      if (ch.deferred) continue;
      if (someExpr(ch.expr, e => e.kind === "builtinValue" && e.name === "end")) continue;
      const cond = this.expr(ch.expr, { ...ctx, it: { code: value, type: vt } }).code;
      this.code.line(
        `if (!${group(cond)}) $rt.fail(${str(code)}, ${str(`check failed: ${ch.message}`)});`
      );
    }
  }

  /**
   * Whether a value of type `t` can be written as a fixup (its size known without its value):
   * a `uint(w)` whose width is known where it is written (not after layout).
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
    const isOffsets =
      derive?.kind === "call" &&
      derive.callee.kind === "builtin" &&
      derive.callee.name === "offsets" &&
      derive.args[0]?.kind === "field";
    if (x.kind === "array") {
      if (!this.deferrable(x.element, undefined, ctx)) return false;
      if (x.length.kind === "count") return true;
      if ((x.length.kind === "rest" || x.length.kind === "until") && isOffsets) return true;
      return false;
    }
    if (x.kind === "bytes") {
      if (x.length.kind === "count") return true;
      if ((x.length.kind === "rest" || x.length.kind === "until") && isOffsets) return true;
      return false;
    }
    return x.kind === "string" && this.model.staticSize(x) !== undefined;
  }

  private writeDeferred(
    t: IrType,
    value: string,
    ctx: WCtx,
    phase: number,
    checks: readonly IrCheck[]
  ): string | null {
    const vt = valueTypeOf(this.model, t);
    const compute = (raw: string): string => {
      // `@verify` holds: the writer stores the formula
      if (!checks.some(ch => !ch.deferred)) return `() => ${raw}`;
      const body = new Code();
      body.line("() => {");
      body.indent(() => {
        body.line(`const $it = ${raw};`);
        for (const ch of checks) {
          if (ch.deferred) continue;
          const cond = this.expr(ch.expr, {
            ...ctx,
            deferred: true,
            it: { code: "$it", type: vt }
          }).code;
          body.line(
            `if (!${group(cond)}) $rt.fail("DERIVE", ${str(`check failed: ${ch.message}`)});`
          );
        }
        body.line("return $it;");
      });
      body.line("}");
      return body.toString();
    };
    const leaf = (tt: IrType, raw: string, lctx: WCtx): string | null => {
      const c = this.code;
      switch (tt.kind) {
        case "prim":
          c.line(
            `$w.deferPrim(${str(tt.prim)}, ${this.leOf(tt.endian, lctx)}, ${compute(raw)}, ${phase});`
          );
          return null;
        case "dynInt":
          c.line(
            `$w.deferDynInt(${this.len(tt.width, lctx)}, ${tt.signed}, ${this.leOf(tt.endian, lctx)}, ${compute(raw)}, ${phase});`
          );
          return null;
        case "bool":
          c.line(`$w.deferPrim("u8", true, ${compute(`(${raw} ? 1 : 0)`)}, ${phase});`);
          return null;
        case "enum": {
          const en = this.model.enum(tt.enum);
          c.line(
            `$w.deferPrim(${str(en.storage)}, ${this.leOf(tt.endian, lctx)}, ${compute(`$rt.enumValue(${this.mod.enumRef(tt.enum, "values")}, ${raw})`)}, ${phase});`
          );
          return null;
        }
        case "extern": {
          const ex = this.model.extern(tt.extern);
          if (ex.kind !== "type" || ex.fixedSize === undefined) break;
          const args = this.x.args(tt.args, ex.params, this.exprCtx(lctx));
          c.line(
            `$w.deferExtern(${this.mod.extern(tt.extern)}, [${args.join(", ")}], ${ex.fixedSize}, ${compute(raw)}, ${phase});`
          );
          return null;
        }
        case "transform": {
          if (tt.write) {
            const it = `(${raw})`;
            const w = this.expr(tt.write, {
              ...lctx,
              deferred: true,
              it: { code: it, type: tt.valueType }
            });
            return leaf(tt.inner, this.x.to(w, valueTypeOf(this.model, tt.inner)), lctx);
          }
          return leaf(tt.inner, raw, lctx);
        }
        case "layered":
          return this.emitLayers(
            tt.layers,
            tt.layers.length - 1,
            lctx,
            inner => leaf(tt.inner, raw, inner),
            lctx.slot,
            lctx.extent
          );
        case "array": {
          // `u32 offsets[n] = offsets(items)`: n known now, the elements after layout
          const el = stripLayers(tt.element);
          if (
            tt.length.kind !== "count" &&
            tt.length.kind !== "rest" &&
            tt.length.kind !== "until"
          ) {
            break;
          }
          const n = c.fresh("$n");
          const m = raw.match(/^\$rt\.offsets\(\$o_([A-Za-z0-9_$]+)/);
          if (tt.length.kind === "count") {
            c.line(`const ${n} = ${this.offsetsCount(tt.length.expr, m?.[1], lctx)};`);
          } else {
            if (m) c.line(`const ${n} = $rt.arrayValue(${prop("$v", m[1]!)}).length;`);
            else c.line(`const ${n} = ${raw}.length;`);
          }
          const v = c.fresh("$dv");
          c.line(`let ${v}: unknown[] | undefined;`);
          const get = `(${v} ??= (${compute(raw)})() as unknown[])`;
          const i = c.fresh("$k");
          c.block(`for (let ${i} = 0; ${i} < ${n}; ${i}++)`, () => {
            if (el.kind === "prim") {
              c.line(
                `$w.deferPrim(${str(el.prim)}, ${this.leOf(el.endian, lctx)}, () => ${get}[${i}], ${phase});`
              );
            } else if (el.kind === "dynInt") {
              c.line(
                `$w.deferDynInt(${this.len(el.width, lctx)}, ${el.signed}, ${this.leOf(el.endian, lctx)}, () => ${get}[${i}], ${phase});`
              );
            } else if (el.kind === "extern") {
              const ex = this.model.extern(el.extern);
              if (ex.kind !== "type" || ex.fixedSize === undefined)
                throw new Error(`cannot write a deferred array element of extern ${ex.name}`);
              const args = this.x.args(el.args, ex.params, this.exprCtx(lctx));
              c.line(
                `$w.deferExtern(${this.mod.extern(el.extern)}, [${args.join(", ")}], ${ex.fixedSize}, () => ${get}[${i}], ${phase});`
              );
            } else {
              throw new Error(`cannot write a deferred array element of type ${el.kind}`);
            }
          });
          if (tt.length.kind === "until") {
            const term = this.x.to(
              this.expr(tt.length.terminator, lctx),
              valueTypeOf(this.model, tt.element)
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
            let nExpr: string;
            const m = raw.match(/^\$rt\.toBytes\(\$rt\.offsets\(\$o_([A-Za-z0-9_$]+)/);
            if (tt.length.kind === "count") {
              nExpr = this.offsetsCount(tt.length.expr, m?.[1], lctx);
            } else {
              nExpr = m ? `$rt.arrayValue(${prop("$v", m[1]!)}).length` : `${raw}.length`;
            }
            c.line(`$w.deferBytes(${nExpr}, ${compute(raw)}, ${phase});`);
            if (tt.length.kind === "until") {
              c.line(`$w.u8(${this.x.asNum(this.expr(tt.length.terminator, lctx))});`);
            }
            return null;
          }
          const n = this.model.staticSize(tt);
          if (n !== undefined) {
            const conv =
              tt.kind === "string"
                ? `$rt.encodeFixedString(${raw}, ${n}, ${tt.unit}, ${str(tt.encoding)}, ${this.leOf(tt.endian, lctx)})`
                : raw;
            c.line(`$w.deferBytes(${n}, ${compute(conv)}, ${phase});`);
            return null;
          }
          break;
        }
      }
      throw new Error(`cannot write a deferred derived value of type ${tt.kind}`);
    };
    return leaf(t, value, ctx);
  }

  /** Emits what `f` emits as an arrow body returning `f`'s expression. */
  private closureOf(f: () => string): string {
    const saved = this.code;
    const inner = saved.child();
    this.code = inner;
    const v = f();
    this.code = saved;
    const body = new Code();
    body.line("{");
    body.indent(() => {
      body.append(inner);
      body.line(`return ${v};`);
    });
    body.line("}");
    return body.toString();
  }

  private inClosure(f: () => string | null): string {
    const saved = this.code;
    const inner = saved.child();
    this.code = inner;
    const entry = f();
    this.code = saved;
    const body = new Code();
    body.line("{");
    body.indent(() => {
      body.append(inner);
      if (entry) body.line(`return ${entry};`);
    });
    body.line("}");
    return body.toString();
  }

  // ── types ─────────────────────────────────────────────────────────────────

  /** Emits the write of `value` with type `t`; returns code of the produced layout entry, or null. */
  write(t: IrType, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const refKey = this.model.isRefTarget(t) ? this.model.typeKey(t) : undefined;
    if (refKey) {
      const s = c.fresh("$rs");
      c.line(`const ${s} = $w.offset;`);
      const e = this.writeInner(t, value, ctx);
      c.line(`$w.refSite(${str(refKey)}, ${s}, ${value});`);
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
          `$w.dynInt(${this.len(t.width, ctx)}, ${t.signed}, ${value}, ${this.leOf(t.endian, ctx)});`
        );
        return null;
      case "bool":
        c.line(`$w.bool(${value});`);
        return null;
      case "string": {
        const le = t.unit === 1 ? "true" : this.leOf(t.endian, ctx);
        const mode = t.length.kind;
        if (t.length.kind === "until") {
          const term = this.x.asNum(this.expr(t.length.terminator, ctx));
          c.line(
            `$w.str(${value}, ${t.unit}, ${str(t.encoding)}, ${le}, "until", 0, ${Boolean(t.exact)}${term === "0" ? "" : `, ${term}`});`
          );
          return null;
        }
        const exact = t.exact ? ", true" : "";
        if (
          t.length.kind === "count" &&
          this.deriveClass(ctx.s, t.length.expr, [], ctx.scope) !== "value"
        ) {
          // a count known only after the string is written (`u16 n = sizeof(name)  char name[n]`):
          // the string is written as it is, and its code units checked against the count after layout
          const so = c.fresh("$so");
          c.line(`const ${so} = $w.offset;`);
          c.line(`$w.str(${value}, ${t.unit}, ${str(t.encoding)}, ${le}, "rest", 0${exact});`);
          const su = c.fresh("$su");
          c.line(`const ${su} = ($w.offset - ${so}) / ${t.unit};`);
          this.lengthCheck(t.length.expr, ctx, value, su);
          return null;
        }
        const n =
          t.length.kind === "count" ? `, ${this.len(t.length.expr, ctx)}` : t.exact ? ", 0" : "";
        c.line(`$w.str(${value}, ${t.unit}, ${str(t.encoding)}, ${le}, ${str(mode)}${n}${exact});`);
        return null;
      }
      case "bytes": {
        if (t.length.kind === "count") {
          const n = this.lengthCheck(t.length.expr, ctx, value);
          if (n === undefined) c.line(`$w.bytes(${value});`);
          else c.line(`$w.bytesN(${value}, ${n});`);
        } else if (t.length.kind === "until") {
          c.line(`$w.bytesUntil(${value}, ${this.x.asNum(this.expr(t.length.terminator, ctx))});`);
        } else if (t.length.kind === "untilPredicate") {
          const len = t.length;
          const b = c.fresh("$b");
          const k = c.fresh("$k");
          c.line(`const ${b} = $rt.toBytes(${value});`);
          c.line(
            `if (${b}.length === 0) $rt.fail("CHECK", "until: the byte array needs an element that ends it");`
          );
          c.block(`for (let ${k} = 0; ${k} < ${b}.length; ${k}++)`, () => {
            const cond = this.expr(len.predicate, {
              ...ctx,
              it: { code: `${b}[${k}]!`, type: { kind: "int", bits: 8, signed: false } }
            }).code;
            c.line(
              `if (${group(cond)} !== (${k} === ${b}.length - 1)) $rt.fail("CHECK", "until: only the last byte may (and must) end the array");`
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
        const en = this.model.enum(t.enum);
        c.line(
          this.primWrite(
            en.storage,
            `$rt.enumValue(${this.mod.enumRef(t.enum, "values")}, ${value})`,
            this.leOf(t.endian, ctx)
          )
        );
        return null;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        const args = this.x.args(t.args, x.params, this.exprCtx(ctx));
        const fixed = x.kind === "type" && x.fixedSize !== undefined ? x.fixedSize : -1;
        c.line(
          `$w.extern(${this.mod.extern(t.extern)}, ${value}, [${args.join(", ")}], ${fixed});`
        );
        return null;
      }
      case "union": {
        const u = c.fresh("$u");
        const l = c.fresh("$l");
        const hasL = this.model.hasPlaceables(t);
        c.line(`const ${u} = $rt.unionValue(${value});`);
        if (hasL) c.line(`let ${l}: $rt.LEntry | undefined;`);
        c.block(`switch (${u}.type)`, () => {
          for (const vr of t.variants) {
            c.line(`case ${str(vr.name)}: {`);
            c.indent(() => {
              const e = this.write(
                vr.type,
                `(${u}.value as ${this.types.type(vr.type, "in")})`,
                ctx
              );
              if (e && hasL) c.line(`${l} = ${e};`);
              c.line("break;");
            });
            c.line("}");
          }
          c.line(`default:`);
          c.indent(() =>
            c.line(`$rt.fail("INPUT", \`unknown union variant \${String(${u}.type)}\`);`)
          );
        });
        return hasL ? l : null;
      }
      case "transform": {
        if (!t.write) return this.write(t.inner, value, ctx);
        const val = c.fresh("$tv");
        // a 64-bit value of an input may be given as a number
        const big = this.x.reprOf(t.valueType) === "big";
        c.line(`const ${val} = ${big ? `$rt.big(${value})` : value};`);
        const raw = c.fresh("$raw");
        const innerVt = valueTypeOf(this.model, t.inner);
        const w = this.expr(t.write, { ...ctx, it: { code: val, type: t.valueType } });
        c.line(`const ${raw} = ${this.x.to(w, innerVt)};`);
        // Round trip: read(write(v)) must give v back (floats: within half a storage step).
        const back = this.expr(t.read, { ...ctx, it: { code: raw, type: innerVt } });
        if (t.valueType.kind === "float" && innerVt.kind === "int") {
          const rawNext = innerVt.bits > 48 ? `(${raw} + 1n)` : `(${raw} + 1)`;
          const next = this.expr(t.read, { ...ctx, it: { code: rawNext, type: innerVt } });
          c.line(
            `$rt.checkFloatRoundTrip(${val}, ${this.x.to(back, t.valueType)}, ${this.x.to(next, t.valueType)});`
          );
        } else {
          c.line(`$rt.checkRoundTrip(${val}, ${this.x.to(back, t.valueType)});`);
        }
        return this.write(t.inner, raw, ctx);
      }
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

  /**
   * The length a count expression gives, for checking the written value. When it depends on
   * sizes or positions (`u8 gap[tOfs - 0x19 - $offset]`), the check runs after layout instead and
   * this returns undefined.
   */
  lengthCheck(e: IrExpr, ctx: WCtx, value: string, actual?: string): string | undefined {
    if (this.deriveClass(ctx.s, e, [], ctx.scope) === "value") return this.len(e, ctx);
    const n = this.len(e, this.deferredCtx(ctx));
    // inside a codec region, the check may read sizes of the layers around it: run it last
    const defer = ctx.inCodec ? "$w.deferCheckLate" : "$w.deferCheck";
    const got = actual ?? `$rt.arrayValue(${value}).length`;
    this.code.line(`${defer}(() => $rt.checkLength(${got}, ${n}));`);
    return undefined;
  }

  /**
   * The element count of an array computed after layout (`u8 offs[n] = offsets(items)`). A count
   * known only after layout (`let n = bytesof(h)[2]` over a size the layout fills in) can't
   * reserve the room now: an `offsets(items)` array has one element per element of `items`, and
   * the count is checked against that after layout.
   */
  offsetsCount(count: IrExpr, items: string | undefined, ctx: WCtx): string {
    if (items === undefined || this.deriveClass(ctx.s, count, [], ctx.scope) === "value")
      return this.len(count, ctx);
    const arr = prop("$v", items);
    this.lengthCheck(count, ctx, arr);
    return `$rt.arrayValue(${arr}).length`;
  }

  /**
   * A context for expressions evaluated after layout (in a fixup or deferred check) that read
   * `$offset` and `$end` as they are here: the current position and the end of the enclosing
   * `@size` window or region.
   */
  deferredCtx(ctx: WCtx): WCtx {
    const m = this.code.fresh("$m");
    this.code.line(`const ${m} = $w.mark();`);
    const end = this.code.fresh("$end");
    this.code.line(`const ${end} = $w.endAt();`);
    return {
      ...ctx,
      deferred: true,
      offsetCode: `(${m}.block.pos + ${m}.at)`,
      endCode: `${end}()`
    };
  }

  leOf(e: "le" | "be" | "inherit", ctx: WCtx): string {
    return e === "inherit" ? ctx.le : e === "le" ? "true" : "false";
  }

  primWrite(p: string, value: string, le: string): string {
    if (p === "u8") return `$w.u8(${value});`;
    return `$w.prim(${str(p)}, ${value}, ${le});`;
  }

  struct(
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
      // Layers may run this inside a closure (codec regions): emit into the current builder.
      const c = this.code;
      const argCode = this.x.args(args, s.params, this.exprCtx(inner));
      const isAsync = s.async && inner.async;
      const fn = this.mod.structFn(id, isAsync ? "writeAsync" : "write");
      const callExpr = `${isAsync ? "await " : ""}${fn}(${["$w", value, ...argCode].join(", ")})`;
      // a value pointers or `at` fields may refer to: they point here instead of writing a copy
      if (this.model.identityStructs.has(id) && !s.base)
        c.line(
          `$w.anchor(${value}, ${str(this.model.typeKey({ kind: "struct", struct: id, args: [] }))}, ${str(inner.fieldName)});`
        );
      if (this.model.structHasPlaceables(id)) {
        const l = c.fresh("$l");
        c.line(`const ${l} = ${callExpr};`);
        return l;
      }
      c.line(`${callExpr};`);
      return null;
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

  private array(t: Extract<IrType, { kind: "array" }>, value: string, ctx: WCtx): string | null {
    const c = this.code;
    const depth = ctx.depth;
    this.st.maxDepth = Math.max(this.st.maxDepth, depth + 1);
    const a = c.fresh("$a");
    const i = c.fresh("$i");
    const hasL = this.model.hasPlaceables(t);
    c.line(`const ${a} = $rt.arrayValue(${value});`);
    if (t.length.kind === "count") {
      const n = this.lengthCheck(t.length.expr, ctx, a);
      if (n !== undefined && n !== `${value}.length`) c.line(`$rt.checkLength(${a}.length, ${n});`);
    }
    const la = hasL ? c.fresh("$la") : undefined;
    if (la) c.line(`const ${la} = new $rt.LArray();`);
    const setIndex =
      this.model.elementUsesIndex(t.element) ||
      (t.elementPlacement !== undefined &&
        someExpr(t.elementPlacement.offset, x => x.kind === "builtinValue" && x.name === "index"));
    const setCount = this.model.elementUsesCount(t.element);
    const saved = setIndex ? c.fresh("$ix") : undefined;
    if (saved) c.line(`const ${saved} = $w.index;`);
    const savedCount = setCount ? c.fresh("$cx") : undefined;
    if (savedCount) {
      c.line(`const ${savedCount} = $w.count;`);
      c.line(`$w.count = ${a}.length;`);
    }
    const ep = t.elementPlacement;
    const nullable = ep?.nullWhen && !ep.emptyIsNull;
    const nonNullElemT = this.types.type(t.element, "in");
    const elemT = nonNullElemT + (nullable ? " | null" : "");
    // `arr[0..$index]` in the elements' arguments: the elements written so far, typed
    const self = `(${a} as ArrayLike<${elemT}>)`;
    // `elementSizes(arr)` in the elements: the bytes of each element written so far
    const sizes = !ctx.selfArray && usesElementSizes(t, ctx.fieldName) ? c.fresh("$z") : undefined;
    if (sizes && ep) throw new Error("elementSizes() needs inline elements");
    if (sizes) c.line(`const ${sizes}: bigint[] = [];`);
    const ectx: WCtx = {
      ...ctx,
      index: i,
      count: `${a}.length`,
      depth: depth + 1,
      extent: undefined,
      ...(ctx.fieldName && !ctx.selfArray
        ? { selfArray: { name: ctx.fieldName, local: self, sizes } }
        : {})
    };
    let term: CExpr | undefined;
    if (t.length.kind === "until") term = this.expr(t.length.terminator, ctx);
    const pred = t.length.kind === "untilPredicate" ? t.length.predicate : undefined;
    const whileCond =
      t.length.kind === "while" &&
      !someExpr(
        t.length.condition,
        x => x.kind === "peek" || (x.kind === "builtinValue" && x.name === "end")
      )
        ? t.length.condition
        : undefined;
    c.block(`for (let ${i} = 0; ${i} < ${a}.length; ${i}++)`, () => {
      c.line(`$i${depth} = ${i};`);
      if (saved) c.line(`$w.index = ${i};`);
      const el = c.fresh("$el");
      c.line(`const ${el} = ${a}[${i}] as ${/[|& ]/.test(elemT) ? `(${elemT})` : elemT};`);
      if (whileCond) {
        const wcond = this.expr(whileCond, ectx).code;
        c.line(`if (!${group(wcond)}) $rt.fail("CHECK", "while condition failed on write");`);
      }
      if (term) {
        const eq = this.x.equality(
          "==",
          this.x.typed(el, valueTypeOf(this.model, t.element)),
          term
        );
        c.line(`if (${eq}) $rt.fail("INPUT", "an element equals the terminator");`);
      }
      if (ep) {
        const typedEl = nullable
          ? `(${el} as ${/[|&]/.test(nonNullElemT) ? `(${nonNullElemT})` : nonNullElemT})`
          : el;
        const key = str(this.model.typeKey(t.element));
        const emitPlaceElem = (): string => {
          const body = this.inClosure(() => this.write(t.element, typedEl, ectx));
          if (ep.ownership === "ref") {
            return `$w.refTarget(${key}, ${typedEl}, ${str(`${ctx.fieldName}[]`)}, () => $w.encodeAlone(() => ${body}))`;
          }
          let opts = "undefined";
          if (ep.givenBy?.length) {
            const given = ep.givenBy.map(n => `${prop("$v", n)} !== undefined`).join(" && ");
            opts = `{ fixed: ${given} ? ${this.num(ep.offset, ectx)} : undefined }`;
          } else if (!ep.laidOut) {
            opts = `{ fixed: ${this.num(ep.offset, ectx)} }`;
          }
          const shareKey = ep.laidOut ? `, $in, ${key}` : "";
          return ctx.async
            ? `await $w.placeAsync(${str(`${ctx.fieldName}[]`)}, ${typedEl}, async () => ${body}, ${opts}${shareKey})`
            : `$w.place(${str(`${ctx.fieldName}[]`)}, ${typedEl}, () => ${body}, ${opts}${shareKey})`;
        };
        if (ep.nullWhen) {
          const isNull = ep.emptyIsNull ? `$rt.isEmpty(${el})` : `${el} === null`;
          c.chain([
            [
              `if (${isNull})`,
              () => {
                if (la) c.line(`${la}.push(undefined);`);
                if (ctx.fieldName && this.st.offsetLists.has(ctx.fieldName))
                  c.line(`${offsetsVar(ctx.fieldName)}.push(null);`);
              }
            ],
            [
              "else",
              () => {
                const P = c.fresh("$P");
                c.line(`const ${P} = ${emitPlaceElem()};`);
                if (la && ep.ownership !== "ref") c.line(`${la}.push(${P});`);
                if (ctx.fieldName && this.st.offsetLists.has(ctx.fieldName))
                  c.line(`${offsetsVar(ctx.fieldName)}.push(${P});`);
              }
            ]
          ]);
          const kVar = c.fresh("$k");
          const dctx = this.deferredCtx(ectx);
          const nullCond = this.expr(ep.nullWhen, { ...dctx, index: kVar }).code;
          const nPhase = ep.ownership === "ref" ? 1 : 0;
          c.line(
            `((${kVar}: number, $isN: boolean) => $w.deferCheck(() => { if (${group(nullCond)} !== $isN) $rt.fail("DERIVE", "nullable element offset disagrees with value"); }, ${nPhase}))(${i}, ${isNull});`
          );
        } else {
          const P = c.fresh("$P");
          c.line(`const ${P} = ${emitPlaceElem()};`);
          if (la && ep.ownership !== "ref") c.line(`${la}.push(${P});`);
          if (ctx.fieldName && this.st.offsetLists.has(ctx.fieldName))
            c.line(`${offsetsVar(ctx.fieldName)}.push(${P});`);
        }
      } else {
        const p = sizes ? c.fresh("$p") : "";
        if (sizes) c.line(`const ${p} = $w.offset;`);
        const e = this.write(t.element, el, ectx);
        if (la) c.line(`${la}.push(${e ?? "undefined"});`);
        if (sizes) c.line(`${sizes}.push(BigInt($w.offset - ${p}));`);
      }
      if (pred) {
        // `until <predicate>`: only the last element may satisfy it (and it must). Checked after
        // the element, which the predicate sees with `$offset` after it, as on read.
        const cond = this.expr(pred, {
          ...ctx,
          it: { code: el, type: valueTypeOf(this.model, t.element) }
        }).code;
        c.line(
          `if ((${cond}) !== (${i} === ${a}.length - 1)) $rt.fail("CHECK", "until: only the last element may (and must) end the array");`
        );
      }
    });
    if (pred)
      c.line(
        `if (${a}.length === 0) $rt.fail("CHECK", "until: the array needs an element that ends it");`
      );
    if (term) {
      c.line(`$i${depth} = ${a}.length;`);
      if (saved) c.line(`$w.index = ${a}.length;`);
      const e = this.write(t.element, this.x.to(term, valueTypeOf(this.model, t.element)), ectx);
      if (la && e) c.line(`${la}.push(${e});`);
    }
    if (savedCount) c.line(`$w.count = ${savedCount};`);
    if (saved) c.line(`$w.index = ${saved};`);
    c.line(`$i${depth} = -1;`);
    return la ?? null;
  }

  // ── bits ──────────────────────────────────────────────────────────────────

  emitBits(b: IrBits, ctx: WCtx): void {
    const big = primIsBig(b.storage);
    // A bit field derived from a size, position or content (`u8 n:4` with `B body @size(n)`):
    // the whole unit is computed after layout.
    let cls: DeriveClass = "value";
    const rank: Record<DeriveClass, number> = {
      value: 0,
      size: 1,
      position: 2,
      ref: 3,
      content: 4
    };
    for (const f of b.fields) {
      if (f.name === null || !f.derive || (f.input === "required" && !usesIt(f.derive))) continue;
      const fr = this.model.fields(ctx.s).find(x => x.bit === f);
      const fc = fr ? this.fieldClass(ctx.s, fr) : "value";
      if (rank[fc] > rank[cls]) cls = fc;
    }
    const unit = (u: string, fctx: WCtx): void => {
      const c = this.code;
      c.line(`let ${u} = ${big ? "0n" : "0"};`);
      for (const f of b.fields) {
        if (f.name === null) continue;
        c.line(`$f = ${str(f.name)};`);
        const value = this.bitFieldValue(f, fctx);
        const bits = this.bitsOf(f, value, fctx, big);
        if (big) c.line(`${u} |= ${bits} << ${f.shift}n;`);
        else c.line(`${u} += ${bits} * ${formatInt(1n << BigInt(f.shift))};`);
      }
    };
    const le = this.leOf(b.endian, ctx);
    if (cls === "value") {
      const u = this.code.fresh("$u");
      unit(u, ctx);
      this.code.line(this.primWrite(b.storage, u, le));
      return;
    }
    const body = this.closureOf(() => {
      const u = this.code.fresh("$u");
      unit(u, { ...ctx, deferred: true });
      return u;
    });
    this.code.line(
      `$w.deferPrim(${str(b.storage)}, ${le}, () => ${body}, ${cls === "content" ? 2 : cls === "ref" ? 1 : 0});`
    );
  }

  private bitFieldValue(f: IrBitField, ctx: WCtx): string {
    const vt = valueTypeOf(this.model, f.type);
    let v: string;
    // a normalizing formula (`= k == 1 ? d.length : it`) applies to the input
    const normalized = f.derive !== undefined && usesIt(f.derive);
    if (f.input === "required" && !normalized) v = prop("$v", f.name!);
    else if (f.derive) v = this.x.to(this.fieldRef(f.name!, vt, ctx), vt);
    else v = prop("$v", f.name!);
    const checks = f.checks.filter(ch => !ch.strictOnly);
    if (checks.length) {
      const tmp = this.code.fresh("$val");
      this.code.line(`const ${tmp} = ${v};`);
      this.emitWriteChecks(checks, tmp, vt, ctx, f.input === "absent" ? "DERIVE" : "CHECK");
      return tmp;
    }
    return v;
  }

  private bitsOf(f: IrBitField, value: string, ctx: WCtx, big: boolean): string {
    let t = f.type;
    if (t.kind === "layered") t = t.inner;
    if (t.kind === "transform" && t.write) {
      const innerVt = valueTypeOf(this.model, t.inner);
      const w = this.expr(t.write, { ...ctx, it: { code: value, type: t.valueType } });
      const raw = this.code.fresh("$raw");
      this.code.line(`const ${raw} = ${this.x.to(w, innerVt)};`);
      // read(write(v)) must give v back
      const back = this.expr(t.read, { ...ctx, it: { code: raw, type: innerVt } });
      if (t.valueType.kind !== "float")
        this.code.line(`$rt.checkRoundTrip(${value}, ${this.x.to(back, t.valueType)});`);
      return this.bitsOfType(t.inner, raw, f.width, big);
    }
    if (t.kind === "transform") t = t.inner;
    return this.bitsOfType(t, value, f.width, big);
  }

  private bitsOfType(t: IrType, value: string, width: number, big: boolean): string {
    const fn = big ? "$rt.bitsOfBig" : "$rt.bitsOf";
    if (t.kind === "bool") return big ? `BigInt($rt.boolBit(${value}))` : `$rt.boolBit(${value})`;
    if (t.kind === "enum") {
      return `${fn}($rt.enumValue(${this.mod.enumRef(t.enum, "values")}, ${value}), ${width}, false)`;
    }
    if (t.kind === "prim") return `${fn}(${value}, ${width}, ${t.prim[0] === "i"})`;
    return `${fn}(${value}, ${width}, false)`;
  }

  // ── layers ────────────────────────────────────────────────────────────────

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
      if (extent) c.line(`${extent}.stages[${k}] = ${sizeExpr};`);
    };
    const next = (x: WCtx): string | null => {
      const s = extent ? c.fresh("$so") : undefined;
      if (s) c.line(`const ${s} = $w.offset;`);
      const e = this.emitLayers(layers, idx - 1, x, inner, slot, extent);
      if (s) recordStage(idx, `$w.offset - ${s}`);
      return e;
    };
    switch (l.kind) {
      case "align": {
        c.line(`${this.alignCall(l, ctx)};`);
        return next(ctx);
      }
      case "padBefore":
        c.line(`$w.pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)});`);
        return next(ctx);
      case "padAfter": {
        const e = next(ctx);
        c.line(`$w.pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)});`);
        return e;
      }
      case "alignEnd": {
        const e = next(ctx);
        c.line(`${this.alignCall(l, ctx)};`);
        return e;
      }
      case "size": {
        const s = c.fresh("$s");
        c.line(`const ${s} = $w.offset;`);
        // `$end` inside is the window's end
        const win = c.fresh("$win");
        c.line(`const ${win} = $w.openWindow();`);
        const e = next(ctx);
        // content that reads to the window's end can't be padded (it would read back longer)
        c.line(
          `$w.sizeWindow(${s}, ${this.len(l.size, ctx)}, ${win}, ${Boolean(l.fills)}${l.fill ? `, ${this.fill(l.fill, ctx)}` : ""});`
        );
        return e;
      }
      case "via": {
        const codec = this.model.codec(l.codec);
        const args = this.x.args(l.args, codec.params, this.exprCtx(ctx));
        const plain = c.fresh("$plain");
        const asyncInner = ctx.async;
        const body = this.inClosure(() =>
          this.emitLayers(layers, idx - 1, { ...ctx, inCodec: true }, inner, slot, extent)
        );
        if (asyncInner)
          c.line(`const ${plain} = await $w.subRegionAsync(undefined, async () => ${body});`);
        else c.line(`const ${plain} = $w.subRegion(undefined, () => ${body});`);
        recordStage(idx, `${plain}.length`);
        if (extent) c.line(`${extent}.plain ??= ${plain};`);
        const outSize = decodedSizeLayer(layers, idx) ? `, outputSize: ${plain}.length` : "";
        const ctxObj = `{ args: [${args.join(", ")}]${outSize} }`;
        // reuse keys name the codec's arguments: content encoded with other ones isn't reused
        const key = (k: string): string =>
          args.length ? `$rt.codecSlot(${k}, [${args.join(", ")}])` : k;
        const owner = ctx.owner
          ? `, ${ctx.owner}, ${key(slotKey(`${slot}#${idx}`, ctx.depth))}`
          : "";
        const reuse = `$rt.reuseCodec(${ctx.reuse ?? "undefined"}, ${key(str(`${slot}#${idx}`))}, ${plain}${owner})`;
        const enc = `$rt.encode${codec.async ? "Async" : ""}(${this.mod.extern(l.codec)}, ${str(codec.name)}, ${plain}, ${ctxObj})`;
        if (codec.async && !ctx.async)
          throw new Error(`async codec ${codec.name} in a sync writer`);
        c.line(
          `$w.raw(${reuse} ?? ${codec.async ? "(await " : ""}${enc}${codec.async ? ")" : ""});`
        );
        return null;
      }
      case "endian": {
        const e = c.fresh("$e");
        const le = c.fresh("$le");
        c.line(`const ${e} = ${this.expr(l.value, ctx).code} as $rt.Endian;`);
        c.line(`const ${le} = ${e} === "le";`);
        return next({ ...ctx, endian: e, le });
      }
      case "strict":
        return next(ctx);
    }
  }

  /** `align`/`alignEnd` padding; with `from: file` through `alignAt`. */
  alignCall(l: Extract<IrLayer, { kind: "align" | "alignEnd" }>, ctx: WCtx): string {
    const to = this.num(l.to, ctx);
    const fill = this.fill(l.fill, ctx);
    if (l.from !== "file") return `$w.align(${to}, ${fill})`;
    return `$w.alignAt(${to}, ${fill}, true)`;
  }

  /** A base's (or the root's) `@alignEnd`: pads its whole region, after its targets. */
  regionAlignEnd(l: Extract<IrLayer, { kind: "alignEnd" }>, ctx: WCtx): string {
    const fill = l.fill.kind === "byte" && l.fill.value === 0 ? "" : `, ${this.fill(l.fill, ctx)}`;
    return `$w.regionAlignEnd(${this.num(l.to, ctx)}, ${l.from === "file"}${fill})`;
  }

  fill(f: IrFill, ctx: WCtx): string {
    if (f.kind === "byte") return String(f.value);
    const p = ident(f.param);
    const lambdas = new Map(ctx.lambdas ?? []);
    lambdas.set(f.param, p);
    const body = this.expr(f.expr, { ...ctx, lambdas });
    return `(${p}: number) => ${this.x.asNum(body)}`;
  }

  // ── streams ───────────────────────────────────────────────────────────────

  /**
   * `from` fields: encode the value, then hand the bytes to the stream's source fields (they are
   * written with these overrides).
   */
  private emitStreamPrepass(s: IrStruct, ctx: WCtx): void {
    const c = this.code;
    const refs = this.model.fields(s).filter(f => f.field?.from !== undefined);
    const froms = refs.map(f => f.field!);
    // A `from` field in a conditional branch is encoded only when its branch is taken.
    const taken = new Map<IrField, string | undefined>(
      refs.map(f => [f.field!, this.branchCondition(f.frames, ctx)])
    );
    const blocksOf = new Map(refs.map(f => [f.field!, f.blocks]));
    // Later `from` fields first: a stream's source may itself be a `from` field
    // whose value is only known once its own readers are encoded.
    const done = new Set<string>();
    for (let k = froms.length - 1; k >= 0; k--) {
      const fld = froms[k]!;
      if (done.has(fld.name)) continue;
      done.add(fld.name);
      const encode = (g: IrField): string => {
        const enc = c.fresh("$stream");
        const value = this.st.overrides.get(g.name) ?? prop("$v", g.name);
        // the `@endian` of the blocks the field sits in
        const gctx = this.blockEndian(blocksOf.get(g) ?? [], ctx);
        const body = this.inClosure(() =>
          this.write(g.type, value, { ...gctx, fieldName: g.name, slot: `${s.id}.${g.name}` })
        );
        c.line(`$f = ${str(g.name)};`);
        const cond = taken.get(g);
        const sub = `${ctx.async ? "await $w.subRegionAsync" : "$w.subRegion"}(undefined, ${ctx.async ? "async " : ""}() => ${body})`;
        c.line(`const ${enc} = ${cond ? `(${cond}) ? ${sub} : undefined` : sub};`);
        return enc;
      };
      // where no consumer is taken, the stream's source is the input's value
      const conditional = taken.get(fld) !== undefined;
      const policy = fld.from!.split;
      const bytes = encode(fld);
      const src = fld.from!.stream;
      const v =
        conditional && src.kind === "field"
          ? `(${bytes} ?? ${this.st.overrides.get(src.field) ?? prop("$v", src.field)})`
          : bytes;
      // `arr[*].piece` of a consumer in a branch not taken: the pieces are the input's
      this.streamTargets(src, v, s, ctx, policy, conditional && src.kind === "each");
    }
  }

  /** The context inside the `@endian` layers of `blocks` (outermost first). */
  private blockEndian(blocks: readonly Extract<IrMember, { kind: "block" }>[], ctx: WCtx): WCtx {
    let x = ctx;
    for (const b of blocks) {
      for (let i = b.layers.length - 1; i >= 0; i--) {
        const l = b.layers[i]!;
        if (l.kind !== "endian") continue;
        const e = this.code.fresh("$e");
        const le = this.code.fresh("$le");
        this.code.line(`const ${e} = ${this.expr(l.value, x).code} as $rt.Endian;`);
        this.code.line(`const ${le} = ${e} === "le";`);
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
      .map(fr => {
        const m = fr.member;
        if (m.kind === "block") {
          if (someExpr(m.condition!, e => e.kind === "builtinValue" && e.name === "end")) {
            const p = this.branchPresence(m);
            return fr.branch === 0 ? p : `!${group(p)}`;
          }
          const c = this.expr(m.condition!, ctx).code;
          return fr.branch === 0 ? group(c) : `!${group(c)}`;
        }
        if (m.kind !== "switch") throw new Error("internal: a frame that is not a branch");
        const d = this.expr(m.discriminant, ctx);
        const eq = (vals: readonly { kind: string }[]): string =>
          (vals as (typeof m.cases)[number]["values"])
            .map(v => this.x.switchCaseCond(d, v, m.discriminant.type, this.exprCtx(ctx)))
            .join(" || ");
        if (fr.branch < m.cases.length) return group(eq(m.cases[fr.branch]!.values) || "false");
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
    /** The bytes may be undefined (a consumer in a branch not taken): then the input's pieces. */
    maybe = false
  ): void {
    const c = this.code;
    if (st.kind === "field") {
      const local = c.fresh("$sf");
      c.line(`const ${local} = ${bytes};`);
      this.st.overrides.set(st.field, local);
      // formulas of other structs read it with `written(v.field)`
      c.line(`$w.record($v, ${str(st.field)}, ${local});`);
      return;
    }
    // each: split into the elements' bytes fields, by the pieces' size fields from the input,
    // else by the @split policy (fit: the longest piece whose element fits before the next one;
    // every: pieces of a fixed size).
    const arr = this.model.field(s, st.array)?.field;
    if (!arr) throw new Error(`unknown stream array ${st.array}`);
    let el = arr.type;
    while (el.kind === "layered") el = el.inner;
    if (el.kind !== "array") throw new Error(`${st.array} is not an array`);
    let et = el.element;
    while (et.kind === "layered") et = et.inner;
    if (et.kind !== "struct") throw new Error(`${st.array} elements are not structs`);
    const es = this.model.struct(et.struct);
    const piece = this.model.field(es, st.field)?.field;
    const sizeField = piece ? innerSizeField(piece.type) : undefined;
    const local = c.fresh("$els");
    let fit = "undefined";
    if (policy?.policy === "every") fit = `{ every: ${policy.every} }`;
    if (policy?.policy === "fit" && el.elementPlacement) {
      const off = this.num(el.elementPlacement.offset, { ...ctx, index: "$k" });
      const elemT = this.types.type(el.element, "in");
      const call = this.closureOf(() => {
        const e = this.write(el.element, `($e as ${elemT})`, {
          ...ctx,
          index: "-1",
          fieldName: st.array
        });
        return e ?? "undefined";
      });
      fit = `{ offset: ($k: number) => ${off}, size: ($e: unknown) => $w.encodeAlone(() => ${call}).length }`;
    }
    const split = `$rt.splitStream(${prop("$v", st.array)}, ${str(st.field)}, ${bytes}, ${sizeField ? str(sizeField) : "undefined"}, ${fit})`;
    const fallback = this.st.overrides.get(st.array) ?? prop("$v", st.array);
    c.line(
      `const ${local} = ${maybe ? `${bytes} !== undefined ? ${split} : ${fallback}` : split};`
    );
    this.st.overrides.set(st.array, local);
  }
}

/** `offsets(items)`: the list of `items`' element placeables (null when an element is null). */
function offsetsVar(field: string): string {
  return `$o_${ident(field)}`;
}

/** Arrays whose element offsets a formula of the struct reads (`offsets(items)`). */
function collectOffsetLists(s: IrStruct, out: Set<string>): void {
  visitStruct(s, {
    expr: e => {
      if (e.kind !== "call" || e.callee.kind !== "builtin" || e.callee.name !== "offsets") return;
      const a = e.args[0];
      if (a?.kind === "field") out.add(a.name);
    }
  });
}

/** Fields that need extents (sizeof/offsetof/… anywhere in the struct). */
function collectExtents(s: IrStruct, extents: Set<string>): void {
  const scan = (e: IrExpr): void => forEachExtentRef(e, name => extents.add(name));
  forEachReadExpr(s, scan);
  if (s.layout) forEachLayoutArg(s.layout, scan);
  forEachDerive(s.members, scan);
}

/** The field a piece's length reads (`u8 data[n]` or `@size(n)` outside any codec), if any. */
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

/** True if an expression mentions `it` (a formula applied to the field's own input). */
function usesIt(e: IrExpr): boolean {
  return someExpr(e, x => x.kind === "it");
}

function isTrivialOffset(code: string, field: string): boolean {
  return code === `$x_${ident(field)}.pos`;
}

/** True if every layout layer argument is a literal (else they read fields). */
function layoutIsConstant(items: readonly IrLayoutItem[]): boolean {
  let constant = true;
  forEachLayoutArg(items, e => {
    if (literalInt(e) === undefined) constant = false;
  });
  return constant;
}

function constantLayoutArg(e: IrExpr): string {
  const v = literalInt(e);
  if (v === undefined) throw new Error("expected a constant layout argument");
  return `${v}`;
}

/** Layout items as a TS literal; `arg` gives the code of each layer argument. */
function layoutLiteral(
  items: readonly IrLayoutItem[],
  arg: (e: IrExpr, what: LayoutArgKind) => string
): string {
  const parts = items.map(it => {
    const path =
      it.path === "this"
        ? `"this"`
        : `[${it.path.map(seg => (seg.kind === "each" ? `"*"` : str(seg.name))).join(", ")}]`;
    const layers = it.layers
      .map(l => {
        switch (l.kind) {
          case "align": {
            const extra = l.from === "file" ? ", file: true" : "";
            return `{ kind: "align", to: ${arg(l.to, "align")}${extra} }`;
          }
          case "alignEnd":
            return `{ kind: "alignEnd", to: ${arg(l.to, "align")} }`;
          case "padBefore":
            return `{ kind: "padBefore", count: ${arg(l.count, "count")} }`;
          case "padAfter":
            return `{ kind: "padAfter", count: ${arg(l.count, "count")} }`;
          default:
            return undefined;
        }
      })
      .filter(Boolean);
    return `{ path: ${path}, layers: [${layers.join(", ")}] }`;
  });
  return `[${parts.join(", ")}]`;
}
