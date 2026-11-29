/**
 * Reader emitter: one `read_X(yaffle::Reader&, X&, params…)` function per struct, filling a value
 * in place (docs/IR.md §2). Every type is read "into" a destination lvalue. View scans (`scan_X`)
 * are emitted by the same code in scan mode, with the scan-specific parts in scan.ts.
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
import { boundStructLayers, usesElementSizes, visitType, windowSizes } from "../../ir/walk.ts";
import {
  arraySelfRefs,
  displayName,
  elementUsesCount,
  elementUsesIndex,
  exprUses,
  extentFields,
  fieldValueTypeOf,
  forEachMember,
  isOneWay,
  literalInt,
  neededFields,
  primSize,
  strip,
  stripLayers,
  valueTypeOf
} from "./analysis.ts";
import { Code, str } from "./code.ts";
import { codecKey, Emitter, sizeInside, type EmitCtx } from "./emitter.ts";
import type { ExprCompiler, ExprCtx } from "./expr.ts";
import type { Model } from "./model.ts";
import type { Names } from "./names.ts";
import { ScanEmitter } from "./scan.ts";
import { primCppType, type TypeMapper } from "./types.ts";

export interface RCtx extends EmitCtx {
  /** Reader variable. */
  r: string;
  /** Current field (for deferred pointer follows). */
  field?: string | undefined;
  /** Destination of a one-way transform's raw value (field level). */
  rawDst?: string | undefined;
  /** Strict expression override. */
  strict?: string | undefined;
  /** Array local built so far (`arr[0..$index]`). */
  selfArray?: { name: string; local: string; sizes?: string | undefined } | undefined;
  /** Self-zeroing byte ranges for `bytesof(this)` / `encode(this)`. */
  zeroRanges?: string | undefined;
  /** Emitting a view scan (`scan_X`). */
  scan?: boolean | undefined;
  /**
   * Scan mode of the value being read: "kids" skips what views read lazily (struct contents,
   * pointer targets, codec regions, byte arrays) and records struct locations; "record" reads
   * normally but records struct locations too.
   */
  scanMode?: "kids" | "record" | undefined;
  /** Index of the field being scanned (its FieldScan). */
  fieldIndex?: number | undefined;
}

interface StructState {
  /** Start/end variables of fields whose extent read-side expressions use. */
  extents: Map<string, { start: string; end: string }>;
  needExtent: Set<string>;
  /** Some placement is followed after the members (`deferred_`). */
  deferred: boolean;
  /** Some `@verify` check runs once the members are read (`verify_`). */
  verify: boolean;
  /** Scan mode: fields later read-side expressions use (always read in full). */
  needed: Set<string>;
  /** Self-zeroing fields (`zeroSelf`), in rank order. */
  zeroFields: { name: string; rank: number }[];
}

export class ReadEmitter extends Emitter<RCtx> {
  st!: StructState;
  readonly scanner: ScanEmitter;

  constructor(model: Model, x: ExprCompiler, types: TypeMapper, names: Names) {
    super(model, x, types, names);
    this.scanner = new ScanEmitter(this);
  }

  private reset(
    needExtent = new Set<string>(),
    needed = new Set<string>(),
    zeroFields: { name: string; rank: number }[] = []
  ): void {
    this.st = {
      extents: new Map(),
      needExtent,
      deferred: false,
      verify: false,
      needed,
      zeroFields
    };
  }

  /** Encoder of generalized `sizeof`/`bytesof`/`encode` arguments (set by the backend). */
  exprEncoder:
    | ((
        s: IrStruct,
        t: IrType,
        valCode: string,
        endian: string,
        le: string,
        plain: boolean,
        readValues: ReadonlyMap<string, string>,
        scope?: ExprCtx
      ) => string)
    | undefined;

  prototype(s: IrStruct): string {
    const name = this.model.structName(s.id);
    return `static void read_${name}(yaffle::Reader& r, ${name}& v${this.params(s)})`;
  }

  scanPrototype(s: IrStruct): string {
    const name = this.model.structName(s.id);
    return `static void scan_${name}(yaffle::Reader& r, [[maybe_unused]] yaffle::ScanCtx& sc, yaffle::NodeScan<${name}>& ns${this.params(s)})`;
  }

  /** Index of a slot in the struct's FieldScan table (declaration order of its members). */
  fieldIndex(s: IrStruct, slot: string): number {
    return this.model.uniqueFields(s).findIndex(f => f.slot === slot);
  }

  /** `read_X`, or with `scan` the view scan `scan_X`. */
  emitStruct(out: Code, s: IrStruct, scan = false): void {
    const zeroFields: { name: string; rank: number }[] = [];
    forEachMember(s.members, m => {
      if (m.kind === "field" && m.zeroSelf !== undefined)
        zeroFields.push({ name: m.name, rank: m.zeroSelf });
    });
    zeroFields.sort((a, b) => a.rank - b.rank);
    this.reset(extentFields(s, false), scan ? neededFields(s) : undefined, zeroFields);
    const body = out.child();
    this.code = body;
    const ctx: RCtx = {
      s,
      r: "r",
      endian: "endian",
      le: "le",
      index: "index",
      count: "array_count_",
      depth: 0,
      slot: s.id,
      meta: !scan && this.model.usesMeta(s) ? "v.yaffle_meta_" : undefined,
      strict: s.strict ? "true" : undefined,
      scan
    };
    this.emitMembers(s.members, ctx);
    // A base's `@alignEnd` pads its whole region, targets included.
    const tail = body.child();
    const ends = s.base ? s.layers.filter(isAlignEnd) : [];
    if (ends.length) {
      this.code = tail;
      tail.line(`fr.field = "";`);
      tail.line(`r.pos = std::max(r.pos, r.max_end);`);
      for (const l of ends)
        tail.line(
          `${this.alignCall(l, ctx)}, ${this.fill(l.fill, ctx)}, ${l.strict ? "true" : this.strictCode(ctx)});`
        );
      this.code = body;
    }
    out.block(scan ? this.scanPrototype(s) : this.prototype(s), () => {
      if (scan) {
        const n = this.model.structName(s.id);
        out.line(`[[maybe_unused]] ${n}& v = ns.v;`);
        out.line(`[[maybe_unused]] ${n}* const vp_ = &ns.v;`);
        out.line(`ns.fields.resize(${this.model.uniqueFields(s).length});`);
      }
      out.line(`[[maybe_unused]] const bool le = endian == yaffle::Endian::le;`);
      out.line(`[[maybe_unused]] const std::int64_t index = r.index;`);
      out.line(`[[maybe_unused]] const std::int64_t array_count_ = r.array_count;`);
      for (const [n, e] of this.st.extents) {
        if (n === "this")
          out.line(
            `[[maybe_unused]] const std::int64_t ${e.start} = r.pos; [[maybe_unused]] std::int64_t ${e.end} = -1;`
          );
        else out.line(`[[maybe_unused]] std::int64_t ${e.start} = -1, ${e.end} = -1;`);
      }
      if (this.st.deferred) out.line(`std::vector<std::function<void()>> deferred_;`);
      if (this.st.verify) out.line(`std::vector<std::function<void()>> verify_;`);
      out.line(`yaffle::Frame fr;`);
      if (s.base) {
        out.line(`[[maybe_unused]] const std::int64_t base_start_ = r.pos;`);
        out.line(`[[maybe_unused]] std::int64_t inline_end_ = r.pos;`);
        out.line(`yaffle::BaseScope base_(r);`);
      }
      out.rethrow(() => {
        out.append(body);
        // placements whose offsets read later fields, then the base's whole region
        if (this.st.deferred) out.line(`for (auto& d : deferred_) d();`);
        if (s.base) {
          out.line(`inline_end_ = r.pos;`);
          if (ends.length) out.append(tail);
          else out.line(`r.pos = std::max(r.pos, r.max_end);`);
        }
        const eThis = this.st.extents.get("this");
        if (eThis) out.line(`${eThis.end} = r.pos;`);
        // `@verify` checks, once everything they may read is
        if (this.st.verify) out.line(`for (auto& d : verify_) d();`);
      }, "e.prefix(fr);");
      if (s.base) {
        out.line(`base_.finish();`);
        // Where the base was (sticky layout of view commits).
        if (!scan)
          out.line(`r.note_base(&v, base_start_, inline_end_ - base_start_, r.pos - base_start_);`);
      }
    });
  }

