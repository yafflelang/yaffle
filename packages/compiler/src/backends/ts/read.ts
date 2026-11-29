/**
 * Reader emitter: one `read_X` function per struct (plus `readAsync_X` for async structs),
 * imperative code over `$rt.Reader` following docs/IR.md §2.
 */
import type {
  IrBits,
  IrExpr,
  IrField,
  IrFill,
  IrLayer,
  IrLength,
  IrMember,
  IrStreamExpr,
  IrStruct,
  IrType,
  IrValueType
} from "../../ir/index.ts";
import { boundStructLayers, usesElementSizes, windowSizes } from "../../ir/walk.ts";
import { Code, group, ident, prop, slotKey, str, ungroup } from "./code.ts";
import { ExprCompiler, constCtx, type CExpr, type ExprCtx } from "./expr.ts";
import {
  Model,
  allMembers,
  arraySelfRefs,
  decodedSizeLayer,
  fieldValueTypeOf,
  isOneWay,
  literalInt,
  primIsBig,
  primSize,
  readSideExtents,
  someExpr,
  stripLayers,
  usesCount,
  usesIndex,
  valueTypeOf,
  type Frame
} from "./model.ts";
import type { ModuleCtx } from "./module.ts";
import type { TypeEmitter } from "./types.ts";

export interface RCtx {
  s: IrStruct;
  /** Reader variable. */
  r: string;
  endian: string;
  le: string;
  async: boolean;
  /** Code of `$index`. */
  index: string;
  /** Code of `$count`. */
  count: string;
  /** Array nesting depth (path index variables `$i0`, `$i1`, …). */
  depth: number;
  /** Code of `it` when compiling checks and transforms. */
  it?: { code: string; type: IrValueType } | undefined;
  /** Lambda parameter names → code. */
  lambdas?: Map<string, string> | undefined;
  /** Field slot (for codec-reuse keys). */
  slot: string;
  /** The struct value being read, which also remembers codec origins (not in views). */
  owner?: string | undefined;
  /** View scan mode: composite children stay lazy and field ranges are recorded. */
  scan: boolean;
  /**
   * Read eagerly inside a scan (a union variant, a `peek`): the struct's fields that scan mode
   * keeps lazy (`at` targets) are still forced where they are read.
   */
  lazyRefs?: boolean | undefined;
  /** Path segments code for child views created here (scan mode). */
  seg: string;
  /** The field being read (scan mode). */
  field?: string | undefined;
  /** Array local being built incrementally (for self-prefix `arr[0..$index]` references). */
  selfArray?: { name: string; local: string; sizes?: string | undefined } | undefined;
  /** Runtime `[start, end][]` expression of fields to zero in `bytesof(this)` / `encode(this)`. */
  zeroRanges?: string | undefined;
  /** The conditional branches being read (which declaration a field name means). */
  scope?: readonly Frame[] | undefined;
  /**
   * Identity key of the struct target being read: the struct read right inside it is that object.
   * In scan mode, the code of the target's own `@size` windows, which its view node is keyed by.
   */
  identKey?: string | undefined;
}

/** The context inside branch `branch` of a conditional block or switch. */
function inBranch(ctx: RCtx, member: IrMember, branch: number): RCtx {
  return { ...ctx, scope: [...(ctx.scope ?? []), { member, branch }] };
}

interface StructState {
  /** Locals holding the values of fields that are not part of the output. */
  hidden: Map<string, string>;
  /** Locals holding the start and end of fields whose extent expressions use. */
  extents: Map<string, { start: string; end: string }>;
  /** Fields whose extent read-side expressions use. */
  needExtent: Set<string>;
  /** Array nesting depth reached (path index variables `$i0`, `$i1`, …). */
  maxDepth: number;
  /** Statements run after the members (deferred `@origin` reads & `@verify` checks). */
  deferred: string[];
  /** Self-zeroing fields in rank order. */
  zeroFields: { name: string; rank: number }[];
}

function freshState(
  needExtent: Set<string>,
  zeroFields: { name: string; rank: number }[] = []
): StructState {
  return {
    hidden: new Map(),
    extents: new Map(),
    needExtent,
    maxDepth: 0,
    deferred: [],
    zeroFields
  };
}

export class ReadEmitter {
  readonly model: Model;
  readonly x: ExprCompiler;
  readonly types: TypeEmitter;
  readonly mod: ModuleCtx;
  private st!: StructState;
  private code!: Code;

  private lastRaw: string | undefined;

  /** Encoder for patching elements of lazy scalar arrays in place (set by the backend). */
  elementEncoder:
    ((s: IrStruct, t: IrType, field: string | undefined) => string | undefined) | undefined;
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

  constructor(model: Model, x: ExprCompiler, types: TypeEmitter, mod: ModuleCtx) {
    this.model = model;
    this.x = x;
    this.types = types;
    this.mod = mod;
  }

  /** Emits `read_X` (or `readAsync_X`, or the view scanner `scan_X`). */
  emitStruct(out: Code, s: IrStruct, async: boolean, scan = false): void {
    const name = this.model.structName(s.id);
    const zeroFields: { name: string; rank: number }[] = [];
    for (const m of allMembers(s.members)) {
      if (m.kind === "field" && m.zeroSelf !== undefined)
        zeroFields.push({ name: m.name, rank: m.zeroSelf });
    }
    zeroFields.sort((a, b) => a.rank - b.rank);
    this.st = freshState(readSideExtents(s), zeroFields);
    const body = new Code();
    this.code = body;
    const ctx: RCtx = {
      s,
      r: "$r",
      endian: "endian",
      le: "$le",
      async,
      index: "$index",
      count: "$count",
      depth: 0,
      slot: name,
      owner: scan ? undefined : "$v",
      scan,
      seg: "[$f]"
    };
    for (const f of this.model.fields(s)) {
      if (f.field && !f.field.output) this.st.hidden.set(f.name, `$h_${ident(f.name)}`);
    }
    this.emitMembers(s.members, ctx);
    // A base's `@alignEnd` pads its whole region (after its targets), counted from its own start.
    const tail = body.child();
    const ends = s.base ? s.layers.filter(l => l.kind === "alignEnd") : [];
    if (ends.length) {
      this.code = tail;
      if (scan) tail.line(`$r.inlineEnd = $r.pos;`);
      tail.line(`$r.pos = Math.max($r.pos, $r.maxEnd);`);
      for (const l of ends) {
        if (l.kind === "alignEnd")
          tail.line(`${this.alignCall(l, ctx, l.strict ? "true" : "$r.strict")};`);
      }
      this.code = body;
    }

    const params = s.params.map(p => `${ident(p.name)}: ${this.paramType(p.type)}`);
    const fn = scan ? `scan_${name}` : async ? `readAsync_${name}` : `read_${name}`;
    const ret = scan ? "$rt.Scanned" : async ? `Promise<${name}>` : name;
    out.block(
      `export ${async ? "async " : ""}function ${fn}($r: $rt.Reader${params.map(p => ", " + p).join("")}): ${ret}`,
      () => {
        if (s.params.some(p => p.origin === "endian")) out.line(`const $le = endian === "le";`);
        // A pre-registered object (identity per address and type, cycles) or a fresh one.
        out.line(
          scan ? `const $v = {} as ${name}$R;` : `const $v = ($r.takeInto() ?? {}) as ${name}$R;`
        );
        if (scan) out.line(`const $R: $rt.Ranges = {};`);
        if (usesIndex(s)) out.line(`const $index = $r.index;`);
        if (usesCount(s)) out.line(`const $count = $r.arrayCount;`);
        for (const [fname, local] of this.st.hidden) {
          const f = this.model.field(s, fname)!.field!;
          // (a constant holds the value read until it is checked, not its literal type)
          const ft = this.types.fieldType(
            f.deriveKind === "constant" ? { ...f, deriveKind: "formula" } : f,
            "out"
          );
          out.line(`let ${local}!: ${ft};`);
        }
        if (this.st.needExtent.has("this")) this.extent("this");
        for (const n of this.st.needExtent) if (n !== "this") this.extent(n);
        for (const [n, e] of this.st.extents) {
          out.line(
            n === "this"
              ? `const ${e.start} = $r.pos; let ${e.end} = -1;`
              : `let ${e.start} = -1, ${e.end} = -1;`
          );
        }
        out.line(`let $f = "";`);
        // `@verify` checks, run once the members are read
        const hasVerify = this.st.deferred.some(d => d.startsWith("$verify"));
        if (hasVerify) out.line(`const $verify: (() => void)[] = [];`);
        for (let i = 0; i < this.st.maxDepth; i++) out.line(`let $i${i} = -1;`);
        const idx = Array.from({ length: this.st.maxDepth }, (_, i) => `, $i${i}`).join("");
        if (s.base) {
          out.line(`const $base = $r.base;`);
          out.line(`const $max = $r.maxEnd;`);
          out.line(`$r.base = $r.pos;`);
          out.line(`$r.maxEnd = $r.pos;`);
        }
        out.chain([
          [
            "try",
            () => {
              out.append(body);
              for (const d of this.st.deferred) if (!d.startsWith("$verify")) out.line(d);
              if (s.base) {
                if (ends.length) {
                  out.line(`$f = "";`);
                  out.append(tail);
                } else {
                  if (scan) out.line(`$r.inlineEnd = $r.pos;`);
                  out.line(`$r.pos = Math.max($r.pos, $r.maxEnd);`);
                }
              }
              const eThis = this.st.extents.get("this");
              if (eThis) out.line(`${eThis.end} = $r.pos;`);
              if (hasVerify) out.line(`for (const $c of $verify) $c();`);
            }
          ],
          [
            "catch ($e)",
            () => {
              // a failed union variant: the reader goes on with the enclosing base
              if (s.base) out.line(`$r.base = $base;`).line(`$r.maxEnd = $max;`);
              out.line(`$rt.rethrowAt($e, $f${idx});`);
            }
          ]
        ]);
        if (s.base) {
          out.line(`$r.base = $base;`);
          out.line(`$r.maxEnd = Math.max($max, $r.pos);`);
        }
        out.line(scan ? "return [$v, $R];" : `return $v as unknown as ${name};`);
      }
    );
  }

