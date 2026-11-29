/**
 * Reader emitter: one `Read_X` method per struct (`ReadAsync_X` for structs whose members reach
 * an async codec), imperative code over `Rt.Reader` following docs/IR.md §2, and the view scanner
 * `Scan_X` (the same reader in scan mode).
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
import {
  elementUsesCount,
  elementUsesIndex,
  exprUses,
  isStructType,
  literalInt,
  stripLayers,
  stripType,
  usesCount,
  usesIndex,
  valueTypeOf
} from "./analysis.ts";
import { boundStructLayers, flatFields, usesElementSizes, windowSizes } from "../../ir/walk.ts";
import { Code, ident, str } from "./code.ts";
import { codecKey, Emitter, inBranch, slotKey, type EmitCtx } from "./emitter.ts";
import { encName, paren, stripParens, type CExpr, type ExprCtx } from "./expr.ts";
import { IMPL } from "./module.ts";
import type { Types } from "./types.ts";
import { deferOf, viewKind, type Defer } from "./views.ts";

export interface RCtx extends EmitCtx {
  /** Reader variable. */
  r: string;
  /** Code of `$count`. */
  count: string;
  /** Enclosing array local when scanning/reading self-referencing slices (`arr[0..$index]`). */
  selfArray?: { name: string; local: string; sizes?: string | undefined } | undefined;
  /** Byte ranges of `this` to zero when evaluating `@verify` for `zeroSelf`. */
  zeroRanges?: string | undefined;
  /** The field being read (for deferred pointer assignments). */
  field?: string | undefined;
  /** View scan mode (`Scan_X`): children are view nodes, targets and regions load lazily. */
  scan?: boolean | undefined;
  /** The ViewNode variable (scan mode). */
  node?: string | undefined;
  /** Path segments (C# expressions) of the current value relative to the node (scan mode). */
  seg?: string[] | undefined;
  /**
   * Identity key of the struct target being read: the struct read right inside it is that object.
   * In scan mode, the code of the target's own `@size` windows, which its view node is keyed by.
   */
  identKey?: string | undefined;
}

interface StructState {
  /** Start/end position variables of the fields whose extents expressions read. */
  extents: Map<string, { start: string; end: string }>;
  maxDepth: number;
  /** Statements run after the members (deferred placed reads). */
  deferred: string[];
  /** Fields marked `@zeroSelf` sorted ascending by rank. */
  zeroFields: { name: string; rank: number }[];
  /** `@verify` checks are queued in `__verify`, run after the members. */
  verify?: boolean;
  /** The raw value of the last one-way transform read. */
  rawLocal: string | undefined;
}

export class ReadEmitter extends Emitter<RCtx> {
  private st!: StructState;
  exprEncoder?: (
    code: Code,
    s: IrStruct,
    t: IrType,
    valCode: string,
    endian: string,
    le: string,
    plain: boolean,
    scope?: ExprCtx
  ) => string;

  private begin(code: Code, zeroFields: { name: string; rank: number }[] = []): void {
    this.st = { extents: new Map(), maxDepth: 0, deferred: [], zeroFields, rawLocal: undefined };
    this.code = code;
  }

  private structCtx(
    s: IrStruct,
    opts: { async: boolean; index: string; count: string; scan: boolean }
  ): RCtx {
    return {
      s,
      r: "__r",
      endian: "endian",
      le: "__le",
      async: opts.async,
      index: opts.index,
      count: opts.count,
      depth: 0,
      slot: this.model.className(s.id),
      scan: opts.scan,
      node: opts.scan ? "__n" : undefined,
      seg: []
    };
  }

  /** Emits `Read_X` (or `ReadAsync_X`), or the view scanner `Scan_X`. */
  emitStruct(out: Code, s: IrStruct, scan = false): void {
    const name = this.model.className(s.id);
    const async = scan ? false : this.model.bodyAsync(s.id);
    const zeroFields: { name: string; rank: number }[] = [];
    for (const m of flatFields(s.members)) {
      if ("zeroSelf" in m && m.zeroSelf !== undefined && m.name !== null)
        zeroFields.push({ name: m.name, rank: m.zeroSelf });
    }
    zeroFields.sort((a, b) => a.rank - b.rank);
    this.begin(out.child(), zeroFields);
    for (const f of this.model.readExtents(s)) this.extent(f);
    const body = this.code;
    const countVar = usesCount(s) ? "__count" : "-1L";
    const ctx = {
      ...this.structCtx(s, { async, index: "__index", count: countVar, scan }),
      owner: "__v"
    };
    this.emitMembers(s.members, ctx);
    // A base's `@alignEnd` pads its whole region (after its targets), counted from its own start.
    const ends = s.base ? s.layers.filter(l => l.kind === "alignEnd") : [];
    const tail = this.capture(() => {
      if (!ends.length && !s.base) return;
      if (scan) this.code.line(`__r.InlineEnd = __r.Pos;`);
      this.code.line(`__r.Pos = Math.Max(__r.Pos, __r.MaxEnd);`);
      for (const l of ends)
        this.code.line(`${this.alignCall(l, ctx, l.strict ? "true" : "__r.Strict")};`);
    }).body;
    const params = s.params.map(p => `${this.types.valueType(p.type)} ${ident(p.name)}`);
    const fn = scan ? `Scan_${name}` : async ? `ReadAsync_${name}` : `Read_${name}`;
    const ret = scan ? "void" : async ? `async ValueTask<${name}>` : name;
    const head = scan
      ? ["Rt.Reader __r", `${name} __v`, "Rt.ViewNode __n", ...params]
      : ["Rt.Reader __r", ...params];
    out.block(`internal static ${ret} ${fn}(${head.join(", ")})`, () => {
      out.line(`bool __le = endian == Rt.Endian.Le;`);
      // A pre-registered object (identity per address and type, cycles) or a fresh one.
      if (!scan) out.line(`var __v = __r.TakeInto<${name}>() ?? new ${name}();`);
      if (usesIndex(s)) out.line(`long __index = __r.Index;`);
      if (usesCount(s)) out.line(`long __count = __r.ArrayCount;`);
      for (const [n, e] of this.st.extents) {
        out.line(
          n === "this"
            ? `int ${e.start} = __r.Pos, ${e.end} = -1;`
            : `int ${e.start} = -1, ${e.end} = -1;`
        );
      }
      out.line(`string __f = "";`);
      // `@verify` checks, run once the members are read
      if (this.st.verify)
        out.line(`var __verify = new System.Collections.Generic.List<System.Action>();`);
      const idx = Array.from({ length: this.st.maxDepth }, (_, i) => `__i${i}`);
      if (idx.length) out.line(`long ${idx.map(i => `${i} = -1`).join(", ")};`);
      if (s.base) {
        out.line(`int __base = __r.Base;`);
        out.line(`int __max = __r.MaxEnd;`);
        out.line(`__r.Base = __r.Pos;`);
        out.line(`__r.MaxEnd = __r.Pos;`);
      }
      const parts: [string, () => void][] = [
        [
          "try",
          () => {
            out.append(body);
            for (const d of this.st.deferred) out.line(d);
            if (ends.length) out.line(`__f = "";`);
            out.append(tail);
            const eThis = this.st.extents.get("this");
            if (eThis) out.line(`${eThis.end} = __r.Pos;`);
            if (this.st.verify) out.line(`foreach (var __c in __verify) __c();`);
            if (s.base) out.line(`__r.MaxEnd = Math.Max(__max, __r.Pos);`);
          }
        ],
        [
          `catch (Rt.YaffleException __e) when (__e.Prefix(${["__f", ...idx].join(", ")}))`,
          () => {
            if (s.base) out.line(`__r.MaxEnd = __max;`);
            out.line("throw;");
          }
        ]
      ];
      if (s.base) parts.push(["finally", () => out.line("__r.Base = __base;")]);
      out.chain(parts);
      if (!scan) out.line("return __v;");
    });
  }

  /**
   * The body of `ScanRoot_X`: scans a view's root (its struct-level layers around `Scan_X`) into
   * the root node's value. Root parameters are the method's locals.
   */
  rootScan(out: Code, s: IrStruct): void {
    this.begin(out);
    const name = this.model.className(s.id);
    const ctx = this.structCtx(s, { async: false, index: "-1L", count: "-1L", scan: true });
    const layers = s.base ? s.layers.filter(l => l.kind !== "alignEnd") : s.layers;
    // Arguments inside the layers: the root's own `@endian` sets the byte order of its fields.
    const args = (inner: RCtx): string[] =>
      s.params.map(p =>
        this.x.to(this.expr({ kind: "param", name: p.name, type: p.type }, inner), p.type)
      );
    out.line(`var __v = new ${name}();`);
    out.line(`__n.Value = __v;`);
    out.line(`__n.Root.Register(__v, __n);`);
    this.emitLayers(
      layers,
      layers.length - 1,
      ctx,
      inner => {
        this.code.line(
          `${IMPL}.Scan_${name}(${[inner.r, "__v", "__n", ...args(inner)].join(", ")});`
        );
        return "";
      },
      name
    );
    out.line("return __v;");
  }