  private rootCtx(s: IrStruct): RCtx {
    return {
      s,
      r: "r",
      endian: "endian",
      le: "le",
      index: "-1",
      count: "-1",
      depth: 0,
      slot: s.id
    };
  }

  /** Emits the read of a root struct into `dst` (root parameters are locals). */
  rootRead(out: Code, s: IrStruct, dst: string): void {
    this.reset();
    this.code = out;
    this.read(rootType(s), dst, this.rootCtx(s));
  }

  /** The identity key of a root struct value (root parameters are locals), for views. */
  rootKey(s: IrStruct): string {
    this.reset();
    return this.targetKey(rootType(s), this.rootCtx(s));
  }

  /** `r.align(to` or, with `from: file`, `r.align_at(to, 0`. */
  alignCall(l: Extract<IrLayer, { kind: "align" | "alignEnd" }>, ctx: RCtx): string {
    const r = ctx.r;
    if (l.from !== "file") return `${r}.align(${this.int(l.to, ctx)}`;
    return `${r}.align_at(${this.int(l.to, ctx)}, 0`;
  }

  // ── expression context ────────────────────────────────────────────────────

  exprCtx(ctx: RCtx): ExprCtx {
    const r = ctx.r;
    const span = (f: string): string => {
      const e = this.extent(f);
      return `(${e.end} - ${e.start})`;
    };
    const bytes = (f: string): string => {
      const e = this.extent(f);
      const raw = `yaffle::to_bytes(${r}.peek_bytes(${e.start}, ${e.end}))`;
      // `@verify` of a self-zeroing field: its own bytes (and later ones') read as zero
      return f === "this" && ctx.zeroRanges
        ? `yaffle::zero_ranges(${raw}, ${ctx.zeroRanges})`
        : raw;
    };
    const encodeExpr = this.exprEncoder
      ? (valCode: string, t: IrType, plain: boolean, scope?: ExprCtx): string => {
          // the fields the type refers to (struct arguments, lengths): the values read
          const values = new Map<string, string>();
          visitType(t, {
            expr: e => {
              if (e.kind === "field" && !values.has(e.name))
                values.set(
                  e.name,
                  this.fieldValue(ctx.s, this.model.slotKey(ctx.s, e.name, ctx.scope))
                );
            }
          });
          return this.exprEncoder!(ctx.s, t, valCode, ctx.endian, ctx.le, plain, values, scope);
        }
      : undefined;
    const out: ExprCtx = {
      ...this.baseExprCtx(ctx),
      elementSizes: name => {
        if (ctx.selfArray?.name !== name || !ctx.selfArray.sizes)
          throw new Error(`elementSizes(${name}) outside its array`);
        return ctx.selfArray.sizes;
      },
      field: (name, type) =>
        // `arr[0..$index]` inside the array being read: the elements read so far
        ctx.selfArray?.name === name
          ? this.x.typed(ctx.selfArray.local, type)
          : this.x.typed(this.fieldValue(ctx.s, this.model.slotKey(ctx.s, name, ctx.scope)), type),
      builtin: name => {
        if (name === "offset") return `(${r}.pos - ${r}.base)`;
        if (name === "end") return `(${r}.end() - ${r}.base)`;
        if (name === "count") return ctx.count;
        return ctx.index;
      },
      peek: (targetType, offset) => {
        const delta = this.int(offset, ctx);
        const T = this.types.type(targetType);
        const saved = this.code;
        const inner = saved.child();
        this.code = inner;
        try {
          this.read(targetType, "pv_", {
            ...ctx,
            scan: false,
            scanMode: undefined,
            rawDst: undefined
          });
        } finally {
          this.code = saved;
        }
        const body = new Code();
        body.block(`${r}.peek(${delta}, [&]() -> ${T}`, () => {
          body.line(`${T} pv_{};`);
          body.append(inner);
          body.line(`return pv_;`);
        });
        return `${body.toString().trim()})`;
      },
      ...(encodeExpr ? { encodeExpr } : {}),
      sizeof: span,
      offsetof: f => `(${this.extent(f).start} - ${r}.base)`,
      encodedSize: span,
      bytesof: bytes,
      encode: f => {
        // a field behind a codec: its plain encoding (the value read, encoded without the
        // field's layers), not its bytes on disk
        const t = f === "this" ? undefined : this.model.field(ctx.s, f, ctx.scope)?.field?.type;
        if (!encodeExpr || t?.kind !== "layered" || !t.layers.some(l => l.kind === "via"))
          return bytes(f);
        const vt = valueTypeOf(this.model, t);
        const v = this.x.compile({ kind: "field", name: f, type: vt }, out);
        return encodeExpr(this.x.to(v, vt), t, true);
      }
    };
    return out;
  }

  /** The start/end variables of a field's extent (registered on first use). */
  extent(f: string): { start: string; end: string } {
    let e = this.st.extents.get(f);
    if (!e) {
      const n = f === "this" ? "this" : f.replace(/[^A-Za-z0-9_]/g, "_");
      e = { start: `s_${n}_`, end: `e_${n}_` };
      this.st.extents.set(f, e);
    }
    return e;
  }

  /** A count read from the data: EOF if the region cannot hold that many units. */
  count(e: IrExpr, ctx: RCtx, unit: number): string {
    const lit = literalInt(e);
    if (lit !== undefined && lit >= 0) return `INT64_C(${lit})`;
    return `${ctx.r}.count(${this.int(e, ctx)}, ${unit})`;
  }

  strictCode(ctx: RCtx): string {
    return ctx.strict ?? `${ctx.r}.strict`;
  }

  // ── members ───────────────────────────────────────────────────────────────

