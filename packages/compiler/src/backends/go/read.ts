/**
 * Reader emitter: one `readX` function per struct, imperative code over yaffle.Reader following
 * docs/IR.md §2.
 */
import type {
  IrBits,
  IrExpr,
  IrField,
  IrLayer,
  IrLength,
  IrMember,
  IrStreamExpr,
  IrStruct,
  IrType,
  IrValueType
} from "../../ir/index.ts";
import { Code, fixUnused, funcLit, goStr, local, mentions, stripParens } from "./code.ts";
import { Emitter, inBranch, paramList, structCtx, type EmitCtx } from "./emitter.ts";
import { encConst, formatInt, type ExprCtx } from "./expr.ts";
import {
  arraySelfRefs,
  pointerArray,
  isOneWay,
  leafMembers,
  literalInt,
  readSideExtents,
  stripLayers,
  usesCount,
  usesIndex
} from "./irutil.ts";
import {
  BackendError,
  fieldValueTypeOf,
  isNilable,
  primGo,
  primSize,
  valueTypeOf,
  type GoField
} from "./model.ts";
import { childSafe, needsDeepScan, scanFacts } from "./viewinfo.ts";
import { boundStructLayers, someExpr, usesElementSizes, windowSizes } from "../../ir/walk.ts";

interface RCtx extends EmitCtx {
  /** Reader variable. */
  r: string;
  field?: string | undefined;
  /** Views: a codec region of this field may be skipped by a shallow scan (decoded on access). */
  lazyVia?: boolean | undefined;
  /** Views: this stream piece may be left undecoded by a shallow scan (yaffle.JoinPieces). */
  lazyPiece?: boolean | undefined;
  /** Identity key of the struct target being read: the struct read right inside it is that object. */
  identKey?: string | undefined;
  /** Byte ranges of `this` zeroed during `@verify` self-zeroing checks. */
  zeroRanges?: string | undefined;
}

/** Locals holding a field's start and end, for read-side sizeof/offsetof/bytesof. */
interface Ext {
  start: string;
  end: string;
  useStart: boolean;
  useEnd: boolean;
}

interface StructState {
  extents: Map<string, Ext>;
  needExtent: Set<string>;
  /** Statements run after the members (deferred placements). */
  deferred: string[];
  /** `@verify` checks are queued in `verify`, run after the members. */
  verify?: boolean;
  /** Self-zeroing fields (`zeroSelf`) with their rank. */
  zeroFields: { name: string; rank: number }[];
  /** Views: fields whose codec regions a shallow scan may skip. */
  lazyVia: Set<string>;
  /** Views: stream pieces a shallow scan may leave undecoded. */
  lazyPieces: Set<string>;
  /** Views: `from` fields a shallow scan doesn't read. */
  deferFrom: Set<string>;
}

/** Returned by read: the value was assigned already (a block). */
const ASSIGNED = "\u0000assigned";

function emptyState(): StructState {
  return {
    extents: new Map(),
    needExtent: new Set(),
    deferred: [],
    zeroFields: [],
    lazyVia: new Set(),
    lazyPieces: new Set(),
    deferFrom: new Set()
  };
}

export class ReadEmitter extends Emitter<RCtx> {
  private st!: StructState;
  /** The raw value of the last one-way transform read (stored next to the value). */
  private lastRaw: string | undefined;
  /** Generate view support (readers record their arguments while a view scans). */
  views = true;
  /** Encodes an arbitrary expression (wired to WriteEmitter for generalized sizeof/bytesof/encode). */
  exprEncoder?: ((valCode: string, t: IrType, plain: boolean, ctx: RCtx) => string) | undefined;

  /** Emits `readX`. */
  emitStruct(out: Code, s: IrStruct): void {
    const name = this.model.structName(s.id);
    const facts = this.views ? scanFacts(this.model, s) : undefined;
    const zeroFields: { name: string; rank: number }[] = [];
    for (const m of leafMembers(s.members)) {
      if (m.kind === "field" && m.zeroSelf !== undefined) {
        zeroFields.push({ name: m.name, rank: m.zeroSelf });
      }
    }
    this.st = {
      ...emptyState(),
      needExtent: readSideExtents(s),
      zeroFields,
      lazyVia: facts?.lazyVia ?? new Set(),
      lazyPieces: facts?.lazyPieces ?? new Set(),
      deferFrom: facts?.deferFrom ?? new Set()
    };
    const body = new Code();
    this.code = body;
    const ctx: RCtx = { ...structCtx(s, "index", name), r: "r", count: "count" };
    this.emitMembers(s.members, ctx);
    for (const d of this.st.deferred) body.line(d);
    const ends = s.base ? s.layers.filter(l => l.kind === "alignEnd") : [];
    if (s.base) body.line(`r.MarkInline()`);
    if (ends.length) {
      body.line(`r.Field(fr, "")`);
      body.line(`r.Pos = max(r.Pos, r.MaxEnd)`);
      for (const l of ends) body.line(this.alignCall(l, ctx));
    } else if (s.base) {
      body.line(`r.Pos = max(r.Pos, r.MaxEnd)`);
    }
    const eThis = this.st.extents.get("this");
    if (eThis?.useEnd) body.line(`${eThis.end} = r.Pos`);
    if (this.st.verify) body.block("for _, c := range verify", () => body.line("c()"));
    const fn = new Code();
    fn.block(`func read${name}(r *yaffle.Reader, ${paramList(this.model, s)}) *${name}`, () => {
      fn.line(`v := yaffle.Into[${name}](r)`);
      fn.declareLe(body.toString());
      if (usesIndex(s) && mentions(body.toString(), "index")) fn.line(`index := r.Index`);
      if (usesCount(s) && mentions(body.toString(), "count")) fn.line(`count := r.ArrayCount`);
      for (const [n, e] of this.st.extents) {
        if (n === "this") {
          if (e.useStart) fn.line(`${e.start} := r.Pos`);
          if (e.useEnd) fn.line(`var ${e.end} int`);
          continue;
        }
        if (e.useStart) fn.line(`${e.start} := -1`);
        if (e.useEnd) fn.line(`${e.end} := -1`);
      }
      fn.line(`fr := r.EnterV(v)`);
      if (this.st.verify) fn.line("var verify []func()");
      if (this.views) {
        const args = s.params.map(p => (p.origin === "endian" ? "endian" : local(p.name)));
        fn.block("if r.Scanning()", () =>
          fn.line(`r.NoteArgs(${[`yaffle.ChildSafe(${childSafe(s)})`, ...args].join(", ")})`)
        );
      }
      // Views: read-side expressions that read targets need them followed while scanning.
      const deep = this.views && needsDeepScan(this.model, s);
      if (deep) fn.line(`dp := r.BeginDeep()`);
      if (s.base) {
        fn.line(`base0, max0 := r.Base, r.MaxEnd`);
        fn.line(`sh := r.BeginBase()`);
        fn.line(`r.Base, r.MaxEnd = r.Pos, r.Pos`);
      }
      fn.append(body);
      fn.line(`r.Leave(fr)`);
      if (deep) fn.line(`r.EndDeep(dp)`);
      if (s.base) {
        fn.line(`r.Base, r.MaxEnd = base0, max(max0, r.Pos)`);
        fn.line(`r.EndBase(sh)`);
      }
      fn.line(`return v`);
    });
    out.line(fixUnused(fn.toString()));
  }