  /** Emits the read of a root struct (params are locals named after them); returns the value expression. */
  rootRead(out: Code, s: IrStruct, async: boolean): string {
    this.begin(out);
    const ctx = this.structCtx(s, { async, index: "-1L", count: "-1L", scan: false });
    const args: IrExpr[] = s.params.map(p => ({ kind: "param", name: p.name, type: p.type }));
    return this.struct(s.id, args, ctx);
  }

  // ── expression context ────────────────────────────────────────────────────

  exprCtx(ctx: RCtx): ExprCtx {
    const r = ctx.r;
    const size = (f: string): string => {
      const e = this.extent(f);
      return `((long)(${e.end} - ${e.start}))`;
    };
    const bytes = (f: string): string => {
      const e = this.extent(f);
      const raw = `${r}.PeekBytes(${e.start}, ${e.end})`;
      return f === "this" && ctx.zeroRanges
        ? `Rt.Reader.ZeroRanges(${raw}, ${ctx.zeroRanges})`
        : raw;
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
        return this.fieldRef(ctx.s, name, type);
      },
      builtin: name => {
        if (name === "offset") return `((long)(${r}.Pos - ${r}.Base))`;
        if (name === "end") return `((long)(${r}.End - ${r}.Base))`;
        if (name === "count") return ctx.count;
        return ctx.index;
      },
      peek: (targetType, offset) => {
        const off = this.num(offset, ctx);
        const pctx: RCtx = { ...ctx, scan: false };
        const async = ctx.async && this.model.isAsyncType(targetType);
        const body = this.lambda(() => this.read(targetType, { ...pctx, async }), { async });
        const cs = this.types.type(targetType);
        return async
          ? `(await ${r}.PeekAsync<${cs}>(${off}, ${body}))`
          : `${r}.Peek<${cs}>(${off}, ${body})`;
      },
      ...(this.exprEncoder
        ? {
            encodeExpr: (valCode: string, t: IrType, plain: boolean, scope: ExprCtx) =>
              this.exprEncoder!(this.code, ctx.s, t, valCode, ctx.endian, ctx.le, plain, scope)
          }
        : {}),
      sizeof: size,
      offsetof: f => `((long)(${this.extent(f).start} - ${r}.Base))`,
      encodedSize: size,
      bytesof: bytes,
      encode: f => {
        // a field behind a codec: its plain encoding (the value read, encoded without the
        // field's layers), not its bytes on disk
        const t = f === "this" ? undefined : this.model.field(ctx.s, f, ctx.scope)?.field?.type;
        if (!this.exprEncoder || t?.kind !== "layered" || !t.layers.some(l => l.kind === "via"))
          return bytes(f);
        const vt = valueTypeOf(this.model, t);
        const v = this.x.to(this.fieldRef(ctx.s, f, vt), vt);
        return this.exprEncoder(this.code, ctx.s, t, v, ctx.endian, ctx.le, true);
      }
    };
  }

  /** A field reference on the read side: the property of the value being read. */
  private fieldRef(s: IrStruct, name: string, type: IrValueType): CExpr {
    const f = this.model.field(s, name);
    if (!f) throw new Error(`unknown field ${name} in ${s.name}`);
    const info = this.types.field(s, f);
    const cs = this.types.valueType(type);
    let code = `__v.${info.member}`;
    if (info.base === "object") code = `((${cs})${code}!)`;
    else if (info.nullable) code = info.valueType ? `${code}.GetValueOrDefault()` : `${code}!`;
    const c = this.x.typed(code, type);
    if (info.base !== "object" && info.base !== c.cs && c.kind !== "other") c.cs = info.base;
    return c;
  }

  private extent(f: string): { start: string; end: string } {
    let e = this.st.extents.get(f);
    if (!e) {
      const id = f === "this" ? "this" : ident(f).replace(/^@/, "");
      e = { start: `__s_${id}`, end: `__e_${id}` };
      this.st.extents.set(f, e);
    }
    return e;
  }

  /** A count read from the data: EOF if the region cannot hold that many units. */
  private count(e: IrExpr, ctx: RCtx, unit: number): string {
    const lit = literalInt(e);
    if (lit !== undefined && lit >= 0) return `${lit}L`;
    const c = this.expr(e, ctx);
    const code = c.cs === "long" || c.cs === "ulong" || c.cs === "Int128" ? c.code : this.x.wide(c);
    if (c.kind !== "int" || c.cs === "BigInteger")
      return `${ctx.r}.Count(Rt.Ck.Len(${code}), ${unit})`;
    return `${ctx.r}.Count(${code}, ${unit})`;
  }

  private strictCode(ctx: RCtx): string {
    return ctx.s.strict ? "true" : `${ctx.r}.Strict`;
  }

  // ── members ───────────────────────────────────────────────────────────────

  private emitMembers(ms: readonly IrMember[], ctx: RCtx): void {
    for (const m of ms) {
      switch (m.kind) {
        case "field":
          this.emitField(m, ctx);
          break;
        case "bits":
          this.emitBits(m, ctx);
          break;
        case "block": {
          const c = this.code;
          const body = (bctx: RCtx): void => {
            this.emitLayers(
              m.layers,
              m.layers.length - 1,
              bctx,
              inner => {
                this.emitMembers(m.members, inner);
                return "";
              },
              `${ctx.slot}.block`
            );
          };
          if (m.condition) {
            const cond = this.expr(m.condition, ctx).code;
            const parts: [string, () => void][] = [
              [`if (${stripParens(cond)})`, () => body(inBranch(ctx, m, 0))]
            ];
            const els = m.else;
            if (els) parts.push(["else", () => this.emitMembers(els, inBranch(ctx, m, 1))]);
            c.chain(parts);
          } else c.block("", () => body(ctx));
          break;
        }
        case "switch": {
          const c = this.code;
          const d = c.fresh("d");
          const disc = this.expr(m.discriminant, ctx);
          c.line(`var ${d} = ${disc.code};`);
          const dExpr: CExpr = { ...disc, code: d };
          const parts: [string, () => void][] = m.cases.map((cs, k) => {
            const conds = cs.values.map(v =>
              this.x.switchCaseCond(dExpr, v, m.discriminant.type, this.exprCtx(ctx))
            );
            return [
              `${k ? "else if" : "if"} (${conds.join(" || ")})`,
              () => this.emitMembers(cs.members, inBranch(ctx, m, k))
            ];
          });
          const def = m.default;
          const last = def
            ? () => this.emitMembers(def, inBranch(ctx, m, m.cases.length))
            : () =>
                c.line(
                  `throw ${ctx.r}.Error(Rt.ErrorCode.CHECK, $"no case matches {${d}}", ${ctx.r}.Pos);`
                );
          if (parts.length) c.chain([...parts, ["else", last]]);
          else c.block("", last);
          break;
        }
      }
    }
  }

  private emitField(f: IrField, ctx: RCtx): void {
    const c = this.code;
    const fname = f.name.startsWith("_ptr_") ? f.name.slice(5) : f.name;
    c.line(`__f = ${str(fname)};`);
    const fctx: RCtx = {
      ...ctx,
      slot: `${ctx.s.id}.${f.name}`,
      field: f.name,
      seg: ctx.scan ? [str(fname)] : ctx.seg
    };
    if (f.virtual) {
      this.emitVirtual(f, fctx);
      return;
    }
    const defer = ctx.scan ? deferOf(this.model, ctx.s, f) : undefined;
    if (defer) {
      this.emitDeferred(f, defer, fctx);
      return;
    }
    const r = ctx.r;
    const ext = this.model.readExtents(ctx.s).has(f.name) ? this.extent(f.name) : undefined;
    let start = `${r}.Pos`;
    if ((f.checks.length > 0 || ext !== undefined || ctx.scan) && !f.placement) {
      if (ext) {
        start = ext.start;
        c.line(`${start} = ${r}.Pos;`);
      } else {
        start = c.fresh("s");
        c.line(`int ${start} = ${r}.Pos;`);
      }
    }
    const tgt = `__v.${this.model.member(ctx.s, f.name)}`;
    const fr = this.model.field(ctx.s, f.name, ctx.scope ?? [])!;
    const info = this.types.field(ctx.s, fr);
    if (f.placement) {
      const pl = f.placement;
      const emitPlaced = (pc: Code, pctx: RCtx): void => {
        const savedCode = this.code;
        this.code = pc;
        const ps = ext ? ext.start : pc.fresh("s");
        if (!ext) pc.line(`int ${ps} = ${pctx.r}.Pos;`);
        const followTarget = (): void => {
          const off = this.num(pl.offset, pctx);
          const addr = pc.fresh("at");
          pc.line(`long ${addr} = ${pctx.r}.Base + ${off};`);
          pc.line(`${ps} = (int)${addr};`);
          if (ext) pc.line(`${ext.end} = -1;`);
          const follow = this.follow(
            f.type,
            addr,
            this.targetKey(f.type, pctx),
            pctx,
            pl.ownership === "ref",
            pctx.scan ? String(this.viewIndex(pctx.s, f.name)) : undefined
          );
          if (f.checks.length) {
            const val = pc.fresh("val");
            pc.line(`var ${val} = ${follow};`);
            pc.line(`${tgt} = ${val};`);
          } else {
            pc.line(`${tgt} = ${follow};`);
          }
          if (ext) {
            const size = this.model.staticSize(f.type);
            pc.line(
              `${ext.end} = ${size !== undefined ? `(int)${addr} + ${size}` : pctx.scan ? `${pctx.node!}.TargetEnd(${this.viewIndex(pctx.s, f.name)}, ${pctx.r}.LastTargetEnd)` : `${pctx.r}.LastTargetEnd`};`
            );
          }
        };
        if (pl.nullWhen) {
          const isNull = this.expr(pl.nullWhen, pctx).code;
          const empty = pl.emptyIsNull ? emptyValue(f.type, this.types) : "null";
          pc.chain([
            [
              `if (${stripParens(isNull)})`,
              () => {
                pc.line(`${tgt} = ${empty};`);
                pc.line(`${ps} = ${pctx.r}.Base;`);
                if (ext) pc.line(`${ext.end} = ${pctx.r}.Base;`);
              }
            ],
            ["else", followTarget]
          ]);
        } else {
          followTarget();
        }
        const itCode = info.nullable
          ? info.valueType
            ? `${tgt}.GetValueOrDefault()`
            : `${tgt}!`
          : tgt;
        this.emitChecks(
          f.checks,
          valueTypeOf(this.model, f.type),
          itCode,
          ps,
          pctx,
          fname,
          f.zeroSelf
        );
        if (pctx.scan) {
          const fi = this.viewIndex(pctx.s, f.name);
          const kind = viewKind(this.model, pctx.s, fr);
          if (kind === "Eager" || kind === "Child")
            pc.line(`__n.Field(${fi}, ${ps}, ${pctx.r}.Pos, ${tgt});`);
          else if (kind === "Lazy") {
            pc.line(`__n.Range(${fi}, ${ps}, ${pctx.r}.Pos);`);
            pc.line(`Rt.Views.Loaded(__n, ${fi}, ${tgt});`);
          }
        }
        this.code = savedCode;
      };
      if (pl.deferred) {
        const dc = c.child();
        dc.block("", () => {
          dc.line(`__f = ${str(fname)};`);
          emitPlaced(dc, fctx);
        });
        this.st.deferred.push(dc.toString());
      } else {
        emitPlaced(c, fctx);
      }
      return;
    }
    let checkValue = tgt;
    const assign = (v: string): void => {
      if (f.checks.length) {
        const val = c.fresh("val");
        c.line(`var ${val} = ${v};`);
        c.line(`${tgt} = ${val};`);
        checkValue = val;
      } else c.line(`${tgt} = ${v};`);
    };
    if (f.from && ctx.scan) {
      // A view reads the stream as its own byte space (here eagerly: the field has checks).
      assign(this.loadStream(f, fctx));
    } else if (f.from) {
      const stream = this.stream(f.from.stream, ctx);
      const sr = c.fresh("sr");
      c.line(`var ${sr} = ${r}.Sub(${stream});`);
      assign(this.read(f.type, { ...fctx, r: sr }));
    } else {
      this.st.rawLocal = undefined;
      assign(this.read(f.type, fctx));
      // One-way transforms: canonical JSON shows the raw value.
      if (this.st.rawLocal && f.output && this.types.oneWay(f))
        c.line(`__v.${this.model.rawMember(ctx.s, f.name)} = ${this.st.rawLocal};`);
      if (ext) c.line(`${ext.end} = ${r}.Pos;`);
    }
    const itCode =
      checkValue === tgt && info.nullable
        ? info.valueType
          ? `${tgt}.GetValueOrDefault()`
          : `${tgt}!`
        : checkValue;
    this.emitChecks(
      f.checks,
      valueTypeOf(this.model, f.type),
      itCode,
      start,
      ctx,
      fname,
      f.zeroSelf
    );
    if (ctx.scan) {
      // View bookkeeping: the field's range and what was read (commits compare against it).
      const fi = this.viewIndex(ctx.s, f.name);
      const kind = viewKind(this.model, ctx.s, fr);
      if (kind === "Eager" || kind === "Child")
        c.line(`__n.Field(${fi}, ${start}, ${r}.Pos, ${tgt});`);
      else if (kind === "Lazy") {
        c.line(`__n.Range(${fi}, ${start}, ${r}.Pos);`);
        c.line(`Rt.Views.Loaded(__n, ${fi}, ${tgt});`);
      }
    }
  }

  /** A virtual field: no bytes; its value is computed here (and range-checked and checked). */
  private emitVirtual(f: IrField, ctx: RCtx): void {
    const c = this.code;
    const fname = f.name.startsWith("_ptr_") ? f.name.slice(5) : f.name;
    const vt = valueTypeOf(this.model, f.type);
    const tmp = c.fresh("vv");
    c.line(`var ${tmp} = ${this.x.to(this.expr(f.virtual!.read, ctx), vt, fname)};`);
    c.line(`__v.${this.model.member(ctx.s, f.name)} = ${tmp};`);
    this.emitChecks(f.checks, vt, tmp, `${ctx.r}.Pos`, ctx, fname, f.zeroSelf);
    if (ctx.scan)
      c.line(`__n.Field(${this.viewIndex(ctx.s, f.name)}, ${ctx.r}.Pos, ${ctx.r}.Pos, ${tmp});`);
  }

  /** Index of a field in the struct's view metadata. */
  private viewIndex(s: IrStruct, name: string): number {
    return this.model.uniqueFields(s).findIndex(f => f.name === name);
  }

  /** A deferred field of a view scan: skip its bytes now, read them on first access. */
  private emitDeferred(f: IrField, d: Defer, ctx: RCtx): void {
    const c = this.code;
    const r = ctx.r;
    const s = ctx.s;
    const fi = this.viewIndex(s, f.name);
    const slot = `__v.__S_${this.model.member(s, f.name)}`;
    const propCs = this.types.field(s, this.model.field(s, f.name)!).type;
    if (d.kind === "target") {
      const p = f.placement!;
      const fname = f.name.startsWith("_ptr_") ? f.name.slice(5) : f.name;
      const emitTarget = (dc: Code): void => {
        const savedCode = this.code;
        this.code = dc;
        const b = dc.fresh("b");
        const e = dc.fresh("e");
        dc.line(`int ${b} = ${r}.Base, ${e} = ${r}.End;`);
        const follow = (): void => {
          const o = dc.fresh("o");
          dc.line(`long ${o} = ${this.num(p.offset, ctx)};`);
          const addr = dc.fresh("at");
          dc.line(`long ${addr} = ${r}.Base + ${o};`);
          dc.line(`__n.Target(${fi}, ${addr});`);
          const key = this.targetKey(f.type, ctx);
          const k = dc.fresh("k");
          dc.line(`string ${k} = ${key};`);
          const load = this.loadTarget(f.type, "__n", `${fi}`, addr, b, e, k, ctx);
          dc.line(`${slot}.Defer(Rt.Views.Lazy<${propCs}>(__n, ${fi}, () => ${load}));`);
        };
        if (p.nullWhen) {
          const isNull = this.expr(p.nullWhen, ctx).code;
          const empty = p.emptyIsNull ? emptyValue(f.type, this.types) : "null";
          dc.chain([
            [
              `if (${stripParens(isNull)})`,
              () => {
                dc.line(`__n.Range(${fi}, ${r}.Pos, ${r}.Pos);`);
                dc.line(`${slot}.Defer(Rt.Views.Lazy<${propCs}>(__n, ${fi}, () => ${empty}));`);
              }
            ],
            ["else", follow]
          ]);
        } else {
          follow();
        }
        this.code = savedCode;
      };
      if (p.deferred) {
        const dc = c.child();
        dc.block("", () => {
          dc.line(`__f = ${str(fname)};`);
          emitTarget(dc);
        });
        this.st.deferred.push(dc.toString());
      } else {
        emitTarget(c);
      }
      return;
    }
    const b = c.fresh("b");
    const e = c.fresh("e");
    const start = c.fresh("s");
    c.line(`int ${b} = ${r}.Base, ${e} = ${r}.End, ${start} = ${r}.Pos;`);
    const defer = (value: string): void => {
      c.line(`${slot}.Defer(Rt.Views.Lazy<${propCs}>(__n, ${fi}, () => ${value}));`);
    };
    switch (d.kind) {
      case "bytes": {
        const t = f.type as Extract<IrType, { kind: "bytes" }>;
        const n = c.fresh("n");
        c.line(
          `long ${n} = ${t.length.kind === "count" ? this.count(t.length.expr, ctx, 1) : `${r}.End - ${r}.Pos`};`
        );
        c.line(`Rt.Views.Skip(${r}, ${n});`);
        c.line(`__n.Range(${fi}, ${start}, ${r}.Pos);`);
        // A stream piece (or source) is a window of this space: readable without loading it.
        c.line(`__n.Bytes(${fi}, ${n}, () => Rt.Views.Window(__n, ${start}, ${n}));`);
        defer(`Rt.Views.LoadBytes(__n, ${start}, ${b}, ${e}, ${n})`);
        return;
      }
      case "array":
        this.emitDeferredArray(f, d.elementSize, { b, e, start, fi, slot, propCs }, ctx);
        return;
      case "region":
        this.emitDeferredRegion(f, d.via, { b, e, start, fi, slot, propCs }, ctx, defer);
        return;
      case "stream":
        defer(this.loadStream(f, ctx));
        return;
    }
  }

  /** A deferred array of fixed-size elements: skipped now, read whole on first access. */
  private emitDeferredArray(
    f: IrField,
    elementSize: number,
    v: { b: string; e: string; start: string; fi: number; slot: string; propCs: string },
    ctx: RCtx
  ): void {
    const c = this.code;
    const r = ctx.r;
    const t = f.type as Extract<IrType, { kind: "array" }>;
    if (t.length.kind !== "count") throw new Error("deferred arrays need a count");
    const n = c.fresh("n");
    c.line(`long ${n} = ${this.count(t.length.expr, ctx, elementSize)};`);
    const elemCs = this.types.type(t.element);
    const ra = c.fresh("ra");
    const a = c.fresh("a");
    const i = c.fresh("i");
    const ci = c.fresh("ci");
    const setIndex = elementUsesIndex(this.model, t.element);
    const setCount = elementUsesCount(this.model, t.element);
    const { body } = this.capture(() => {
      const body = this.code;
      body.line(`var ${ra} = __n.ReaderAt(${v.start}, ${v.b}, ${v.e});`);
      body.line(`var ${a} = new List<${elemCs}>((int)Math.Min(${n}, 4096));`);
      body.line(`long ${ci} = -1;`);
      // `elementSizes(arr)` in the elements: each element's fixed size
      const sizes = !ctx.selfArray && usesElementSizes(t, f.name) ? body.fresh("z") : undefined;
      if (sizes) body.line(`var ${sizes} = new List<System.Int128>();`);
      if (setCount) body.line(`${ra}.ArrayCount = ${n};`);
      body.chain([
        [
          "try",
          () =>
            body.block(`for (long ${i} = 0; ${i} < ${n}; ${i}++)`, () => {
              body.line(`${ci} = ${i};`);
              if (setIndex) body.line(`${ra}.Index = ${i};`);
              const el = this.read(t.element, {
                ...ctx,
                r: ra,
                index: i,
                count: n,
                depth: ctx.depth + 1,
                seg: [...(ctx.seg ?? []), i],
                // the elements see the array as read so far (`arr[0..$index]`), not the view's
                // field (loading it is this loader)
                selfArray: ctx.selfArray ?? { name: f.name, local: a, sizes }
              });
              body.line(`${a}.Add(${el});`);
              if (sizes) body.line(`${sizes}.Add((System.Int128)${elementSize});`);
            })
        ],
        [`catch (Rt.YaffleException __x) when (__x.Prefix("", ${ci}))`, () => body.line("throw;")]
      ]);
      body.line(`return ${a};`);
    });
    const ld = c.fresh("ld");
    c.line(`var ${ld} = Rt.Views.Lazy<${v.propCs}>(__n, ${v.fi}, () =>`);
    c.block("", () => c.append(body));
    c.line(");");
    // The loader runs right away when the region is too short: the error names the element.
    c.line(`Rt.Views.Skip(${r}, ${n} * ${elementSize}, ${ld});`);
    c.line(`__n.Range(${v.fi}, ${v.start}, ${r}.Pos);`);
    c.line(`${v.slot}.Defer(${ld});`);
  }

  /** A deferred codec region (`@size(n) @via(c) …`): decoded on first access. */
  private emitDeferredRegion(
    f: IrField,
    k: number,
    v: { b: string; e: string; start: string; fi: number; slot: string; propCs: string },
    ctx: RCtx,
    defer: (value: string) => void
  ): void {
    const c = this.code;
    const r = ctx.r;
    const t = f.type as Extract<IrType, { kind: "layered" }>;
    const windows: { w: string; strict: string; fill?: string }[] = [];
    for (let li = t.layers.length - 1; li > k; li--) {
      const l = t.layers[li]!;
      if (l.kind !== "size") throw new Error("expected a size layer");
      const w = c.fresh("w");
      c.line(`int ${w} = ${r}.Window(${this.len(l.size, ctx)});`);
      windows.push({
        w,
        strict: l.strict ? "true" : this.strictCode(ctx),
        ...(l.fill ? { fill: this.fill(l.fill, ctx) } : {})
      });
    }
    const rs = c.fresh("rs");
    const re = c.fresh("re");
    c.line(`int ${rs} = ${r}.Pos, ${re} = ${r}.End;`);
    c.line(`${r}.Pos = ${r}.End;`);
    for (const { w, strict, fill } of windows.reverse())
      c.line(`${r}.CloseWindow(${w}, ${strict}${fill ? `, ${fill}` : ""});`);
    c.line(`__n.Range(${v.fi}, ${v.start}, ${r}.Pos);`);
    const l = t.layers[k] as Extract<IrLayer, { kind: "via" }>;
    const codec = this.model.codec(l.codec);
    const cctx = this.codecCtx(t.layers, k, ctx);
    const cv = c.fresh("cc");
    c.line(`var ${cv} = ${cctx};`);
    const rr = c.fresh("rr");
    const nn = c.fresh("nn");
    const inner = this.lambda(
      () =>
        this.emitLayers(
          t.layers,
          k - 1,
          { ...ctx, r: rr, node: nn },
          x => this.read(t.inner, x),
          ctx.slot
        ),
      { params: `Rt.Reader ${rr}, Rt.ViewNode ${nn}` }
    );
    const ranged = codec.ranged && !codec.async;
    const region = `${this.mod.extern(l.codec)}, ${str(codec.name)}, ${cv}, ${codec.async}`;
    const args = this.args(l.args, codec.params, ctx);
    const regionSlot = codecKey(str(`${ctx.slot}#${k}`), args);
    // The struct holding the field also remembers the origin (by slot and array indices).
    const owner = ctx.owner
      ? `, ${ctx.owner}, ${codecKey(slotKey(`${ctx.slot}#${k}`, (ctx.seg ?? []).slice(1)), args)}`
      : "";
    // Decoded bytes whose length is known without decoding (`u8 data[] @size(exp) @via(c) …`):
    // a stream joining them decodes only the pieces a read reaches.
    const len = this.decodedBytesLength(t, k, ctx, `${re} - ${rs}`);
    if (len !== undefined) {
      const ln = c.fresh("ln");
      c.line(`long ${ln} = ${len};`);
      c.line(
        `__n.Bytes(${v.fi}, ${ln}, () => Rt.SliceStore.Of(Rt.Views.RegionStore(__n, ${rs}, ${re}, ${region}, ${ranged}, ${regionSlot}), 0, ${ln}));`
      );
    }
    defer(
      `Rt.Views.LoadRegion<${this.types.nonNull(v.propCs)}>(__n, ${rs}, ${re}, ${region}, ${regionSlot}, ${inner}, ${ranged}${owner})`
    );
  }

  /** A view's read of a `from` field: a fresh region over a lazily joined store of the stream. */
  private loadStream(f: IrField, ctx: RCtx): string {
    const propCs = this.types.field(ctx.s, this.model.field(ctx.s, f.name)!).type;
    const rs = this.code.fresh("rs");
    const ns = this.code.fresh("ns");
    const inner = this.lambda(() => this.read(f.type, { ...ctx, r: rs, node: ns }), {
      params: `Rt.Reader ${rs}, Rt.ViewNode ${ns}`
    });
    return `Rt.Views.LoadStream<${this.types.nonNull(propCs)}>(__n, ${this.streamStore(f.from!.stream, ctx)}, ${inner})`;
  }

  /** A stream's bytes (a parse) or store (a view, where pieces stay unread until a read reaches them). */
  private streamOf(s: IrStreamExpr, ctx: RCtx, view: boolean): string {
    switch (s.kind) {
      case "field": {
        if (!this.model.field(ctx.s, s.field)?.field)
          throw new Error(`unknown stream field ${s.field}`);
        const value = this.fieldRef(ctx.s, s.field, { kind: "bytes" }).code;
        return view
          ? `Rt.Views.FieldStore(__n, __v, ${this.viewIndex(ctx.s, s.field)}, () => Rt.Check.Bytes(${value}))`
          : value;
      }
      case "each": {
        const { element } = this.model.structArray(ctx.s, s.array);
        const arr = this.fieldRef(ctx.s, s.array, {
          kind: "array",
          element: { kind: "struct", struct: element.id }
        }).code;
        const cls = this.model.className(element.id);
        const p = this.code.fresh("e");
        const piece = `(${cls} ${p}) => Rt.Check.Bytes(${p}.${this.model.member(element, s.field)})`;
        return view
          ? `Rt.Views.Pieces<${cls}>(__n.Root, ${arr}, ${this.viewIndex(element, s.field)}, ${piece})`
          : `Rt.Codecs.Join(Rt.Values.Map(${arr}, ${piece}))`;
      }
    }
  }

  private stream(s: IrStreamExpr, ctx: RCtx): string {
    return this.streamOf(s, ctx, false);
  }

  private streamStore(s: IrStreamExpr, ctx: RCtx): string {
    return this.streamOf(s, ctx, true);
  }

  /**
   * The decoded length of a deferred codec region holding plain bytes, when it is known without
   * decoding: the inner count or innermost `@size`, or (for `@ranged` codecs, which keep lengths)
   * the encoded window. Undefined when it depends on the decoded data.
   */
  private decodedBytesLength(
    t: Extract<IrType, { kind: "layered" }>,
    k: number,
    ctx: RCtx,
    encodedLength: string
  ): string | undefined {
    const inner = t.inner;
    if (inner.kind !== "bytes") return undefined;
    const below = t.layers.slice(0, k);
    if (!below.every(l => l.kind === "size")) return undefined;
    const positional = (e: IrExpr): boolean =>
      exprUses(e, x => x.kind === "builtinValue" && x.name !== "index");
    if (inner.length.kind === "count")
      return positional(inner.length.expr) ? undefined : this.len(inner.length.expr, ctx);
    if (inner.length.kind !== "rest") return undefined;
    const first = below[0];
    if (first && first.kind === "size")
      return positional(first.size) ? undefined : this.len(first.size, ctx);
    const codec = this.model.codec((t.layers[k] as Extract<IrLayer, { kind: "via" }>).codec);
    return codec.ranged && !codec.async ? `(long)(${encodedLength})` : undefined;
  }

  /**
   * `new Rt.CodecContext(args, outputSize)` of the via layer `layers[idx]` (an inner size layer
   * gives the output size).
   */
  private codecCtx(layers: readonly IrLayer[], idx: number, ctx: RCtx): string {
    const l = layers[idx] as Extract<IrLayer, { kind: "via" }>;
    const args = this.args(l.args, this.model.codec(l.codec).params, ctx);
    let outSize: string | undefined;
    for (let k = idx - 1; k >= 0; k--) {
      const ll = layers[k]!;
      if (ll.kind === "via") break;
      if (ll.kind === "size") {
        outSize = this.len(ll.size, ctx);
        break;
      }
    }
    return `new Rt.CodecContext(new object[] { ${args.join(", ")} }${outSize !== undefined ? `, (int)${paren(outSize)}` : ""})`;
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
    const zRanges =
      zeroSelf !== undefined && this.st.zeroFields.length
        ? (() => {
            const fields = this.st.zeroFields.filter(z => z.rank >= zeroSelf);
            const eThis = this.extent("this");
            return fields
              .map(z => {
                const e = this.extent(z.name);
                return `((long)(${e.start} >= 0 ? ${e.start} - ${eThis.start} : 0), (long)(${e.end} >= 0 ? ${e.end} - ${eThis.start} : 0))`;
              })
              .join(", ");
          })()
        : undefined;
    for (const ch of checks) {
      const cond = this.expr(ch.expr, {
        ...ctx,
        it: { code: value, type: vt },
        ...(ch.deferred && zRanges ? { zeroRanges: zRanges } : {})
      }).code;
      const guard = ch.strictOnly ? `${this.strictCode(ctx)} && ` : "";
      const line = `if (${guard}!${paren(cond)}) ${ctx.r}.CheckFail(${str(ch.message)}, ${start});`;
      if (!ch.deferred) {
        this.code.line(line);
        continue;
      }
      // `@verify`: once the members are read (the formula may read later fields)
      this.st.verify = true;
      this.code.line(`__verify.Add(() => { __f = ${str(field ?? "")}; ${line} });`);
    }
  }

  /**
   * A C# lambda around what `f` emits: `(params) => value`, or a block body ending in
   * `return value;` when `f` emitted statements. `cast` and `wrap` adjust the value.
   */
  private lambda(
    f: () => string,
    opts: {
      params?: string;
      async?: boolean;
      cast?: string;
      wrap?: ((v: string) => string) | undefined;
    } = {}
  ): string {
    const { body, value: v } = this.capture(f);
    const head = `${opts.async ? "async " : ""}(${opts.params ?? ""}) =>`;
    const cast = opts.cast ? `(${opts.cast})${paren(v)}` : v;
    const value = opts.wrap ? opts.wrap(cast) : cast;
    if (body.empty) return `${head} ${value}`;
    const out = new Code();
    out.line(head);
    out.block("", () => {
      out.append(body);
      out.line(`return ${value};`);
    });
    return out.toString();
  }

  /** Reads a pointer or `at` target at `addr` (identity per address and type key). */
  private follow(
    t: IrType,
    addr: string,
    key: string,
    ctx: RCtx,
    ref = false,
    /** Views: the view index of the field the target belongs to (its origin is recorded). */
    fi = "-1"
  ): string {
    // Views: one value per (space, address, type) across the whole view.
    if (ctx.scan)
      return this.loadTarget(t, ctx.node!, fi, addr, `${ctx.r}.Base`, `${ctx.r}.End`, key, ctx);
    const async = ctx.async && this.model.isAsyncType(t);
    const identKey = isStructType(t) ? key : undefined;
    const body = this.lambda(() => this.read(t, { ...ctx, async, identKey }), {
      async
    });
    const cs = this.types.nonNull(this.types.type(t));
    const m = isStructType(t) ? "TargetStruct" : "Target";
    const refArg = ref ? ", true" : "";
    if (async) return `await ${ctx.r}.${m}Async<${cs}>(${addr}, ${key}, ${body}${refArg})`;
    return `${ctx.r}.${m}<${cs}>(${addr}, ${key}, ${body}${refArg})`;
  }

  /** A view's read of a target on access (`Rt.Views.LoadTarget`). */
  private loadTarget(
    t: IrType,
    node: string,
    fi: string,
    addr: string,
    base: string,
    end: string,
    key: string,
    ctx: RCtx,
    /** An element's `$index` and `$count`, which the reader at the target passes on. */
    at: { index?: string | undefined; count?: string | undefined } = {}
  ): string {
    const rt = this.code.fresh("rt");
    const identKey = this.windowKey(t, ctx);
    const body = this.lambda(
      () => {
        if (at.index !== undefined) this.code.line(`${rt}.Index = ${at.index};`);
        if (at.count !== undefined) this.code.line(`${rt}.ArrayCount = ${at.count};`);
        return this.read(t, { ...ctx, r: rt, identKey });
      },
      { params: `Rt.Reader ${rt}` }
    );
    const cs = this.types.nonNull(this.types.type(t));
    return `Rt.Views.LoadTarget<${cs}>(${node}, ${fi}, ${addr}, ${base}, ${end}, ${key}, ${body})`;
  }

  // ── types ─────────────────────────────────────────────────────────────────

  /** Emits statements for reading `t`; returns an expression to evaluate right after them. */
  read(t: IrType, ctx: RCtx): string {
    // Struct values pointers can target are one object per (address, type), inline elements
    // included. (View scans: Rt.Views.Child keeps identity per view.)
    if (t.kind === "struct" && !ctx.scan && this.model.identityStructs.has(t.struct)) {
      const key = ctx.identKey ?? this.targetKey(t, ctx);
      const async = ctx.async && this.model.isAsyncType(t);
      const body = this.lambda(() => this.readInner(t, { ...ctx, async, identKey: undefined }), {
        async
      });
      const cs = this.model.className(t.struct);
      return async
        ? `await ${ctx.r}.InlineAsync<${cs}>(${key}, ${body})`
        : `${ctx.r}.Inline<${cs}>(${key}, ${body})`;
    }
    return this.readInner(t, ctx);
  }

  private readInner(t: IrType, ctx: RCtx): string {
    const r = ctx.r;
    const c = this.code;
    switch (t.kind) {
      case "prim":
        return prim(t.prim, this.leOf(t.endian, ctx), r);
      case "dynInt":
        return `${r}.DynInt${t.signed ? "I" : "U"}(${this.len(t.width, ctx)}, ${this.leOf(t.endian, ctx)})`;
      case "bool":
        return `${r}.Bool(${this.strictCode(ctx)})`;
      case "string": {
        const le = t.unit === 1 ? "true" : this.leOf(t.endian, ctx);
        const enc = `Rt.TextEncoding.${encName(t.encoding)}`;
        if (t.length.kind === "count")
          return `${r}.Str(${this.count(t.length.expr, ctx, t.unit)}, ${t.unit}, ${enc}, ${le}${t.exact ? ", true" : ""})`;
        if (t.length.kind === "until") {
          const term = this.num(t.length.terminator, ctx);
          return `${r}.StrUntil(${t.unit}, ${enc}, ${le}${term === "0L" || term === "0" ? "" : `, ${term}`})`;
        }
        if (t.length.kind === "rest") {
          const res = t.length.reserveEnd !== undefined ? `${t.length.reserveEnd}L` : "0L";
          if (t.length.reserveEnd !== undefined || t.exact)
            return `${r}.StrRest(${t.unit}, ${enc}, ${le}, ${res}, ${!!t.exact})`;
          return `${r}.StrRest(${t.unit}, ${enc}, ${le})`;
        }
        throw new Error(`not implemented: ${t.length.kind} strings`);
      }
      case "bytes":
        if (t.length.kind === "count") return `${r}.Bytes(${this.count(t.length.expr, ctx, 1)})`;
        if (t.length.kind === "until")
          return `${r}.BytesUntil(${this.num(t.length.terminator, ctx)})`;
        if (t.length.kind === "while" || t.length.kind === "untilPredicate") {
          const b = c.fresh("b");
          c.line(`var ${b} = new List<byte>();`);
          if (t.length.kind === "while") {
            const len = t.length;
            const cond = this.expr(len.condition, ctx).code;
            c.line(`while (${stripParens(cond)}) ${b}.Add(${r}.U8());`);
          } else {
            const len = t.length;
            const it = c.fresh("el");
            c.block(`for (;;)`, () => {
              c.line(`byte ${it} = ${r}.U8();`);
              c.line(`${b}.Add(${it});`);
              const cond = this.expr(len.predicate, {
                ...ctx,
                it: { code: it, type: { kind: "int", bits: 8, signed: false } }
              }).code;
              c.line(`if (${stripParens(cond)}) break;`);
            });
          }
          return `${b}.ToArray()`;
        }
        if (t.length.kind === "rest")
          return `${r}.BytesRest(${t.length.reserveEnd !== undefined ? `${t.length.reserveEnd}L` : ""})`;
        throw new Error("internal: unexpected bytes length kind");
      case "array":
        return this.arrayLoop(t, ctx);
      case "struct":
        return this.struct(t.struct, t.args, ctx);
      case "enum": {
        const en = this.model.enum(t.enum);
        const s = c.fresh("s");
        c.line(`int ${s} = ${r}.Pos;`);
        const raw = prim(en.storage, this.leOf(t.endian, ctx), r);
        return `${this.mod.enumFn(t.enum, "Read")}(${raw}, ${r}, ${s})`;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        const args = this.args(t.args, x.params, ctx);
        const fixed = x.kind === "type" && x.fixedSize !== undefined ? x.fixedSize : -1;
        const read = `${r}.Extern(${this.mod.extern(t.extern)}, new object[] { ${args.join(", ")} }, ${fixed})`;
        // an unknown value of a closed enum is the host's error (IR.md §5)
        if (x.kind !== "type" || x.valueType.kind !== "enum") return read;
        const open = this.model.enum(x.valueType.enum).open;
        return `Rt.Check.HostEnum(${read}, ${open}, ${str(x.name)})`;
      }
      case "union":
        return this.union(t, ctx);
      case "transform": {
        const it = c.fresh("it");
        c.line(`var ${it} = ${this.read(t.inner, ctx)};`);
        if (!t.write) this.st.rawLocal = it;
        const v = this.expr(t.read, {
          ...ctx,
          it: { code: it, type: valueTypeOf(this.model, t.inner) }
        });
        return this.x.to(v, t.valueType);
      }
      case "layered":
        return this.emitLayers(
          t.layers,
          t.layers.length - 1,
          ctx,
          inner => this.read(t.inner, inner),
          ctx.slot
        );
    }
  }

  private union(t: Extract<IrType, { kind: "union" }>, ctx: RCtx): string {
    if (ctx.scan) {
      // Views read unions completely (untracked: commits re-serialize).
      if (this.model.isAsyncType(t)) throw new Error("not implemented: views of async unions");
      const v = this.read(t, { ...ctx, scan: false, async: false });
      return `Rt.Views.Opaque(${ctx.node}, ${v})`;
    }
    if (ctx.async && this.model.isAsyncType(t)) {
      // Every variant is a Func<ValueTask<object?>>; sync variants wrap their value.
      const alts = t.variants.map(v => {
        const va = this.model.isAsyncType(v.type);
        const body = this.lambda(() => this.read(v.type, { ...ctx, async: va }), {
          async: va,
          cast: "object?",
          wrap: va ? undefined : x => `new ValueTask<object?>(${x})`
        });
        return `(${str(v.name)}, ${body})`;
      });
      return `(await ${ctx.r}.UnionAsync(${alts.join(", ")}))`;
    }
    const alts = t.variants.map(v => {
      const body = this.lambda(() => this.read(v.type, { ...ctx, async: false }), {
        cast: "object?"
      });
      return `(${str(v.name)}, ${body})`;
    });
    return `${ctx.r}.Union(${alts.join(", ")})`;
  }

  private struct(id: string, args: readonly IrExpr[], ctx: RCtx): string {
    const s = this.model.struct(id);
    const call = (inner: RCtx): string => {
      const argCode = this.args(args, s.params, inner);
      const cls = this.model.className(id);
      if (inner.scan) {
        // A view node: scanned now, one object per (space, position, type) across the view.
        const c = this.code;
        const locals = argCode.map(a => {
          const l = c.fresh("ca");
          c.line(`var ${l} = ${a};`);
          return l;
        });
        const y = c.fresh("y");
        const yn = c.fresh("yn");
        const segs = inner.seg ?? [];
        return `Rt.Views.Child<${cls}>(${inner.r}, ${inner.node}, ${IMPL}.Info_${cls}, new object[] { ${locals.join(", ")} }, new object[] { ${segs.join(", ")} }, (${cls} ${y}, Rt.ViewNode ${yn}) => ${IMPL}.Scan_${cls}(${[inner.r, y, yn, ...locals].join(", ")})${inner.identKey !== undefined ? `, ${inner.identKey}` : ""})`;
      }
      const async = this.model.bodyAsync(id);
      if (async && !inner.async) throw new Error(`async struct ${s.name} read in a sync context`);
      const callExpr = `${this.mod.structFn(id, async ? "ReadAsync" : "Read")}(${[inner.r, ...argCode].join(", ")})`;
      return async ? `(await ${callExpr})` : callExpr;
    };
    // A base's `@alignEnd` is applied inside its reader (relative to its own start); struct layers
    // apply here, reading this use site's arguments.
    const layers = boundStructLayers(
      s,
      args,
      s.base ? s.layers.filter(l => l.kind !== "alignEnd") : s.layers
    );
    if (!layers.length) return call(ctx);
    return this.emitLayers(layers, layers.length - 1, ctx, call, `${ctx.slot}#${s.name}`);
  }

  private arrayLoop(t: Extract<IrType, { kind: "array" }>, ctx: RCtx): string {
    const c = this.code;
    const r = ctx.r;
    const depth = ctx.depth;
    this.st.maxDepth = Math.max(this.st.maxDepth, depth + 1);
    const a = c.fresh("a");
    const i = c.fresh("i");
    const nullable = t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull;
    const elemRaw = this.types.type(t.element);
    const elemType = nullable ? `${this.types.nonNull(elemRaw)}?` : elemRaw;
    const setIndex =
      elementUsesIndex(this.model, t.element) ||
      (t.elementPlacement !== undefined &&
        exprUses(t.elementPlacement.offset, x => x.kind === "builtinValue" && x.name === "index"));
    const setCount = elementUsesCount(this.model, t.element);
    let countExpr = ctx.count;
    let countVar: string | undefined;
    if (t.length.kind === "count") {
      countVar = c.fresh("n");
      const es = t.elementPlacement ? 0 : this.model.staticSize(t.element);
      c.line(`long ${countVar} = ${this.count(t.length.expr, ctx, es ?? 1)};`);
      countExpr = countVar;
    }
    // `elementSizes(arr)` in the elements: the bytes of each element read so far
    const sizes = !ctx.selfArray && usesElementSizes(t, ctx.field) ? c.fresh("z") : undefined;
    if (sizes && t.elementPlacement) throw new Error("elementSizes() needs inline elements");
    const ectx: RCtx = {
      ...ctx,
      index: i,
      count: countExpr,
      depth: depth + 1,
      seg: ctx.scan ? [...(ctx.seg ?? []), i] : ctx.seg,
      ...(ctx.field && !ctx.selfArray ? { selfArray: { name: ctx.field, local: a, sizes } } : {})
    };
    c.line(`var ${a} = new List<${elemType}>();`);
    if (sizes) c.line(`var ${sizes} = new List<System.Int128>();`);
    const savedIndex = setIndex ? c.fresh("ix") : "";
    if (setIndex) c.line(`long ${savedIndex} = ${r}.Index;`);
    const savedCount = setCount && countVar ? c.fresh("cx") : "";
    if (setCount && countVar) {
      c.line(`long ${savedCount} = ${r}.ArrayCount;`);
      c.line(`${r}.ArrayCount = ${countVar};`);
    }
    const loopBody = (read: () => string, post?: (el: string) => void): void => {
      c.line(`__i${depth} = ${i};`);
      if (setIndex) c.line(`${r}.Index = ${i};`);
      const p = sizes ? c.fresh("p") : "";
      if (sizes) c.line(`long ${p} = ${r}.Pos;`);
      let v = read();
      if (sizes) {
        const e = c.fresh("el");
        c.line(`var ${e} = ${v};`);
        c.line(`${sizes}.Add((System.Int128)(${r}.Pos - ${p}));`);
        v = e;
      }
      if (post) post(v);
      else c.line(`${a}.Add(${v});`);
    };
    if (t.elementPlacement) {
      const ep = t.elementPlacement;
      const readAt = (): string => {
        const readTarget = (): string => {
          const off = this.num(ep.offset, ectx);
          const addr = c.fresh("at");
          c.line(`long ${addr} = ${r}.Base + ${off};`);
          if (t.length.kind === "rest") {
            const res = t.length.reserveEnd !== undefined ? `${t.length.reserveEnd}L` : undefined;
            c.line(`if (${addr} >= ${r}.End${res ? ` - ${res}` : ""}) break;`);
          }
          const async = ctx.async && this.model.isAsyncType(t.element);
          const ref = ep.ownership === "ref";
          // Views: loaded through the view (one value per address and type, with its origin)
          if (ctx.scan) {
            const key = this.targetKey(t.element, ectx);
            const at = { index: setIndex ? i : undefined, count: setCount ? countExpr : undefined };
            return this.loadTarget(
              t.element,
              ctx.node!,
              "-1",
              addr,
              `${r}.Base`,
              `${r}.End`,
              key,
              ectx,
              at
            );
          }
          if (setIndex || setCount) {
            const body = this.lambda(() => this.read(t.element, { ...ectx, async }), { async });
            const refArg = ref ? ", true" : "";
            return async
              ? `await ${r}.PeekAtAsync<${elemRaw}>(${addr}, ${body}${refArg})`
              : `${r}.PeekAt<${elemRaw}>(${addr}, ${body}${refArg})`;
          }
          return this.follow(t.element, addr, this.targetKey(t.element, ectx), ectx, ref);
        };
        if (ep.nullWhen) {
          const isNull = this.expr(ep.nullWhen, ectx).code;
          const empty = ep.emptyIsNull ? emptyValue(t.element, this.types) : "null";
          const out = c.fresh("el");
          c.line(`${elemType} ${out};`);
          c.chain([
            [`if (${stripParens(isNull)})`, () => c.line(`${out} = ${empty};`)],
            ["else", () => c.line(`${out} = ${readTarget()};`)]
          ]);
          return out;
        }
        return readTarget();
      };
      if (t.length.kind === "count") {
        c.block(`for (long ${i} = 0; ${i} < ${countVar}; ${i}++)`, () => loopBody(readAt));
      } else if (t.length.kind === "rest") {
        c.block(`for (long ${i} = 0; ; ${i}++)`, () => loopBody(readAt));
      } else if (t.length.kind === "while") {
        const len = t.length;
        c.block(`for (long ${i} = 0; ; ${i}++)`, () => {
          c.line(`__i${depth} = ${i};`);
          if (setIndex) c.line(`${r}.Index = ${i};`);
          const cond = this.expr(len.condition, ectx).code;
          c.line(`if (!${paren(cond)}) break;`);
          c.line(`${a}.Add(${readAt()});`);
        });
      } else {
        const len = t.length;
        c.block(`for (long ${i} = 0; ; ${i}++)`, () =>
          loopBody(readAt, el => this.terminated(len, t.element, el, a, ctx))
        );
      }
    } else if (t.length.kind === "count") {
      c.block(`for (long ${i} = 0; ${i} < ${countVar}; ${i}++)`, () =>
        loopBody(() => this.read(t.element, ectx))
      );
    } else if (t.length.kind === "rest") {
      const res = t.length.reserveEnd !== undefined ? `${t.length.reserveEnd}L` : undefined;
      let rw: string | undefined;
      if (res !== undefined) {
        const rv = c.fresh("re");
        const avail = c.fresh("av");
        rw = c.fresh("w");
        c.line(`long ${rv} = ${res};`);
        c.line(`int ${avail} = ${r}.End - ${r}.Pos;`);
        c.line(
          `if (${avail} < ${rv}) throw ${r}.Error(Rt.ErrorCode.EOF, $"need {${rv}} trailing bytes, only {${avail}} left", ${r}.Pos);`
        );
        c.line(`int ${rw} = ${r}.Window(${avail} - ${rv});`);
      }
      c.block(`for (long ${i} = 0; ${r}.Pos < ${r}.End; ${i}++)`, () =>
        loopBody(() => this.read(t.element, ectx))
      );
      if (rw) c.line(`${r}.End = ${rw};`);
    } else if (t.length.kind === "while") {
      const len = t.length;
      c.block(`for (long ${i} = 0; ; ${i}++)`, () => {
        c.line(`__i${depth} = ${i};`);
        if (setIndex) c.line(`${r}.Index = ${i};`);
        const cond = this.expr(len.condition, ectx).code;
        c.line(`if (!${paren(cond)}) break;`);
        c.line(`${a}.Add(${this.read(t.element, ectx)});`);
      });
    } else {
      const len = t.length;
      c.block(`for (long ${i} = 0; ; ${i}++)`, () =>
        loopBody(
          () => this.read(t.element, ectx),
          el => this.terminated(len, t.element, el, a, ctx)
        )
      );
    }
    if (setCount && countVar) c.line(`${r}.ArrayCount = ${savedCount};`);
    if (setIndex) c.line(`${r}.Index = ${savedIndex};`);
    c.line(`__i${depth} = -1;`);
    return a;
  }

  /**
   * After reading element `el` of a terminated array: `until v` drops the terminator,
   * `until <predicate>` keeps the element that ends it.
   */
  private terminated(len: IrLength, elem: IrType, el: string, a: string, ctx: RCtx): void {
    const c = this.code;
    const e = c.fresh("el");
    c.line(`var ${e} = ${el};`);
    const vt = valueTypeOf(this.model, elem);
    if (len.kind === "untilPredicate") {
      c.line(`${a}.Add(${e});`);
      const cond = this.expr(len.predicate, { ...ctx, it: { code: e, type: vt } }).code;
      c.line(`if (${stripParens(cond)}) break;`);
      return;
    }
    if (len.kind !== "until") throw new Error(`unexpected length ${len.kind}`);
    const eq = this.x.equality("==", this.x.typed(e, vt), this.expr(len.terminator, ctx));
    c.line(`if (${stripParens(eq)}) break;`);
    c.line(`${a}.Add(${e});`);
  }

  /**
   * Identity key of a target: type key, plus argument values for parameterized structs, lengths
   * and the target's own `@size` windows.
   */
  private targetKey(t: IrType, ctx: RCtx): string {
    const inner = stripType(t);
    // Layers don't change which value sits at an address: key by the type underneath.
    const base = this.model.typeKey(stripLayers(t));
    const exprs: IrExpr[] = [];
    if (inner.kind === "struct") exprs.push(...inner.args);
    if (
      (inner.kind === "bytes" || inner.kind === "string" || inner.kind === "array") &&
      inner.length.kind === "count"
    ) {
      exprs.push(inner.length.expr);
    }
    const wins = windowSizes(t);
    if (!exprs.length && !wins.length) return str(base);
    const parts = exprs.map(a => `{${paren(this.expr(a, ctx).code)}}`);
    const escaped = base.replace(/[{}"\\]/g, ch =>
      ch === "{" ? "{{" : ch === "}" ? "}}" : `\\${ch}`
    );
    // the same struct in another window is another value
    const win = wins.length
      ? `@size(${wins.map(a => `{${paren(this.expr(a, ctx).code)}}`).join(",")})`
      : "";
    return `$"${escaped}${exprs.length ? `(${parts.join(",")})` : ""}${win}"`;
  }

  /** Views: code of a struct target's own `@size` windows (none: undefined). */
  private windowKey(t: IrType, ctx: RCtx): string | undefined {
    const wins = windowSizes(t);
    if (!isStructType(t) || !wins.length) return undefined;
    return `$"${wins.map(a => `{${paren(this.expr(a, ctx).code)}}`).join(",")}"`;
  }

  private emitBits(b: IrBits, ctx: RCtx): void {
    const c = this.code;
    const u = c.fresh("u");
    const s = c.fresh("s");
    const storage = `Rt.Prim.${b.storage.toUpperCase()}`;
    c.line(`int ${s} = ${ctx.r}.Pos;`);
    c.line(`ulong ${u} = ${ctx.r}.Bits(${storage}, ${this.leOf(b.endian, ctx)});`);
    for (const f of b.fields) {
      const mask =
        f.width >= 64 ? "ulong.MaxValue" : `0x${((1n << BigInt(f.width)) - 1n).toString(16)}UL`;
      const raw = f.shift ? `((${u} >> ${f.shift}) & ${mask})` : `(${u} & ${mask})`;
      if (f.name === null) {
        c.line(
          `if (${this.strictCode(ctx)} && ${raw} != 0) throw ${ctx.r}.Error(Rt.ErrorCode.CHECK, "reserved bits are not zero", ${s});`
        );
        continue;
      }
      c.line(`__f = ${str(f.name)};`);
      const val = this.bitValue(f.type, raw, f.width, ctx, s);
      const tmp = c.fresh("bv");
      c.line(`var ${tmp} = ${val};`);
      c.line(`__v.${this.model.member(ctx.s, f.name)} = ${tmp};`);
      this.emitChecks(f.checks, valueTypeOf(this.model, f.type), tmp, s, ctx, f.name);
      if (ctx.scan)
        c.line(`__n.Field(${this.viewIndex(ctx.s, f.name)}, ${s}, ${ctx.r}.Pos, ${tmp});`);
    }
  }

  private bitValue(t: IrType, raw: string, width: number, ctx: RCtx, start: string): string {
    const inner = t.kind === "layered" ? t.inner : t;
    const int = (p: string): string => {
      const cs = this.types.primType(p);
      return p[0] === "i" ? `(${cs})Rt.Check.SignExtend(${raw}, ${width})` : `(${cs})${raw}`;
    };
    if (inner.kind === "bool") return `${raw} != 0`;
    if (inner.kind === "enum") {
      const v = int(this.model.enum(inner.enum).storage);
      return `${this.mod.enumFn(inner.enum, "Read")}(${v}, ${ctx.r}, ${start})`;
    }
    if (inner.kind === "prim") return int(inner.prim);
    if (inner.kind === "transform") {
      const it = this.code.fresh("it");
      this.code.line(`var ${it} = ${this.bitValue(inner.inner, raw, width, ctx, start)};`);
      const v = this.expr(inner.read, {
        ...ctx,
        it: { code: it, type: valueTypeOf(this.model, inner.inner) }
      });
      return this.x.to(v, inner.valueType);
    }
    return raw;
  }

  // ── layers ────────────────────────────────────────────────────────────────

  /**
   * Emits layers `layers[idx]` (outermost) down to `layers[0]` around `inner`. Returns the
   * expression of the value (assigned to a temp when post-processing follows). An empty string
   * means "no value" (blocks).
   */
  private emitLayers(
    layers: readonly IrLayer[],
    idx: number,
    ctx: RCtx,
    inner: (ctx: RCtx) => string,
    slot: string
  ): string {
    if (idx < 0) return inner(ctx);
    const l = layers[idx]!;
    const c = this.code;
    const r = ctx.r;
    // `strict` padding is checked even outside strict mode.
    const strict = "strict" in l && l.strict ? "true" : this.strictCode(ctx);
    const next = (x: RCtx): string => this.emitLayers(layers, idx - 1, x, inner, slot);
    const capture = (x: RCtx): string => {
      const v = next(x);
      if (v === "") return v;
      const t = c.fresh("t");
      c.line(`var ${t} = ${v};`);
      return t;
    };
    switch (l.kind) {
      case "align":
        c.line(`${this.alignCall(l, ctx, strict)};`);
        return next(ctx);
      case "padBefore":
        c.line(`${r}.Pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)}, ${strict});`);
        return next(ctx);
      case "padAfter": {
        const v = capture(ctx);
        c.line(`${r}.Pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)}, ${strict});`);
        return v;
      }
      case "alignEnd": {
        const v = capture(ctx);
        c.line(`${this.alignCall(l, ctx, strict)};`);
        return v;
      }
      case "size": {
        const w = c.fresh("w");
        c.line(`int ${w} = ${r}.Window(${this.len(l.size, ctx)});`);
        const v = capture(ctx);
        c.line(`${r}.CloseWindow(${w}, ${strict}${l.fill ? `, ${this.fill(l.fill, ctx)}` : ""});`);
        return v;
      }
      case "via":
        return this.emitVia(layers, idx, ctx, next, slot);
      case "endian": {
        const e = c.fresh("en");
        const le = c.fresh("le");
        c.line(`var ${e} = ${this.expr(l.value, ctx).code};`);
        c.line(`bool ${le} = ${e} == Rt.Endian.Le;`);
        return next({ ...ctx, endian: e, le });
      }
      case "strict": {
        const sv = c.fresh("st");
        c.line(`bool ${sv} = ${r}.Strict;`);
        c.line(`${r}.Strict = true;`);
        const v = capture(ctx);
        c.line(`${r}.Strict = ${sv};`);
        return v;
      }
    }
  }

  /** A codec layer: decode, then read the decoded bytes as their own region. */
  private emitVia(
    layers: readonly IrLayer[],
    idx: number,
    ctx: RCtx,
    next: (ctx: RCtx) => string,
    slot: string
  ): string {
    const c = this.code;
    const r = ctx.r;
    const l = layers[idx] as Extract<IrLayer, { kind: "via" }>;
    const codec = this.model.codec(l.codec);
    const cctx = this.codecCtx(layers, idx, ctx);
    const impl = `${this.mod.extern(l.codec)}, ${str(codec.name)}`;
    const args = this.args(l.args, codec.params, ctx);
    const reuseSlot = codecKey(str(`${slot}#${idx}`), args);
    // The struct holding the field also remembers the origin, by slot and array indices.
    const indices = ctx.scan
      ? (ctx.seg ?? []).slice(1)
      : Array.from({ length: ctx.depth }, (_, k) => `__i${k}`);
    const owner = ctx.owner
      ? `, ${ctx.owner}, ${codecKey(slotKey(`${slot}#${idx}`, indices), args)}`
      : "";
    if (ctx.scan && !codec.streaming) {
      // Views: the region is decoded once per view and scanned as its own byte space.
      const rs = c.fresh("rs");
      const re = c.fresh("re");
      c.line(`int ${rs} = ${r}.Pos, ${re} = ${r}.End;`);
      c.line(`${r}.Pos = ${r}.End;`);
      const rr = c.fresh("rr");
      const nn = c.fresh("nn");
      const inner = this.lambda(
        () => {
          const v = next({ ...ctx, r: rr, node: nn });
          return v === "" ? "0" : v;
        },
        { params: `Rt.Reader ${rr}, Rt.ViewNode ${nn}` }
      );
      const t = c.fresh("t");
      c.line(
        `var ${t} = Rt.Views.LoadRegion(${ctx.node}, ${rs}, ${re}, ${impl}, ${cctx}, ${codec.async}, ${reuseSlot}, ${inner}, ${codec.ranged && !codec.async}${owner});`
      );
      return t;
    }
    if (ctx.scan) {
      // A streaming codec in a view: decoded now, its content read untracked.
      c.line(`Rt.Views.Opaque(${ctx.node}, 0);`);
      ctx = { ...ctx, scan: false };
    }
    const s = c.fresh("s");
    const input = c.fresh("in");
    const d = c.fresh("d");
    c.line(`int ${s} = ${r}.Pos;`);
    c.line(`var ${input} = ${r}.Peek(${r}.Pos, ${r}.End);`);
    if (codec.async && !ctx.async) throw new Error(`async codec ${codec.name} in a sync reader`);
    const call = `Rt.Codecs.Decode${codec.async ? "Async" : ""}(${impl}, ${input}, ${cctx}, ${codec.streaming}, ${r}.At(${s}))`;
    c.line(`var ${d} = ${codec.async ? "await " : ""}${call};`);
    const sr = c.fresh("sr");
    c.line(`var ${sr} = ${r}.Decoded(${d}.Output, ${s});`);
    const v = next({ ...ctx, r: sr });
    if (v === "") {
      c.line(`${r}.Pos = ${s} + ${d}.Consumed;`);
      return v;
    }
    const t = c.fresh("t");
    c.line(`var ${t} = ${v};`);
    c.line(`${r}.Pos = ${s} + ${d}.Consumed;`);
    c.line(
      `Rt.Codecs.Remember(${t}, ${reuseSlot}, ${input}.Slice(0, ${d}.Consumed), ${d}.Output${owner});`
    );
    return t;
  }

  /**
   * `align`/`alignEnd` padding (no trailing `;`).
   * `(pos - origin) % to == 0`, the origin being the base or the byte space's start (`from: file`).
   */
  private alignCall(
    l: Extract<IrLayer, { kind: "align" | "alignEnd" }>,
    ctx: RCtx,
    strict: string
  ): string {
    const r = ctx.r;
    const to = this.num(l.to, ctx);
    const fill = this.fill(l.fill, ctx);
    if (l.from !== "file") return `${r}.Align(${to}, ${fill}, ${strict})`;
    return `${r}.AlignAt(${to}, ${fill}, ${strict}, true)`;
  }
}

/** A primitive read: `__r.U32(le)`, `__r.U8()`. */
function prim(p: string, le: string, r: string): string {
  return p === "u8" || p === "i8" ? `${r}.${p.toUpperCase()}()` : `${r}.${p.toUpperCase()}(${le})`;
}

/** The empty value of an array, bytes or string type (for `@nullable(empty)`). */
function emptyValue(t: IrType, types: Types): string {
  const x = stripLayers(t);
  if (x.kind === "bytes") return "System.Array.Empty<byte>()";
  if (x.kind === "string") return '""';
  return `new ${types.type(x)}()`;
}