  paramType(t: IrValueType): string {
    return this.types.valueType(t, "out");
  }

  /** Emits the read of a root struct (params are locals named after them); returns the value expression. */
  rootRead(out: Code, s: IrStruct, async: boolean): string {
    this.st = freshState(new Set());
    this.code = out;
    const ctx: RCtx = {
      s,
      r: "$r",
      endian: "endian",
      le: "$le",
      async,
      index: "-1",
      count: "-1",
      depth: 0,
      slot: this.model.structName(s.id),
      scan: false,
      seg: "[]"
    };
    const args: IrExpr[] = s.params.map(p => ({ kind: "param", name: p.name, type: p.type }));
    return this.struct(s.id, args, ctx);
  }

  // ── expression context ────────────────────────────────────────────────────

  exprCtx(ctx: RCtx): ExprCtx {
    const s = ctx.s;
    return {
      mode: "read",
      field: (name, type) => {
        if (ctx.selfArray?.name === name) return this.x.typed(ctx.selfArray.local, type);
        const ref = this.st.hidden.get(name) ?? prop("$v", name);
        if ((ctx.scan || ctx.lazyRefs) && this.lazyField(s, name, ctx.scope))
          return this.x.typed(`$rt.force(${ref})`, type);
        return this.x.typed(ref, type);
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
      elementSizes: name => {
        if (ctx.selfArray?.name !== name || !ctx.selfArray.sizes)
          throw new Error(`elementSizes(${name}) outside its array`);
        return ctx.selfArray.sizes;
      },
      builtin: name => {
        if (name === "offset") return `(${ctx.r}.pos - ${ctx.r}.base)`;
        if (name === "end") return `(${ctx.r}.end - ${ctx.r}.base)`;
        if (name === "count") return ctx.count;
        return ctx.index;
      },
      peek: (targetType, offset) => {
        const off = this.x.asOffset(this.expr(offset, ctx));
        const pctx: RCtx = { ...ctx, scan: false, lazyRefs: ctx.scan || ctx.lazyRefs };
        const body = this.inClosure(targetType, pctx);
        if (ctx.async && this.model.isAsyncType(targetType)) {
          return `(await ${ctx.r}.peekAsync(${off}, async () => ${body}))`;
        }
        return `${ctx.r}.peek(${off}, () => ${body})`;
      },
      encodeExpr: this.exprEncoder
        ? (valCode, t, plain, scope) =>
            this.exprEncoder!(ctx.s, t, valCode, ctx.endian, ctx.le, plain, scope)
        : undefined,
      sizeof: f => {
        const e = this.extent(f);
        return `(${e.end} - ${e.start})`;
      },
      offsetof: f => {
        const e = this.extent(f);
        return `(${e.start} - ${ctx.r}.base)`;
      },
      encodedSize: f => {
        const e = this.extent(f);
        return `(${e.end} - ${e.start})`;
      },
      bytesof: f => {
        const e = this.extent(f);
        const raw = `${ctx.r}.peekBytes(${e.start}, ${e.end})`;
        return f === "this" && ctx.zeroRanges ? `$rt.zeroRanges(${raw}, ${ctx.zeroRanges})` : raw;
      },
      encode: f => {
        const plain = f === "this" ? undefined : this.plainEncoding(f, ctx);
        if (plain !== undefined) return plain;
        const e = this.extent(f);
        const raw = `${ctx.r}.peekBytes(${e.start}, ${e.end})`;
        return f === "this" && ctx.zeroRanges ? `$rt.zeroRanges(${raw}, ${ctx.zeroRanges})` : raw;
      },
      externFn: id => this.mod.extern(id),
      hoist: (code, hint) => this.mod.hoist(code, hint),
      fieldType: name => this.model.field(s, name, ctx.scope)?.field?.type
    };
  }

  /**
   * `encode(f)` of a field behind a codec: its plain encoding (the value read, encoded without
   * the field's layers), not its bytes on disk.
   */
  private plainEncoding(f: string, ctx: RCtx): string | undefined {
    const fld = this.model.field(ctx.s, f, ctx.scope)?.field;
    const t = fld?.type;
    if (!t || t.kind !== "layered" || !t.layers.some(l => l.kind === "via")) return undefined;
    if (!this.exprEncoder) return undefined;
    const v = this.expr({ kind: "field", name: f, type: valueTypeOf(this.model, t) }, ctx);
    return this.exprEncoder(ctx.s, t, v.code, ctx.endian, ctx.le, true);
  }

  private extent(f: string): { start: string; end: string } {
    let e = this.st.extents.get(f);
    if (!e) {
      e = { start: `$s_${ident(f)}`, end: `$e_${ident(f)}` };
      this.st.extents.set(f, e);
    }
    return e;
  }

  expr(e: IrExpr, ctx: RCtx): CExpr {
    return this.x.compile(e, this.exprCtx(ctx));
  }

  num(e: IrExpr, ctx: RCtx, what = "value"): string {
    const c = this.expr(e, ctx);
    return what === "length" ? this.x.asLen(c) : this.x.asOffset(c);
  }

  len(e: IrExpr, ctx: RCtx): string {
    return this.x.asLen(this.expr(e, ctx));
  }

  /** A count read from the data: EOF if the region cannot hold that many units. */
  count(e: IrExpr, ctx: RCtx, unit: number): string {
    const lit = literalInt(e);
    if (lit !== undefined && lit >= 0) return String(lit);
    return `${ctx.r}.count(${this.expr(e, ctx).code}, ${unit})`;
  }

  // ── members ───────────────────────────────────────────────────────────────

  emitMembers(ms: readonly IrMember[], ctx: RCtx): void {
    for (const m of ms) {
      switch (m.kind) {
        case "field": {
          this.emitField(m, ctx);
          // which declaration of a name declared with different types this value is
          const di = m.output && !m.hidden ? this.model.declIndex(ctx.s, m) : undefined;
          if (di !== undefined) this.code.line(`$rt.setDecl($v, ${str(m.name)}, ${di});`);
          break;
        }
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
                return "undefined";
              },
              `${ctx.slot}.block`
            );
          };
          if (m.condition) {
            const cond = this.expr(m.condition, ctx).code;
            const parts: [string, () => void][] = [
              [`if (${ungroup(cond)})`, () => body(inBranch(ctx, m, 0))]
            ];
            const els = m.else;
            if (els) parts.push(["else", () => this.emitMembers(els, inBranch(ctx, m, 1))]);
            c.chain(parts);
          } else c.block("", () => body(ctx));
          break;
        }
        case "switch": {
          const c = this.code;
          const d = c.fresh("$d");
          const disc = this.expr(m.discriminant, ctx);
          c.line(`const ${d} = ${disc.code};`);
          const dExpr: CExpr = { ...disc, code: d };
          const parts: [string, () => void][] = [];
          for (const [i, cs] of m.cases.entries()) {
            const conds = cs.values.map(v =>
              this.x.switchCaseCond(dExpr, v, m.discriminant.type, this.constCtx)
            );
            parts.push([
              `${parts.length ? "else if" : "if"} (${conds.join(" || ")})`,
              () => this.emitMembers(cs.members, inBranch(ctx, m, i))
            ]);
          }
          const def = m.default;
          const fail = (): void => {
            c.line(`${ctx.r}.fail("CHECK", \`no case matches \${String(${d})}\`);`);
          };
          const last = def ? () => this.emitMembers(def, inBranch(ctx, m, m.cases.length)) : fail;
          if (parts.length) c.chain([...parts, ["else", last]]);
          else if (def) c.block("", last);
          else last();
          break;
        }
      }
    }
  }

  private get constCtx(): ExprCtx {
    return constCtx(this.mod);
  }

  strictCode(ctx: RCtx): string {
    return ctx.s.strict ? "true" : `${ctx.r}.strict`;
  }

  private target(f: IrField): string {
    return this.st.hidden.get(f.name) ?? prop("$v", f.name);
  }

  emitField(f: IrField, ctx: RCtx): void {
    const c = this.code;
    const fname = f.name.startsWith("_ptr_") ? f.name.slice(5) : f.name;
    c.line(`$f = ${str(fname)};`);
    const fctx: RCtx = {
      ...ctx,
      slot: `${ctx.s.id}.${f.name}`,
      seg: ctx.scan ? `[${str(f.name)}]` : ctx.seg,
      field: f.name
    };
    const fieldVt = fieldValueTypeOf(this.model, f);
    if (f.virtual) {
      // `virtual u40 size = …`: no bytes; the value is computed here.
      const tgtV = this.target(f);
      const v = this.expr(f.virtual.read, fctx);
      c.line(`${tgtV} = ${this.x.toChecked(v, fieldVt, `virtual ${f.name}`)};`);
      this.emitChecks(f.checks, fieldVt, tgtV, `${ctx.r}.pos`, ctx, f.zeroSelf);
      return;
    }
    const ext = this.st.needExtent.has(f.name) ? this.extent(f.name) : undefined;
    const needStart = f.checks.length > 0 || ext !== undefined || (ctx.scan && !f.from);
    let start = `${ctx.r}.pos`;
    if (needStart && !f.placement) {
      start = ext ? ext.start : c.fresh("$s");
      c.line(ext ? `${start} = ${ctx.r}.pos;` : `const ${start} = ${ctx.r}.pos;`);
    }
    const tgt = this.target(f);
    const fType = this.types.fieldType(f, "out");
    if (f.placement) {
      const emitPlaced = (pc: Code, pctx: RCtx): void => {
        const savedCode = this.code;
        this.code = pc;
        const pl = f.placement!;
        const cs = ext ? ext.start : pc.fresh("$s");
        if (!ext) pc.line(`let ${cs} = ${pctx.r}.pos;`);
        const followTarget = (): void => {
          const off = this.num(pl.offset, pctx);
          const addr = pc.fresh("$at");
          pc.line(`const ${addr} = ${pctx.r}.base + ${off};`);
          pc.line(`${cs} = ${addr};`);
          if (ext) pc.line(`${ext.end} = -1;`);
          const key = this.targetKey(f.type, pctx);
          if (pctx.scan) {
            const v = this.inClosure(f.type, {
              ...pctx,
              r: "$r2",
              seg: "[]",
              identKey: this.windowKey(f.type, pctx)
            });
            pc.line(
              `${tgt} = $rt.lazyTarget(${pctx.r}, ${addr}, ${key}, ($r2) => ${v}, [${str(f.name)}]);`
            );
            pc.line(`$R[${str(f.name)}] = [${addr}, ${addr}];`);
            if (!f.output) pc.line(`$rt.setHidden($v, ${str(f.name)}, ${tgt});`);
          } else {
            const v = this.inClosure(f.type, { ...pctx, identKey: structKey(f.type, key) });
            const m = targetMethod(f.type);
            const ref = pl.ownership === "ref" ? ", true" : "";
            if (pctx.async)
              pc.line(
                `${tgt} = await ${pctx.r}.${m}Async(${addr}, ${key}, async () => ${v}${ref});`
              );
            else pc.line(`${tgt} = ${pctx.r}.${m}(${addr}, ${key}, () => ${v}${ref});`);
          }
          if (ext) {
            const size = this.model.staticSize(f.type);
            pc.line(
              `${ext.end} = ${size !== undefined ? `${addr} + ${size}` : pctx.scan ? `$rt.lazyTargetEnd(${tgt}, ${pctx.r}.lastTargetEnd)` : `${pctx.r}.lastTargetEnd`};`
            );
          }
        };
        if (pl.nullWhen) {
          const isNull = this.expr(pl.nullWhen, pctx).code;
          const empty = pl.emptyIsNull ? emptyValue(f.type) : "null";
          pc.chain([
            [
              `if (${ungroup(isNull)})`,
              () => {
                pc.line(`${tgt} = ${empty};`);
                pc.line(`${cs} = ${pctx.r}.base;`);
                if (ext) pc.line(`${ext.end} = ${pctx.r}.base;`);
                if (pctx.scan) pc.line(`$R[${str(f.name)}] = [${pctx.r}.pos, ${pctx.r}.pos];`);
              }
            ],
            ["else", followTarget]
          ]);
        } else {
          followTarget();
        }
        const checkValue =
          pctx.scan && this.lazyField(pctx.s, f.name, pctx.scope) ? `$rt.force(${tgt})` : tgt;
        this.emitChecks(f.checks, fieldVt, checkValue, cs, pctx, f.zeroSelf);
        this.code = savedCode;
      };
      if (f.placement.deferred) {
        const dc = c.child();
        dc.line(`$f = ${str(fname)};`);
        emitPlaced(dc, fctx);
        this.st.deferred.push(dc.toString());
      } else {
        emitPlaced(c, fctx);
      }
      return;
    } else if (f.from) {
      const stream = this.stream(f.from.stream, ctx);
      if (ctx.scan) {
        // Views read from the stream lazily: only the pieces a read touches are decoded.
        const v = this.inClosure(f.type, { ...fctx, r: "$r2", seg: "[]" });
        c.line(
          `${tgt} = $rt.lazyStream(${ctx.r}, ${str(`${ctx.s.id}.${f.name}`)}, () => ${stream}, ${ctx.r}.strict, ($r2) => ${v}, [${str(f.name)}]) as ${fType};`
        );
      } else {
        const sr = c.fresh("$sr");
        c.line(`const ${sr} = ${ctx.r}.sub(${stream});`);
        const v = this.read(f.type, { ...fctx, r: sr });
        c.line(`${tgt} = ${v};`);
      }
    } else {
      this.lastRaw = undefined;
      const v = this.read(f.type, fctx);
      c.line(`${tgt} = ${v};`);
      // One-way transforms: canonical JSON shows the raw value.
      if (this.lastRaw && isOneWay(f.type) && f.output)
        c.line(`$rt.setRaw($v, ${str(f.name)}, ${this.lastRaw});`);
      // Hidden stream pieces stay reachable for the parent's `from arr[*].piece`.
      const piece = this.model.streamPieces.has(`${ctx.s.id}.${f.name}`);
      if (!f.output && piece) {
        c.line(`$rt.setHidden($v, ${str(f.name)}, ${tgt});`);
      }
      // Views: a piece's decoded length, when the schema reads it (`@size(exp) @via(zstd)`),
      // maps stream offsets to pieces without decoding them.
      if (ctx.scan && piece) {
        const n = this.pieceLength(f.type, ctx);
        if (n !== undefined) c.line(`$rt.knownLength(${tgt}, ${n});`);
      }
      if (ext) c.line(`${ext.end} = ${ctx.r}.pos;`);
      if (ctx.scan) c.line(`$R[${str(f.name)}] = [${start}, ${ctx.r}.pos];`);
    }
    const checkValue =
      ctx.scan && this.lazyField(ctx.s, f.name, ctx.scope) ? `$rt.force(${tgt})` : tgt;
    this.emitChecks(f.checks, fieldVt, checkValue, start, ctx, f.zeroSelf);
  }

  /** In scan mode, values of this field may be `Lazy` (bytes, targets, codec regions, streams). */
  lazyField(s: IrStruct, name: string, scope?: readonly Frame[]): boolean {
    const f = this.model.field(s, name, scope)?.field;
    if (!f) return false;
    if (f.placement || f.from) return true;
    const visit = (t: IrType): boolean => {
      if (t.kind === "bytes") return t.length.kind === "count" || t.length.kind === "rest";
      if (t.kind === "layered") return t.layers.some(l => l.kind === "via") || visit(t.inner);
      return false;
    };
    return visit(f.type);
  }

  emitChecks(
    checks: readonly { expr: IrExpr; message: string; strictOnly: boolean; deferred?: true }[],
    vt: IrValueType,
    value: string,
    start: string,
    ctx: RCtx,
    zeroSelf?: number
  ): void {
    const zRanges =
      zeroSelf !== undefined && this.st.zeroFields.length
        ? (() => {
            const fields = this.st.zeroFields.filter(z => z.rank >= zeroSelf);
            const eThis = this.extent("this");
            return `[${fields
              .map(z => {
                const e = this.extent(z.name);
                return `[${e.start} >= 0 ? ${e.start} - ${eThis.start} : 0, ${e.end} >= 0 ? ${e.end} - ${eThis.start} : 0]`;
              })
              .join(", ")}]`;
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
      const fail = `if (${guard}!${group(cond)}) ${ctx.r}.checkFail(${str(ch.message)}, ${start});`;
      if ("deferred" in ch && ch.deferred) {
        // `@verify`: once the members are read (the formula may read later fields), at the
        // field's path
        this.code.line(`$verify.push((($fv) => () => { $f = $fv; ${fail} })($f));`);
        if (!this.st.deferred.includes("$verify")) this.st.deferred.push("$verify");
      } else this.code.line(fail);
    }
  }

  /** Emits whatever `f` emits inside an arrow function body; `f` returns the result expression. */
  private closureOf(f: () => string): string {
    const saved = this.code;
    const inner = saved.child();
    this.code = inner;
    const v = f();
    this.code = saved;
    if (inner.empty) return v;
    const body = new Code();
    body.line("{");
    body.indent(() => {
      body.append(inner);
      body.line(`return ${v};`);
    });
    body.line("}");
    return body.toString();
  }

  /** Emits the read of `t` inside an arrow function body; returns the function body text. */
  private inClosure(t: IrType, ctx: RCtx): string {
    return this.closureOf(() => this.read(t, ctx));
  }

  /** A stream's bytes (parse), or a byte store over them (scan: decoded on demand). */
  private stream(s: IrStreamExpr, ctx: RCtx): string {
    switch (s.kind) {
      case "field": {
        const f = this.model.field(ctx.s, s.field);
        if (!f?.field) throw new Error(`unknown stream field ${s.field}`);
        return ctx.scan ? `$rt.streamOf(${this.target(f.field)})` : this.target(f.field);
      }
      case "each": {
        const f = this.model.field(ctx.s, s.array);
        if (!f?.field) throw new Error(`unknown stream array ${s.array}`);
        if (ctx.scan) return `$rt.viewPieces(${this.target(f.field)}, ${str(s.field)})`;
        return `$rt.joinStream($rt.pieces(${this.target(f.field)}, ${str(s.field)}))`;
      }
    }
  }

  /**
   * The decoded length of a stream piece, from earlier fields, when the read states it: a counted
   * `u8[n]`, or `u8[]` inside `@size(n)` (the innermost layer, under any codec). Undefined
   * when only decoding tells.
   */
  private pieceLength(t: IrType, ctx: RCtx): string | undefined {
    let inner = t;
    let first: IrLayer | undefined;
    if (t.kind === "layered") {
      inner = t.inner;
      first = t.layers[0];
    }
    if (inner.kind !== "bytes") return undefined;
    let e: IrExpr | undefined;
    if (inner.length.kind === "count") e = inner.length.expr;
    else if (inner.length.kind === "rest" && first?.kind === "size") e = first.size;
    if (!e) return undefined;
    const positional = someExpr(e, x => x.kind === "builtinValue" && x.name !== "index");
    return positional ? undefined : this.len(e, ctx);
  }

  // ── types ─────────────────────────────────────────────────────────────────

  /** Emits statements for reading `t`; returns an expression to evaluate right after them. */
  read(t: IrType, ctx: RCtx): string {
    // Struct values pointers can target are one object per (address, type), inline elements
    // included.
    if (t.kind === "struct" && !ctx.scan && this.model.identityStructs.has(t.struct)) {
      const key = ctx.identKey ?? this.targetKey(t, ctx);
      const body = this.closureOf(() => this.readInner(t, { ...ctx, identKey: undefined }));
      return ctx.async
        ? `await ${ctx.r}.inlineAsync(${key}, async () => ${body})`
        : `${ctx.r}.inline(${key}, () => ${body})`;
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
        if (t.length.kind === "count") {
          const exact = t.exact ? ", true" : "";
          return `${r}.str(${this.count(t.length.expr, ctx, t.unit)}, ${t.unit}, ${str(t.encoding)}, ${le}${exact})`;
        }
        if (t.length.kind === "until") {
          const term = this.x.asNum(this.expr(t.length.terminator, ctx));
          return `${r}.strUntil(${t.unit}, ${str(t.encoding)}, ${le}${term === "0" ? "" : `, ${term}`})`;
        }
        if (t.length.kind === "rest") {
          const res = t.length.reserveEnd ?? 0;
          if (res || t.exact)
            return `${r}.strRest(${t.unit}, ${str(t.encoding)}, ${le}, ${res}${t.exact ? ", true" : ""})`;
          return `${r}.strRest(${t.unit}, ${str(t.encoding)}, ${le})`;
        }
        return `${r}.strRest(${t.unit}, ${str(t.encoding)}, ${le})`;
      }
      case "bytes":
        if (ctx.scan && t.length.kind === "count")
          return `$rt.lazyBytes(${r}, ${this.count(t.length.expr, ctx, 1)})`;
        if (ctx.scan && t.length.kind === "rest") {
          const res = t.length.reserveEnd ?? 0;
          return `$rt.lazyRest(${r}${res ? `, ${res}` : ""})`;
        }
        if (t.length.kind === "count") return `${r}.bytes(${this.count(t.length.expr, ctx, 1)})`;
        if (t.length.kind === "until")
          return `${r}.bytesUntil(${this.x.asNum(this.expr(t.length.terminator, ctx))})`;
        if (t.length.kind === "while" || t.length.kind === "untilPredicate") {
          const b = c.fresh("$b");
          c.line(`const ${b}: number[] = [];`);
          if (t.length.kind === "while") {
            const len = t.length;
            const cond = this.expr(len.condition, ctx).code;
            c.line(`while (${ungroup(cond)}) ${b}.push(${r}.u8());`);
          } else {
            const len = t.length;
            const it = c.fresh("$el");
            c.block(`for (;;)`, () => {
              c.line(`const ${it} = ${r}.u8();`);
              c.line(`${b}.push(${it});`);
              const cond = this.expr(len.predicate, {
                ...ctx,
                it: { code: it, type: { kind: "int", bits: 8, signed: false } }
              }).code;
              c.line(`if (${ungroup(cond)}) break;`);
            });
          }
          return `Uint8Array.from(${b})`;
        }
        return `${r}.bytesRest(${t.length.reserveEnd || ""})`;
      case "array":
        return this.array(t, ctx);
      case "struct":
        return this.struct(t.struct, t.args, ctx);
      case "enum": {
        const en = this.model.enum(t.enum);
        const s = c.fresh("$s");
        c.line(`const ${s} = ${r}.pos;`);
        const raw = this.prim(en.storage, this.leOf(t.endian, ctx), r);
        return `$rt.enumRead(${this.mod.enumRef(t.enum, "names")}, ${raw}, ${en.open}, ${r}, ${s})`;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        const args = this.x.args(t.args, x.params, this.exprCtx(ctx));
        const fixed = x.kind === "type" && x.fixedSize !== undefined ? `, ${x.fixedSize}` : "";
        const call = `${r}.extern(${this.mod.extern(t.extern)}, [${args.join(", ")}]${fixed})`;
        return x.kind === "type" ? this.hostValue(call, x.valueType, x.name) : call;
      }
      case "union": {
        const vctx: RCtx = { ...ctx, scan: false, lazyRefs: ctx.scan || ctx.lazyRefs };
        const alts = t.variants.map(v => {
          const body = this.inClosure(v.type, vctx);
          return `[${str(v.name)}, ${ctx.async ? "async " : ""}() => ${body}]`;
        });
        const ut = this.types.type(t, "out");
        if (ctx.async) return `(await ${r}.unionAsync<unknown>([${alts.join(", ")}])) as ${ut}`;
        return `${r}.union<unknown>([${alts.join(", ")}]) as ${ut}`;
      }
      case "transform": {
        const it = c.fresh("$it");
        c.line(`const ${it} = ${this.read(t.inner, ctx)};`);
        if (!t.write) this.lastRaw = it;
        const ictx: RCtx = { ...ctx, it: { code: it, type: valueTypeOf(this.model, t.inner) } };
        const v = this.expr(t.read, ictx);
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

  /** Validates/converts a value returned by host code to its declared value type. */
  hostValue(code: string, t: IrValueType, host: string): string {
    // enums cross the boundary as member names; integers are converted (IR.md §5)
    if (t.kind === "enum")
      return `(${this.x.hostEnum(code, t.enum, host)} as ${this.types.valueType(t, "out")})`;
    if (t.kind === "int")
      return t.bits > 48
        ? `$rt.big(${code} as bigint | number)`
        : `$rt.num(${code} as bigint | number)`;
    if (t.kind === "float") return `Number(${code})`;
    return `(${code} as ${this.types.valueType(t, "out")})`;
  }

  leOf(e: "le" | "be" | "inherit", ctx: RCtx): string {
    return e === "inherit" ? ctx.le : e === "le" ? "true" : "false";
  }

  prim(p: string, le: string, r: string): string {
    switch (p) {
      case "u8":
        return `${r}.u8()`;
      case "i8":
        return `${r}.i8()`;
      case "u16":
      case "i16":
      case "u32":
      case "i32":
      case "u64":
      case "i64":
      case "f16":
      case "f32":
      case "f64":
      case "u56":
      case "i56":
        return `${r}.${p}(${le})`;
      case "u24":
      case "u40":
      case "u48":
        return `${r}.uN(${primSize(p)}, ${le})`;
      case "i24":
      case "i40":
      case "i48":
        return `${r}.iN(${primSize(p)}, ${le})`;
    }
    throw new Error(`unknown prim ${p}`);
  }

  struct(id: string, args: readonly IrExpr[], ctx: RCtx): string {
    const s = this.model.struct(id);
    const call = (inner: RCtx): string => {
      const argCode = this.x.args(args, s.params, this.exprCtx(inner));
      if (inner.scan) {
        const info = this.mod.structFn(id, "$view");
        const win = inner.identKey !== undefined ? `, ${inner.identKey}` : "";
        return `$rt.child<${this.model.structName(id)}>(${inner.r}, ${info}, [${argCode.join(", ")}], () => ${inner.seg}${win})`;
      }
      const fn = this.mod.structFn(id, s.async && inner.async ? "readAsync" : "read");
      const callExpr = `${fn}(${[inner.r, ...argCode].join(", ")})`;
      return s.async && inner.async ? `await ${callExpr}` : callExpr;
    };
    // A base's `@alignEnd` is applied inside its reader (relative to its own start).
    const layers = boundStructLayers(
      s,
      args,
      s.base ? s.layers.filter(l => l.kind !== "alignEnd") : s.layers
    );
    if (!layers.length) return call(ctx);
    return this.emitLayers(layers, layers.length - 1, ctx, call, `${ctx.slot}#${s.name}`);
  }

  private array(t: Extract<IrType, { kind: "array" }>, ctx: RCtx): string {
    const selfRef = arraySelfRefs(t, ctx.field);
    if (ctx.scan) {
      const es = this.model.staticSize(t.element);
      if (
        t.length.kind === "count" &&
        !t.elementPlacement &&
        !selfRef &&
        es !== undefined &&
        es > 0
      ) {
        const n = this.code.fresh("$n");
        this.code.line(`const ${n} = ${this.count(t.length.expr, ctx, es)};`);
        const ectx: RCtx = { ...ctx, r: "$r2", index: "$i", count: n, seg: `[...${ctx.seg}, $i]` };
        const body = this.inClosure(t.element, ectx);
        const elemType = this.types.type(t.element, "out");
        const enc = this.elementEncoder?.(ctx.s, t.element, ctx.field) ?? "undefined";
        return `$rt.lazyArray<${elemType}>(${ctx.r}, ${n}, ${es}, ($r2: $rt.Reader, $i: number) => ${body}, ${enc}, () => ${ctx.seg})`;
      }
      if (
        t.elementPlacement &&
        (t.length.kind === "count" || t.length.kind === "rest") &&
        !t.elementPlacement.nullWhen &&
        !selfRef &&
        !(t.length.kind === "rest" && t.length.reserveEnd)
      ) {
        // Elements at their own offsets: counted from the offsets alone, read on access.
        const place = t.elementPlacement;
        const n = t.length.kind === "count" ? this.len(t.length.expr, ctx) : "undefined";
        const off = this.closureOf(() => this.num(place.offset, { ...ctx, index: "$i" }));
        const ectx: RCtx = {
          ...ctx,
          r: "$r2",
          index: "$i",
          count: n === "undefined" ? "-1" : n,
          seg: `[...${ctx.seg}, $i]`
        };
        const body = this.inClosure(t.element, ectx);
        const elemType = this.types.type(t.element, "out");
        return `$rt.placedArray<${elemType}>(${ctx.r}, ${n}, ($i: number) => ${off}, ($r2: $rt.Reader, $i: number) => ${body}, () => ${ctx.seg})`;
      }
      const a = this.arrayLoop(t, ctx);
      return `$rt.arrayOf(${a}, () => ${ctx.seg})`;
    }
    return this.arrayLoop(t, ctx);
  }

  private arrayLoop(t: Extract<IrType, { kind: "array" }>, ctx: RCtx): string {
    const c = this.code;
    const r = ctx.r;
    const depth = ctx.depth;
    this.st.maxDepth = Math.max(this.st.maxDepth, depth + 1);
    const a = c.fresh("$a");
    const i = c.fresh("$i");
    const nullable = t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull;
    const elemType = this.types.type(t.element, "out") + (nullable ? " | null" : "");
    const setIndex =
      this.model.elementUsesIndex(t.element) ||
      (t.elementPlacement !== undefined &&
        someExpr(t.elementPlacement.offset, x => x.kind === "builtinValue" && x.name === "index"));
    const setCount = this.model.elementUsesCount(t.element);
    let countExpr = ctx.count;
    let countVar: string | undefined;
    if (t.length.kind === "count") {
      countVar = c.fresh("$n");
      const es = t.elementPlacement ? 0 : this.model.staticSize(t.element);
      c.line(`const ${countVar} = ${this.count(t.length.expr, ctx, es ?? 1)};`);
      countExpr = countVar;
    }
    // `elementSizes(arr)` in the elements: the bytes of each element read so far
    const sizes = !ctx.selfArray && usesElementSizes(t, ctx.field) ? c.fresh("$z") : undefined;
    if (sizes && t.elementPlacement) throw new Error("elementSizes() needs inline elements");
    const ectx: RCtx = {
      ...ctx,
      index: i,
      count: countExpr,
      depth: depth + 1,
      seg: ctx.scan ? `[...${ctx.seg}, ${i}]` : ctx.seg,
      ...(ctx.field && !ctx.selfArray ? { selfArray: { name: ctx.field, local: a, sizes } } : {})
    };
    c.line(`const ${a}: ${/[|& ]/.test(elemType) ? `(${elemType})` : elemType}[] = [];`);
    if (sizes) c.line(`const ${sizes}: bigint[] = [];`);
    const savedIndex = setIndex ? c.fresh("$ix") : "";
    if (setIndex) c.line(`const ${savedIndex} = ${r}.index;`);
    const savedCount = setCount ? c.fresh("$cx") : "";
    if (setCount && countVar) {
      c.line(`const ${savedCount} = ${r}.arrayCount;`);
      c.line(`${r}.arrayCount = ${countVar};`);
    }
    const loopBody = (pre: () => void, read: () => string, post?: (el: string) => void): void => {
      pre();
      c.line(`$i${depth} = ${i};`);
      if (setIndex) c.line(`${r}.index = ${i};`);
      const p = sizes ? c.fresh("$p") : "";
      if (sizes) c.line(`const ${p} = ${r}.pos;`);
      let v = read();
      if (sizes) {
        const e = c.fresh("$el");
        c.line(`const ${e} = ${v};`);
        c.line(`${sizes}.push(BigInt(${r}.pos - ${p}));`);
        v = e;
      }
      if (post) post(v);
      else c.line(`${a}.push(${v});`);
    };
    if (t.elementPlacement) {
      const ep = t.elementPlacement;
      const readAt = (): string => {
        const readTarget = (): string => {
          const off = this.num(ep.offset, ectx);
          const addr = c.fresh("$at");
          c.line(`const ${addr} = ${r}.base + ${off};`);
          if (t.length.kind === "rest") {
            const res = t.length.reserveEnd ?? 0;
            c.line(`if (${addr} >= ${r}.end${res ? ` - ${res}` : ""}) break;`);
          }
          const key = this.targetKey(t.element, ectx);
          if (ctx.scan) {
            const sbody = this.inClosure(t.element, {
              ...ectx,
              r: "$r2",
              seg: "[]",
              identKey: this.windowKey(t.element, ectx)
            });
            return `$rt.lazyTarget(${r}, ${addr}, ${key}, ($r2) => ${sbody}, ${ectx.seg})`;
          }
          const body = this.inClosure(t.element, {
            ...ectx,
            identKey: structKey(t.element, key)
          });
          const ref = ep.ownership === "ref" ? ", true" : "";
          if (setIndex || setCount) {
            return ctx.async
              ? `await ${r}.peekAtAsync(${addr}, async () => ${body}${ref})`
              : `${r}.peekAt(${addr}, () => ${body}${ref})`;
          }
          const m = targetMethod(t.element);
          return ctx.async
            ? `await ${r}.${m}Async(${addr}, ${key}, async () => ${body}${ref})`
            : `${r}.${m}(${addr}, ${key}, () => ${body}${ref})`;
        };
        if (ep.nullWhen) {
          const isNull = this.expr(ep.nullWhen, ectx).code;
          const empty = ep.emptyIsNull ? emptyValue(t.element) : "null";
          const out = c.fresh("$el");
          c.line(`let ${out}: ${elemType};`);
          c.chain([
            [`if (${ungroup(isNull)})`, () => c.line(`${out} = ${empty};`)],
            ["else", () => c.line(`${out} = ${readTarget()};`)]
          ]);
          return out;
        }
        return readTarget();
      };
      if (t.length.kind === "count") {
        c.block(`for (let ${i} = 0; ${i} < ${countVar}; ${i}++)`, () => loopBody(() => {}, readAt));
      } else if (t.length.kind === "rest") {
        c.block(`for (let ${i} = 0; ; ${i}++)`, () => loopBody(() => {}, readAt));
      } else if (t.length.kind === "while") {
        const len = t.length;
        c.block(`for (let ${i} = 0; ; ${i}++)`, () => {
          c.line(`$i${depth} = ${i};`);
          if (setIndex) c.line(`${r}.index = ${i};`);
          const cond = this.expr(len.condition, ectx).code;
          c.line(`if (!${group(cond)}) break;`);
          c.line(`${a}.push(${readAt()});`);
        });
      } else {
        const len = t.length;
        c.block(`for (let ${i} = 0; ; ${i}++)`, () =>
          loopBody(
            () => {},
            readAt,
            el => this.terminated(len, t.element, el, a, ctx)
          )
        );
      }
    } else if (t.length.kind === "count") {
      c.block(`for (let ${i} = 0; ${i} < ${countVar}; ${i}++)`, () =>
        loopBody(
          () => {},
          () => this.read(t.element, ectx)
        )
      );
    } else if (t.length.kind === "rest") {
      const res = t.length.reserveEnd ?? 0;
      let rw: string | undefined;
      if (res > 0) {
        const avail = c.fresh("$av");
        rw = c.fresh("$w");
        c.line(`const ${avail} = ${r}.end - ${r}.pos;`);
        c.line(
          `if (${avail} < ${res}) ${r}.fail("EOF", \`need ${res} trailing bytes, only \${${avail}} left\`);`
        );
        c.line(`const ${rw} = ${r}.window(${avail} - ${res});`);
      }
      c.block(`for (let ${i} = 0; ${r}.pos < ${r}.end; ${i}++)`, () =>
        loopBody(
          () => {},
          () => this.read(t.element, ectx)
        )
      );
      if (rw) c.line(`${r}.end = ${rw};`);
    } else if (t.length.kind === "while") {
      const len = t.length;
      c.block(`for (let ${i} = 0; ; ${i}++)`, () => {
        c.line(`$i${depth} = ${i};`);
        if (setIndex) c.line(`${r}.index = ${i};`);
        const cond = this.expr(len.condition, ectx).code;
        c.line(`if (!${group(cond)}) break;`);
        c.line(`${a}.push(${this.read(t.element, ectx)});`);
      });
    } else {
      const len = t.length;
      c.block(`for (let ${i} = 0; ; ${i}++)`, () =>
        loopBody(
          () => {},
          () => this.read(t.element, ectx),
          el => this.terminated(len, t.element, el, a, ctx)
        )
      );
    }
    if (setCount && countVar) c.line(`${r}.arrayCount = ${savedCount};`);
    if (setIndex) c.line(`${r}.index = ${savedIndex};`);
    c.line(`$i${depth} = -1;`);
    return a;
  }

  /**
   * After reading element `el` of a terminated array: `until v` drops the terminator,
   * `until <predicate>` keeps the element that ends it.
   */
  private terminated(len: IrLength, elem: IrType, el: string, a: string, ctx: RCtx): void {
    const c = this.code;
    const e = c.fresh("$el");
    c.line(`const ${e} = ${el};`);
    const vt = valueTypeOf(this.model, elem);
    if (len.kind === "untilPredicate") {
      c.line(`${a}.push(${e});`);
      const cond = this.expr(len.predicate, { ...ctx, it: { code: e, type: vt } }).code;
      c.line(`if (${cond}) break;`);
      return;
    }
    if (len.kind !== "until") throw new Error(`unexpected length ${len.kind}`);
    const eq = this.x.equality("==", this.x.typed(e, vt), this.expr(len.terminator, ctx));
    c.line(`if (${eq}) break;`);
    c.line(`${a}.push(${e});`);
  }

  /**
   * Identity key of a target: type key, plus argument values for parameterized structs, lengths
   * and the target's own `@size` windows.
   */
  targetKey(t: IrType, ctx: RCtx): string {
    // Same struct, arguments and address in another window is another value.
    const exprs: IrExpr[] = windowSizes(t);
    let inner = t;
    while (inner.kind === "layered" || inner.kind === "transform") inner = inner.inner;
    // Other layers don't change which value sits at an address: key by the type underneath.
    let keyed = t;
    while (keyed.kind === "layered") keyed = keyed.inner;
    const base = this.model.typeKey(keyed);
    // Same address, same type: arguments and lengths are part of the type.
    if (inner.kind === "struct") exprs.push(...inner.args);
    if (
      (inner.kind === "bytes" || inner.kind === "string" || inner.kind === "array") &&
      inner.length.kind === "count"
    ) {
      exprs.push(inner.length.expr);
    }
    if (exprs.length) {
      const parts = exprs.map(a => `\${String(${this.expr(a, ctx).code})}`);
      return `\`${base.replace(/[`$\\]/g, "\\$&")}(${parts.join(",")})\``;
    }
    return str(base);
  }

  /** Views: code of a struct target's own `@size` windows (none: undefined). */
  windowKey(t: IrType, ctx: RCtx): string | undefined {
    const sizes = windowSizes(t);
    if (stripLayers(t).kind !== "struct" || !sizes.length) return undefined;
    return `\`${sizes.map(e => `\${String(${this.expr(e, ctx).code})}`).join(",")}\``;
  }

  emitBits(b: IrBits, ctx: RCtx): void {
    const c = this.code;
    const size = primSize(b.storage);
    const u = c.fresh("$u");
    const s = c.fresh("$s");
    c.line(`const ${s} = ${ctx.r}.pos;`);
    c.line(`const ${u} = ${this.prim(b.storage, this.leOf(b.endian, ctx), ctx.r)};`);
    const big = primIsBig(b.storage);
    for (const f of b.fields) {
      const raw = extractBits(u, f.shift, f.width, size * 8, big);
      if (f.name === null) {
        c.line(
          `if (${this.strictCode(ctx)} && ${raw.code} !== ${raw.big ? "0n" : "0"}) ${ctx.r}.fail("CHECK", "reserved bits are not zero", ${s});`
        );
        continue;
      }
      c.line(`$f = ${str(f.name)};`);
      const val = this.bitValue(f.type, raw, f.width, ctx, s);
      const target = f.output ? prop("$v", f.name) : `$h_${ident(f.name)}`;
      if (!f.output) {
        this.st.hidden.set(f.name, target);
      }
      c.line(`${target} = ${val};`);
      if (ctx.scan) c.line(`$R[${str(f.name)}] = [${s}, ${s} + ${size}];`);
      this.emitChecks(f.checks, valueTypeOf(this.model, f.type), target, s, ctx);
    }
  }

  private bitValue(
    t: IrType,
    raw: { code: string; big: boolean },
    width: number,
    ctx: RCtx,
    start: string
  ): string {
    const inner = t.kind === "layered" ? t.inner : t;
    if (inner.kind === "bool") return `${raw.code} !== ${raw.big ? "0n" : "0"}`;
    if (inner.kind === "enum") {
      const en = this.model.enum(inner.enum);
      const v = raw.big && !primIsBig(en.storage) ? `Number(${raw.code})` : raw.code;
      return `$rt.enumRead(${this.mod.enumRef(inner.enum, "names")}, ${v}, ${en.open}, ${ctx.r}, ${start})`;
    }
    if (inner.kind === "prim") {
      const signed = inner.prim[0] === "i";
      const wantBig = primIsBig(inner.prim);
      let code = raw.code;
      if (raw.big && !wantBig) code = `Number(${code})`;
      if (!raw.big && wantBig) code = `BigInt(${code})`;
      if (signed) {
        if (wantBig) code = `BigInt.asIntN(${width}, ${code})`;
        else code = `$rt.signExtend(${code}, ${width})`;
      }
      return code;
    }
    if (inner.kind === "transform") {
      const it = this.code.fresh("$it");
      this.code.line(`const ${it} = ${this.bitValue(inner.inner, raw, width, ctx, start)};`);
      const v = this.expr(inner.read, {
        ...ctx,
        it: { code: it, type: valueTypeOf(this.model, inner.inner) }
      });
      return this.x.to(v, inner.valueType);
    }
    return raw.code;
  }

  // ── layers ────────────────────────────────────────────────────────────────

  /**
   * Emits layers `layers[idx]` (outermost) down to `layers[0]` around `inner`. Returns the
   * expression of the value (assigned to a temp when post-processing follows).
   */
  emitLayers(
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
    // `@padUntil(0x80, strict)`: this padding is checked even outside strict mode.
    const strict = "strict" in l && l.strict ? "true" : this.strictCode(ctx);
    const next = (x: RCtx): string => this.emitLayers(layers, idx - 1, x, inner, slot);
    const capture = (x: RCtx): string => {
      const v = next(x);
      if (v === "undefined") return v;
      const t = c.fresh("$t");
      c.line(`const ${t} = ${v};`);
      return t;
    };
    switch (l.kind) {
      case "align":
        c.line(`${this.alignCall(l, ctx, strict)};`);
        return next(ctx);
      case "padBefore":
        c.line(`${r}.pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)}, ${strict});`);
        return next(ctx);
      case "padAfter": {
        const v = capture(ctx);
        c.line(`${r}.pad(${this.len(l.count, ctx)}, ${this.fill(l.fill, ctx)}, ${strict});`);
        return v;
      }
      case "alignEnd": {
        const v = capture(ctx);
        c.line(`${this.alignCall(l, ctx, strict)};`);
        return v;
      }
      case "size": {
        const w = c.fresh("$w");
        c.line(`const ${w} = ${r}.window(${this.len(l.size, ctx)});`);
        const v = capture(ctx);
        c.line(`${r}.closeWindow(${w}, ${strict}${l.fill ? `, ${this.fill(l.fill, ctx)}` : ""});`);
        return v;
      }
      case "via": {
        const codec = this.model.codec(l.codec);
        const args = this.x.args(l.args, codec.params, this.exprCtx(ctx));
        const sizeLayer = decodedSizeLayer(layers, idx);
        const outSize = sizeLayer && this.len(sizeLayer.size, ctx);
        const ctxObj = `{ args: [${args.join(", ")}]${outSize !== undefined ? `, outputSize: ${outSize}` : ""} }`;
        // reuse keys name the codec's arguments: content encoded with other ones isn't reused
        const key = (k: string): string =>
          args.length ? `$rt.codecSlot(${k}, [${args.join(", ")}])` : k;
        if (ctx.scan) {
          // Views decode codec regions on access.
          const body = this.closureOf(() => next({ ...ctx, r: "$r2" }));
          const opts = `{ streaming: ${codec.streaming}, ranged: ${codec.ranged}, async: ${codec.async}, slot: ${key(str(`${slot}#${idx}`))} }`;
          return `$rt.lazyRegion(${r}, ${this.mod.extern(l.codec)}, ${str(codec.name)}, ${ctxObj}, ${opts}, ($r2) => ${body})`;
        }
        const s = c.fresh("$s");
        const input = c.fresh("$in");
        const d = c.fresh("$d");
        c.line(`const ${s} = ${r}.pos;`);
        c.line(`const ${input} = ${r}.peekBytes(${r}.pos, ${r}.end);`);
        const call = `$rt.decode${codec.async ? "Async" : ""}(${this.mod.extern(l.codec)}, ${str(codec.name)}, ${input}, ${ctxObj}, ${codec.streaming}, ${r}.at(${s}))`;
        if (codec.async && !ctx.async)
          throw new Error(`async codec ${codec.name} in a sync reader`);
        c.line(`const ${d} = ${codec.async ? "await " : ""}${call};`);
        const sr = c.fresh("$sr");
        c.line(`const ${sr} = ${r}.decoded(${d}.output, ${s});`);
        const v = next({ ...ctx, r: sr });
        const t = c.fresh("$t");
        c.line(`const ${t} = ${v};`);
        c.line(`${r}.pos = ${s} + ${d}.consumed;`);
        const owner = ctx.owner
          ? `, ${ctx.owner}, ${key(slotKey(`${slot}#${idx}`, ctx.depth))}`
          : "";
        c.line(
          `$rt.rememberCodec(${t}, ${key(str(`${slot}#${idx}`))}, ${input}.subarray(0, ${d}.consumed), ${d}.output${owner});`
        );
        return t;
      }
      case "endian": {
        const e = c.fresh("$e");
        const le = c.fresh("$le");
        c.line(`const ${e} = ${this.expr(l.value, ctx).code} as $rt.Endian;`);
        c.line(`const ${le} = ${e} === "le";`);
        return next({ ...ctx, endian: e, le });
      }
      case "strict": {
        const sv = c.fresh("$st");
        c.line(`const ${sv} = ${r}.strict;`);
        c.line(`${r}.strict = true;`);
        const v = capture(ctx);
        c.line(`${r}.strict = ${sv};`);
        return v;
      }
    }
  }

  /**
   * `align` / `alignEnd` padding (no trailing `;`). With `from: "file"`,
   * `(pos - 0) % to == 0`, otherwise from `base`.
   */
  alignCall(
    l: Extract<IrLayer, { kind: "align" | "alignEnd" }>,
    ctx: RCtx,
    strict: string
  ): string {
    const r = ctx.r;
    const to = this.num(l.to, ctx);
    const fill = this.fill(l.fill, ctx);
    if (l.from !== "file") return `${r}.align(${to}, ${fill}, ${strict})`;
    return `${r}.alignAt(${to}, ${fill}, ${strict}, 0)`;
  }

  fill(f: IrFill, ctx: RCtx): string {
    if (f.kind === "byte") return String(f.value);
    const p = ident(f.param);
    const lambdas = new Map(ctx.lambdas ?? []);
    lambdas.set(f.param, p);
    const body = this.expr(f.expr, { ...ctx, lambdas });
    return `(${p}: number) => ${this.x.asNum(body)}`;
  }
}