  /** Emits the read of a root struct (params are locals named after them); returns the value. */
  rootRead(out: Code, s: IrStruct): string {
    this.st = emptyState();
    this.code = out;
    const args: IrExpr[] = s.params.map(p => ({ kind: "param", name: p.name, type: p.type }));
    return this.struct(s.id, args, {
      ...structCtx(s, "-1", this.model.structName(s.id)),
      r: "r",
      count: "-1"
    });
  }

  // ── expression context ────────────────────────────────────────────────────

  exprCtx(ctx: RCtx): ExprCtx {
    const r = ctx.r;
    const extent = (f: string, end: boolean): Ext => this.extent(f, end);
    return {
      ...this.commonExprCtx(ctx),
      mode: "read",
      elementSizes: name => {
        if (ctx.selfArray?.name !== name || !ctx.selfArray.sizes)
          throw new BackendError(`elementSizes(${name}) outside its array`);
        return ctx.selfArray.sizes;
      },
      field: (name, type) => {
        if (ctx.selfArray && ctx.selfArray.name === name) {
          return {
            code: ctx.selfArray.code,
            gt: ctx.selfArray.gt,
            kind: this.x.kindOf(type),
            safe: true
          };
        }
        const g = this.model.goField(ctx.s, name, ctx.scope);
        return this.x.typed(this.value(g), type);
      },
      builtin: name => {
        if (name === "offset") return `(${r}.Pos - ${r}.Base)`;
        if (name === "end") return `(${r}.End - ${r}.Base)`;
        if (name === "count") return ctx.count ?? "count";
        return ctx.index;
      },
      peek: (targetType, offset) => {
        const off = this.num(offset, ctx);
        const body = this.inClosure(targetType, ctx);
        return `yaffle.Peek(${r}, ${off}, ${body})`;
      },
      encodeExpr: this.exprEncoder
        ? (valCode, t, plain) => this.exprEncoder!(valCode, t, plain, ctx)
        : undefined,
      sizeof: f => {
        const e = extent(f, true);
        return `(${e.end} - ${e.start})`;
      },
      offsetof: f => `(${extent(f, false).start} - ${r}.Base)`,
      encodedSize: f => {
        const e = extent(f, true);
        return `(${e.end} - ${e.start})`;
      },
      bytesof: f => {
        const e = extent(f, true);
        const raw = `${r}.PeekBytes(${e.start}, ${e.end})`;
        return f === "this" && ctx.zeroRanges
          ? `yaffle.ZeroRanges(${raw}, ${ctx.zeroRanges})`
          : raw;
      },
      encode: f => {
        const plain = f === "this" ? undefined : this.plainEncoding(f, ctx);
        if (plain !== undefined) return plain;
        const e = extent(f, true);
        const raw = `${r}.PeekBytes(${e.start}, ${e.end})`;
        return f === "this" && ctx.zeroRanges
          ? `yaffle.ZeroRanges(${raw}, ${ctx.zeroRanges})`
          : raw;
      }
    };
  }

  /**
   * `encode(f)` of a field behind a codec: its plain encoding (the value read, encoded without
   * the field's layers), not its bytes on disk.
   */
  private plainEncoding(f: string, ctx: RCtx): string | undefined {
    const t = this.model.field(ctx.s, f, ctx.scope)?.field?.type;
    if (!t || t.kind !== "layered" || !t.layers.some(l => l.kind === "via")) return undefined;
    if (!this.exprEncoder) return undefined;
    const vt = valueTypeOf(this.model, t);
    const ex = this.exprCtx(ctx);
    const v = this.x.compile({ kind: "field", name: f, type: vt }, ex);
    return this.exprEncoder(this.x.to(v, vt, ex), t, true, ctx);
  }

  /** The locals of a field's extent (declared by emitStruct when used). */
  private extent(f: string, end: boolean): Ext {
    let e = this.st.extents.get(f);
    if (!e) {
      const n = this.st.extents.size + 1;
      e = { start: `xs${n}`, end: `xe${n}`, useStart: false, useEnd: false };
      this.st.extents.set(f, e);
    }
    e.useStart = true;
    if (end) e.useEnd = true;
    return e;
  }

  /** A count read from the data: EOF if the region can't hold that many units. */
  private count(e: IrExpr, ctx: RCtx, unit: number): string {
    const lit = literalInt(e);
    if (lit !== undefined && lit >= 0) return String(lit);
    const c = this.expr(e, ctx);
    if (c.gt === "big") return `${ctx.r}.CountBig(${c.code}, ${unit})`;
    if (c.gt === "uint64") return `${ctx.r}.CountU(${c.code}, ${unit})`;
    if (c.range && c.range[1] > (1n << 63n) - 1n)
      return `${ctx.r}.CountBig(${this.x.asBig(c, this.exprCtx(ctx))}, ${unit})`;
    return `${ctx.r}.Count(${this.x.asI64(c, true)}, ${unit})`;
  }

  private strictCode(ctx: RCtx): string {
    return ctx.s.strict ? "true" : `${ctx.r}.Strict`;
  }

  /** A field's value in the struct being read (`v`). */
  private value(g: GoField): string {
    return g.ptr ? `(*v.${g.go})` : `v.${g.go}`;
  }

  /** Assignment of a field's value. */
  private assign(g: GoField, value: string): string {
    return g.ptr ? `v.${g.go} = yaffle.Ptr(${value})` : `v.${g.go} = ${value}`;
  }

  // ── members ───────────────────────────────────────────────────────────────

  private emitMembers(ms: readonly IrMember[], ctx: RCtx): void {
    for (const m of ms) {
      if (m.kind === "field") this.emitField(m, ctx);
      else if (m.kind === "bits") this.emitBits(m, ctx);
      else if (m.kind === "block") this.emitBlock(m, ctx);
      else this.emitSwitch(m, ctx);
    }
  }