  emitMembers(ms: readonly IrMember[], ctx: RCtx): void {
    for (const m of ms) {
      switch (m.kind) {
        case "field":
          this.emitField(m, ctx);
          break;
        case "bits":
          this.emitBits(m, ctx);
          break;
        case "block":
          this.emitBlock(
            m,
            ctx,
            bctx =>
              this.emitLayers(
                m.layers,
                bctx,
                inner => this.emitMembers(m.members, inner),
                `${ctx.slot}.block`
              ),
            (els, bctx) => this.emitMembers(els, bctx)
          );
          break;
        case "switch":
          this.emitSwitch(
            m,
            ctx,
            (ms, bctx) => this.emitMembers(ms, bctx),
            `${ctx.r}.fail(yaffle::ErrorCode::Check, "no case matches");`
          );
          break;
      }
    }
  }

  /** The destination lvalue of a slot (emplacing optional members first). */
  dest(slot: string, ctx: RCtx): string {
    const m = `v.${this.model.member(slot)}`;
    if (this.model.isOptionalMember(ctx.s, slot)) {
      this.code.line(`${m}.emplace();`);
      return `(*${m})`;
    }
    return m;
  }

  /** `virtual u40 size = …`: no bytes; the value is computed where it is declared. */
  private emitVirtual(f: IrField, ctx: RCtx): void {
    const c = this.code;
    c.line(`fr.field = ${str(displayName(f.name))};`);
    const slot = this.model.slotOfDecl(ctx.s, f);
    if (ctx.scan) {
      const fi = this.fieldIndex(ctx.s, slot);
      c.line(`ns.fields[${fi}].start = ns.fields[${fi}].end = ${ctx.r}.pos;`);
    }
    const dst = this.dest(slot, ctx);
    const vt = fieldValueTypeOf(this.model, f);
    const v = this.expr(f.virtual!.read, ctx);
    c.line(`${dst} = ${this.x.to(v, vt)};`);
    this.emitChecks(f.checks, vt, dst, `${ctx.r}.pos`, ctx, f.name, f.zeroSelf);
  }

  emitField(f: IrField, ctx: RCtx): void {
    if (f.virtual) {
      this.emitVirtual(f, ctx);
      return;
    }
    if (ctx.scan) {
      this.scanner.field(f, ctx);
      return;
    }
    const c = this.code;
    c.line(`fr.field = ${str(displayName(f.name))};`);
    const fctx: RCtx = { ...ctx, slot: `${ctx.s.id}.${f.name}`, field: f.name };
    const ext = this.st.needExtent.has(f.name) ? this.extent(f.name) : undefined;
    if (f.placement) {
      if (!f.placement.deferred) {
        this.emitPlaced(f, fctx, ext);
        return;
      }
      // `@origin(offsetof(later))`: followed once the inline members are read
      this.st.deferred = true;
      c.line(`deferred_.push_back([${this.captures(ctx)}]() {`);
      c.indent(() => {
        c.line(`fr.field = ${str(displayName(f.name))};`);
        this.emitPlaced(f, fctx, ext);
      });
      c.line(`});`);
      return;
    }
    let start = `${ctx.r}.pos`;
    if ((f.checks.length > 0 || ext) && !f.from) {
      if (ext) {
        c.line(`${ext.start} = ${ctx.r}.pos;`);
        start = ext.start;
      } else {
        start = c.fresh("s");
        c.line(`const std::int64_t ${start} = ${ctx.r}.pos;`);
      }
    }
    const dst = this.dest(this.model.slotOfDecl(ctx.s, f), ctx);
    if (f.from) {
      const stream = this.stream(f.from.stream, ctx);
      const sr = c.fresh("sr");
      c.line(
        `auto ${sr} = ${ctx.r}.sub(std::make_shared<const yaffle::Bytes>(${stream}), ${ctx.r}.pos);`
      );
      this.read(f.type, dst, { ...fctx, r: sr });
    } else {
      this.read(f.type, dst, { ...fctx, rawDst: this.rawDst(f, ctx) });
      if (ext) c.line(`${ext.end} = ${ctx.r}.pos;`);
    }
    this.emitChecks(f.checks, fieldValueTypeOf(this.model, f), dst, start, ctx, f.name, f.zeroSelf);
  }

  /**
   * Lambda captures for statements run after the members (deferred placements, `@verify`):
   * everything by reference, except block-local endianness, which is copied.
   */
  captures(ctx: RCtx): string {
    const extra = [ctx.endian, ctx.le].filter(n => n !== "endian" && n !== "le");
    return ["&", ...extra].join(", ");
  }

  /**
   * An `at` field (pointers too: `_ptr_p` holds the offset): `nullWhen` gives null (or an empty
   * array with `emptyIsNull`), else the target at base + offset.
   */
  private emitPlaced(f: IrField, ctx: RCtx, ext: { start: string; end: string } | undefined): void {
    const c = this.code;
    const r = ctx.r;
    const pl = f.placement!;
    const dst = this.dest(this.model.slotOfDecl(ctx.s, f), ctx);
    const shared = this.types.isSharedPtrField(ctx.s, f, ctx.scope);
    const start = c.fresh("s");
    c.line(`[[maybe_unused]] std::int64_t ${start} = ${r}.pos;`);
    const follow = (): void => {
      const off = this.x.asOffset(this.expr(pl.offset, ctx));
      const addr = c.fresh("at");
      c.line(`const std::int64_t ${addr} = ${r}.base + ${off};`);
      c.line(`${start} = ${addr};`);
      if (ext) c.line(`${ext.start} = ${addr};`);
      this.emitTarget(f.type, dst, addr, ctx, shared, pl.ownership === "ref");
      const size = this.model.staticSize(f.type);
      const targetEnd = size !== undefined ? `${addr} + ${size}` : `${r}.last_target_end`;
      if (ext) c.line(`${ext.end} = ${targetEnd};`);
      // Where the target was (sticky layout of view commits).
      if (r === "r")
        c.line(
          `if (r.origins) r.note_slot(&v, ${str(f.name)}, ${addr}, ${size !== undefined ? String(size) : `r.last_target_end - ${addr}`});`
        );
    };
    if (pl.nullWhen) {
      const isNull = this.expr(pl.nullWhen, ctx).code;
      c.chain([
        [
          `if (${parenthesized(isNull)})`,
          () => {
            c.line(`${dst} = ${this.nullValue(f.type, shared, pl.emptyIsNull === true)};`);
            c.line(`${start} = ${r}.base;`);
            if (ext) c.line(`${ext.start} = ${ext.end} = ${r}.base;`);
          }
        ],
        ["else", follow]
      ]);
    } else follow();
    this.emitChecks(f.checks, fieldValueTypeOf(this.model, f), dst, start, ctx, f.name, f.zeroSelf);
  }

  /** The value of a null placement: null, or an empty array with `@nullable(empty)`. */
  nullValue(t: IrType, shared: boolean, emptyIsNull: boolean): string {
    const x = stripLayers(t);
    if (emptyIsNull)
      return shared && x.kind !== "struct" ? `std::make_shared<${this.types.type(x)}>()` : "{}";
    return shared || x.kind === "struct" ? "nullptr" : "std::nullopt";
  }