function extractBits(
  u: string,
  shift: number,
  width: number,
  storageBits: number,
  big: boolean
): { code: string; big: boolean } {
  if (big) {
    const mask = (1n << BigInt(width)) - 1n;
    const code = shift ? `((${u} >> ${shift}n) & ${mask}n)` : `(${u} & ${mask}n)`;
    return { code: width > 48 ? code : `Number(${code})`, big: width > 48 };
  }
  if (storageBits <= 32) {
    if (width >= 32 || (shift + width === 32 && shift > 0)) {
      return { code: `(${u} >>> ${shift})`, big: false };
    }
    const mask = `0x${(2 ** width - 1).toString(16)}`;
    return { code: shift ? `((${u} >>> ${shift}) & ${mask})` : `(${u} & ${mask})`, big: false };
  }
  const div = shift ? `Math.floor(${u} / ${2 ** shift})` : u;
  return { code: `(${div} % ${2 ** width})`, big: false };
}

/** The empty value of an array, bytes or string type (for `@nullable(empty)`). */
function emptyValue(t: IrType): string {
  const x = stripLayers(t);
  return x.kind === "bytes" ? "new Uint8Array(0)" : x.kind === "string" ? '""' : "[]";
}

/** Target reader method: structs are read into a pre-registered object (cycles). */
function targetMethod(t: IrType): "targetStruct" | "target" {
  return stripLayers(t).kind === "struct" ? "targetStruct" : "target";
}

/** A struct target's key, for the struct read right inside it (other targets: none). */
function structKey(t: IrType, key: string): string | undefined {
  return stripLayers(t).kind === "struct" ? key : undefined;
}
