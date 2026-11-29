/**
 * Reader emitter: one `read(Reader, params…)` method per struct (and for views a `scan` method),
 * imperative code over the runtime `Reader` following docs/IR.md §2.
 *
 * Java lambdas may only capture effectively final locals, so generated readers keep mutable state
 * in objects: the current field and array indices live in a `Frame` (`$fr`), field extents for
 * `sizeof`/`offsetof` on read in an `int[]` (`$x`), and hidden fields on the struct object.
 */
import type {
  IrBits,
  IrElementPlacement,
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
import {
  arraySelfRefs,
  exprHas,
  forEachMember,
  isOneWay,
  literalInt,
  pieceLength,
  primSize,
  readExtentFields,
  structUnder,
  unlayer,
  usesCount,
  usesIndex
} from "./analysis.ts";
import { boundStructLayers, usesElementSizes, windowSizes } from "../../ir/walk.ts";
import { Code, ident, longLit, str, stripParens, wrap } from "./code.ts";
import { codecKey, Emitter, slotKey, type EmitCtx } from "./emitter.ts";
import type { ExprCtx } from "./expr.ts";
import { lazyType, viewFields } from "./views.ts";

export interface RCtx extends EmitCtx {
  /** Reader variable. */
  r: string;
  /** The field being read. */
  field?: string | undefined;
  /** Runtime `[start, end)` pairs of fields to zero in `bytesof(this)` / `encode(this)`. */
  zeroRanges?: string | undefined;
  /** View scan mode: composite fields become view values (child nodes, lists, lazies). */
  scan?: boolean | undefined;
  /** The ViewScan variable (scan mode). */
  vs?: string | undefined;
  /** Frame code for view paths ("$fr" in the struct body, "null" inside lazy closures). */
  frame?: string | undefined;
  /**
   * Identity key of the struct target being read: the struct read right inside it is that object.
   * In scan mode, the code of the target's own `@size` windows, which its view node is keyed by.
   */
  identKey?: string | undefined;
}

interface StructState {
  /** Extent slots in `$x`: field → index of its start (end = index + 1). */
  extents: Map<string, number>;
  needExtent: Set<string>;
  maxDepth: number;
  /** Statements run after the members (deferred reads). */
  deferred: string[];
  /** `@verify` checks are queued in `$verify`, run after the members. */
  verify?: boolean;
  /** Self-zeroing fields in rank order. */
  zeroFields: { name: string; rank: number }[];
}

type ArrayType = Extract<IrType, { kind: "array" }>;

export class ReadEmitter extends Emitter<RCtx> {
  private st!: StructState;
  /** The raw value of the last one-way transform read (JSON shows it). */
  private lastRaw: string | undefined;
  /** Scan mode: fields exposed as view values. */
  private viewSet = new Set<string>();
  /** Scan mode: fields emitted as view values so far (stream sources read them back). */
  private viewEmitted = new Set<string>();
  /** Encoder of one element of a lazy scalar array (in-place patches), or undefined. */
  elementEncoder:
    | ((s: IrStruct, t: IrType, le: string, field: string | undefined) => string | undefined)
    | undefined;
  /** Encoder for generalized `sizeof`/`bytesof`/`encode` on non-field expressions. */
  exprEncoder:
    | ((
        s: IrStruct,
        t: IrType,
        valCode: string,
        endian: string,
        le: string,
        plain: boolean,
        scope?: ExprCtx
      ) => string)
    | undefined;

  protected structUsesIndex(s: IrStruct): boolean {
    return usesIndex(s);
  }

  /**
   * Emits `static X read(Reader $r, params…)`, or with `scan` the view scanner `static X
   * scan(Reader $r, ViewScan $vs, params…)`.
   */
  emitStruct(out: Code, s: IrStruct, scan = false): void {
    const name = this.model.className(s.id);
    const zeroFields: { name: string; rank: number }[] = [];
    forEachMember(s.members, m => {
      if (m.kind === "field" && m.zeroSelf !== undefined)
        zeroFields.push({ name: m.name, rank: m.zeroSelf });
    });
    zeroFields.sort((a, b) => a.rank - b.rank);
    this.st = {
      extents: new Map(),
      needExtent: readExtentFields(s),
      maxDepth: 0,
      deferred: [],
      zeroFields
    };
    this.viewSet = scan ? viewFields(s, this.model) : new Set();
    this.viewEmitted = new Set();
    const body = new Code();
    this.code = body;
    const ctx: RCtx = {
      s,
      r: "$r",
      endian: "endian",
      le: "$le",
      index: "$index",
      count: "$count",
      depth: 0,
      slot: name,
      owner: scan ? undefined : "$v",
      scan,
      vs: scan ? "$vs" : undefined,
      frame: "$fr"
    };
    this.emitMembers(s.members, ctx);
    for (const n of this.st.needExtent) this.extent(n);
    // A base's `@alignEnd` pads its whole region (after its targets), counted from its own start.
    const tail = body.child();
    const ends = s.base ? s.layers.filter(l => l.kind === "alignEnd") : [];
    if (s.base) {
      tail.line("$r.inlineEnd = $r.pos;");
      tail.line(`$r.pos = Math.max($r.pos, $r.maxEnd);`);
      for (const l of ends) tail.line(this.alignRead(l, ctx, l.strict ? "true" : "$r.strict"));
    }

    const params = s.params.map(p => `${this.model.javaValueType(p.type)} ${ident(p.name)}`);
    const R = this.use("Reader");
    const head = scan
      ? `static ${name} scan(${[`${R} $r`, `${this.use("ViewScan")} $vs`, ...params].join(", ")})`
      : `static ${name} read(${[`${R} $r`, ...params].join(", ")})`;
    out.block(head, () => {
      if (s.params.some(p => p.origin === "endian")) {
        out.line(`final boolean $le = endian == ${this.use("Endian")}.LE;`);
      }
      if (scan) out.line(`final ${name} $v = new ${name}();`);
      else out.line(`final ${name} $v = $r.takeInto() instanceof ${name} $o ? $o : new ${name}();`);
      if (usesIndex(s)) out.line(`final long $index = $r.index;`);
      if (usesCount(s)) out.line(`final long $count = $r.arrayCount;`);
      if (this.st.extents.size) {
        out.line(`final int[] $x = new int[${this.st.extents.size * 2}];`);
        out.line(`${this.use("Arrays")}.fill($x, -1);`);
        const t = this.st.extents.get("this");
        if (t !== undefined) out.line(`$x[${t}] = $r.pos;`);
      }
      const F = this.use("Frame");
      out.line(`final ${F} $fr = new ${F}(${this.st.maxDepth || ""});`);
      // `@verify` checks, run once the members are read
      if (this.st.verify)
        out.line(`final java.util.List<Runnable> $verify = new java.util.ArrayList<>();`);
      if (s.base) {
        out.line(`final int $start = $r.pos;`);
        out.line(`final int $base = $r.base;`);
        out.line(`final int $max = $r.maxEnd;`);
        out.line(`$r.base = $r.pos;`);
        out.line(`$r.maxEnd = $r.pos;`);
      }
      out.chain([
        [
          "try",
          () => {
            out.append(body);
            for (const d of this.st.deferred) out.line(d);
            if (ends.length) out.line(`$fr.f = "";`);
            out.append(tail);
            const eThis = this.st.extents.get("this");
            if (eThis !== undefined) out.line(`$x[${eThis + 1}] = $r.pos;`);
            if (this.st.verify) out.line(`for (Runnable $c : $verify) $c.run();`);
          }
        ],
        [
          `catch (${this.use("YaffleException")} $e)`,
          () => {
            // a failed union variant: the reader goes on with the enclosing base
            if (s.base) out.line(`$r.base = $base;`).line(`$r.maxEnd = $max;`);
            out.line(`throw $fr.rethrow($e);`);
          }
        ]
      ]);
      if (s.base) {
        out.line(`final int $inline = $r.inlineEnd;`);
        out.line(`$r.base = $base;`);
        out.line(`$r.maxEnd = Math.max($max, $r.pos);`);
        if (!scan) out.line(`if ($r.tracking()) $r.noteRegion($v, $start, $inline);`);
        out.line(`$r.inlineEnd = $inline;`);
      }
      out.line("return $v;");
    });
  }

  /** Emits the read of a root struct (params are locals named after them); returns the value. */
  rootRead(out: Code, s: IrStruct): string {
    this.st = {
      extents: new Map(),
      needExtent: new Set(),
      maxDepth: 0,
      deferred: [],
      zeroFields: []
    };
    this.code = out;
    const ctx: RCtx = {
      s,
      r: "$r",
      endian: "endian",
      le: "$le",
      index: "-1L",
      count: "-1L",
      depth: 0,
      slot: this.model.className(s.id)
    };
    const args: IrExpr[] = s.params.map(p => ({ kind: "param", name: p.name, type: p.type }));
    return this.struct(s.id, args, ctx);
  }

  // ── expression context ──────────────────────────────────────────────────────

  exprCtx(ctx: RCtx): ExprCtx {
    const r = ctx.r;
    const span = (f: string): string => {
      const e = this.extent(f);
      return `($x[${e + 1}] - $x[${e}])`;
    };
    const bytes = (f: string): string => {
      const e = this.extent(f);
      return `${r}.peekBytes($x[${e}], $x[${e + 1}])`;
    };
    return {
      ...this.commonExprCtx(ctx),
      elementSizes: name => {
        if (ctx.selfArray?.name !== name || !ctx.selfArray.sizes)
          throw new Error(`elementSizes(${name}) outside its array`);
        return ctx.selfArray.sizes;
      },
      field: (name, type) => {
        if (ctx.selfArray?.name === name) return this.x.typed(ctx.selfArray.local, type);
        const fi = this.model.fieldInfo(ctx.s, name);
        return this.x.fieldValue(`$v.${fi.java}`, fi.boxed, fi.type, type);
      },
      builtin: name => {
        if (name === "offset") return `(long) (${r}.pos - ${r}.base)`;
        if (name === "end") return `(long) (${r}.end - ${r}.base)`;
        if (name === "count") return ctx.count;
        return ctx.index;
      },
      peek: (targetType, offset) => {
        const off = this.x.asLong(this.expr(offset, ctx), this.exprCtx(ctx));
        const pctx: RCtx = { ...ctx, scan: false };
        const body = this.closure(() => this.read(targetType, pctx));
        return `${r}.<${this.model.javaType(targetType, true)}>peek(${off}, () -> ${body})`;
      },
      encodeExpr: this.exprEncoder
        ? (valCode, t, plain, scope) =>
            this.exprEncoder!(ctx.s, t, valCode, ctx.endian, ctx.le, plain, scope)
        : undefined,
      // `bytesof(this)` in a self-zeroing check: the expression compiler zeroes the ranges
      ...(ctx.zeroRanges ? { zeroRanges: ctx.zeroRanges } : {}),
      sizeof: span,
      offsetof: f => `(long) ($x[${this.extent(f)}] - ${r}.base)`,
      encodedSize: span,
      bytesof: bytes,
      encode: f => {
        // a field behind a codec: its plain encoding (the value read, encoded without the
        // field's layers), not its bytes on disk
        const t = f === "this" ? undefined : this.model.field(ctx.s, f)?.field?.type;
        if (!this.exprEncoder || t?.kind !== "layered" || !t.layers.some(l => l.kind === "via"))
          return bytes(f);
        const vt = this.model.valueTypeOf(t);
        const ec = this.exprCtx(ctx);
        const v = this.x.to(this.x.compile({ kind: "field", name: f, type: vt }, ec), vt, ec);
        return this.exprEncoder(ctx.s, t, v, ctx.endian, ctx.le, true);
      }
    };
  }

  private extent(f: string): number {
    let e = this.st.extents.get(f);
    if (e === undefined) {
      e = this.st.extents.size * 2;
      this.st.extents.set(f, e);
    }
    return e;
  }

  /** A count read from the data: EOF if the region cannot hold that many units. */
  count(e: IrExpr, ctx: RCtx, unit: number): string {
    const lit = literalInt(e);
    if (lit !== undefined && lit >= 0 && lit <= 0x7fffffff) return String(lit);
    const c = this.expr(e, ctx);
    if (c.repr === "u64") return `${ctx.r}.countU64(${c.code}, ${unit})`;
    if (c.repr === "big") return `${ctx.r}.count(${c.code}, ${unit})`;
    if (c.repr === "int" && c.range && c.range[0] >= 0n && unit === 1 && c.range[1] < 1n << 31n) {
      return `${ctx.r}.count(${c.code}, 1)`;
    }
    return `${ctx.r}.count(${this.x.asLong(c, this.exprCtx(ctx))}, ${unit})`;
  }

  // ── members ─────────────────────────────────────────────────────────────────

  emitMembers(ms: readonly IrMember[], ctx: RCtx): void {
    for (const m of ms) {
      switch (m.kind) {
        case "field":
          this.emitField(m, ctx);
          break;
        case "bits":
          this.emitBits(m, ctx);
          break;
        case "block": {
          // Views read the members of codec-wrapped blocks eagerly.
          const scan = ctx.scan && !m.layers.some(l => l.kind === "via");
          const body = (bctx: RCtx): void => {
            this.emitLayers(
              m.layers,
              m.layers.length - 1,
              bctx.scan === scan ? bctx : { ...bctx, scan },
              inner => {
                this.emitMembers(m.members, inner);
                return undefined;
              },
              `${ctx.slot}.block`
            );
          };
          const els = m.else;
          if (m.condition) {
            this.emitIf(m, ctx, body, els && (ec => this.emitMembers(els, ec)));
          } else this.code.block("", () => body(ctx));
          break;
        }
        case "switch":
          this.emitSwitch(
            m,
            ctx,
            (ms, bctx) => this.emitMembers(ms, bctx),
            d => `throw ${ctx.r}.error(${this.use("ErrorCode")}.CHECK, "no case matches " + ${d});`
          );
          break;
      }
    }
  }

  strictCode(ctx: RCtx): string {
    return ctx.s.strict ? "true" : `${ctx.r}.strict`;
  }

  /** The Java field a field of the struct being read is stored in. */
  private target(ctx: RCtx, name: string): string {
    return `$v.${this.model.fieldInfo(ctx.s, name).java}`;
  }

  /** A conditional nullable field: its branch was taken (JSON shows a null value as `null`). */
  private markPresent(f: IrField, ctx: RCtx): void {
    const p = this.model.fieldInfo(ctx.s, f.name).present;
    if (p) this.code.line(`$v.${p} = true;`);
  }

  private emitPlaced(
    f: IrField,
    fctx: RCtx,
    tgt: string,
    ext: number | undefined,
    fieldVt: IrValueType,
    fname: string
  ): void {
    const c = this.code;
    const emit = (pc: Code, pctx: RCtx): void => {
      const savedCode = this.code;
      this.code = pc;
      try {
        const pl = f.placement!;
        const needStart = ext !== undefined || (!pctx.scan && f.checks.length > 0);
        const cs = ext !== undefined ? `$x[${ext}]` : needStart ? pc.fresh("$s") : "";
        if (ext === undefined && needStart && pl.nullWhen) pc.line(`final int ${cs};`);
        const followTarget = (): void => {
          const off = this.num(pl.offset, pctx);
          const addr = pc.fresh("$at");
          pc.line(`final long ${addr} = ${pctx.r}.base + ${off};`);
          if (ext !== undefined) pc.line(`$x[${ext}] = (int) ${addr};`);
          else if (needStart) pc.line(`${pl.nullWhen ? "" : "final int "}${cs} = (int) ${addr};`);
          if (pctx.scan) {
            pc.line(`${pctx.vs}.put(${str(f.name)}, ${this.lazyTarget(f.type, addr, pctx)});`);
          } else {
            pc.line(`${tgt} = ${this.follow(f.type, addr, pctx, pl.ownership === "ref")};`);
          }
          if (ext !== undefined) {
            const size = this.model.staticSize(f.type);
            const end = size !== undefined ? `(int) ${addr} + ${size}` : `${pctx.r}.lastTargetEnd`;
            pc.line(`$x[${ext + 1}] = ${end};`);
          }
        };
        if (pl.nullWhen) {
          const isNull = this.expr(pl.nullWhen, pctx).code;
          const empty = pl.emptyIsNull ? this.emptyValue(f.type) : "null";
          pc.chain([
            [
              `if (${stripParens(isNull)})`,
              () => {
                if (pctx.scan) {
                  pc.line(`${pctx.vs}.put(${str(f.name)}, ${empty});`);
                } else {
                  pc.line(`${tgt} = ${empty};`);
                }
                if (ext !== undefined) {
                  pc.line(`$x[${ext}] = ${pctx.r}.base;`);
                  pc.line(`$x[${ext + 1}] = ${pctx.r}.base;`);
                } else if (needStart) {
                  pc.line(`${cs} = ${pctx.r}.base;`);
                }
              }
            ],
            ["else", followTarget]
          ]);
        } else {
          followTarget();
        }
        if (!pctx.scan) {
          this.emitChecks(
            f.checks,
            fieldVt,
            this.itCode(pctx.s, f.name, f.type, fieldVt),
            cs || `${pctx.r}.pos`,
            pctx,
            fname,
            f.zeroSelf
          );
        }
      } finally {
        this.code = savedCode;
      }
    };
    if (f.placement!.deferred) {
      const dc = c.child();
      dc.line(`$fr.f = ${str(fname)};`);
      emit(dc, fctx);
      const blk = new Code();
      blk.block("", () => blk.append(dc));
      this.st.deferred.push(blk.toString());
    } else {
      emit(c, fctx);
    }
  }

  emitField(f: IrField, ctx: RCtx): void {
    const c = this.code;
    if (ctx.scan) {
      if (this.viewSet.has(f.name)) {
        this.emitViewField(f, ctx);
        return;
      }
      // Plain fields are read as usual; the scan records their byte range.
      const s0 = c.fresh("$s");
      c.line(`final int ${s0} = ${ctx.r}.pos;`);
      this.emitField(f, { ...ctx, scan: false });
      if (!f.placement && !f.from && !f.virtual) {
        c.line(`${ctx.vs}.range(${str(f.name)}, ${s0}, ${ctx.r}.pos);`);
      }
      return;
    }
    const fname = f.name.startsWith("_ptr_") ? f.name.slice(5) : f.name;
    c.line(`$fr.f = ${str(fname)};`);
    this.markPresent(f, ctx);
    const fctx: RCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, field: f.name };
    const fieldVt = this.model.fieldValueTypeOf(f);
    const ext = this.st.needExtent.has(f.name) ? this.extent(f.name) : undefined;
    let start = `${ctx.r}.pos`;
    if ((f.checks.length > 0 || ext !== undefined) && !f.placement) {
      if (ext !== undefined) {
        c.line(`$x[${ext}] = ${ctx.r}.pos;`);
        start = `$x[${ext}]`;
      } else {
        start = c.fresh("$s");
        c.line(`final int ${start} = ${ctx.r}.pos;`);
      }
    }
    const tgt = this.target(ctx, f.name);
    if (f.placement) {
      this.emitPlaced(f, fctx, tgt, ext, fieldVt, fname);
      return;
    } else if (f.from) {
      const stream = this.stream(f.from.stream, ctx);
      const sr = c.fresh("$sr");
      c.line(`final ${this.use("Reader")} ${sr} = ${ctx.r}.sub(${stream});`);
      c.line(`${tgt} = ${this.read(f.type, { ...fctx, r: sr })};`);
    } else if (f.virtual) {
      c.line(`${tgt} = ${this.virtualValue(f, f.virtual.read, ctx)};`);
    } else {
      this.lastRaw = undefined;
      c.line(`${tgt} = ${this.read(f.type, fctx)};`);
      const raw = this.model.fieldInfo(ctx.s, f.name).raw;
      if (this.lastRaw && isOneWay(f.type) && raw) c.line(`$v.${raw.java} = ${this.lastRaw};`);
      if (ext !== undefined) c.line(`$x[${ext + 1}] = ${ctx.r}.pos;`);
    }
    this.emitChecks(
      f.checks,
      fieldVt,
      this.itCode(ctx.s, f.name, f.type, fieldVt),
      start,
      ctx,
      fname,
      f.zeroSelf
    );
  }

  /** A virtual field's value: computed from earlier fields, range-checked against its type. */
  private virtualValue(f: IrField, read: IrExpr, ctx: RCtx): string {
    const vt = this.model.valueTypeOf(f.type);
    const ectx = this.exprCtx(ctx);
    const ce = this.expr(read, ctx);
    const t = unlayer(f.type);
    if (t.kind !== "prim" || t.prim[0] === "f") return this.x.to(ce, vt, ectx);
    const raw =
      ce.repr === "big" || ce.repr === "u64" ? this.x.asBig(ce, ectx) : this.x.asLong(ce, ectx);
    const v = `${this.use("Ints")}.check(${raw}, ${this.use("Prim")}.${t.prim.toUpperCase()})`;
    return this.model.javaValueType(vt) === "int" ? `(int) ${v}` : v;
  }

  // ── view scans ──────────────────────────────────────────────────────────────

  /** Scan mode: a field exposed as a view value (child node, list, lazy bytes/target/region/stream). */
  private emitViewField(f: IrField, ctx: RCtx): void {
    const c = this.code;
    const vs = ctx.vs!;
    const put = (v: string): void => {
      c.line(`${vs}.put(${str(f.name)}, ${v});`);
    };
    const fname = f.name.startsWith("_ptr_") ? f.name.slice(5) : f.name;
    c.line(`$fr.f = ${str(fname)};`);
    this.markPresent(f, ctx);
    const fctx: RCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, field: f.name };
    this.viewEmitted.add(f.name);
    const frame = ctx.frame ?? "null";
    if (f.placement) {
      this.emitPlaced(f, fctx, "", undefined, this.model.fieldValueTypeOf(f), fname);
    } else if (f.from?.stream.kind === "each") {
      // Pieces: decoded only when a read touches them (when their sizes are known).
      const st = f.from.stream;
      const p = this.pieceFns(st, ctx);
      put(
        `${vs}.lazyPieces(${ctx.r}, ${p.source}, ${str(st.field)}, ${p.piece}, ${p.len}, ${frame}, ${this.scanLambda(f.type, fctx)})`
      );
    } else if (f.from) {
      const stream = this.stream(f.from.stream, ctx);
      put(
        `${vs}.lazyStream(${ctx.r}, () -> ${stream}, ${frame}, ${this.scanLambda(f.type, fctx)})`
      );
    } else {
      const s0 = c.fresh("$s");
      c.line(`final int ${s0} = ${ctx.r}.pos;`);
      put(this.scanType(f.type, fctx));
      c.line(`${vs}.range(${str(f.name)}, ${s0}, ${ctx.r}.pos);`);
    }
  }

  /** A lambda `(Reader, ViewScan) -> value` scanning `t` (targets, regions, streams). */
  private scanLambda(t: IrType, ctx: RCtx): string {
    const r2 = this.code.fresh("$r");
    const vs2 = this.code.fresh("$vs");
    const body = this.closure(() => this.scanType(t, { ...ctx, r: r2, vs: vs2, frame: "null" }));
    return `(${r2}, ${vs2}) -> ${body}`;
  }

  /** A pointer or `at` target read on access. */
  private lazyTarget(t: IrType, addr: string, ctx: RCtx): string {
    const key = this.targetKey(t, ctx);
    const lambda = this.scanLambda(t, { ...ctx, identKey: this.windowKey(t, ctx) });
    return `${ctx.vs}.lazyTarget(${ctx.r}, ${addr}, ${key}, ${lambda}, ${ctx.frame ?? "null"})`;
  }

  /** Scan mode: the view value of a value of type `t`. */
  private scanType(t: IrType, ctx: RCtx): string {
    switch (t.kind) {
      case "layered":
        return this.emitLayers(
          t.layers,
          t.layers.length - 1,
          ctx,
          inner => this.scanType(t.inner, inner),
          ctx.slot
        )!;
      case "struct":
        return this.struct(t.struct, t.args, ctx);
      case "array":
        if (lazyType(t)) return this.scanArray(t, ctx);
        break;
      case "bytes":
        if (t.length.kind === "count") {
          return `${ctx.vs}.lazyBytes(${ctx.r}, ${this.count(t.length.expr, ctx, 1)})`;
        }
        if (t.length.kind === "rest") {
          return `${ctx.vs}.lazyRest(${ctx.r}, ${t.length.reserveEnd ?? 0})`;
        }
        break;
    }
    return this.read(t, { ...ctx, scan: false });
  }

  /** An element of a scanned array: struct elements are child nodes. */
  private scanElem(t: IrType, ctx: RCtx): string {
    const x = unlayer(t);
    if (x.kind === "struct") return this.scanType(t, ctx);
    return this.read(t, { ...ctx, scan: false });
  }

  private scanArray(t: ArrayType, ctx: RCtx): string {
    const c = this.code;
    const vs = ctx.vs!;
    const frame = ctx.frame ?? "null";
    const es = this.model.staticSize(t.element);
    if (t.elementPlacement) return this.scanPlacedArray(t, t.elementPlacement, ctx);
    const selfRef = arraySelfRefs(t, ctx.field);
    if (t.length.kind === "count" && !selfRef && es !== undefined && es > 0) {
      const n = c.fresh("$n");
      c.line(`final int ${n} = ${this.count(t.length.expr, ctx, es)};`);
      const i = c.fresh("$i");
      const r2 = c.fresh("$r");
      const vs2 = c.fresh("$vs");
      const ectx: RCtx = {
        ...ctx,
        r: r2,
        vs: vs2,
        frame: "null",
        index: `(long) ${i}`,
        count: `(long) ${n}`
      };
      const body = this.closure(() => this.scanElem(t.element, ectx));
      const enc = this.elementEncoder?.(ctx.s, t.element, ctx.le, ctx.field) ?? "null";
      return `${vs}.lazyArray(${ctx.r}, ${n}, ${es}, (${r2}, ${vs2}, ${i}) -> ${body}, ${enc}, ${frame})`;
    }
    const res = t.length.kind === "rest" ? (t.length.reserveEnd ?? 0) : 0;
    let rw: string | undefined;
    const a = this.loop(t, ctx, "Object", {
      head: (k, r, countVar) => {
        if (t.length.kind === "rest") {
          if (res > 0) {
            const avail = c.fresh("$av");
            rw = c.fresh("$w");
            c.line(`final int ${avail} = ${r}.end - ${r}.pos;`);
            c.line(
              `if (${avail} < ${res}) throw ${r}.error(${this.use("ErrorCode")}.EOF, "need ${res} trailing bytes, only " + ${avail} + " left");`
            );
            c.line(`final int ${rw} = ${r}.window(${avail} - ${res});`);
          }
          return `for (int ${k} = 0; ${r}.pos < ${r}.end; ${k}++)`;
        }
        return `for (int ${k} = 0; ${k} < ${countVar}; ${k}++)`;
      },
      body: (ectx, a) => c.line(`${a}.add(${this.scanElem(t.element, ectx)});`)
    });
    if (rw) c.line(`${ctx.r}.end = ${rw};`);
    return `${vs}.arrayOf(${a}, ${frame})`;
  }

  /** `T items[n] at expr($index)` (struct elements): child nodes at the elements' offsets. */
  private scanPlacedArray(t: ArrayType, place: IrElementPlacement, ctx: RCtx): string {
    const a = this.loop(t, ctx, "Object", {
      head: (k, _r, countVar) => this.placedHead(t, k, countVar),
      body: (ectx, a) => {
        const emitRead = (): string => {
          const addr = this.elementAddress(t, place.offset, ectx);
          const body = this.closure(() => this.scanElem(t.element, ectx));
          const ref = place.ownership === "ref" ? ", true" : "";
          return `${ctx.r}.peekAt(${addr}, () -> ${body}${ref})`;
        };
        if (place.nullWhen) {
          const isNull = this.expr(place.nullWhen, ectx).code;
          const empty = place.emptyIsNull ? this.emptyValue(t.element) : "null";
          this.code.chain([
            [`if (${stripParens(isNull)})`, () => this.code.line(`${a}.add(${empty});`)],
            ["else", () => this.code.line(`${a}.add(${emitRead()});`)]
          ]);
        } else {
          this.code.line(`${a}.add(${emitRead()});`);
        }
      }
    });
    return `${ctx.vs}.arrayOf(${a}, ${ctx.frame ?? "null"})`;
  }

  emitChecks(
    checks: readonly { expr: IrExpr; message: string; strictOnly: boolean; deferred?: true }[],
    vt: IrValueType,
    value: string,
    start: string,
    ctx: RCtx,
    field?: string,
    zeroSelf?: number
  ): void {
    const zRanges =
      zeroSelf !== undefined && this.st.zeroFields.length
        ? (() => {
            const fields = this.st.zeroFields.filter(z => z.rank >= zeroSelf);
            if (!fields.length) return undefined;
            const eThis = this.extent("this");
            return fields
              .map(z => {
                const e = this.extent(z.name);
                return `new int[] {$x[${e}] >= 0 ? $x[${e}] - $x[${eThis}] : 0, $x[${e + 1}] >= 0 ? $x[${e + 1}] - $x[${eThis}] : 0}`;
              })
              .join(", ");
          })()
        : undefined;
    for (const ch of checks) {
      const ictx: RCtx = {
        ...ctx,
        it: { code: value, type: vt },
        ...(ch.deferred && zRanges ? { zeroRanges: zRanges } : {})
      };
      const cond = this.expr(ch.expr, ictx).code;
      const guard = ch.strictOnly ? `${this.strictCode(ctx)} && ` : "";
      const line = `if (${guard}!${wrap(cond)}) throw ${ctx.r}.checkFail(${str(ch.message)}, ${start});`;
      if (!ch.deferred) {
        this.code.line(line);
        continue;
      }
      // `@verify`: once the members are read (the formula may read later fields)
      this.st.verify = true;
      this.code.line(`$verify.add(() -> { $fr.f = ${str(field ?? "")}; ${line} });`);
    }
  }

  /** Code of a field value used as `it` (boxed conditional fields are unboxed when non-nullable). */
  private itCode(s: IrStruct, name: string, t: IrType, fieldVt: IrValueType): string {
    const fi = this.model.fieldInfo(s, name);
    const code = `$v.${fi.java}`;
    if (fi.boxed && fieldVt.kind !== "nullable") {
      return `${code}.${this.model.javaType(t, false)}Value()`;
    }
    if (fi.type === this.model.lang("Object")) {
      return this.x.unbox(code, fieldVt, fieldVt.kind !== "nullable").code;
    }
    return code;
  }

  /** Reads a pointer or `at` target of type `t` at absolute `addr` (identity per address and type). */
  private follow(t: IrType, addr: string, ctx: RCtx, ref = false): string {
    const key = this.targetKey(t, ctx);
    const st = structUnder(t);
    const identKey = st ? key : undefined;
    const body = this.closure(() => this.read(t, { ...ctx, identKey }));
    const refArg = ref ? ", true" : "";
    const rt = this.model.javaType(t, true);
    if (st) {
      const name = this.model.className(st);
      return `${ctx.r}.<${rt}>targetStruct(${addr}, ${key}, ${name}::new, () -> ${body}${refArg})`;
    }
    return `${ctx.r}.<${rt}>target(${addr}, ${key}, () -> ${body}${refArg})`;
  }

  // ── streams ─────────────────────────────────────────────────────────────────

  /** True if `name` was emitted as a view value by the scan being emitted (`ctx.vs` set). */
  private scannedView(name: string, ctx: RCtx): boolean {
    return ctx.vs !== undefined && this.viewEmitted.has(name);
  }

  /** The element struct of `arr[*].field` streams. */
  private pieceStruct(s: Extract<IrStreamExpr, { kind: "each" }>, ctx: RCtx): IrStruct {
    const f = this.model.field(ctx.s, s.array);
    if (!f?.field) throw new Error(`unknown stream array ${s.array}`);
    const t = unlayer(f.field.type);
    const et = t.kind === "array" ? unlayer(t.element) : undefined;
    if (et?.kind !== "struct") throw new Error(`${s.array} elements are not structs`);
    return this.model.struct(et.struct);
  }

  /**
   * Views: the parts of an `arr[*].field` stream: the array's value (element nodes if the scan
   * made them), the piece of a plain element, and the piece's decoded length from a plain
   * element's scalars ("null" when not known without decoding).
   */
  private pieceFns(
    s: Extract<IrStreamExpr, { kind: "each" }>,
    ctx: RCtx
  ): { source: string; piece: string; len: string } {
    const source = this.scannedView(s.array, ctx)
      ? `${ctx.vs}.got(${str(s.array)})`
      : this.target(ctx, s.array);
    const es = this.pieceStruct(s, ctx);
    const E = this.model.className(es.id);
    const e = this.code.fresh("$pe");
    const piece = `${e} -> ((${E}) ${e}).${this.model.fieldInfo(es, s.field).java}`;
    const pf = this.model.field(es, s.field)?.field;
    const lenExpr = pf ? pieceLength(pf.type) : undefined;
    return { source, piece, len: lenExpr ? this.pieceLen(es, lenExpr) : "null" };
  }

  /** `e -> length` over a plain element's scalars, or "null" if the length needs more than them. */
  private pieceLen(es: IrStruct, lenExpr: IrExpr): string {
    const pe = this.code.fresh("$pe");
    const E = this.model.className(es.id);
    const unsupported = (): never => {
      throw new Error("not a function of the element's fields");
    };
    const ectx: ExprCtx = {
      ...this.cls.constExprCtx(),
      field: (name, type) => {
        const fi = this.model.fieldInfo(es, name);
        return this.x.fieldValue(`((${E}) ${pe}).${fi.java}`, fi.boxed, fi.type, type);
      },
      param: unsupported,
      builtin: unsupported,
      sizeof: unsupported,
      offsetof: unsupported
    };
    try {
      return `${pe} -> ${this.x.asLong(this.x.compile(lenExpr, ectx), ectx)}`;
    } catch {
      return "null";
    }
  }

  private stream(s: IrStreamExpr, ctx: RCtx): string {
    switch (s.kind) {
      case "field": {
        if (!this.model.field(ctx.s, s.field)?.field) {
          throw new Error(`unknown stream field ${s.field}`);
        }
        if (this.scannedView(s.field, ctx)) {
          return `${this.use("ViewScan")}.bytesOf(${ctx.vs}.got(${str(s.field)}))`;
        }
        return this.target(ctx, s.field);
      }
      case "each": {
        if (!this.model.field(ctx.s, s.array)?.field) {
          throw new Error(`unknown stream array ${s.array}`);
        }
        if (ctx.vs !== undefined) {
          const p = this.pieceFns(s, ctx);
          return `${this.use("ViewScan")}.joinPieces(${p.source}, ${str(s.field)}, ${p.piece})`;
        }
        const piece = this.model.fieldInfo(this.pieceStruct(s, ctx), s.field).java;
        const e = this.code.fresh("$pe");
        return `${this.use("Streams")}.join(${this.target(ctx, s.array)}.stream().map(${e} -> ${e}.${piece}).toList())`;
      }
    }
  }

  // ── types ───────────────────────────────────────────────────────────────────

  /** Emits statements for reading `t`; returns an expression to evaluate right after them. */
  read(t: IrType, ctx: RCtx): string {
    // Struct values pointers can target are one object per (address, type), inline ones too.
    if (t.kind === "struct" && this.model.identityStructs.has(t.struct)) {
      const key = ctx.identKey ?? this.targetKey(t, ctx);
      const name = this.model.className(t.struct);
      const body = this.closure(() => this.readInner(t, { ...ctx, identKey: undefined }));
      return `${ctx.r}.inline(${key}, ${name}::new, () -> ${body})`;
    }
    return this.readInner(t, ctx);
  }

  private readInner(t: IrType, ctx: RCtx): string {
    const r = ctx.r;
    const c = this.code;
    switch (t.kind) {
      case "prim":
        return this.prim(t.prim, this.leOf(t.endian, ctx), r);
      case "dynInt":
        return `${r}.dynInt(${this.len(t.width, ctx)}, ${t.signed}, ${this.leOf(t.endian, ctx)})`;
      case "bool":
        return `${r}.bool(${this.strictCode(ctx)})`;
      case "string": {
        const le = t.unit === 1 ? "true" : this.leOf(t.endian, ctx);
        const enc = `${this.use("Encoding")}.${t.encoding.toUpperCase()}`;
        if (t.length.kind === "count") {
          const exact = t.exact ? ", true" : "";
          return `${r}.str(${this.count(t.length.expr, ctx, t.unit)}, ${t.unit}, ${enc}, ${le}${exact})`;
        }
        if (t.length.kind === "until") {
          const term = this.num(t.length.terminator, ctx);
          return `${r}.strUntil(${t.unit}, ${enc}, ${le}${term === "0L" ? "" : `, ${term}`})`;
        }
        const res = t.length.kind === "rest" ? (t.length.reserveEnd ?? 0) : 0;
        if (res || t.exact) {
          return `${r}.strRest(${t.unit}, ${enc}, ${le}, ${res}, ${Boolean(t.exact)})`;
        }
        return `${r}.strRest(${t.unit}, ${enc}, ${le})`;
      }
      case "bytes":
        if (t.length.kind === "count") return `${r}.bytes(${this.count(t.length.expr, ctx, 1)})`;
        if (t.length.kind === "until")
          return `${r}.bytesUntil(${this.num(t.length.terminator, ctx)})`;
        if (t.length.kind === "while" || t.length.kind === "untilPredicate") {
          const b = c.fresh("$b");
          c.line(`final java.io.ByteArrayOutputStream ${b} = new java.io.ByteArrayOutputStream();`);
          if (t.length.kind === "while") {
            const len = t.length;
            const cond = this.expr(len.condition, ctx).code;
            c.line(`while (${stripParens(cond)}) ${b}.write(${r}.u8());`);
          } else {
            const len = t.length;
            const it = c.fresh("$el");
            c.block("for (;;)", () => {
              c.line(`final int ${it} = ${r}.u8();`);
              c.line(`${b}.write(${it});`);
              const cond = this.expr(len.predicate, {
                ...ctx,
                it: { code: it, type: { kind: "int", bits: 8, signed: false } }
              }).code;
              c.line(`if (${stripParens(cond)}) break;`);
            });
          }
          return `${b}.toByteArray()`;
        }
        return `${r}.bytesRest(${t.length.reserveEnd || ""})`;
      case "array":
        return this.array(t, ctx);
      case "struct":
        return this.struct(t.struct, t.args, ctx);
      case "enum": {
        const s = c.fresh("$s");
        c.line(`final int ${s} = ${r}.pos;`);
        const raw = this.prim(this.model.enum(t.enum).storage, this.leOf(t.endian, ctx), r);
        return this.enumValue(t.enum, raw, ctx, s);
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        const args = this.argCodes(x.params, t.args, ctx);
        const fixed = x.kind === "type" && x.fixedSize !== undefined ? x.fixedSize : -1;
        const call = `${r}.extern(${this.cls.externObj(t.extern)}, new Object[] {${args.join(", ")}}, ${fixed})`;
        return x.kind === "type" ? this.hostValue(call, x.valueType, x.name) : call;
      }
      case "union": {
        const u = this.model.unionOfT(t);
        const alts = t.variants.map((v, i) => {
          const body = this.closure(
            () => `new ${u.name}.${u.variants[i]!.java}(${this.read(v.type, ctx)})`
          );
          return `() -> ${body}`;
        });
        const names = `new String[] {${t.variants.map(v => str(v.name)).join(", ")}}`;
        return `${r}.<${u.name}>union(${names}, ${alts.join(", ")})`;
      }
      case "transform": {
        const it = c.fresh("$it");
        const innerVt = this.model.valueTypeOf(t.inner);
        c.line(`final ${this.model.javaValueType(innerVt)} ${it} = ${this.read(t.inner, ctx)};`);
        if (!t.write) this.lastRaw = it;
        return this.transformed(t, it, innerVt, ctx);
      }
      case "layered":
        return this.emitLayers(
          t.layers,
          t.layers.length - 1,
          ctx,
          inner => this.read(t.inner, inner),
          ctx.slot
        )!;
    }
  }

  /** A transform's value from its raw value `it`. */
  private transformed(
    t: Extract<IrType, { kind: "transform" }>,
    it: string,
    innerVt: IrValueType,
    ctx: RCtx
  ): string {
    const v = this.expr(t.read, { ...ctx, it: { code: it, type: innerVt } });
    return this.x.to(v, t.valueType, this.exprCtx(ctx));
  }

  /** An enum value from its raw value (a closed enum checks membership). */
  private enumValue(id: string, raw: string, ctx: RCtx, start: string): string {
    const name = this.model.enumName(id);
    return this.model.enum(id).open
      ? `${name}.of(${raw})`
      : `${name}.read(${raw}, ${ctx.r}, ${start})`;
  }

  /** Validates/converts a value returned by host code to its declared value type. */
  hostValue(code: string, t: IrValueType, host: string): string {
    const j = this.model.javaValueType(t, false);
    const R = this.use("Rt");
    // enums cross the boundary as the enum's values; integers are converted (IR.md §5)
    if (t.kind === "enum") {
      const of = this.model.enum(t.enum).open ? "of" : "fromValue";
      return `${R}.hostEnum(${code}, ${j}.class, ${j}::${of}, ${str(host)})`;
    }
    switch (j) {
      case "int":
        return `(int) ${R}.hostLong(${code})`;
      case "long":
        return `${R}.hostLong(${code})`;
      case "double":
        return `${R}.hostDouble(${code})`;
      case "float":
        return `(float) ${R}.hostDouble(${code})`;
      case "boolean":
        return `${R}.hostValue(${code}, Boolean.class)`;
      default:
        return j.includes("<") ? `${R}.<${j}>cast(${code})` : `${R}.hostValue(${code}, ${j}.class)`;
    }
  }

  prim(p: string, le: string, r: string): string {
    switch (p) {
      case "u8":
      case "i8":
        return `${r}.${p}()`;
      case "u40":
      case "u48":
      case "u56":
        return `${r}.uN(${primSize(p)}, ${le})`;
      case "i40":
      case "i48":
      case "i56":
        return `${r}.iN(${primSize(p)}, ${le})`;
      default:
        return `${r}.${p}(${le})`;
    }
  }

  struct(id: string, args: readonly IrExpr[], ctx: RCtx): string {
    const s = this.model.struct(id);
    const name = this.model.className(id);
    const call = (inner: RCtx): string => {
      const argCode = this.argCodes(s.params, args, inner);
      if (inner.scan) {
        const win = inner.identKey !== undefined ? `, ${inner.identKey}` : "";
        return `${inner.vs}.child(${inner.r}, ${name}.INFO, new Object[] {${argCode.join(", ")}}, ${inner.frame ?? "null"}${win})`;
      }
      return `${name}.read(${[inner.r, ...argCode].join(", ")})`;
    };
    // struct layers apply here, reading this use site's arguments
    const layers = boundStructLayers(s, args, this.outerLayers(s));
    if (!layers.length) return call(ctx);
    return this.emitLayers(layers, layers.length - 1, ctx, call, `${ctx.slot}#${s.name}`)!;
  }

  /**
   * Emits `final List<elem> a = new ArrayList<>()` and a loop over its elements (`head` gives the
   * loop header, `pre` runs before the frame index is set); returns `a`.
   */
  private loop(
    t: ArrayType,
    ctx: RCtx,
    elem: string,
    o: {
      head: (k: string, r: string, countVar: string | undefined) => string;
      pre?: () => void;
      body: (ectx: RCtx, a: string) => void;
    }
  ): string {
    const c = this.code;
    const r = ctx.r;
    const depth = ctx.depth;
    this.st.maxDepth = Math.max(this.st.maxDepth, depth + 1);
    const a = c.fresh("$a");
    const k = c.fresh("$k");
    const i = c.fresh("$i");
    const setIndex =
      this.elementUsesIndex(t.element) ||
      (t.elementPlacement !== undefined &&
        exprHas(t.elementPlacement.offset, x => x.kind === "builtinValue" && x.name === "index"));
    const setCount = this.elementUsesCount(t.element);
    let countExpr = ctx.count;
    let countVar: string | undefined;
    if (t.length.kind === "count") {
      countVar = c.fresh("$n");
      const es = t.elementPlacement ? 0 : (this.model.staticSize(t.element) ?? 1);
      c.line(`final int ${countVar} = ${this.count(t.length.expr, ctx, es)};`);
      countExpr = `(long) ${countVar}`;
    }
    // `elementSizes(arr)` in the elements: the bytes of each element read so far
    const sizes = !ctx.selfArray && usesElementSizes(t, ctx.field) ? c.fresh("$z") : undefined;
    if (sizes && t.elementPlacement) throw new Error("elementSizes() needs inline elements");
    const ectx: RCtx = {
      ...ctx,
      index: `(long) ${i}`,
      count: countExpr,
      depth: depth + 1,
      ...(ctx.field && !ctx.selfArray ? { selfArray: { name: ctx.field, local: a, sizes } } : {})
    };
    c.line(`final ${this.use("List")}<${elem}> ${a} = new ${this.use("ArrayList")}<>();`);
    if (sizes)
      c.line(
        `final ${this.use("List")}<${this.use("BigInteger")}> ${sizes} = new ${this.use("ArrayList")}<>();`
      );
    const saved = setIndex ? c.fresh("$ix") : "";
    if (setIndex) c.line(`final int ${saved} = ${r}.index;`);
    const savedCount = setCount && countVar ? c.fresh("$cx") : "";
    if (savedCount) {
      c.line(`final int ${savedCount} = ${r}.arrayCount;`);
      c.line(`${r}.arrayCount = ${countVar};`);
    }
    c.block(o.head(k, r, countVar), () => {
      c.line(`final int ${i} = ${k};`);
      o.pre?.();
      c.line(`$fr.i[${depth}] = ${i};`);
      if (setIndex) c.line(`${r}.index = ${i};`);
      const p = sizes ? c.fresh("$p") : "";
      if (sizes) c.line(`final int ${p} = ${r}.pos;`);
      o.body(ectx, a);
      if (sizes) c.line(`${sizes}.add(${this.use("BigInteger")}.valueOf(${r}.pos - ${p}));`);
    });
    if (savedCount) c.line(`${r}.arrayCount = ${savedCount};`);
    if (setIndex) c.line(`${r}.index = ${saved};`);
    c.line(`$fr.i[${depth}] = -1;`);
    return a;
  }

  /** The loop header of an array with element placements. */
  private placedHead(t: ArrayType, k: string, countVar: string | undefined): string {
    if (t.length.kind !== "count") return `for (int ${k} = 0; ; ${k}++)`;
    return `for (int ${k} = 0; ${k} < ${countVar}; ${k}++)`;
  }

  /** The absolute address of a placed element (a `rest` array stops at the region end). */
  private elementAddress(t: ArrayType, place: IrExpr, ectx: RCtx): string {
    const c = this.code;
    const off = this.num(place, ectx);
    const addr = c.fresh("$at");
    c.line(`final long ${addr} = ${ectx.r}.base + ${off};`);
    if (t.length.kind === "rest") {
      const res = t.length.reserveEnd ?? 0;
      c.line(`if (${addr} >= ${ectx.r}.end${res ? ` - ${res}` : ""}) break;`);
    }
    return addr;
  }

  private array(t: ArrayType, ctx: RCtx): string {
    const c = this.code;
    const r = ctx.r;
    const elem = this.model.javaType(t.element, true);
    const len = t.length;
    const place = t.elementPlacement;
    if (place) {
      const setIndex =
        this.elementUsesIndex(t.element) ||
        exprHas(place.offset, x => x.kind === "builtinValue" && x.name === "index");
      const setCount = this.elementUsesCount(t.element);
      const readAt = (ectx: RCtx): string => {
        const readTarget = (): string => {
          const addr = this.elementAddress(t, place.offset, ectx);
          const key = this.targetKey(t.element, ectx);
          const st = structUnder(t.element);
          const identKey = st ? key : undefined;
          const body = this.closure(() => this.read(t.element, { ...ectx, identKey }));
          const ref = place.ownership === "ref" ? ", true" : "";
          if (setIndex || setCount) {
            return `${r}.<${elem}>peekAt(${addr}, () -> ${body}${ref})`;
          }
          if (st) {
            return `${r}.<${elem}>targetStruct(${addr}, ${key}, ${this.model.className(st)}::new, () -> ${body}${ref})`;
          }
          return `${r}.<${elem}>target(${addr}, ${key}, () -> ${body}${ref})`;
        };
        if (place.nullWhen) {
          const isNull = this.expr(place.nullWhen, ectx).code;
          const empty = place.emptyIsNull ? this.emptyValue(t.element) : "null";
          const out = c.fresh("$el");
          c.line(`final ${elem} ${out};`);
          c.chain([
            [`if (${stripParens(isNull)})`, () => c.line(`${out} = ${empty};`)],
            ["else", () => c.line(`${out} = ${readTarget()};`)]
          ]);
          return out;
        }
        return readTarget();
      };
      return this.loop(t, ctx, elem, {
        head: (k, _r, countVar) =>
          len.kind === "count" ? this.placedHead(t, k, countVar) : `for (int ${k} = 0; ; ${k}++)`,
        body: (ectx, a) => {
          if (len.kind === "while") {
            const cond = this.expr(len.condition, ectx).code;
            c.line(`if (!${wrap(cond)}) break;`);
          }
          const v = readAt(ectx);
          if (len.kind === "count" || len.kind === "rest" || len.kind === "while") {
            c.line(`${a}.add(${v});`);
          } else {
            this.terminated(len, t.element, v, a, ectx, place);
          }
        }
      });
    }
    if (len.kind === "count" || len.kind === "rest") {
      const res = len.kind === "rest" ? (len.reserveEnd ?? 0) : 0;
      let rw: string | undefined;
      const out = this.loop(t, ctx, elem, {
        head: (k, _r, countVar) => {
          if (len.kind === "rest") {
            if (res > 0) {
              const avail = c.fresh("$av");
              rw = c.fresh("$w");
              c.line(`final int ${avail} = ${r}.end - ${r}.pos;`);
              c.line(
                `if (${avail} < ${res}) throw ${r}.error(${this.use("ErrorCode")}.EOF, "need ${res} trailing bytes, only " + ${avail} + " left");`
              );
              c.line(`final int ${rw} = ${r}.window(${avail} - ${res});`);
            }
            return `for (int ${k} = 0; ${r}.pos < ${r}.end; ${k}++)`;
          }
          return `for (int ${k} = 0; ${k} < ${countVar}; ${k}++)`;
        },
        body: (ectx, a) => c.line(`${a}.add(${this.read(t.element, ectx)});`)
      });
      if (rw) c.line(`${r}.end = ${rw};`);
      return out;
    }
    if (len.kind === "while") {
      return this.loop(t, ctx, elem, {
        head: k => `for (int ${k} = 0; ; ${k}++)`,
        body: (ectx, a) => {
          const cond = this.expr(len.condition, ectx).code;
          c.line(`if (!${wrap(cond)}) break;`);
          c.line(`${a}.add(${this.read(t.element, ectx)});`);
        }
      });
    }
    return this.loop(t, ctx, elem, {
      head: k => `for (int ${k} = 0; ; ${k}++)`,
      body: (ectx, a) => this.terminated(len, t.element, this.read(t.element, ectx), a, ectx)
    });
  }

  /**
   * After reading element `el` of a terminated array: `until v` drops the terminator,
   * `until <predicate>` keeps the element that ends it.
   */
  private terminated(
    len: IrLength,
    elem: IrType,
    el: string,
    a: string,
    ctx: RCtx,
    place?: IrElementPlacement
  ): void {
    const c = this.code;
    const e = c.fresh("$el");
    const rawVt = this.model.valueTypeOf(elem);
    const nullable = place?.nullWhen !== undefined && !place.emptyIsNull;
    const vt: IrValueType = nullable ? { kind: "nullable", inner: rawVt } : rawVt;
    c.line(`final ${this.model.javaValueType(vt)} ${e} = ${el};`);
    if (len.kind === "untilPredicate") {
      c.line(`${a}.add(${e});`);
      const cond = this.expr(len.predicate, { ...ctx, it: { code: e, type: vt } }).code;
      c.line(`if (${stripParens(cond)}) break;`);
      return;
    }
    if (len.kind !== "until") {
      throw new Error(`unexpected length ${len.kind}`);
    }
    const eq = this.x.equality(
      "==",
      this.x.typed(e, vt),
      this.expr(len.terminator, ctx),
      this.exprCtx(ctx)
    );
    c.line(`if (${stripParens(eq)}) break;`);
    c.line(`${a}.add(${e});`);
  }

  /**
   * Identity key of a target: type key, plus argument values for parameterized structs, lengths
   * and the target's own `@size` windows.
   */
  targetKey(t: IrType, ctx: RCtx): string {
    const keyed = unlayer(t);
    const inner = keyed.kind === "transform" ? unlayer(keyed.inner) : keyed;
    const base = this.model.typeKey(keyed);
    const exprs: IrExpr[] = [];
    if (inner.kind === "struct") exprs.push(...inner.args);
    if (
      (inner.kind === "bytes" || inner.kind === "string" || inner.kind === "array") &&
      inner.length.kind === "count"
    ) {
      exprs.push(inner.length.expr);
    }
    const wins = windowSizes(t);
    let key = str(base);
    if (exprs.length) {
      const parts = exprs.map(a => wrap(this.expr(a, ctx).code));
      key = `${str(`${base}(`)} + ${parts.join(' + "," + ')} + ")"`;
    }
    // the same struct in another window is another value
    if (wins.length) key = `${key} + "@size(" + ${this.windowKey(t, ctx, true)} + ")"`;
    return key;
  }

  /** Views: code of a struct target's own `@size` windows (none, or not a struct: undefined). */
  windowKey(t: IrType, ctx: RCtx, any = false): string | undefined {
    const wins = windowSizes(t);
    if ((!any && !structUnder(t)) || !wins.length) return undefined;
    return `"" + ${wins.map(a => wrap(this.expr(a, ctx).code)).join(' + "," + ')}`;
  }

  emitBits(b: IrBits, ctx: RCtx): void {
    const c = this.code;
    const size = primSize(b.storage);
    const u = c.fresh("$u");
    const s = c.fresh("$s");
    c.line(`final int ${s} = ${ctx.r}.pos;`);
    const le = this.leOf(b.endian, ctx);
    const raw =
      size === 8
        ? `${ctx.r}.u64(${le})`
        : size === 1
          ? `${ctx.r}.u8()`
          : `${ctx.r}.prim(${this.use("Prim")}.U${size * 8}, ${le})`;
    c.line(`final long ${u} = ${raw};`);
    for (const f of b.fields) {
      const bits = extractBits(u, f.shift, f.width);
      if (f.name === null) {
        c.line(
          `if (${this.strictCode(ctx)} && ${bits} != 0) throw ${ctx.r}.error(${this.use("ErrorCode")}.CHECK, "reserved bits are not zero", ${s});`
        );
        continue;
      }
      c.line(`$fr.f = ${str(f.name)};`);
      c.line(`${this.target(ctx, f.name)} = ${this.bitValue(f.type, bits, f.width, ctx, s)};`);
      if (ctx.scan) c.line(`${ctx.vs}.range(${str(f.name)}, ${s}, ${s} + ${size});`);
      this.emitChecks(
        f.checks,
        this.model.valueTypeOf(f.type),
        this.itCode(ctx.s, f.name, f.type, this.model.valueTypeOf(f.type)),
        s,
        ctx,
        f.name
      );
    }
  }

  private bitValue(t: IrType, raw: string, width: number, ctx: RCtx, start: string): string {
    const inner = t.kind === "layered" ? t.inner : t;
    switch (inner.kind) {
      case "bool":
        return `${wrap(raw)} != 0`;
      case "enum":
        return this.enumValue(inner.enum, raw, ctx, start);
      case "prim": {
        const code =
          inner.prim[0] === "i" ? `${this.use("Bytes")}.signExtend(${raw}, ${width})` : raw;
        return this.model.javaType(inner) === "int" ? `(int) ${wrap(code)}` : code;
      }
      case "transform": {
        const it = this.code.fresh("$it");
        const innerVt = this.model.valueTypeOf(inner.inner);
        const v = this.bitValue(inner.inner, raw, width, ctx, start);
        this.code.line(`final ${this.model.javaValueType(innerVt)} ${it} = ${v};`);
        return this.transformed(inner, it, innerVt, ctx);
      }
      default:
        return raw;
    }
  }

  // ── layers ──────────────────────────────────────────────────────────────────

  /**
   * Emits layers `layers[idx]` (outermost) down to `layers[0]` around `inner`. Returns the
   * expression of the value (assigned to a temp when post-processing follows), or undefined for
   * member blocks.
   */
  emitLayers(
    layers: readonly IrLayer[],
    idx: number,
    ctx: RCtx,
    inner: (ctx: RCtx) => string | undefined,
    slot: string
  ): string | undefined {
    if (idx < 0) return inner(ctx);
    const l = layers[idx]!;
    const c = this.code;
    const r = ctx.r;
    const strict = this.strictCode(ctx);
    const next = (x: RCtx): string | undefined => this.emitLayers(layers, idx - 1, x, inner, slot);
    const capture = (x: RCtx): string | undefined => {
      const v = next(x);
      if (v === undefined) return v;
      const t = c.fresh("$t");
      c.line(`final var ${t} = ${v};`);
      return t;
    };
    // A `strict` padding layer checks its fill even outside strict mode.
    const padStrict = (x: { strict?: true }): string => (x.strict ? "true" : strict);
    switch (l.kind) {
      case "align":
        c.line(this.alignRead(l, ctx, padStrict(l)));
        return next(ctx);
      case "padBefore":
        c.line(`${r}.pad(${this.num(l.count, ctx)}, ${this.fill(l.fill, ctx)}, ${padStrict(l)});`);
        return next(ctx);
      case "padAfter": {
        const v = capture(ctx);
        c.line(`${r}.pad(${this.num(l.count, ctx)}, ${this.fill(l.fill, ctx)}, ${padStrict(l)});`);
        return v;
      }
      case "alignEnd": {
        const v = capture(ctx);
        c.line(this.alignRead(l, ctx, padStrict(l)));
        return v;
      }
      case "size": {
        const w = c.fresh("$w");
        c.line(`final int ${w} = ${r}.window(${this.num(l.size, ctx)});`);
        const v = capture(ctx);
        c.line(
          `${r}.closeWindow(${w}, ${padStrict(l)}${l.fill ? `, ${this.fill(l.fill, ctx)}` : ""});`
        );
        return v;
      }
      case "via":
        return this.via(layers, idx, ctx, next, slot);
      case "endian": {
        const e = c.fresh("$e");
        const le = c.fresh("$le");
        const E = this.use("Endian");
        c.line(`final ${E} ${e} = ${this.expr(l.value, ctx).code};`);
        c.line(`final boolean ${le} = ${e} == ${E}.LE;`);
        return next({ ...ctx, endian: e, le });
      }
      case "strict": {
        const sv = c.fresh("$st");
        c.line(`final boolean ${sv} = ${r}.strict;`);
        c.line(`${r}.strict = true;`);
        const v = capture(ctx);
        c.line(`${r}.strict = ${sv};`);
        return v;
      }
    }
  }

  /** A codec layer: decoded now, or (scan mode) a region views decode on access. */
  private via(
    layers: readonly IrLayer[],
    idx: number,
    ctx: RCtx,
    next: (x: RCtx) => string | undefined,
    slot: string
  ): string | undefined {
    const l = layers[idx] as Extract<IrLayer, { kind: "via" }>;
    const c = this.code;
    const r = ctx.r;
    const codec = this.model.codec(l.codec);
    const args = this.argCodes(codec.params, l.args, ctx);
    // The decoded size, when an inner `@size` gives it.
    let outSize = "-1";
    for (let k = idx - 1; k >= 0; k--) {
      const ll = layers[k]!;
      if (ll.kind === "via") break;
      if (ll.kind === "size") {
        outSize = this.len(ll.size, ctx);
        break;
      }
    }
    const cc = `new ${this.use("CodecCtx")}(new Object[] {${args.join(", ")}}, ${outSize}, 0)`;
    const host = this.cls.externObj(l.codec);
    const key = codecKey(str(`${slot}#${idx}`), args, this.use("Codecs"));
    if (ctx.scan) {
      const r2 = c.fresh("$r");
      const vs2 = c.fresh("$vs");
      const body = this.closure(() => next({ ...ctx, r: r2, vs: vs2, frame: "null" }) ?? "null");
      return `${ctx.vs}.lazyRegion(${r}, ${host}, ${str(codec.name)}, ${cc}, ${codec.streaming}, ${codec.ranged}, ${key}, ${ctx.frame ?? "null"}, (${r2}, ${vs2}) -> ${body})`;
    }
    const s = c.fresh("$s");
    const input = c.fresh("$in");
    const d = c.fresh("$d");
    c.line(`final int ${s} = ${r}.pos;`);
    c.line(`final byte[] ${input} = ${r}.peekBytes(${r}.pos, ${r}.end);`);
    c.line(
      `final ${this.use("Decoded")} ${d} = ${this.use("Codecs")}.decode(${host}, ${str(codec.name)}, ${input}, ${cc}, ${codec.streaming}, ${r}.at(${s}));`
    );
    const sr = c.fresh("$sr");
    c.line(`final ${this.use("Reader")} ${sr} = ${r}.decoded(${d}.output(), ${s});`);
    const v = next({ ...ctx, r: sr });
    if (v === undefined) {
      c.line(`${r}.pos = ${s} + ${d}.consumed();`);
      return undefined;
    }
    const t = c.fresh("$t");
    c.line(`final var ${t} = ${v};`);
    c.line(`${r}.pos = ${s} + ${d}.consumed();`);
    const enc = `${d}.consumed() == ${input}.length ? ${input} : ${this.use("Arrays")}.copyOf(${input}, ${d}.consumed())`;
    // The struct holding the field also remembers the origin, by slot and array indices.
    const owner = ctx.owner
      ? `, ${ctx.owner}, ${codecKey(slotKey(`${slot}#${idx}`, ctx.depth, this.use("Codecs")), args, this.use("Codecs"))}`
      : "";
    c.line(`${this.use("Codecs")}.remember(${t}, ${key}, ${enc}, ${d}.output()${owner});`);
    return t;
  }

  /** An `align`/`alignEnd` read: from the base, or from the byte space. */
  alignRead(
    l: Extract<IrLayer, { kind: "align" | "alignEnd" }>,
    ctx: RCtx,
    strict: string
  ): string {
    const r = ctx.r;
    const fill = this.fill(l.fill, ctx);
    if (l.from !== "file") {
      return `${r}.align(${this.num(l.to, ctx)}, ${fill}, ${strict});`;
    }
    return `${r}.alignAt(${this.num(l.to, ctx)}, true, ${fill}, ${strict});`;
  }

  /** The empty value of an array, bytes or string type (for `@nullable(empty)`). */
  emptyValue(t: IrType): string {
    const u = unlayer(t);
    if (u.kind === "bytes") return "new byte[0]";
    if (u.kind === "string") return '""';
    return `new ${this.use("ArrayList")}<${this.model.javaType(u.kind === "array" ? u.element : u, true)}>()`;
  }
}

/** Code extracting `width` bits at `shift` from the long `u`. */
function extractBits(u: string, shift: number, width: number): string {
  if (width >= 64) return u;
  const mask = longLit((1n << BigInt(width)) - 1n);
  if (shift === 0) return `(${u} & ${mask})`;
  if (shift + width === 64) return `(${u} >>> ${shift})`;
  return `((${u} >>> ${shift}) & ${mask})`;
}