  /** Where a one-way transform field keeps its raw value. */
  rawDst(f: IrField, ctx: RCtx): string | undefined {
    return isOneWay(f.type) && f.output
      ? `v.${this.names.rawMember(ctx.s, this.model.slotOfDecl(ctx.s, f))}`
      : undefined;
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
    // `bytesof(this)` in a self-zeroing field's `@verify`: its bytes (and those of later ranks)
    // read as zero, relative to the struct's start
    let zeroRanges: string | undefined;
    if (zeroSelf !== undefined && this.st.zeroFields.length && checks.some(ch => ch.deferred)) {
      const eThis = this.extent("this");
      const parts = this.st.zeroFields
        .filter(z => z.rank >= zeroSelf)
        .map(z => {
          const e = this.extent(z.name);
          return `{${e.start} >= 0 ? ${e.start} - ${eThis.start} : 0, ${e.end} >= 0 ? ${e.end} - ${eThis.start} : 0}`;
        });
      zeroRanges = `std::vector<std::pair<std::int64_t, std::int64_t>>{${parts.join(", ")}}`;
    }
    for (const ch of checks) {
      const ictx: RCtx = {
        ...ctx,
        it: { code: value, type: vt },
        zeroRanges: ch.deferred ? zeroRanges : undefined
      };
      const cond = this.expr(ch.expr, ictx).code;
      const guard = ch.strictOnly ? `${this.strictCode(ctx)} && ` : "";
      if (!ch.deferred) {
        this.code.line(
          `if (${guard}!${parenthesized(cond)}) ${ctx.r}.check_fail(${str(ch.message)}, ${start});`
        );
        continue;
      }
      // `@verify`: once the members are read (the formula may read later fields)
      this.st.verify = true;
      this.code.line(
        `verify_.push_back([${this.captures(ctx)}, vs_ = static_cast<std::int64_t>(${start})]() {`
      );
      this.code.indent(() => {
        this.code.line(`fr.field = ${str(displayName(field ?? ""))};`);
        this.code.line(
          `if (${guard}!${parenthesized(cond)}) ${ctx.r}.check_fail(${str(ch.message)}, vs_);`
        );
      });
      this.code.line(`});`);
    }
  }

  /** The joined bytes of a stream expression (parse; views use byte spaces instead). */
  private stream(s: IrStreamExpr, ctx: RCtx): string {
    switch (s.kind) {
      case "field":
        return `yaffle::Bytes(${this.fieldValue(ctx.s, this.model.slotKey(ctx.s, s.field, ctx.scope))})`;
      case "each": {
        const pf = this.pieceAccess(ctx.s, s.array, s.field);
        return `yaffle::join_pieces(${this.fieldValue(ctx.s, this.model.slotKey(ctx.s, s.array, ctx.scope))}, [](const auto& e_) -> const yaffle::Bytes& { return ${pf}; })`;
      }
    }
  }

  /** Access to the current value of a slot of the struct being read. */
  private fieldValue(s: IrStruct, slot: string): string {
    const m = `v.${this.model.member(slot)}`;
    return this.model.isOptionalMember(s, slot) ? `yaffle::obj(${m})` : m;
  }

  /** `e_.piece` for an element of `arr` (a bytes field of the element struct). */
  private pieceAccess(s: IrStruct, array: string, field: string): string {
    const es = this.model.struct(streamElement(this.model, s, array));
    const slot = this.model.slotKey(es, field);
    const acc = `yaffle::obj(e_).${this.model.member(slot)}`;
    return this.model.isOptionalMember(es, slot) ? `yaffle::obj(${acc})` : acc;
  }

  // ── types ─────────────────────────────────────────────────────────────────

  /** Emits statements reading `t` into the lvalue `dst`. */
  read(t: IrType, dst: string, ctx: RCtx): void {
    const c = this.code;
    const r = ctx.r;
    switch (t.kind) {
      case "prim":
        c.line(`${dst} = ${this.prim(t.prim, this.leOf(t.endian, ctx), r)};`);
        return;
      case "dynInt":
        c.line(
          `${dst} = ${r}.dyn_${t.signed ? "int" : "uint"}(${this.len(t.width, ctx)}, ${this.leOf(t.endian, ctx)});`
        );
        return;
      case "bool":
        c.line(`${dst} = ${r}.boolean(${this.strictCode(ctx)});`);
        return;
      case "string": {
        const enc = `yaffle::Encoding::${t.encoding}`;
        const le = t.unit === 1 ? "true" : this.leOf(t.endian, ctx);
        if (t.length.kind === "count")
          c.line(
            `${dst} = ${r}.str(${this.count(t.length.expr, ctx, t.unit)}, ${t.unit}, ${enc}, ${le}${t.exact ? ", true" : ""});`
          );
        else if (t.length.kind === "until") {
          const lit = literalInt(t.length.terminator);
          const term = lit === 0 ? "" : `, ${this.x.asI128(this.expr(t.length.terminator, ctx))}`;
          c.line(`${dst} = ${r}.str_until(${t.unit}, ${enc}, ${le}${term});`);
        } else {
          const res = t.length.kind === "rest" ? (t.length.reserveEnd ?? 0) : 0;
          c.line(`${dst} = ${r}.str_rest(${t.unit}, ${enc}, ${le}, ${res}, ${Boolean(t.exact)});`);
        }
        return;
      }
      case "bytes":
        if (ctx.scanMode === "kids" && (t.length.kind === "count" || t.length.kind === "rest")) {
          // Views read byte arrays on access: skip them.
          if (t.length.kind === "count") {
            const n = c.fresh("n");
            c.line(`const std::int64_t ${n} = ${this.count(t.length.expr, ctx, 1)};`);
            c.line(`${r}.need(${n});`);
            c.line(`${r}.pos += ${n};`);
          } else {
            const res = t.length.reserveEnd ?? 0;
            if (res) {
              c.line(`${r}.need(${res});`);
              c.line(`${r}.pos = ${r}.end() - ${res};`);
            } else c.line(`${r}.skip_to_end();`);
          }
          return;
        }
        if (t.length.kind === "count")
          c.line(`${dst} = ${r}.bytes(${this.count(t.length.expr, ctx, 1)});`);
        else if (t.length.kind === "until")
          c.line(`${dst} = ${r}.bytes_until(${this.int(t.length.terminator, ctx)});`);
        else if (t.length.kind === "while" || t.length.kind === "untilPredicate") {
          const b = c.fresh("b");
          c.line(`yaffle::Bytes ${b};`);
          if (t.length.kind === "while") {
            const cond = this.expr(t.length.condition, ctx).code;
            c.line(`while (${parenthesized(cond)}) ${b}.push_back(${r}.u8());`);
          } else {
            const len = t.length;
            const it = c.fresh("el");
            c.block(`for (;;)`, () => {
              c.line(`const std::uint8_t ${it} = ${r}.u8();`);
              c.line(`${b}.push_back(${it});`);
              const cond = this.expr(len.predicate, {
                ...ctx,
                it: { code: it, type: { kind: "int", bits: 8, signed: false } }
              }).code;
              c.line(`if (${parenthesized(cond)}) break;`);
            });
          }
          c.line(`${dst} = std::move(${b});`);
        } else {
          const res = t.length.reserveEnd ?? 0;
          c.line(`${dst} = ${r}.bytes_rest(${res ? res : ""});`);
        }
        return;
      case "array":
        this.array(t, dst, ctx);
        return;
      case "struct":
        this.struct(t, dst, ctx);
        return;
      case "enum": {
        const en = this.model.enum(t.enum);
        const s = c.fresh("s");
        c.line(`[[maybe_unused]] const std::int64_t ${s} = ${r}.pos;`);
        const name = this.model.enumName(t.enum);
        c.line(
          `${dst} = static_cast<${name}>(${this.prim(en.storage, this.leOf(t.endian, ctx), r)});`
        );
        if (!en.open) this.enumCheck(name, dst, s, ctx);
        return;
      }
      case "extern": {
        const xd = this.model.extern(t.extern);
        const args = this.args(xd.params, t.args, ctx);
        const fixed = xd.kind === "type" && xd.fixedSize !== undefined ? xd.fixedSize : -1;
        const vt = this.types.type(t);
        let read = `static_cast<${vt}>(${r}.extern_read(${this.names.extern(t.extern)}, ${fixed}${args.map(a => ", " + a).join("")}))`;
        // an unknown value of a closed enum is the host's error (IR.md §5)
        const v = xd.kind === "type" ? xd.valueType : undefined;
        if (v?.kind === "enum" && !this.model.enum(v.enum).open)
          read = `yaffle::host_enum(${read}, valid_${this.model.enumName(v.enum)}, ${str(xd.name)})`;
        c.line(`${dst} = ${read};`);
        return;
      }
      case "union":
        this.union(t, dst, ctx);
        return;
      case "transform": {
        const it = c.fresh("it");
        c.line(`${this.types.type(t.inner)} ${it}{};`);
        this.read(t.inner, it, {
          ...ctx,
          rawDst: undefined,
          scanMode: undefined
        });
        if (!t.write && ctx.rawDst) c.line(`${ctx.rawDst} = ${it};`);
        const ictx: RCtx = { ...ctx, it: { code: it, type: valueTypeOf(this.model, t.inner) } };
        c.line(`${dst} = ${this.x.to(this.expr(t.read, ictx), t.valueType)};`);
        return;
      }
      case "layered":
        this.emitLayers(t.layers, ctx, inner => this.read(t.inner, dst, inner), ctx.slot);
        return;
    }
  }