  private emitBlock(m: Extract<IrMember, { kind: "block" }>, ctx: RCtx): void {
    const c = this.code;
    const body = (bctx: RCtx): void => {
      this.emitLayers(
        m.layers,
        m.layers.length - 1,
        bctx,
        `${ctx.slot}.block`,
        undefined,
        inner => {
          this.emitMembers(m.members, inner);
          return ASSIGNED;
        }
      );
    };
    if (m.condition) {
      const parts: [string, () => void][] = [
        [`if ${stripParens(this.expr(m.condition, ctx).code)}`, () => body(inBranch(ctx, m, 0))]
      ];
      const els = m.else;
      if (els) parts.push(["else", () => this.emitMembers(els, inBranch(ctx, m, 1))]);
      c.chain(parts);
    } else if (m.layers.length) c.block("", () => body(ctx));
    else this.emitMembers(m.members, ctx);
  }

  private emitSwitch(m: Extract<IrMember, { kind: "switch" }>, ctx: RCtx): void {
    const c = this.code;
    const d = c.fresh("d");
    const disc = this.expr(m.discriminant, ctx);
    c.line(`${d} := ${disc.code}`);
    const ectx = this.exprCtx(ctx);
    const parts: [string, () => void][] = m.cases.map((cs, i) => {
      const conds = cs.values.map(v =>
        stripParens(this.x.switchCaseCond({ ...disc, code: d }, v, ectx))
      );
      const cond = conds.length > 1 ? conds.map(x => `(${x})`).join(" || ") : conds[0];
      return [
        `${i ? "else if" : "if"} ${cond}`,
        () => this.emitMembers(cs.members, inBranch(ctx, m, i))
      ];
    });
    const def = m.default;
    const last = def
      ? () => this.emitMembers(def, inBranch(ctx, m, m.cases.length))
      : () => c.line(`${ctx.r}.Fail(yaffle.CHECK, "no case matches %v", ${d})`);
    if (parts.length) c.chain([...parts, ["else", last]]);
    else last();
  }