  private enumCheck(name: string, value: string, start: string, ctx: RCtx): void {
    this.code.line(
      `if (!valid_${name}(${value})) ${ctx.r}.fail_at(yaffle::ErrorCode::Check, "value is not a member of the enum", ${start});`
    );
  }

  /** Tries each variant in order; the first that reads wins, else a UNION error. */
  /** Reads a union: tries each variant, returning the first that succeeds. */
  private union(t: Extract<IrType, { kind: "union" }>, dst: string, ctx: RCtx): void {
    const c = this.code;
    const r = ctx.r;
    const ut = this.types.type(t);
    const us = c.fresh("us");
    const ue = c.fresh("ue");
    const errs = c.fresh("uerr");
    const done = c.fresh("udone");
    c.line(`const std::int64_t ${us} = ${r}.pos;`);
    c.line(`const std::int64_t ${ue} = ${r}.raw_end();`);
    c.line(`std::vector<yaffle::Error> ${errs};`);
    c.line(`bool ${done} = false;`);
    t.variants.forEach((v, i) => {
      c.block(`if (!${done})`, () => {
        c.chain([
          [
            "try",
            () => {
              const tmp = c.fresh("u");
              c.line(`${ut} ${tmp}(std::in_place_index<${i}>);`);
              // inline values a failed variant read are not kept (views)
              c.line(`${r}.variant([&]() {`);
              c.indent(() =>
                this.read(v.type, `std::get<${i}>(${tmp})`, {
                  ...ctx,
                  rawDst: undefined,
                  scanMode: undefined
                })
              );
              c.line(`});`);
              c.line(`${dst} = std::move(${tmp});`);
              c.line(`${done} = true;`);
            }
          ],
          [
            "catch (yaffle::Error& e)",
            () => {
              c.line(`e.prefix(${str(v.name)});`);
              c.line(`${errs}.push_back(std::move(e));`);
              c.line(`${r}.pos = ${us};`);
              c.line(`${r}.set_end(${ue});`);
            }
          ]
        ]);
      });
    });
    c.line(`if (!${done}) ${r}.union_fail(std::move(${errs}), ${us});`);
  }

  prim(p: string, le: string, r: string): string {
    switch (p) {
      case "u8":
      case "i8":
        return `${r}.${p}()`;
      case "u24":
        return `static_cast<std::uint32_t>(${r}.uN(3, ${le}))`;
      case "i24":
        return `static_cast<std::int32_t>(${r}.iN(3, ${le}))`;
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

  /** Reads a struct into an existing object `obj` (struct-level layers included). */
  structInto(t: Extract<IrType, { kind: "struct" }>, obj: string, ctx: RCtx): void {
    const s = this.model.struct(t.struct);
    const call = (inner: RCtx): void => {
      const args = this.structArgs(t.struct, t.args, inner);
      const name = this.model.structName(t.struct);
      if (inner.scanMode && inner.fieldIndex !== undefined) {
        this.scanner.pushKid(t, `sc.loc(${inner.r})`, inner);
        if (inner.scanMode === "kids") {
          this.scanner.skipStruct(name, args, inner);
          return;
        }
      }
      this.code.line(`read_${name}(${[inner.r, obj, ...args].join(", ")});`);
    };
    // A base's `@alignEnd` is applied inside its reader (relative to its own start).
    // struct layers apply here, reading this use site's arguments
    const layers = boundStructLayers(
      s,
      t.args,
      s.base ? s.layers.filter(l => l.kind !== "alignEnd") : s.layers
    );
    if (!layers.length) {
      call(ctx);
      return;
    }
    // Codec origins of struct-level layers are kept on the struct value itself.
    const lctx: RCtx = { ...ctx, meta: this.model.usesMeta(s) ? `${obj}.yaffle_meta_` : undefined };
    this.emitLayers(
      layers,
      lctx,
      inner => call({ ...inner, meta: ctx.meta }),
      `${ctx.slot}#${s.name}`
    );
  }

  private struct(t: Extract<IrType, { kind: "struct" }>, dst: string, ctx: RCtx): void {
    const c = this.code;
    const name = this.model.structName(t.struct);
    if (ctx.scanMode === "kids") this.structInto(t, "", ctx);
    else if (this.model.identityStructs.has(t.struct)) {
      // One object per (address, type), inline values included.
      c.line(`${dst} = ${ctx.r}.inline_obj<${name}>(${this.targetKey(t, ctx)}, [&](${name}& o_) {`);
      c.indent(() => this.structInto(t, "o_", ctx));
      c.line(`});`);
    } else if (this.model.isShared(t.struct)) {
      c.line(`${dst} = std::make_shared<${name}>();`);
      this.structInto(t, `(*${dst})`, ctx);
    } else this.structInto(t, dst, ctx);
  }

  /** Runs the statements of `read` at absolute `addr`, then restores the position. */
  peekAt(addr: string, ctx: RCtx, read: () => void, ref = false): void {
    this.code.line(`${ctx.r}.peek_at(${addr}, [&]() {`);
    this.code.indent(read);
    this.code.line(ref ? `}, true);` : `});`);
  }

  private array(t: Extract<IrType, { kind: "array" }>, dst: string, ctx: RCtx): void {
    const c = this.code;
    const r = ctx.r;
    const depth = ctx.depth;
    if (depth >= 16) throw new Error("arrays nested deeper than 16 levels are not supported");
    const ep = t.elementPlacement;
    const hasPtr = ctx.field !== undefined && this.model.hasPtrSlot(ctx.s, ctx.field, ctx.scope);
    const elemT = ep ? this.types.placedType(t.element, hasPtr, ep) : this.types.type(t.element);
    const a = c.fresh("a");
    const i = c.fresh("i");
    // `arr[0..$index]`: the elements read so far
    const selfRef = arraySelfRefs(t, ctx.field);
    const setIndex =
      elementUsesIndex(this.model, t.element) || (ep !== undefined && exprUses(ep.offset, isIndex));
    const setCount = elementUsesCount(this.model, t.element);
    const staticKids = !ep && !selfRef && this.scanner.staticKids(t, ctx);
    let n: string | undefined;
    if (t.length.kind === "count") {
      n = c.fresh("n");
      const es = ep ? 0 : this.model.staticSize(t.element);
      c.line(`const std::int64_t ${n} = ${this.count(t.length.expr, ctx, es ?? 1)};`);
    }
    // `elementSizes(arr)` in the elements: the bytes of each element read so far
    const sizes = selfRef && usesElementSizes(t, ctx.field) ? c.fresh("z") : undefined;
    if (sizes && ep) throw new Error("elementSizes() needs inline elements");
    const ectx: RCtx = {
      ...ctx,
      index: i,
      count: n ?? ctx.count,
      depth: depth + 1,
      rawDst: undefined,
      selfArray: selfRef && ctx.field ? { name: ctx.field, local: a, sizes } : ctx.selfArray
    };
    c.line(`std::vector<${elemT}> ${a};`);
    if (sizes) c.line(`std::vector<std::int64_t> ${sizes};`);
    if (setIndex) c.line(`yaffle::Restore<std::int64_t> ${c.fresh("rix")}(${r}.index);`);
    if (setCount && n)
      c.line(`yaffle::Restore<std::int64_t> ${c.fresh("rct")}(${r}.array_count, ${n});`);
    const head = (): void => {
      c.line(`fr.idx[${depth}] = ${i};`);
      if (setIndex) c.line(`${r}.index = ${i};`);
    };
    const pushRead = (): void => {
      if (selfRef) {
        // read whole before it joins the array (its own reads see the earlier elements only)
        const el = c.fresh("el");
        c.line(`${elemT} ${el}{};`);
        const p = sizes ? c.fresh("p") : "";
        if (sizes) c.line(`const std::int64_t ${p} = ${r}.pos;`);
        this.read(t.element, el, ectx);
        if (sizes) c.line(`${sizes}.push_back(${r}.pos - ${p});`);
        c.line(`${a}.push_back(std::move(${el}));`);
        return;
      }
      c.line(`${a}.emplace_back();`);
      this.read(t.element, `${a}.back()`, ectx);
    };
    if (ep) this.placedArray(t, a, i, n, elemT, hasPtr, setIndex || setCount, head, ctx, ectx);
    else if (staticKids) this.scanner.staticArray(t, a, i, n!, ctx, ectx);
    else if (t.length.kind === "count") {
      c.line(`if (${n} <= ${r}.room()) ${a}.reserve(static_cast<std::size_t>(${n}));`);
      c.block(`for (std::int64_t ${i} = 0; ${i} < ${n}; ${i}++)`, () => {
        head();
        pushRead();
      });
    } else if (t.length.kind === "rest") {
      const res = t.length.reserveEnd ?? 0;
      let rw: string | undefined;
      if (res) {
        // the last `res` bytes belong to what follows
        const av = c.fresh("av");
        rw = c.fresh("rw");
        c.line(`const std::int64_t ${av} = ${r}.end() - ${r}.pos;`);
        c.line(
          `if (${av} < ${res}) ${r}.fail(yaffle::ErrorCode::Eof, "need ${res} trailing bytes, only " + std::to_string(${av}) + " left");`
        );
        c.line(`const std::int64_t ${rw} = ${r}.window(${av} - ${res});`);
      }
      c.block(`for (std::int64_t ${i} = 0; ${r}.more(); ${i}++)`, () => {
        head();
        pushRead();
      });
      if (rw) c.line(`${r}.set_end(${rw});`);
    } else if (t.length.kind === "while") {
      const len = t.length;
      c.block(`for (std::int64_t ${i} = 0; ; ${i}++)`, () => {
        head();
        const cond = this.expr(len.condition, ectx).code;
        c.line(`if (!${parenthesized(cond)}) break;`);
        pushRead();
      });
    } else {
      const len = t.length;
      c.block(`for (std::int64_t ${i} = 0; ; ${i}++)`, () => {
        head();
        const el = c.fresh("el");
        c.line(`${elemT} ${el}{};`);
        this.read(t.element, el, terminatedCtx(ectx));
        this.terminated(len, t.element, el, a, ctx);
      });
    }
    c.line(`fr.idx[${depth}] = -1;`);
    c.line(`${dst} = std::move(${a});`);
  }

  /**
   * `T x[n] at f($index)` (and arrays of pointers): each element at its own offset, null where
   * `nullWhen` holds.
   */
  private placedArray(
    t: Extract<IrType, { kind: "array" }>,
    a: string,
    i: string,
    n: string | undefined,
    elemT: string,
    hasPtr: boolean,
    keepIndex: boolean,
    head: () => void,
    ctx: RCtx,
    ectx: RCtx
  ): void {
    const c = this.code;
    const r = ctx.r;
    const ep = t.elementPlacement!;
    const x = stripLayers(t.element);
    const shared = x.kind !== "struct" && hasPtr && this.types.sharedTarget(t.element);
    const optional = elemT.startsWith("std::optional<");
    const ref = ep.ownership === "ref";
    const lazyKids = this.scanner.lazyKids(t, ctx);
    const body = (): void => {
      head();
      if (t.length.kind === "while") {
        const cond = this.expr(t.length.condition, ectx).code;
        c.line(`if (!${parenthesized(cond)}) break;`);
      }
      const el = c.fresh("el");
      c.line(`${elemT} ${el}{};`);
      const follow = (): void => {
        const off = this.x.asOffset(this.expr(ep.offset, ectx));
        const addr = c.fresh("at");
        c.line(`const std::int64_t ${addr} = ${r}.base + ${off};`);
        if (t.length.kind === "rest") {
          const res = t.length.reserveEnd ?? 0;
          c.line(
            res
              ? `if (${addr} >= ${r}.end() - ${res}) break;`
              : `if (${r}.past_end(${addr})) break;`
          );
        }
        const tctx = terminatedCtx(ectx);
        const read = (): void => {
          // elements reading `$index`/`$count` keep them (targets reset them)
          if (keepIndex && !shared) {
            this.peekAt(
              addr,
              ctx,
              () => {
                if (optional) c.line(`${el}.emplace();`);
                this.read(t.element, optional ? `(*${el})` : el, tctx);
              },
              ref
            );
          } else this.emitTarget(t.element, el, addr, tctx, shared, ref);
        };
        if (
          lazyKids &&
          !ep.nullWhen &&
          t.length.kind !== "until" &&
          t.length.kind !== "untilPredicate"
        )
          this.scanner.lazyElement(t, addr, i, ectx, read);
        else read();
      };
      if (ep.nullWhen) {
        const isNull = this.expr(ep.nullWhen, ectx).code;
        c.chain([
          [
            `if (${parenthesized(isNull)})`,
            () => {
              c.line(`${el} = ${this.nullValue(t.element, shared, ep.emptyIsNull === true)};`);
              // a view's element list keeps its null elements
              if (ctx.scanMode && ctx.fieldIndex !== undefined && x.kind === "struct")
                this.scanner.nullKid(ctx);
            }
          ],
          ["else", follow]
        ]);
      } else follow();
      if (t.length.kind === "until" || t.length.kind === "untilPredicate")
        this.terminated(t.length, t.element, el, a, ctx);
      else c.line(`${a}.push_back(std::move(${el}));`);
    };
    if (t.length.kind === "count") {
      c.block(`for (std::int64_t ${i} = 0; ${i} < ${n}; ${i}++)`, body);
    } else c.block(`for (std::int64_t ${i} = 0; ; ${i}++)`, body);
  }

  /**
   * After reading element `el` of a terminated array: `until v` drops the terminator,
   * `until <predicate>` keeps the element that ends it.
   */
  private terminated(len: IrLength, elem: IrType, el: string, a: string, ctx: RCtx): void {
    const c = this.code;
    const vt = valueTypeOf(this.model, elem);
    if (len.kind === "untilPredicate") {
      c.line(`${a}.push_back(std::move(${el}));`);
      const cond = this.expr(len.predicate, { ...ctx, it: { code: `${a}.back()`, type: vt } }).code;
      c.line(`if (${cond}) break;`);
      return;
    }
    if (len.kind !== "until") throw new Error(`unexpected length ${len.kind}`);
    const eq = this.x.equality("==", this.x.typed(el, vt), this.expr(len.terminator, ctx));
    c.line(`if (${eq}) break;`);
    c.line(`${a}.push_back(std::move(${el}));`);
  }

  /**
   * Reads a pointer or `at` target at absolute `addr` into `dst`. Struct targets (and, for
   * pointers, array and union targets) are shared objects with identity; the rest are values.
   */
  emitTarget(
    t: IrType,
    dst: string,
    addr: string,
    ctx: RCtx,
    sharedObj: boolean,
    ref = false
  ): void {
    const c = this.code;
    const r = ctx.r;
    const x = stripLayers(t);
    const tctx: RCtx = { ...ctx, rawDst: undefined };
    if (x.kind === "struct" || sharedObj) {
      const T = x.kind === "struct" ? this.model.structName(x.struct) : this.types.type(x);
      c.line(`${dst} = ${r}.target_obj<${T}>(${addr}, ${this.targetKey(t, ctx)}, [&](${T}& o_) {`);
      c.indent(() => {
        if (x.kind === "struct") this.structIntoLayered(t, "o_", tctx);
        else this.read(t, "o_", tctx);
      });
      c.line(`}, ${ref});`);
      return;
    }
    c.line(`${dst} = ${r}.target_value(${addr}, [&]() {`);
    c.indent(() => {
      c.line(`${this.types.type(t)} tv_{};`);
      this.read(t, "tv_", tctx);
      c.line(`return tv_;`);
    });
    c.line(`}, ${ref});`);
  }

  /** A (possibly layered) struct read into a pre-registered object. */
  private structIntoLayered(t: IrType, obj: string, ctx: RCtx): void {
    if (t.kind === "struct") this.structInto(t, obj, ctx);
    else if (t.kind === "layered")
      this.emitLayers(
        t.layers,
        ctx,
        inner => this.structIntoLayered(t.inner, obj, inner),
        ctx.slot
      );
    else throw new Error("unexpected layered target");
  }

  /**
   * Identity key of a target: type key, plus argument values for parameterized structs, lengths
   * and the target's own `@size` windows.
   */
  targetKey(t: IrType, ctx: RCtx): string {
    const inner = strip(t);
    const base = this.model.typeKey(stripLayers(t));
    const exprs: IrExpr[] = [];
    if (inner.kind === "struct") exprs.push(...inner.args);
    if (
      (inner.kind === "bytes" || inner.kind === "string" || inner.kind === "array") &&
      inner.length.kind === "count"
    )
      exprs.push(inner.length.expr);
    const part = (a: IrExpr): string => `yaffle::key_part(${this.expr(a, ctx).code})`;
    let key = exprs.length
      ? `std::string(${str(base + "(")}) + ${exprs.map(part).join(' + "," + ')} + ")"`
      : `std::string(${str(base)})`;
    // the same struct in another window is another value
    const wins = windowSizes(t);
    if (wins.length) key = `${key} + "@size(" + ${wins.map(part).join(' + "," + ')} + ")"`;
    return key;
  }

  emitBits(b: IrBits, ctx: RCtx): void {
    const c = this.code;
    const size = primSize(b.storage);
    const u = c.fresh("u");
    const s = c.fresh("s");
    c.line(`[[maybe_unused]] const std::int64_t ${s} = ${ctx.r}.pos;`);
    c.line(`const std::uint64_t ${u} = ${ctx.r}.uN(${size}, ${this.leOf(b.endian, ctx)});`);
    for (const f of b.fields) {
      const raw = extractBits(u, f.shift, f.width);
      if (f.name === null) {
        c.line(
          `if (${this.strictCode(ctx)} && ${raw} != 0) ${ctx.r}.fail_at(yaffle::ErrorCode::Check, "reserved bits are not zero", ${s});`
        );
        continue;
      }
      c.line(`fr.field = ${str(f.name)};`);
      const slot = this.model.slotOfDecl(ctx.s, f);
      if (ctx.scan) {
        const fi = this.fieldIndex(ctx.s, slot);
        c.line(`ns.fields[${fi}].start = ${s};`);
        c.line(`ns.fields[${fi}].end = ${s} + ${size};`);
      }
      const dst = this.dest(slot, ctx);
      this.bitValue(f.type, raw, f.width, dst, ctx, s);
      this.emitChecks(f.checks, valueTypeOf(this.model, f.type), dst, s, ctx, f.name);
    }
  }

  private bitValue(
    t: IrType,
    raw: string,
    width: number,
    dst: string,
    ctx: RCtx,
    start: string
  ): void {
    const c = this.code;
    const inner = t.kind === "layered" ? t.inner : t;
    if (inner.kind === "bool") c.line(`${dst} = ${raw} != 0;`);
    else if (inner.kind === "enum") {
      const name = this.model.enumName(inner.enum);
      c.line(`${dst} = static_cast<${name}>(${raw});`);
      if (!this.model.enum(inner.enum).open) this.enumCheck(name, dst, start, ctx);
    } else if (inner.kind === "prim") {
      const ct = primCppType(inner.prim);
      if (inner.prim[0] === "i")
        c.line(`${dst} = static_cast<${ct}>(yaffle::sign_extend(${raw}, ${width}));`);
      else c.line(`${dst} = static_cast<${ct}>(${raw});`);
    } else if (inner.kind === "transform") {
      const it = c.fresh("it");
      c.line(`${this.types.type(inner.inner)} ${it}{};`);
      this.bitValue(inner.inner, raw, width, it, ctx, start);
      const v = this.expr(inner.read, {
        ...ctx,
        it: { code: it, type: valueTypeOf(this.model, inner.inner) }
      });
      c.line(`${dst} = ${this.x.to(v, inner.valueType)};`);
    } else c.line(`${dst} = static_cast<${this.types.type(t)}>(${raw});`);
  }

  // ── layers ────────────────────────────────────────────────────────────────

  /** Emits `layers` (the last is outermost) around `inner`. */
  emitLayers(
    layers: readonly IrLayer[],
    ctx: RCtx,
    inner: (ctx: RCtx) => void,
    slot: string,
    idx = layers.length - 1
  ): void {
    if (idx < 0) {
      inner(ctx);
      return;
    }
    const l = layers[idx]!;
    const c = this.code;
    const r = ctx.r;
    // A strict padding layer checks its fill outside strict mode too.
    const strict = "strict" in l && l.strict ? "true" : this.strictCode(ctx);
    const next = (x: RCtx): void => this.emitLayers(layers, x, inner, slot, idx - 1);
    switch (l.kind) {
      case "align":
        c.line(`${this.alignCall(l, ctx)}, ${this.fill(l.fill, ctx)}, ${strict});`);
        next(ctx);
        return;
      case "padBefore":
        c.line(`${r}.pad(${this.int(l.count, ctx)}, ${this.fill(l.fill, ctx)}, ${strict});`);
        next(ctx);
        return;
      case "padAfter":
        next(ctx);
        c.line(`${r}.pad(${this.int(l.count, ctx)}, ${this.fill(l.fill, ctx)}, ${strict});`);
        return;
      case "alignEnd":
        next(ctx);
        c.line(`${this.alignCall(l, ctx)}, ${this.fill(l.fill, ctx)}, ${strict});`);
        return;
      case "size": {
        const w = c.fresh("w");
        c.line(`const std::int64_t ${w} = ${r}.window(${this.len(l.size, ctx)});`);
        next(ctx);
        const fillArg = l.fill ? `, ${this.fill(l.fill, ctx)}` : "";
        c.line(`${r}.close_window(${w}, ${strict}${fillArg});`);
        return;
      }
      case "via":
        this.via(l, ctx, next, `${slot}#${idx}`, sizeInside(layers, idx));
        return;
      case "endian": {
        const e = c.fresh("e");
        const le = c.fresh("le");
        c.line(`const yaffle::Endian ${e} = ${this.expr(l.value, ctx).code};`);
        c.line(`[[maybe_unused]] const bool ${le} = ${e} == yaffle::Endian::le;`);
        next({ ...ctx, endian: e, le });
        return;
      }
      case "strict":
        c.block("", () => {
          c.line(`yaffle::Restore<bool> ${c.fresh("st")}(${r}.strict, true);`);
          next({ ...ctx, strict: "true" });
        });
        return;
    }
  }

  /** A codec layer: decodes the window and reads the inner layers from the decoded bytes. */
  private via(
    l: Extract<IrLayer, { kind: "via" }>,
    ctx: RCtx,
    next: (ctx: RCtx) => void,
    slot: string,
    size: IrExpr | undefined
  ): void {
    const c = this.code;
    const r = ctx.r;
    const codec = this.model.codec(l.codec);
    if (ctx.scanMode === "kids" && !codec.streaming) {
      // Views decode codec regions on access: skip the encoded window.
      c.line(`${r}.skip_to_end();`);
      return;
    }
    if (ctx.scanMode) ctx = { ...ctx, scanMode: undefined };
    const args = this.args(codec.params, l.args, ctx);
    const outSize = size ? `static_cast<std::size_t>(${this.len(size, ctx)})` : undefined;
    c.block("", () => {
      const s = c.fresh("s");
      const input = c.fresh("in");
      const cc = c.fresh("cc");
      const d = c.fresh("d");
      const dec = c.fresh("dec");
      const sr = c.fresh("r");
      c.line(`const std::int64_t ${s} = ${r}.pos;`);
      c.line(`const yaffle::BytesView ${input} = ${r}.peek_bytes(${r}.pos, ${r}.end());`);
      this.codecCtx(cc, args, outSize);
      c.line(
        `yaffle::Decoded ${d} = yaffle::codec_decode(${this.names.extern(l.codec)}, ${str(codec.name)}, ${input}, ${cc}, ${codec.streaming}, ${r}.at(${s}));`
      );
      c.line(`auto ${dec} = std::make_shared<const yaffle::Bytes>(std::move(${d}.output));`);
      c.line(`auto ${sr} = ${r}.sub(${dec}, ${s});`);
      next({ ...ctx, r: sr });
      c.line(`${r}.pos = ${s} + static_cast<std::int64_t>(${d}.consumed);`);
      if (ctx.meta)
        c.line(
          `${ctx.meta}.remember(${codecKey(`yaffle::slot_key(${str(slot)}, fr)`, cc, args)}, ${input}.first(${d}.consumed), *${dec});`
        );
    });
  }
}

/** The type of a root struct's value (its parameters are locals). */
export function rootType(s: IrStruct): Extract<IrType, { kind: "struct" }> {
  return {
    kind: "struct",
    struct: s.id,
    args: s.params.map(p => ({ kind: "param", name: p.name, type: p.type }))
  };
}

/** The element struct of the array a `from arr[*].piece` stream reads. */
export function streamElement(model: Model, s: IrStruct, array: string): string {
  const af = model.field(s, array)?.field;
  const at = af ? strip(af.type) : undefined;
  const et = at?.kind === "array" ? strip(at.element) : undefined;
  if (et?.kind !== "struct") throw new Error(`stream array ${array} has no struct elements`);
  return et.struct;
}

const isIndex = (x: IrExpr): boolean => x.kind === "builtinValue" && x.name === "index";

function isAlignEnd(l: IrLayer): l is Extract<IrLayer, { kind: "alignEnd" }> {
  return l.kind === "alignEnd";
}

function extractBits(u: string, shift: number, width: number): string {
  const mask =
    width >= 64 ? "~UINT64_C(0)" : `UINT64_C(${((1n << BigInt(width)) - 1n).toString()})`;
  return shift ? `((${u} >> ${shift}) & ${mask})` : `(${u} & ${mask})`;
}

/** `cond` in parentheses, unless it already is one parenthesized expression. */
function parenthesized(cond: string): string {
  if (!/^\(.*\)$/.test(cond)) return `(${cond})`;
  let depth = 0;
  for (let i = 0; i < cond.length - 1; i++) {
    if (cond[i] === "(") depth++;
    else if (cond[i] === ")") depth--;
    if (depth === 0) return `(${cond})`;
  }
  return cond;
}

/**
 * The element context of a terminated array (`until`, `before`): the terminator is evaluated on
 * the element value, so shallow scans read each element in full (still recording its kid).
 */
function terminatedCtx(ectx: RCtx): RCtx {
  return ectx.scanMode === "kids" ? { ...ectx, scanMode: "record" } : ectx;
}