  private emitField(f: IrField, ctx: RCtx): void {
    const c = this.code;
    const fname = f.name.startsWith("_ptr_") ? f.name.slice(5) : f.name;
    // a pointer's slot `_ptr_x` reports as x in error paths (a view scan records it on its own)
    const fieldLine = (rv: string): string =>
      fname === f.name
        ? `${rv}.Field(fr, ${goStr(fname)})`
        : `${rv}.FieldNamed(fr, ${goStr(fname)}, ${goStr(f.name)})`;
    c.line(fieldLine(ctx.r));
    const g = this.model.goFieldOfDecl(ctx.s, f);
    const fctx: RCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, field: f.name };
    const ext = this.st.needExtent.has(f.name) ? this.extent(f.name, true) : undefined;
    let start = `${ctx.r}.Pos`;
    if ((f.checks.length || ext) && !f.placement) {
      if (ext) {
        start = ext.start;
        c.line(`${start} = ${ctx.r}.Pos`);
      } else {
        start = c.fresh("s");
        c.line(`${start} := ${ctx.r}.Pos`);
      }
    }
    const forceScan = this.views && !f.output && f.name.startsWith("_ptr_");
    const fieldVt = fieldValueTypeOf(this.model, f);
    if (f.virtual) {
      // No bytes: the value is computed from earlier fields.
      const val = this.expr(f.virtual.read, ctx);
      c.line(
        this.assign(g, this.x.to(val, valueTypeOf(this.model, f.type), this.exprCtx(ctx), fname))
      );
      this.emitChecks(f.checks, fieldVt, this.value(g), start, ctx, fname, f.zeroSelf);
      return;
    }
    if (f.placement) {
      const emitPlacedWithChecks = (pc: Code, pctx: RCtx): void => {
        const savedCode = this.code;
        this.code = pc;
        const cs = this.emitPlaced(f, g, pctx, ext, forceScan);
        this.emitChecks(f.checks, fieldVt, this.value(g), cs, pctx, fname, f.zeroSelf);
        this.code = savedCode;
      };
      if (f.placement.deferred) {
        const dc = c.child();
        dc.line(fieldLine(fctx.r));
        emitPlacedWithChecks(dc, fctx);
        this.st.deferred.push(dc.toString());
      } else {
        emitPlacedWithChecks(c, fctx);
      }
      return;
    }
    if (f.from) {
      this.emitFrom(f, g, fctx);
    } else {
      this.lastRaw = undefined;
      const v = this.read(f.type, {
        ...fctx,
        lazyVia: forceScan ? false : this.st.lazyVia.has(f.name),
        lazyPiece: this.st.lazyPieces.has(f.name)
      });
      if (v !== ASSIGNED) c.line(this.assign(g, v));
      if (this.lastRaw && isOneWay(f.type) && g.raw) {
        const raw = this.lastRaw;
        c.line(g.ptr ? `v.${g.raw.go} = yaffle.Ptr(${raw})` : `v.${g.raw.go} = ${raw}`);
      }
      if (ext) c.line(`${ext.end} = ${ctx.r}.Pos`);
    }
    this.emitChecks(f.checks, fieldVt, this.value(g), start, ctx, fname, f.zeroSelf);
  }

  /** A placed (`at` / pointer) field: its target is read at the offset. Returns the start local. */
  private emitPlaced(
    f: IrField,
    g: GoField,
    ctx: RCtx,
    ext: Ext | undefined,
    forceScan = false
  ): string {
    const c = this.code;
    const pl = f.placement!;
    const cs = ext ? ext.start : c.fresh("s");
    if (!ext) c.line(`var ${cs} int`);
    const followTarget = (): void => {
      const o = c.fresh("o");
      c.line(`${o} := ${this.num(pl.offset, ctx)}`);
      const addr = c.fresh("at");
      c.line(`${addr} := ${ctx.r}.Base + ${o}`);
      c.line(`${cs} = ${addr}`);
      if (ext) c.line(`${ext.end} = -1`);
      const dp = forceScan ? c.fresh("dp") : "";
      if (forceScan) c.line(`${dp} := ${ctx.r}.BeginDeep()`);
      const key = this.targetKey(f.type, ctx);
      const body = this.inClosure(f.type, { ...ctx, identKey: structKey(f.type, key) });
      const fn = this.targetFn(f.type, pl.ownership === "ref");
      let follow = `${fn}(${ctx.r}, ${addr}, ${key}, ${body})`;
      if (pl.nullWhen && !pl.emptyIsNull && !isNilable(this.model.goType(f.type)) && !g.ptr) {
        follow = `yaffle.Ptr(${follow})`;
      }
      c.line(this.assign(g, follow));
      if (forceScan) c.line(`${ctx.r}.EndDeep(${dp})`);
      if (ext) {
        const size = this.model.staticSize(f.type);
        c.line(
          `${ext.end} = ${size !== undefined ? `${addr} + ${size}` : `${ctx.r}.LastTargetEnd`}`
        );
      }
    };
    if (pl.nullWhen) {
      const isNull = this.expr(pl.nullWhen, ctx).code;
      c.chain([
        [
          `if ${stripParens(isNull)}`,
          () => {
            if (this.views) c.line(`${ctx.r}.NoTarget()`);
            if (pl.emptyIsNull) c.line(this.assign(g, emptyValue(f.type, this.model)));
            else c.line(`v.${g.go} = nil`);
            c.line(`${cs} = ${ctx.r}.Base`);
            if (ext) c.line(`${ext.end} = ${ctx.r}.Base`);
          }
        ],
        ["else", followTarget]
      ]);
    } else {
      followTarget();
    }
    return cs;
  }

  /** A field read from a stream; views may defer the read to a getter. */
  private emitFrom(f: IrField, g: GoField, ctx: RCtx): void {
    const c = this.code;
    const readFrom = (view: boolean): string => {
      const stream = this.stream(f.from!.stream, ctx);
      const sr = c.fresh("sr");
      this.code.line(`${sr} := ${ctx.r}.${view ? "SubView" : "Sub"}(${stream})`);
      return this.read(f.type, { ...ctx, r: sr });
    };
    if (this.st.deferFrom.has(f.name)) {
      const closure = this.closureOf("any", () => readFrom(true));
      c.chain([
        [`if ${ctx.r}.Lazy()`, () => c.line(`${ctx.r}.Defer(${goStr(f.name)}, ${closure})`)],
        ["else", () => c.line(this.assign(g, readFrom(false)))]
      ]);
    } else c.line(this.assign(g, readFrom(false)));
  }

  private emitChecks(
    checks: readonly { expr: IrExpr; message: string; strictOnly: boolean; deferred?: true }[],
    vt: IrValueType,
    value: string,
    start: string,
    ctx: RCtx,
    field?: string,
    zeroSelf?: number
  ): void {
    let zRanges: string | undefined;
    if (zeroSelf !== undefined && this.st.zeroFields.length) {
      const fields = this.st.zeroFields.filter(z => z.rank >= zeroSelf);
      const eThis = this.extent("this", true);
      const pairs = fields.map(z => {
        const e = this.extent(z.name, true);
        return `{max(0, ${e.start} - ${eThis.start}), max(0, ${e.end} - ${eThis.start})}`;
      });
      zRanges = `[][2]int{${pairs.join(", ")}}`;
    }
    for (const ch of checks) {
      const ictx: RCtx = {
        ...ctx,
        it: this.x.typed(value, vt),
        ...(ch.deferred && zRanges ? { zeroRanges: zRanges } : {})
      };
      const cond = this.expr(ch.expr, ictx).code;
      const guard = ch.strictOnly ? `${this.strictCode(ctx)} && ` : "";
      const fail = (): void => {
        this.code.block(`if ${guard}!${wrapNot(cond)}`, () => {
          this.code.line(`${ctx.r}.CheckFail(${goStr(ch.message)}, ${start})`);
        });
      };
      if (!ch.deferred) {
        fail();
        continue;
      }
      // `@verify`: once the members are read (the formula may read later fields)
      this.st.verify = true;
      this.code.line("verify = append(verify, func() {");
      this.code.indent(() => {
        this.code.line(`${ctx.r}.Field(fr, ${goStr(field ?? "")})`);
        fail();
      });
      this.code.line("})");
    }
  }

  /** Emits whatever f emits inside a func literal returning `goType`. */
  private closureOf(goType: string, f: () => string): string {
    const { inner, value } = this.capture(f);
    if (inner.empty) return funcLit(`func() ${goType}`, value);
    const body = new Code();
    body.block(`func() ${goType}`, () => {
      body.append(inner);
      body.line(`return ${value}`);
    });
    return body.toString();
  }

  /** The read of t inside a func literal. */
  private inClosure(t: IrType, ctx: RCtx): string {
    return this.closureOf(this.model.goType(t), () => this.read(t, ctx));
  }

  private targetFn(t: IrType, isRef = false): string {
    const base = stripLayers(t).kind === "struct" ? "yaffle.TargetStruct" : "yaffle.Target";
    return isRef ? `${base}Ref` : base;
  }

  private stream(st: IrStreamExpr, ctx: RCtx): string {
    switch (st.kind) {
      case "field":
        return `yaffle.BytesStream(v.${this.model.goField(ctx.s, st.field, ctx.scope).go})`;
      case "each": {
        const g = this.model.goField(ctx.s, st.array, ctx.scope);
        const et = this.model.elementStruct(ctx.s, st.array);
        if (!et) throw new BackendError(`${st.array} is not an array of structs`);
        const pg = this.model.goField(et, st.field);
        const en = this.model.structName(et.id);
        return `yaffle.JoinPieces(v.${g.go}, func(x *${en}) []byte { return x.${pg.go} }, func(x *${en}) *yaffle.Meta { return &x.yfl }, ${goStr(st.field)})`;
      }
    }
  }

  // ── types ─────────────────────────────────────────────────────────────────

  /** Emits statements for reading t; returns an expression to evaluate right after them. */
  private read(t: IrType, ctx: RCtx): string {
    if (ctx.lazyVia && t.kind !== "layered" && t.kind !== "struct")
      ctx = { ...ctx, lazyVia: false };
    if (ctx.lazyPiece && t.kind !== "layered") ctx = { ...ctx, lazyPiece: false };
    if (t.kind === "struct" && this.model.identityStructs.has(t.struct)) {
      const key = ctx.identKey ?? this.targetKey(t, ctx);
      const body = this.closureOf(this.model.goType(t), () =>
        this.readInner(t, { ...ctx, identKey: undefined })
      );
      return `yaffle.Inline(${ctx.r}, ${key}, ${body})`;
    }
    return this.readInner(t, ctx);
  }

  private readInner(t: IrType, ctx: RCtx): string {
    const r = ctx.r;
    switch (t.kind) {
      case "prim":
        return this.prim(t.prim, this.leOf(t.endian, ctx), r);
      case "dynInt":
        return `${r}.${t.signed ? "DynIntI" : "DynIntU"}(${this.len(t.width, ctx)}, ${this.leOf(t.endian, ctx)})`;
      case "bool":
        return `${r}.Bool(${this.strictCode(ctx)})`;
      case "string": {
        const le = t.unit === 1 ? "true" : this.leOf(t.endian, ctx);
        const enc = encConst(t.encoding);
        if (t.length.kind === "count")
          return `${r}.${t.exact ? "StrExact" : "Str"}(${this.count(t.length.expr, ctx, t.unit)}, ${t.unit}, ${enc}, ${le})`;
        if (t.length.kind === "until") {
          const term = this.unitOf(this.expr(t.length.terminator, ctx));
          return `${r}.StrUntilTerm(${t.unit}, ${enc}, ${le}, ${term})`;
        }
        const res = t.length.kind === "rest" ? (t.length.reserveEnd ?? 0) : 0;
        if (res || t.exact) {
          return `${r}.StrRestOpts(${t.unit}, ${enc}, ${le}, ${res}, ${Boolean(t.exact)})`;
        }
        return `${r}.StrRest(${t.unit}, ${enc}, ${le})`;
      }
      case "bytes":
        if (t.length.kind === "count") return `${r}.Bytes(${this.count(t.length.expr, ctx, 1)})`;
        if (t.length.kind === "until")
          return `${r}.BytesUntil(${this.byteOf(this.expr(t.length.terminator, ctx))})`;
        if (t.length.kind === "while" || t.length.kind === "untilPredicate") {
          const b = this.code.fresh("b");
          this.code.line(`${b} := []byte{}`);
          const vt: IrValueType = { kind: "int", bits: 8, signed: false };
          if (t.length.kind === "while") {
            const wcond = this.expr(t.length.condition, ctx).code;
            this.code.block(`for ${stripParens(wcond)}`, () =>
              this.code.line(`${b} = append(${b}, ${r}.U8())`)
            );
          } else {
            const predExpr = t.length.predicate;
            this.code.block("for", () => {
              const el = this.code.fresh("ub");
              this.code.line(`${el} := ${r}.U8()`);
              this.code.line(`${b} = append(${b}, ${el})`);
              const pcond = this.expr(predExpr, { ...ctx, it: this.x.typed(el, vt) }).code;
              this.code.block(`if ${stripParens(pcond)}`, () => this.code.line("break"));
            });
          }
          return b;
        }
        return t.length.reserveEnd
          ? `${r}.BytesRestReserve(${t.length.reserveEnd})`
          : `${r}.BytesRest()`;
      case "array":
        return this.array(t, ctx);
      case "struct":
        return this.struct(t.struct, t.args, ctx);
      case "enum": {
        const raw = this.prim(this.model.enum(t.enum).storage, this.leOf(t.endian, ctx), r);
        if (this.model.enum(t.enum).open) return `${this.model.enumName(t.enum)}(${raw})`;
        const s = this.code.fresh("s");
        this.code.line(`${s} := ${r}.Pos`);
        return this.checkedEnum(t.enum, raw, s, ctx);
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        if (x.kind !== "type") throw new BackendError(`extern ${x.name} is not a type`);
        const args = this.args(t.args, x.params, ctx);
        const vt = this.model.goValueType(x.valueType);
        const fixed = x.fixedSize ?? -1;
        const read = `yaffle.ReadExtern[${vt}](${r}, ${this.mod.extern(t.extern)}, []any{${args.join(", ")}}, ${fixed})`;
        // an unknown value of a closed enum is the host's error (IR.md §5)
        if (x.valueType.kind !== "enum") return read;
        const open = this.model.enum(x.valueType.enum).open;
        return `yaffle.HostEnum(${read}, ${open}, ${goStr(x.name)})`;
      }
      case "union":
        return this.union(t, ctx);
      case "transform": {
        const it = this.code.fresh("it");
        this.code.line(`${it} := ${this.read(t.inner, ctx)}`);
        if (!t.write) this.lastRaw = it;
        const itc = this.x.typed(it, valueTypeOf(this.model, t.inner));
        const v = this.expr(t.read, { ...ctx, it: itc });
        return this.x.to(v, t.valueType, this.exprCtx(ctx));
      }
      case "layered":
        return this.emitLayers(t.layers, t.layers.length - 1, ctx, ctx.slot, t.inner, inner =>
          this.read(t.inner, inner)
        );
    }
  }

  /** A value of a closed enum (CHECK unless it is a member). */
  private checkedEnum(id: string, raw: string, start: string, ctx: RCtx): string {
    const c = this.code;
    const e = c.fresh("e");
    c.line(`${e} := ${this.model.enumName(id)}(${raw})`);
    c.block(`if !${e}.IsKnown()`, () =>
      c.line(`${ctx.r}.FailAt(yaffle.CHECK, ${start}, "%d is not a member of the enum", ${e})`)
    );
    return e;
  }

  private union(t: Extract<IrType, { kind: "union" }>, ctx: RCtx): string {
    const c = this.code;
    const info = this.model.unionOf(t);
    const u = c.fresh("u");
    c.line(`${u} := &${info.go}{}`);
    c.line(
      `${ctx.r}.Union([]string{${t.variants.map(v => goStr(v.name)).join(", ")}}, func(i int) {`
    );
    c.indent(() => {
      c.line("switch i {");
      t.variants.forEach((v, i) => {
        c.line(`case ${i}:`);
        c.indent(() => {
          c.line(`${u}.${info.variants[i]!.go} = ${this.read(v.type, ctx)}`);
          c.line(`${u}.Type = ${goStr(v.name)}`);
        });
      });
      c.line("}");
    });
    c.line("})");
    return u;
  }

  private prim(p: string, le: string, r: string): string {
    switch (p) {
      case "u8":
        return `${r}.U8()`;
      case "i8":
        return `${r}.I8()`;
      case "u24":
        return `uint32(${r}.UN(3, ${le}))`;
      case "i24":
        return `int32(${r}.IN(3, ${le}))`;
      case "u40":
      case "u48":
      case "u56":
        return `${r}.UN(${primSize(p)}, ${le})`;
      case "i40":
      case "i48":
      case "i56":
        return `${r}.IN(${primSize(p)}, ${le})`;
      default:
        return `${r}.${p.toUpperCase()}(${le})`;
    }
  }

  private struct(id: string, args: readonly IrExpr[], ctx: RCtx): string {
    const s = this.model.struct(id);
    const call = (inner: RCtx): string =>
      `read${this.model.structName(id)}(${[inner.r, ...this.structArgs(s, args, inner)].join(", ")})`;
    // struct layers apply here, reading this use site's arguments
    const layers = boundStructLayers(
      s,
      args,
      s.base ? s.layers.filter(l => l.kind !== "alignEnd") : s.layers
    );
    if (!layers.length) return call(ctx);
    return this.emitLayers(
      layers,
      layers.length - 1,
      ctx,
      `${ctx.slot}#${s.name}`,
      { kind: "struct", struct: id, args: [] },
      call
    );
  }

  private array(t: Extract<IrType, { kind: "array" }>, ctx: RCtx): string {
    const c = this.code;
    const r = ctx.r;
    const a = c.fresh("a");
    const i = c.fresh("i");
    const ix = c.fresh("ix");
    const elemGo = this.model.goType(t).slice(2);
    const nullable = Boolean(t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull);
    const setIndex =
      this.elementUsesIndex(t.element, false) ||
      (t.elementPlacement !== undefined &&
        someExpr(t.elementPlacement.offset, x => x.kind === "builtinValue" && x.name === "index"));
    const setCount = this.elementUsesCount(t.element);
    let countExpr = ctx.count;
    let countVar: string | undefined;
    const es = this.model.staticSize(t.element);
    if (t.length.kind === "count") {
      countVar = c.fresh("n");
      c.line(
        `${countVar} := ${t.elementPlacement ? this.len(t.length.expr, ctx) : this.count(t.length.expr, ctx, es ?? 1)}`
      );
      countExpr = countVar;
      const capHint =
        es !== undefined && es > 0 && !t.elementPlacement
          ? `max(0, min(${countVar}, (${r}.End-${r}.Pos)/${es}))`
          : `min(${countVar}, 1024)`;
      c.line(`${a} := make([]${elemGo}, 0, ${capHint})`);
    } else c.line(`${a} := []${elemGo}{}`);
    const elemVt =
      valueTypeOf(this.model, t).kind === "array"
        ? (valueTypeOf(this.model, t) as { kind: "array"; element: IrValueType }).element
        : valueTypeOf(this.model, t.element);
    const selfRef = ctx.field && !ctx.selfArray && arraySelfRefs(t, ctx.field);
    // `elementSizes(arr)` in the elements: the bytes of each element read so far
    const sizes = selfRef && usesElementSizes(t, ctx.field) ? c.fresh("z") : undefined;
    if (sizes && t.elementPlacement) throw new BackendError("elementSizes() needs inline elements");
    if (sizes) c.line(`${sizes} := []int64{}`);
    const ectx: RCtx = {
      ...ctx,
      index: i,
      count: countExpr,
      idx: [...ctx.idx, i],
      ...(selfRef
        ? { selfArray: { name: ctx.field!, code: a, gt: `[]${elemGo}`, elem: elemVt, sizes } }
        : {})
    };
    const loopBody = (read: () => string, post?: (el: string) => void): void => {
      c.line(`${r}.SetIndex(${ix}, ${i})`);
      if (setIndex) c.line(`${r}.Index = ${i}`);
      const p = sizes ? c.fresh("p") : "";
      if (sizes) c.line(`${p} := ${r}.Pos`);
      let v = read();
      if (sizes) {
        const e = c.fresh("el");
        c.line(`${e} := ${v}`);
        c.line(`${sizes} = append(${sizes}, int64(${r}.Pos-${p}))`);
        v = e;
      }
      if (post) post(v);
      else c.line(`${a} = append(${a}, ${v})`);
    };
    c.line(`${ix} := ${r}.PushIndex()`);
    const savedIndex = setIndex ? c.fresh("ri") : "";
    if (setIndex) c.line(`${savedIndex} := ${r}.Index`);
    const savedCount = setCount && countVar ? c.fresh("rc") : "";
    if (setCount && countVar) {
      c.line(`${savedCount} := ${r}.ArrayCount`);
      c.line(`${r}.ArrayCount = ${countVar}`);
    }
    const len = t.length;
    const ep = t.elementPlacement;
    // Placed elements are read at their offsets; the others where the previous one ended.
    const readEl = (): string => {
      if (!ep) return this.read(t.element, ectx);
      const readTarget = (): string => {
        const addr = c.fresh("at");
        c.line(`${addr} := ${r}.Base + ${this.num(ep.offset, ectx)}`);
        if (len.kind === "rest") {
          const res = len.reserveEnd ?? 0;
          c.block(`if ${addr} >= ${r}.End${res ? ` - ${res}` : ""}`, () => c.line("break"));
        }
        const key = this.targetKey(t.element, ectx);
        const body = this.inClosure(t.element, { ...ectx, identKey: structKey(t.element, key) });
        const ref = ep.ownership === "ref";
        let resExpr: string;
        // pointers are targets (shared, followed lazily by views); `at` elements, and elements
        // reading `$index` or `$count`, are read in place
        const asTarget =
          ctx.field !== undefined &&
          pointerArray(ctx.s, ctx.field) &&
          !this.elementUsesIndex(t.element, false) &&
          !setCount;
        if (!asTarget) {
          resExpr = `yaffle.${ref ? "PeekAtRef" : "PeekAt"}(${r}, ${addr}, ${body})`;
        } else {
          resExpr = `${this.targetFn(t.element, ref)}(${r}, ${addr}, ${key}, ${body})`;
        }
        if (nullable && !isNilable(this.model.goType(t.element))) {
          resExpr = `yaffle.Ptr(${resExpr})`;
        }
        return resExpr;
      };
      if (ep.nullWhen) {
        const isNull = this.expr(ep.nullWhen, ectx).code;
        const empty = ep.emptyIsNull ? emptyValue(t.element, this.model) : "nil";
        const el = c.fresh("el");
        c.line(`var ${el} ${elemGo}`);
        c.chain([
          [
            `if ${stripParens(isNull)}`,
            () => {
              if (this.views) c.line(`${r}.NoTarget()`);
              c.line(`${el} = ${empty}`);
            }
          ],
          ["else", () => c.line(`${el} = ${readTarget()}`)]
        ]);
        return el;
      }
      return readTarget();
    };
    if (len.kind === "count") {
      c.block(`for ${i} := 0; ${i} < ${countVar}; ${i}++`, () => loopBody(readEl));
    } else if (len.kind === "rest") {
      if (ep) {
        c.block(`for ${i} := 0; ; ${i}++`, () => loopBody(readEl));
      } else {
        const res = len.reserveEnd ?? 0;
        let rw: string | undefined;
        if (res > 0) {
          const avail = c.fresh("av");
          rw = c.fresh("w");
          c.line(`${avail} := ${r}.End - ${r}.Pos`);
          c.block(`if ${avail} < ${res}`, () =>
            c.line(
              `${r}.Fail(yaffle.EOF, "need ${res} trailing bytes at 0x%x, only %d left", ${r}.Pos, ${avail})`
            )
          );
          c.line(`${rw} := ${r}.Window(${avail} - ${res})`);
        }
        c.block(`for ${i} := 0; ${r}.Pos < ${r}.End; ${i}++`, () => loopBody(readEl));
        if (rw) c.line(`${r}.End = ${rw}`);
      }
    } else if (len.kind === "while") {
      c.block(`for ${i} := 0; ; ${i}++`, () => {
        c.line(`${r}.SetIndex(${ix}, ${i})`);
        if (setIndex) c.line(`${r}.Index = ${i}`);
        const cond = this.expr(len.condition, ectx).code;
        c.block(`if !${wrapNot(cond)}`, () => c.line("break"));
        c.line(`${a} = append(${a}, ${readEl()})`);
      });
    } else {
      c.block(`for ${i} := 0; ; ${i}++`, () =>
        loopBody(readEl, el => this.terminated(len, t.element, el, a, ctx))
      );
    }
    if (setCount && countVar) c.line(`${r}.ArrayCount = ${savedCount}`);
    if (setIndex) c.line(`${r}.Index = ${savedIndex}`);
    c.line(`${r}.PopIndex(${ix})`);
    return a;
  }

  /**
   * After reading element el of a terminated array: `until v` drops the terminator,
   * `until <predicate>` keeps the element that ends it.
   */
  private terminated(len: IrLength, elem: IrType, el: string, a: string, ctx: RCtx): void {
    const c = this.code;
    const e = c.fresh("el");
    c.line(`${e} := ${el}`);
    const vt = valueTypeOf(this.model, elem);
    if (len.kind === "untilPredicate") {
      c.line(`${a} = append(${a}, ${e})`);
      const cond = this.expr(len.predicate, { ...ctx, it: this.x.typed(e, vt) }).code;
      c.block(`if ${stripParens(cond)}`, () => c.line("break"));
      return;
    }
    if (len.kind !== "until") throw new BackendError(`unexpected length ${len.kind}`);
    const term = this.expr(len.terminator, ctx);
    const eq = this.x.equality("==", this.x.typed(e, vt), term, this.exprCtx(ctx));
    c.block(`if ${stripParens(eq)}`, () => c.line("break"));
    c.line(`${a} = append(${a}, ${e})`);
  }

  /**
   * Identity key of a target: type key, plus argument values for parameterized structs, lengths
   * and the target's own `@size` windows.
   */
  private targetKey(t: IrType, ctx: RCtx): string {
    const keyed = stripLayers(t);
    let inner = keyed;
    while (inner.kind === "transform") inner = stripLayers(inner.inner);
    const base = this.model.typeKey(keyed);
    const exprs: IrExpr[] = [];
    if (inner.kind === "struct") exprs.push(...inner.args);
    if (
      (inner.kind === "bytes" || inner.kind === "string" || inner.kind === "array") &&
      inner.length.kind === "count"
    )
      exprs.push(inner.length.expr);
    const parts = (es: IrExpr[]): string =>
      es
        .map(a => {
          const ce = this.expr(a, ctx);
          const typed = (ce.kind === "int" && ce.gt === "untyped") || ce.kind === "enum";
          return `yaffle.KeyArg(${typed ? `int64(${ce.code})` : ce.code})`;
        })
        .join(` + "," + `);
    let key = exprs.length ? `${goStr(base + "(")} + ${parts(exprs)} + ")"` : goStr(base);
    // the windows last, as `@size(…)` (views key materialized values by them)
    const wins = windowSizes(t);
    if (wins.length) key = `${key} + "@size(" + ${parts(wins)} + ")"`;
    return key;
  }

  private emitBits(b: IrBits, ctx: RCtx): void {
    const c = this.code;
    const u = c.fresh("u");
    const s = c.fresh("s");
    c.line(`${s} := ${ctx.r}.Pos`);
    const le = primSize(b.storage) === 1 ? "true" : this.leOf(b.endian, ctx);
    c.line(`${u} := ${ctx.r}.Uint(${`yaffle.${b.storage.toUpperCase()}`}, ${le})`);
    for (const f of b.fields) {
      const mask = formatInt((1n << BigInt(f.width)) - 1n);
      const raw = f.shift ? `((${u} >> ${f.shift}) & ${mask})` : `(${u} & ${mask})`;
      if (f.name === null) {
        c.block(`if ${this.strictCode(ctx)} && ${raw} != 0`, () =>
          c.line(`${ctx.r}.FailAt(yaffle.CHECK, ${s}, "reserved bits are not zero")`)
        );
        continue;
      }
      c.line(`${ctx.r}.Field(fr, ${goStr(f.name)})`);
      const g = this.model.goFieldOfDecl(ctx.s, f);
      c.line(this.assign(g, this.bitValue(f.type, raw, f.width, ctx, s)));
      this.emitChecks(f.checks, valueTypeOf(this.model, f.type), this.value(g), s, ctx, f.name);
    }
  }

  private bitValue(t: IrType, raw: string, width: number, ctx: RCtx, start: string): string {
    const inner = t.kind === "layered" ? t.inner : t;
    if (inner.kind === "bool") return `${raw} != 0`;
    if (inner.kind === "enum") {
      if (this.model.enum(inner.enum).open) return `${this.model.enumName(inner.enum)}(${raw})`;
      return this.checkedEnum(inner.enum, raw, start, ctx);
    }
    if (inner.kind === "prim") {
      const go = primGo(inner.prim);
      if (inner.prim[0] === "i") return `${go}(yaffle.SignExtend(${raw}, ${width}))`;
      return go === "uint64" ? raw : `${go}(${raw})`;
    }
    if (inner.kind === "transform") {
      const it = this.code.fresh("it");
      this.code.line(`${it} := ${this.bitValue(inner.inner, raw, width, ctx, start)}`);
      const v = this.expr(inner.read, {
        ...ctx,
        it: this.x.typed(it, valueTypeOf(this.model, inner.inner))
      });
      return this.x.to(v, inner.valueType, this.exprCtx(ctx));
    }
    return raw;
  }

  // ── layers ────────────────────────────────────────────────────────────────

  /**
   * Emits layers[idx] down to layers[0] (outermost first) around inner, and returns the value
   * expression (or ASSIGNED).
   */
  private emitLayers(
    layers: readonly IrLayer[],
    idx: number,
    ctx: RCtx,
    slot: string,
    innerType: IrType | undefined,
    inner: (ctx: RCtx) => string
  ): string {
    if (idx < 0) return inner(ctx);
    const l = layers[idx]!;
    const c = this.code;
    const r = ctx.r;
    const next = (x: RCtx): string => this.emitLayers(layers, idx - 1, x, slot, innerType, inner);
    const capture = (x: RCtx): string => {
      const v = next(x);
      if (v === ASSIGNED) return v;
      const t = c.fresh("t");
      c.line(`${t} := ${v}`);
      return t;
    };
    // A padding layer marked strict checks its fill even outside strict mode.
    const strictOf = (x: { strict?: true }): string => (x.strict ? "true" : this.strictCode(ctx));
    switch (l.kind) {
      case "align":
        c.line(this.alignCall(l, ctx));
        return next(ctx);
      case "padBefore":
        c.line(`${r}.Pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)}, ${strictOf(l)})`);
        return next(ctx);
      case "padAfter": {
        const v = capture(ctx);
        c.line(`${r}.Pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)}, ${strictOf(l)})`);
        return v;
      }
      case "alignEnd": {
        const v = capture(ctx);
        c.line(this.alignCall(l, ctx));
        return v;
      }
      case "size": {
        const w = c.fresh("w");
        c.line(`${w} := ${r}.Window(${this.len(l.size, ctx)})`);
        const v = capture(ctx);
        const fill = l.fill ? this.fill(l.fill, ctx) : "yaffle.Fill{}";
        c.line(`${r}.CloseWindow(${w}, ${strictOf(l)}, ${fill})`);
        return v;
      }
      case "via":
        return this.emitVia(l, layers, idx, ctx, slot, innerType, next);
      case "endian": {
        const e = c.fresh("e");
        const le = c.fresh("le");
        c.line(`${e} := ${this.expr(l.value, ctx).code}`);
        c.line(`${le} := ${e} == yaffle.LE`);
        return next({ ...ctx, endian: e, le });
      }
      case "strict": {
        const sv = c.fresh("st");
        c.line(`${sv} := ${r}.Strict`);
        c.line(`${r}.Strict = true`);
        const v = capture(ctx);
        c.line(`${r}.Strict = ${sv}`);
        return v;
      }
    }
  }

  /**
   * A codec layer: the rest of the region is decoded and the inner layers read from the decoded
   * bytes, remembered for codec reuse. A view's shallow scan may leave the region undecoded: a
   * deferred read (lazy codec region) or a lazy stream piece.
   */
  private emitVia(
    l: Extract<IrLayer, { kind: "via" }>,
    layers: readonly IrLayer[],
    idx: number,
    ctx: RCtx,
    slot: string,
    innerType: IrType | undefined,
    next: (x: RCtx) => string
  ): string {
    const c = this.code;
    const r = ctx.r;
    const codec = this.model.codec(l.codec);
    const args = this.args(l.args, codec.params, ctx);
    let outSize = "-1";
    for (let k = idx - 1; k >= 0; k--) {
      const ll = layers[k]!;
      if (ll.kind === "via") break;
      if (ll.kind === "size") {
        outSize = this.len(ll.size, ctx);
        break;
      }
    }
    const s = c.fresh("s");
    const input = c.fresh("in");
    const d = c.fresh("d");
    c.line(`${s} := ${r}.Pos`);
    c.line(`${input} := ${r}.PeekBytes(${r}.Pos, ${r}.End)`);
    const cctx = `&yaffle.CodecCtx{Context: ${r}.Ctx, Args: []any{${args.join(", ")}}, OutputSize: ${outSize}}`;
    const impl = this.mod.extern(l.codec);
    const decode = (out: string): string =>
      `${out} := yaffle.Decode(${impl}, ${goStr(codec.name)}, ${input}, ${cctx}, ${r}.At(${s}))`;
    const slotKey = `${slot}#${idx}`;
    const isStruct = innerType !== undefined && stripLayers(innerType).kind === "struct";
    // The decoded bytes are remembered by the struct inside, or by the struct owning the field.
    // Reuse keys name the codec's arguments: content encoded with other ones isn't reused.
    const key = (k: string): string =>
      args.length ? `yaffle.CodecSlot(${k}, ${args.join(", ")})` : k;
    const remember = (value: string | undefined, consumed: string): string =>
      value && isStruct
        ? `${value}.yfl.RememberCodec(${key(goStr(slotKey))}, ${input}${consumed}, ${d})`
        : `v.yfl.RememberCodec(${key(this.slotCode(slotKey, ctx))}, ${input}${consumed}, ${d})`;

    if ((ctx.lazyVia || ctx.lazyPiece) && !codec.streaming && innerType) {
      const t = c.fresh("t");
      c.line(`var ${t} ${this.model.goType(innerType)}`);
      const lazyRead = (): string => {
        const sr = c.fresh("sr");
        const x = { ...ctx, lazyVia: false, lazyPiece: false };
        if (codec.ranged && !ctx.lazyPiece) {
          this.code.line(
            `${sr} := ${r}.RangedView(${impl}, ${goStr(codec.name)}, ${input}, ${cctx}, ${s})`
          );
        } else {
          const dd = c.fresh("d");
          this.code.line(decode(dd));
          this.code.line(`${sr} := ${r}.${ctx.lazyPiece ? "Decoded" : "DecodedView"}(${dd}, ${s})`);
        }
        return next({ ...x, r: sr });
      };
      // The piece's decoded length, when the data states it (`@size(n)` right inside the codec).
      let pieceSize = "-1";
      if (idx === 1 && layers[0]!.kind === "size" && innerType.kind === "bytes") {
        if (innerType.length.kind === "rest") pieceSize = outSize;
      }
      const field = goStr(ctx.field ?? "");
      c.chain([
        [
          `if !${r}.Lazy()`,
          () => {
            c.line(decode(d));
            const sr = c.fresh("sr");
            c.line(`${sr} := ${r}.Decoded(${d}, ${s})`);
            c.line(`${t} = ${next({ ...ctx, r: sr, lazyVia: false })}`);
            c.line(remember(t, ""));
          }
        ],
        [
          "else",
          () => {
            if (ctx.lazyPiece) {
              const cl = this.closureOf("[]byte", lazyRead);
              c.line(`v.yfl.SetLazyPiece(${field}, ${r}.NewLazyPiece(${pieceSize}, ${cl}))`);
            } else c.line(`${r}.Defer(${field}, ${this.closureOf("any", lazyRead)})`);
          }
        ]
      ]);
      c.line(`${r}.Pos = ${s} + len(${input})`);
      return t;
    }

    let consumed = `len(${input})`;
    if (codec.streaming) {
      consumed = c.fresh("n");
      c.line(
        `${d}, ${consumed} := yaffle.DecodeStreaming(${impl}, ${goStr(codec.name)}, ${input}, ${cctx}, ${r}.At(${s}))`
      );
    } else c.line(decode(d));
    const sr = c.fresh("sr");
    c.line(`${sr} := ${r}.Decoded(${d}, ${s})`);
    const v = next({ ...ctx, r: sr });
    const t = v === ASSIGNED ? undefined : c.fresh("t");
    if (t) c.line(`${t} := ${v}`);
    c.line(`${r}.Pos = ${s} + ${consumed}`);
    c.line(remember(t, `[:${consumed}]`));
    return t ?? ASSIGNED;
  }

  /** An `align`/`alignEnd` layer on read: from the base or the file. */
  private alignCall(l: Extract<IrLayer, { kind: "align" | "alignEnd" }>, ctx: RCtx): string {
    const strict = l.strict ? "true" : this.strictCode(ctx);
    const to = this.num(l.to, ctx);
    const fill = this.fill(l.fill, ctx);
    if (l.from === "file") {
      return `${ctx.r}.AlignAt(${to}, true, ${fill}, ${strict})`;
    }
    return `${ctx.r}.Align(${to}, ${fill}, ${strict})`;
  }
}

/** The empty value of an array, bytes or string type (for `@nullable(empty)`). */
export function emptyValue(t: IrType, model: { goType(t: IrType): string }): string {
  const x = stripLayers(t);
  return x.kind === "string" ? '""' : `${model.goType(x)}{}`;
}

function wrapNot(cond: string): string {
  return cond.startsWith("(") && stripParens(cond) !== cond ? cond : `(${cond})`;
}

/** A struct target's key, for the struct read right inside it (other targets: none). */
function structKey(t: IrType, key: string): string | undefined {
  return stripLayers(t).kind === "struct" ? key : undefined;
}
