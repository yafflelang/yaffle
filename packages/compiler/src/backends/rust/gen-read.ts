/** Readers: `read_body` per struct (docs/IR.md §2). */
import type {
  IrBits,
  IrExpr,
  IrField,
  IrFill,
  IrLayer,
  IrMember,
  IrStreamExpr,
  IrSwitch,
  IrType
} from "../../ir/index.ts";
import { indent } from "./emit.ts";
import { exprEncodeCode } from "./gen-write.ts";
import {
  asBool,
  asInt,
  compile,
  eqExpr,
  load,
  switchCaseCond,
  tmp,
  toParamValue,
  toStored,
  encodingRust,
  takenValue,
  type CExpr,
  type ExprCtx,
  type FieldRef
} from "./expr.ts";
import {
  BackendError,
  arraySelfRefs,
  byReference,
  allFields,
  effectiveLayers,
  fieldAt,
  fieldDisplayName,
  fieldsAt,
  inBranch,
  localPlace,
  measuredFields,
  memberExprs,
  splitLeading,
  primInfo,
  typeKey,
  type FieldInfo,
  type Frame,
  type Model,
  type ParamModel,
  type RMember,
  type Shape,
  type StructModel,
  type SwitchModel
} from "./model.ts";
import { sanitize, strLit } from "./names.ts";
import { fieldRefs, usesElementSizes, walkExpr, windowSizes } from "../../ir/walk.ts";

/** Short stable hash of a type key, for pointer identity keys. */
export function typeHash(t: IrType): string {
  const s = typeKey(t);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return "t" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function endianCode(spec: "le" | "be" | "inherit", endianVar: string): string {
  if (spec === "le") return "yr::Endian::Le";
  if (spec === "be") return "yr::Endian::Be";
  return endianVar;
}

/** A param as an expression operand (references for non-Copy values). */
export function paramRef(p: ParamModel): FieldRef {
  const s = p.shape;
  if (s.k === "string") return { kind: "expr", e: { code: p.v, t: { k: "str" } } };
  if (s.k === "bytes") return { kind: "expr", e: { code: p.v, t: { k: "bytes" } } };
  if (s.k === "array" || byReference(s)) return { kind: "place", place: `(*${p.v})`, shape: s };
  if (s.k === "option")
    return {
      kind: "expr",
      e: { code: p.v, t: { k: "opt", shape: s.inner.k === "rc" ? s.inner.inner : s.inner } }
    };
  return { kind: "place", place: p.v, shape: s };
}

export function findParam(sm: StructModel, name: string): ParamModel {
  const p = sm.params.find(x => x.ir.name === name);
  if (!p) throw new BackendError(`${sm.name} has no parameter ${name}`);
  return p;
}

export interface Env {
  rv: string;
  endian: string;
  /** Array index variables in scope (for codec cache keys). */
  indices: string[];
  /** The field being read (for codec cache keys). */
  field: string;
  /** The conditional branches being read (which declaration a field name means). */
  scope?: readonly Frame[] | undefined;
  /** Enclosing field array self-reference (`arr[0..$index]`). */
  selfArray?: { name: string; local: string; elemShape: Shape; sizes?: string } | undefined;
  /** Whether the enclosing field has a companion `_ptr_<name>` (element placements wrap in `Rc`). */
  elemPtr?: boolean;
}

/** A field being read: its model and environments, and the locals the read uses. */
interface FieldRead {
  f: IrField;
  info: FieldInfo;
  env: Env;
  /** `env` with the field as the codec cache key. */
  fenv: Env;
  /** The local holding the field's start (error offsets). */
  o: string;
  /** The local the value is read into. */
  target: string;
  ty: string;
  /** The suffix of the field's offset and size locals, if expressions measure it. */
  ms: string | undefined;
}

export interface ReadGenOptions {
  /**
   * Generate `scan_body` (views): inline members are read, pointer and `at` targets are not
   * followed (default placeholders), nested structs are scanned, and field spans are recorded.
   */
  scan?: boolean;
  /** Struct reads return `yr::Scan` (opening views of targets). */
  wantScan?: boolean;
}

/** Builtins that measure their field argument's bytes on disk (not its value). */
const MEASURED_ARGS = new Set(["sizeof", "offsetof", "bytesof", "encodedSize", "crc32", "adler32"]);

export class ReadGen {
  private measured: Set<string>;
  /** Fields the struct's own reads use (lengths, arguments, conditions, checks). */
  private readRefs = new Set<string>();
  /** Fields whose values (not only their bytes on disk) the struct's own reads use. */
  private valueRefs = new Set<string>();
  private zeroFields: { name: string; rank: number }[] = [];
  private deferred: string[] = [];
  private verifyChecks: string[] = [];
  private caseVars = new Map<SwitchModel, string>();
  private out: string[] = [];
  private scan: boolean;
  private wantScan: boolean;
  /** Declaration index of every field (span slots of views). */
  fieldIndex = new Map<IrField, number>();

  private m: Model;
  private sm: StructModel;
  constructor(m: Model, sm: StructModel, o: ReadGenOptions = {}) {
    this.m = m;
    this.sm = sm;
    const exprs = memberExprs(sm.ir.members, false);
    this.measured = new Set([...measuredFields(exprs).keys()]);
    for (const e of exprs) for (const n of fieldRefs(e)) this.readRefs.add(n);
    for (const e of exprs) {
      const measured = new Set<IrExpr>();
      walkExpr(e, x => {
        if (x.kind !== "call" || x.callee.kind !== "builtin" || x.callee.name === "encode") return;
        if (MEASURED_ARGS.has(x.callee.name) && x.args[0]) measured.add(x.args[0]);
      });
      walkExpr(e, x => {
        if (x.kind === "field" && !measured.has(x)) this.valueRefs.add(x.name);
      });
    }
    this.zeroFields = allFields(sm.ir.members)
      .filter(f => f.zeroSelf !== undefined)
      .map(f => ({ name: f.name, rank: f.zeroSelf! }));
    if (this.measured.has("$this") && this.zeroFields.length) {
      for (const z of this.zeroFields) this.measured.add(z.name);
    }
    this.scan = o.scan ?? false;
    this.wantScan = o.wantScan ?? false;
    allFields(sm.ir.members).forEach((f, i) => this.fieldIndex.set(f, i));
  }

  /** Whether `f` is a lowered pointer field (`_ptr_<name>` companion exists). */
  isPtrTarget(name: string): boolean {
    return this.sm.fields.has(`_ptr_${name}`);
  }

  /** Helper: unwraps `Option<...>` to test if the stored target uses `Rc`. */
  private isRcShape(s: Shape): boolean {
    return s.k === "rc" || (s.k === "option" && s.inner.k === "rc");
  }

  /** Rust type of a stored value (struct reads are `yr::Scan` when opening views). */
  private ty(s: Shape): string {
    if (!this.wantScan) return this.m.rustType(s);
    switch (s.k) {
      case "struct": {
        const n = this.m.struct(s.id).name;
        return `yr::Scan<${n}, ${n}__Args>`;
      }
      case "array":
        return `Vec<${this.ty(s.elem)}>`;
      case "rc":
        return `Rc<${this.ty(s.inner)}>`;
      case "option":
        return `Option<${this.ty(s.inner)}>`;
      default:
        return this.m.rustType(s);
    }
  }

  ctx(env: Env, it?: ExprCtx["it"], zeroSelf?: number): ExprCtx {
    const sm = this.sm;
    const ctx: ExprCtx = {
      m: this.m,
      sm,
      mode: "read",
      elementSizes: name => {
        if (env.selfArray?.name !== name || env.selfArray.sizes === undefined)
          throw new BackendError(`elementSizes(${name}) outside its array`);
        return env.selfArray.sizes;
      },
      field: name => {
        if (env.selfArray && env.selfArray.name === name) {
          return {
            kind: "place",
            place: env.selfArray.local,
            shape: { k: "array", elem: env.selfArray.elemShape }
          };
        }
        const f = fieldAt(sm, name, env.scope ?? []);
        if (!f) throw new BackendError(`${sm.name} has no field ${name}`);
        // Outside the branches of a name declared in several with different storage: the
        // declaration taken.
        const locals = [...new Set(fieldsAt(sm, name, env.scope ?? []).map(d => d.local))];
        if (locals.length > 1) {
          const stores = locals.map(l => sm.decls.find(d => d.info.local === l)!.info);
          const opts = stores.map(d => ({ opt: `${d.local}.as_ref()`, shape: d.shape }));
          const v = stores.every(d => d.conditional) ? takenValue(name, opts) : undefined;
          if (v) return { kind: "expr", e: v };
        }
        return { kind: "place", place: localPlace(f, f.conditional), shape: f.shape };
      },
      param: name => {
        const p = findParam(sm, name);
        if (p.ir.origin === "endian")
          return { kind: "expr", e: { code: env.endian, t: { k: "endian" } } };
        return paramRef(p);
      },
      measure: name => ({ o: `o_${sanitize(name)}`, s: `s_${sanitize(name)}` }),
      offset: () => `${env.rv}.offset()`,
      end: () => `${env.rv}.end_rel()`,
      // `$index`: the innermost array of this struct being read (its loop variable: following a
      // placed element resets the reader's), else the element index the caller set
      index: () =>
        env.indices.length
          ? `(${env.indices[env.indices.length - 1]} as i128)`
          : `${env.rv}.index_value()?`,
      count: () => `${env.rv}.array_count_value()?`,
      peek: (targetType, offsetExpr) => {
        const delta = offsetExpr ? asInt(offsetExpr) : "0_i128";
        const p = tmp("pk");
        const targetShape = this.m.shapeOfType(targetType, "", false);
        const val = this.readType(targetType, { ...env, rv: p });
        return load(`${env.rv}.peek(${delta}, |${p}| Ok(${val}))?`, targetShape);
      },
      zeroReadBytes:
        zeroSelf !== undefined && this.zeroFields.length
          ? raw => {
              const fields = this.zeroFields.filter(z => z.rank >= zeroSelf);
              if (!fields.length) return raw;
              const ranges = fields
                .map(z => {
                  const sn = sanitize(z.name);
                  return `(((o_${sn} - __this_o).max(0)) as usize, ((o_${sn} - __this_o + s_${sn}).max(0)) as usize)`;
                })
                .join(", ");
              return `yr::zero_ranges(${raw}, &[${ranges}])`;
            }
          : undefined,
      encodeExpr: (val, argType, plain, scope) => {
        return exprEncodeCode(this.m, sm, ctx, val, argType, plain, env.endian, scope);
      }
    };
    if (it) ctx.it = it;
    return ctx;
  }

  generate(): string[] {
    const sm = this.sm;
    const s = sm.ir;
    const params = sm.params.map(p => `${p.v}: ${this.m.paramType(p.shape, "")}`);
    const lines: string[] = [];
    const ret = this.scan ? `yr::Scan<Self, ${sm.name}__Args>` : "Self";
    lines.push(
      `pub(crate) fn ${this.scan ? "scan_body" : "read_body"}(r: &mut yr::Reader<'_>${params.map(p => ", " + p).join("")}) -> yr::Result<${ret}> {`
    );
    const body: string[] = [];
    const ident = this.m.identStructs.has(s.id);
    // the window of the target this struct is the value of (part of its identity), taken first
    body.push(ident || this.scan ? "let __win = r.take_window();" : "r.take_window();");
    if (this.scan) {
      body.push(
        "let __loc = yr::Loc::of(r, __win);",
        `let mut __spans: Vec<Option<yr::FieldSpan>> = vec![None; ${this.fieldIndex.size}];`
      );
    }
    if (s.base) {
      body.push(
        "let __saved_base = r.base;",
        "let __saved_max = r.max_end;",
        "r.base = r.pos;",
        "r.max_end = r.pos;"
      );
    }
    body.push("let __this_o: i128 = r.pos as i128 - r.base as i128;");
    // the arguments that are part of the identity, as `follow_keyed` gets them, and the window
    const idParts = "&__idp";
    if (ident)
      body.push(
        "let __id_at = r.pos;",
        `let __idp = yr::ident_parts(&[${sm.params.flatMap(p => identityPart(p, p.v) ?? []).join(", ")}], __win);`,
        `let __id = r.begin_ident(${strLit(sm.name)}, ${idParts});`
      );
    if (s.strict) body.push("let __saved_strict = r.strict;", "r.strict = true;");
    if (sm.hasCache) body.push("let mut __cache = yr::ViaCache::new();");
    for (const f of new Set(sm.byDecl.values())) {
      if (f.conditional)
        body.push(`let mut ${f.local}: Option<${this.m.rustType(f.shape)}> = None;`);
    }
    for (const name of this.measured) {
      if (name === "$this") {
        body.push("let o__this: i128 = __this_o;", "let mut s__this: i128 = 0;");
      } else {
        body.push(
          `let mut o_${sanitize(name)}: i128 = 0;`,
          `let mut s_${sanitize(name)}: i128 = 0;`
        );
      }
    }
    sm.switches.forEach((sw, i) => {
      const v = `__case${i}`;
      this.caseVars.set(sw, v);
      body.push(`let mut ${v}: i32 = -2;`);
    });
    const endian = sm.params.find(p => p.ir.origin === "endian");
    const env: Env = {
      rv: "r",
      endian: endian ? endian.v : "yr::Endian::Le",
      indices: [],
      field: ""
    };
    this.out = body;
    this.deferred = [];
    this.verifyChecks = [];
    this.members(s.members, env, false);
    body.push(...this.deferred);
    if (this.scan) body.push("let __inline_end = r.pos;");
    if (s.base) {
      if (!this.scan) body.push("r.pos = r.pos.max(r.max_end);");
      for (const l of s.layers) {
        if (l.kind !== "alignEnd") continue;
        body.push(this.alignRead(l, env));
      }
      // views: where the base is and its `@alignEnd`s (a target appended at the end pads them)
      if (this.scan)
        body.push(
          `r.note_base(r.base, __saved_base, &[${this.alignEnds(s.layers, env).join(", ")}]);`
        );
      body.push("r.base = __saved_base;", "r.max_end = __saved_max.max(r.pos);");
    }
    if (this.measured.has("$this")) {
      body.push(
        "s__this = r.pos as i128 - r.base as i128 - __this_o;",
        "let _ = (o__this, s__this);"
      );
    }
    body.push(...this.verifyChecks);
    if (s.strict) body.push("r.strict = __saved_strict;");
    if (ident) body.push(`r.end_ident(__id_at, ${strLit(sm.name)}, ${idParts});`);
    body.push(this.scan ? "let __value = Self {" : "Ok(Self {");
    body.push(...indent(this.construct(sm.members)));
    if (ident) body.push("    __id,");
    if (sm.hasCache) body.push("    __cache,");
    if (this.scan) {
      body.push("};");
      const args = sm.params.map(p => `${p.v}: ${ownedArg(p)}`);
      body.push(
        `Ok(yr::Scan { value: __value, spans: __spans, loc: __loc, end_pos: __inline_end, args: ${sm.name}__Args { ${args.join(", ")} } })`
      );
    } else body.push("})");
    lines.push(...indent(body));
    lines.push("}");
    return lines;
  }

  private construct(members: RMember[], inVariant = false): string[] {
    const out: string[] = [];
    for (const mm of members) {
      if (mm.k === "field") {
        const f = mm.info;
        let v: string;
        if (inVariant) v = mm.optional ? f.local : `yr::take(${f.local}, ${strLit(f.name)})?`;
        else if (mm.optional) v = f.conditional ? f.local : `Some(${f.local})`;
        else v = f.conditional ? `yr::take(${f.local}, ${strLit(f.name)})?` : f.local;
        out.push(`${f.ident}: ${v},`);
      } else {
        const sw = mm.sw;
        const cv = this.caseVars.get(sw)!;
        const arms: string[] = [];
        for (const variant of sw.variants) {
          let val: string;
          if (sw.tuple) {
            const fm = variant.members[0] as Extract<RMember, { k: "field" }>;
            val = `${sw.enumName}::${variant.name}(yr::take(${fm.info.local}, ${strLit(fm.info.name)})?)`;
          } else if (variant.members.length === 0) {
            val = `${sw.enumName}::${variant.name}`;
          } else {
            val = `${sw.enumName}::${variant.name} { ${this.construct(variant.members, true).join(" ")} }`;
          }
          arms.push(`${variant.caseIndex} => ${mm.optional ? `Some(${val})` : val},`);
        }
        if (mm.optional) arms.push(`_ => None,`);
        else
          arms.push(
            `_ => return Err(yr::YaffleError::new(yr::ErrorCode::Check, "switch not read")),`
          );
        out.push(`${sw.ident}: match ${cv} {`, ...indent(arms), "},");
      }
    }
    return out;
  }

  private emit(...l: string[]) {
    this.out.push(...l);
  }

  // ─── Members ───────────────────────────────────────────────────────────────

  private members(ms: IrMember[], env: Env, conditional: boolean): void {
    for (const mem of ms) {
      if (mem.kind === "field") this.field(mem, env);
      else if (mem.kind === "bits") this.bits(mem, env);
      else if (mem.kind === "block") {
        if (mem.condition) {
          const c = asBool(compile(this.ctx(env), mem.condition));
          const saved = this.out;
          const thenL: string[] = [];
          this.out = thenL;
          const thenEnv = inBranch(env, mem, 0);
          this.blockLayers(mem.layers, thenEnv, e => this.members(mem.members, e, true));
          const elseL: string[] = [];
          this.out = elseL;
          const elseEnv = inBranch(env, mem, 1);
          if (mem.else)
            this.blockLayers(mem.layers, elseEnv, e => this.members(mem.else!, e, true));
          this.out = saved;
          this.emit(`if ${c} {`, ...indent(thenL));
          if (elseL.length) this.emit("} else {", ...indent(elseL));
          this.emit("}");
        } else {
          this.blockLayers(mem.layers, env, e => this.members(mem.members, e, conditional));
        }
      } else this.switch_(mem, env);
    }
  }

  private switch_(sw: IrSwitch, env: Env): void {
    const swm = this.sm.switches.find(x => x.ir === sw);
    if (!swm) throw new BackendError("switch model missing");
    const cv = this.caseVars.get(swm)!;
    const d = compile(this.ctx(env), sw.discriminant);
    const dv = tmp("d");
    this.emit(`let ${dv} = ${d.code};`);
    const saved = this.out;
    let first = true;
    sw.cases.forEach((c, i) => {
      const conds = c.values.map(v => switchCaseCond(this.ctx(env), dv, d.t, v));
      const body: string[] = [];
      this.out = body;
      this.emit(`${cv} = ${i};`);
      this.members(c.members, inBranch(env, sw, i), true);
      this.out = saved;
      this.emit(
        `${first ? "if" : "} else if"} ${conds.join(" || ") || "false"} {`,
        ...indent(body)
      );
      first = false;
    });
    const def: string[] = [];
    this.out = def;
    if (sw.default) {
      this.emit(`${cv} = -1;`);
      this.members(sw.default, inBranch(env, sw, sw.cases.length), true);
    } else {
      this.emit(`return Err(yr::YaffleError::check(${env.rv}.pos, "no switch case matches"));`);
    }
    this.out = saved;
    if (first) this.emit("{", ...indent(def), "}");
    else this.emit("} else {", ...indent(def), "}");
  }

  /** Applies block layers as sequential statements around `inner`. */
  private blockLayers(layers: IrLayer[], env: Env, inner: (env: Env) => void): void {
    if (layers.length === 0) return inner(env);
    const l = layers[layers.length - 1]!;
    const rest = layers.slice(0, -1);
    const rv = env.rv;
    const ctx = this.ctx(env);
    switch (l.kind) {
      case "align":
        this.emit(this.alignRead(l, env));
        return this.blockLayers(rest, env, inner);
      case "padBefore":
        this.emit(this.padRead(l, env));
        return this.blockLayers(rest, env, inner);
      case "padAfter":
        this.blockLayers(rest, env, inner);
        this.emit(this.padRead(l, env));
        return;
      case "alignEnd":
        this.blockLayers(rest, env, inner);
        this.emit(this.alignRead(l, env));
        return;
      case "size": {
        const e = tmp("e");
        const fill = l.fill ? this.fill(l.fill, env) : "yr::Fill::Byte(0)";
        this.emit(`let ${e} = ${rv}.narrow(yr::int::len(${asInt(compile(ctx, l.size))})?)?;`);
        this.blockLayers(rest, env, inner);
        this.emit(`${rv}.close_window(${e}, ${fill}, ${this.check(l, env)})?;`);
        return;
      }
      case "endian": {
        const e = tmp("en");
        this.emit(`let ${e} = ${compile(ctx, l.value).code};`);
        return this.blockLayers(rest, { ...env, endian: e }, inner);
      }
      case "strict": {
        const s = tmp("st");
        this.emit(`let ${s} = ${rv}.strict;`, `${rv}.strict = true;`);
        this.blockLayers(rest, env, inner);
        this.emit(`${rv}.strict = ${s};`);
        return;
      }
      case "via": {
        const { setup, sub } = this.viaSetup(l, rest, env, "block");
        this.emit(...setup);
        return this.blockLayers(rest, { ...env, rv: sub }, inner);
      }
    }
  }

  /** Whether a padding layer's bytes are checked: strict layers always, others in strict mode. */
  private check(l: { strict?: boolean }, env: Env): string {
    return l.strict ? "true" : `${env.rv}.strict`;
  }

  /** The `yr::Align`s of `@alignEnd` layers (a fill function pads with 0). */
  alignEnds(layers: readonly IrLayer[], env: Env): string[] {
    return layers.flatMap(l => {
      if (l.kind !== "alignEnd") return [];
      const to = asInt(compile(this.ctx(env), l.to));
      const fill = l.fill.kind === "byte" ? l.fill.value & 0xff : 0;
      return [`yr::Align::checked(${to}, ${fill}, ${l.from === "file"})?`];
    });
  }

  /** Skipping an `align`/`alignEnd` layer's padding. */
  private alignRead(l: Extract<IrLayer, { kind: "align" | "alignEnd" }>, env: Env): string {
    const rv = env.rv;
    const ctx = this.ctx(env);
    const to = `yr::int::len(${asInt(compile(ctx, l.to))})?`;
    const origin = l.from === "file" ? "0" : `${rv}.base`;
    return `${rv}.align(${to}, ${origin}, ${this.fill(l.fill, env)}, ${this.check(l, env)})?;`;
  }

  /** Skipping a `padBefore`/`padAfter` layer's padding. */
  private padRead(l: Extract<IrLayer, { kind: "padBefore" | "padAfter" }>, env: Env): string {
    const n = `yr::int::len(${asInt(compile(this.ctx(env), l.count))})?`;
    return `${env.rv}.pad(${n}, ${this.fill(l.fill, env)}, ${this.check(l, env)})?;`;
  }

  private fill(f: IrFill, env: Env): string {
    if (f.kind === "byte") return `yr::Fill::Byte(${f.value & 0xff})`;
    const ctx = this.ctx(env);
    ctx.lambda = { [f.param]: "__fi" };
    return `yr::Fill::Fn(&|__fi: i128| -> yr::Result<u8> { Ok((${asInt(compile(ctx, f.expr))} & 255) as u8) })`;
  }

  /** Statements that decode a codec region and open a sub-reader over it. */
  private viaSetup(
    l: Extract<IrLayer, { kind: "via" }>,
    rest: IrLayer[],
    env: Env,
    key: string
  ): { setup: string[]; sub: string } {
    const ctx = this.ctx(env);
    const codec = this.m.extern(l.codec);
    if (codec.kind !== "codec") throw new BackendError(`${codec.name} is not a codec`);
    const path = this.m.externPath(l.codec);
    const args = tmp("args");
    const dec = tmp("dec");
    const enc = tmp("enc");
    const sub = tmp("sr");
    const inner = [...rest].reverse().find(x => x.kind === "size");
    const os =
      inner && inner.kind === "size"
        ? `Some(yr::int::len(${asInt(compile(ctx, inner.size))})?)`
        : "None";
    // `@ranged`: views decode the region lazily, block by block.
    const ranged = codec.ranged
      ? `Some(Rc::new({ let __a2: Vec<yr::Arg> = ${args}.clone(); move |__inp: &[u8], __pos: u64| yr::Codec::decode(&${path}, __inp, &yr::CodecCtx { args: &__a2, output_size: None, position: Some(__pos) }) }) as yr::RangedFn)`
      : "None";
    const setup = [
      `let ${args}: Vec<yr::Arg> = vec![${l.args.map((a, i) => codecArg(compile(ctx, a), codec.params[i]?.type.kind)).join(", ")}];`,
      `let (${dec}, ${enc}) = ${env.rv}.decode(&${path}, ${codec.streaming}, &${args}, ${os}, ${ranged})?;`
    ];
    if (this.sm.hasCache)
      setup.push(
        `if !${dec}.data.is_lazy() { __cache.record(${cacheKey(env.field || key, env.indices)}, ${dec}.bytes()?, &${args}, ${enc}); }`
      );
    else setup.push(`let _ = ${enc};`);
    setup.push(`let mut ${sub}_v = ${env.rv}.sub_space(&${dec});`, `let ${sub} = &mut ${sub}_v;`);
    return { setup, sub };
  }

  // ─── Fields ────────────────────────────────────────────────────────────────

  private field(f: IrField, env: Env): void {
    const info = this.sm.byDecl.get(f)!;
    const rv = env.rv;
    const fs = tmp("fs");
    const isHiddenPtr = f.hidden && f.name.startsWith("_ptr_");
    // Views: spans of every field, with the read context there.
    if (this.scan) this.emit(`let ${fs} = ${rv}.pos;`);
    const r: FieldRead = {
      f,
      info,
      env,
      fenv: { ...env, field: f.name, elemPtr: this.isPtrTarget(f.name) },
      o: tmp("o"),
      target: info.conditional ? tmp("v") : info.local,
      ty: this.m.rustType(info.shape),
      ms: this.measured.has(f.name) ? sanitize(f.name) : undefined
    };
    const disp = strLit(fieldDisplayName(f.name));
    if (!this.scan && f.placement?.deferred) {
      // Deferred placed field (Rule 8): postpone target read until all inline members finish.
      const saved = this.out;
      const body: string[] = [];
      this.out = body;
      if (info.conditional) {
        const flag = tmp("def_flag");
        saved.push(`let mut ${flag} = false;`);
        this.emit(`${flag} = true;`);
        const dbody: string[] = [];
        this.out = dbody;
        this.placedRead({ ...r, target: "__dv" });
        this.checks(f.checks, info, "__dv", r.o, env);
        this.emit(`${info.local} = Some(__dv);`);
        this.out = saved;
        this.emit(`${flag} = true;`);
        this.deferred.push(`if ${flag} {`, ...indent(dbody), "}");
      } else {
        this.placedRead(r);
        this.checks(f.checks, info, r.target, r.o, env);
        this.out = saved;
        this.deferred.push(...body);
      }
      return;
    }
    let spanTarget = "None";
    if (f.virtual) this.virtualRead(r);
    else if (this.scan && f.from)
      this.emit(`let ${r.o} = ${rv}.pos;`, `let ${r.target}: ${r.ty} = Default::default();`);
    else if (this.scan && f.placement && !isHiddenPtr && !this.scanReadsNow(f))
      spanTarget = this.placeholderAt(r);
    else if (f.from) this.streamRead(r);
    else if (f.placement) spanTarget = this.placedRead(r);
    else spanTarget = this.inlineRead(r);
    if (this.scan) {
      const idx = this.fieldIndex.get(f)!;
      this.emit(
        `__spans[${idx}] = Some(yr::FieldSpan::of(${rv}, ${fs}, ${rv}.pos, ${spanTarget}, ${env.endian}));`
      );
    }
    // Placeholders (unread targets, codec regions, streams) can't be checked during scan.
    if (!(this.scan && this.m.lazyField(f) && !isHiddenPtr))
      this.checks(f.checks, info, r.target, r.o, env);
    if (info.conditional) this.emit(`${info.local} = Some(${r.target});`);
    void disp;
  }

  /** A virtual field: no bytes; the value is computed from earlier fields. */
  private virtualRead({ f, info, env, fenv, o, target, ty, ms }: FieldRead): void {
    const ctx = this.ctx(fenv);
    const disp = strLit(fieldDisplayName(f.name));
    const val = toStored(ctx, compile(ctx, f.virtual!.read), info.shape);
    this.emit(
      `let ${o} = ${env.rv}.pos;`,
      `let ${target}: ${ty} = (|| -> yr::Result<${ty}> { Ok(${val}) })().rf(${disp}, ${o})?;`
    );
    if (ms) this.emit(`o_${ms} = ${env.rv}.offset();`, `s_${ms} = 0;`);
  }

  /**
   * Scans: a placed scalar the struct's own reads use (`u8 k at $end - 1  u8 v[k]`, a union
   * argument) is read now, as the reads after it need its value; other targets stay placeholders.
   */
  private scanReadsNow(f: IrField): boolean {
    const t = effectiveLayers(this.m, f.type);
    if (t.layers.some(l => l.kind === "via")) return false;
    // a `@verify` or a measure of its bytes (`crc32(es)`) needs the target read
    if (this.measured.has(f.name)) return true;
    if (!this.readRefs.has(f.name)) return false;
    const k = t.inner.kind === "transform" ? t.inner.inner.kind : t.inner.kind;
    return k === "prim" || k === "dynInt" || k === "bool" || k === "enum";
  }

  /** Scans: a placed field's placeholder; returns its span's target address. */
  private placeholderAt({ f, info, env, o, target, ty, ms }: FieldRead): string {
    const rv = env.rv;
    const disp = strLit(fieldDisplayName(f.name));
    const pl = f.placement!;
    const ctx = this.ctx(env);
    const off = asInt(compile(ctx, pl.offset));
    const pt = tmp("pt");
    this.emit(`let ${o} = ${rv}.pos;`);
    if (pl.nullWhen) {
      const isNull = asBool(compile(ctx, pl.nullWhen));
      this.emit(
        `let ${pt}: Option<i128> = (|| -> yr::Result<Option<i128>> { if ${isNull} { Ok(None) } else { Ok(Some(${rv}.base as i128 + ${off})) } })().rf(${disp}, ${o})?;`,
        // a nullable target's placeholder is null exactly when the target is
        info.shape.k === "option"
          ? `let ${target}: ${ty} = ${pt}.map(|_| Default::default());`
          : `let ${target}: ${ty} = Default::default();`
      );
      if (ms)
        this.emit(`o_${ms} = match ${pt} { Some(__p) => __p - ${rv}.base as i128, None => 0 };`);
      return `${pt}.and_then(|__p| usize::try_from(__p).ok())`;
    }
    this.emit(
      `let ${pt}: i128 = (|| -> yr::Result<i128> { Ok(${rv}.base as i128 + ${off}) })().rf(${disp}, ${o})?;`,
      `let ${target}: ${ty} = Default::default();`
    );
    if (ms) this.emit(`o_${ms} = ${pt} - ${rv}.base as i128;`);
    return `usize::try_from(${pt}).ok()`;
  }

  /** A `from` field, read from its stream's bytes. */
  private streamRead({ f, info, env, fenv, o, target, ty, ms }: FieldRead): void {
    const rv = env.rv;
    const disp = strLit(fieldDisplayName(f.name));
    const sub = tmp("fr");
    const ssp = tmp("ssp");
    const inner = this.readType(f.type, { ...fenv, rv: sub });
    this.emit(
      `let ${o} = ${rv}.pos;`,
      `let ${ssp}: Rc<yr::Space> = ${this.stream(f, env)}.rf(${disp}, ${o})?;`,
      `let ${target}: ${ty} = { let mut ${sub}_v = ${rv}.sub_space(&${ssp}); let ${sub} = &mut ${sub}_v; (|| -> yr::Result<${ty}> { Ok(${boxed(info.shape, inner)}) })() }.rf(${disp}, ${o})?;`
    );
    if (ms) this.emit(`o_${ms} = 0;`, `s_${ms} = ${ssp}.len() as i128;`);
  }

  /** `follow` / `follow_keyed` (with `_ref` when `@ref`) for a placed `Rc` target at `addr`. */
  private followTargetExpr(
    targetType: IrType,
    targetShape: Shape,
    addr: string,
    env: Env,
    isRef: boolean
  ): string {
    const rv = env.rv;
    const p = tmp("p");
    const targetTy = this.ty(targetShape);
    if (this.wantScan) {
      const sv = tmp("sv");
      const windowed = isWindowedStruct(targetType);
      return `{ let __ad: i128 = ${addr}; if __ad < 0 || __ad > ${rv}.target_end(__ad.min(usize::MAX as i128) as usize) as i128 { return Err(yr::YaffleError::eof(${rv}.pos, format!("pointer target 0x{:x} is outside the region", __ad))); } let ${sv} = (${rv}.pos, ${rv}.end, ${rv}.index, ${rv}.array_count, ${rv}.max_end); ${rv}.end = ${rv}.target_end(__ad as usize); ${rv}.pos = __ad as usize; ${rv}.index = None; ${rv}.array_count = None; ${windowed ? `${rv}.window_target(true); ` : ""}let __x = ${this.readType(targetType, env)}; ${windowed ? `${rv}.window_target(false); ` : ""}let __end_pos = ${rv}.pos; ${rv}.last_target_end = __end_pos; ${rv}.pos = ${sv}.0; ${rv}.end = ${sv}.1; ${rv}.index = ${sv}.2; ${rv}.array_count = ${sv}.3; ${rv}.max_end = if ${isRef} { ${sv}.4 } else { ${sv}.4.max(${rv}.max_end).max(__end_pos) }; Rc::new(__x) }`;
    }
    const stub =
      targetShape.k === "struct" && this.m.identStructs.has(targetShape.id)
        ? `Some((${strLit(this.m.struct(targetShape.id).name)}, |__i: yr::Ident| ${targetTy} { __id: __i, ..Default::default() }))`
        : "None";
    let tx: IrType = targetType;
    while (tx.kind === "layered" || tx.kind === "transform") tx = tx.inner;
    const ctx = this.ctx(env);
    const parts: string[] = [];
    if (
      (tx.kind === "array" || tx.kind === "bytes" || tx.kind === "string") &&
      tx.length.kind === "count"
    )
      parts.push(asInt(compile(ctx, tx.length.expr)));
    if (tx.kind === "struct") parts.push(...this.structIdParts(tx, env));
    const read = `|${p}| Ok(${this.readType(targetType, { ...env, rv: p })})`;
    const fn = parts.length
      ? isRef
        ? "follow_keyed_ref"
        : "follow_keyed"
      : isRef
        ? "follow_ref"
        : "follow";
    return parts.length
      ? `${rv}.${fn}::<${targetTy}>(${addr}, ${strLit(typeHash(targetType))}, &[${parts.join(", ")}], ${stub}, ${read})?`
      : `${rv}.${fn}::<${targetTy}>(${addr}, ${strLit(typeHash(targetType))}, ${stub}, ${read})?`;
  }

  /** A field `at` an offset, read there (the position is kept). Returns scan target expr. */
  private placedRead({ f, info, env, fenv, o, target, ty, ms }: FieldRead): string {
    const rv = env.rv;
    const disp = strLit(fieldDisplayName(f.name));
    const pl = f.placement!;
    const isRef = pl.ownership === "ref";
    const isRc = this.isRcShape(info.shape);
    const ctx = this.ctx(env);
    const off = asInt(compile(ctx, pl.offset));
    const targetShape = this.m.shapeOfType(f.type, "", !isRc, false);
    const targetExpr = (addrVar: string) => {
      if (isRc) {
        const inner = this.followTargetExpr(f.type, targetShape, addrVar, fenv, isRef);
        return `{ let __ad = ${addrVar}; let __res = ${inner}; ${ms ? `o_${ms} = __ad - ${rv}.base as i128; s_${ms} = (${rv}.last_target_end as i128 - __ad).max(0);` : ""} __res }`;
      }
      const saved = tmp("sp");
      const at = tmp("at");
      const st = f.type.kind === "struct" ? f.type : undefined;
      const stubbed = (e: string): string => {
        if (!st || this.wantScan || !this.m.identStructs.has(st.struct)) return e;
        const sn = this.m.struct(st.struct).name;
        const parts = this.structIdParts(st, fenv).join(", ");
        return `match ${rv}.stub_here(${strLit(sn)}, &[${parts}]) { Some(__i) => ${this.ty(this.m.shapeOfType(st, "", false))} { __id: __i, ..Default::default() }, None => ${e} }`;
      };
      const windowed = isWindowedStruct(f.type);
      const valTy = this.ty(targetShape);
      const readIt = `(|| -> yr::Result<${valTy}> { Ok(${boxed(targetShape, stubbed(this.readType(f.type, fenv)))}) })()`;
      return `{ let ${saved} = ${rv}.enter_rel(${addrVar} - ${rv}.base as i128).rf(${disp}, ${rv}.pos)?; let ${at} = ${rv}.pos; ${ms ? `o_${ms} = ${rv}.offset();` : ""} let __res = ${windowed ? `{ ${rv}.window_target(true); let __x = ${readIt}; ${rv}.window_target(false); __x }` : readIt}.map_err(|e| ${rv}.past_end(${at}, e)).rf(${disp}, ${at})?; ${ms ? `s_${ms} = (${rv}.pos - ${at}) as i128;` : ""} ${rv}.leave_target(${saved}, ${isRef}); __res }`;
    };
    const ad = tmp("ad");
    this.emit(`let ${o} = ${rv}.pos;`);
    if (pl.nullWhen) {
      const isNull = asBool(compile(ctx, pl.nullWhen));
      const nullVal = pl.emptyIsNull
        ? isRc
          ? `Rc::new(<${this.ty(targetShape)}>::default())`
          : "Default::default()"
        : "None";
      this.emit(
        `let ${ad}: Option<i128> = (|| -> yr::Result<Option<i128>> { if ${isNull} { Ok(None) } else { Ok(Some(${rv}.base as i128 + ${off})) } })().rf(${disp}, ${o})?;`,
        `let ${target}: ${ty} = match ${ad} {`,
        `    None => { ${ms ? `o_${ms} = 0; s_${ms} = 0; ` : ""}${nullVal} }`,
        `    Some(__addr) => {`,
        // (an inline target adds the field to error paths itself)
        `        let __v = (|| -> yr::Result<_> { Ok(${targetExpr("__addr")}) })()${isRc ? `.rf(${disp}, ${o})` : ""}?;`,
        `        ${pl.emptyIsNull ? "__v" : "Some(__v)"}`,
        "    }",
        "};"
      );
      return `${ad}.and_then(|__p| usize::try_from(__p).ok())`;
    }
    this.emit(
      `let ${ad}: i128 = (|| -> yr::Result<i128> { Ok(${rv}.base as i128 + ${off}) })().rf(${disp}, ${o})?;`,
      `let ${target}: ${ty} = (|| -> yr::Result<${ty}> { Ok(${targetExpr(ad)}) })()${isRc ? `.rf(${disp}, ${o})` : ""}?;`
    );
    return `usize::try_from(${ad}).ok()`;
  }

  /** A field read at the position (leading padding first); returns its span's target address. */
  private inlineRead({ f, info, env, fenv, o, target, ty, ms }: FieldRead): string {
    const rv = env.rv;
    const disp = strLit(fieldDisplayName(f.name));
    // Leading alignment and padding come before the field's measured span.
    const { inner, layers } = effectiveLayers(this.m, f.type);
    const { leading, rest } = splitLeading(layers);
    if (leading.length > 0) {
      const pads = leading.map(l =>
        l.kind === "align"
          ? this.alignRead(l, env)
          : this.padRead(l as Extract<IrLayer, { kind: "padBefore" }>, env)
      );
      this.emit(
        `{ let __lp = ${rv}.pos; (|| -> yr::Result<()> { ${pads.join(" ")} Ok(()) })().rf(${disp}, __lp)?; }`
      );
    }
    this.emit(`let ${o} = ${rv}.pos;`);
    if (ms) this.emit(`o_${ms} = ${rv}.offset();`);
    this.emit(
      `let ${target}: ${ty} = (|| -> yr::Result<${ty}> { Ok(${boxed(info.shape, this.layered(inner, rest, fenv))}) })().rf(${disp}, ${o})?;`
    );
    if (ms) this.emit(`s_${ms} = (${rv}.pos - ${o}) as i128;`);
    return "None";
  }

  /** Views: statements checking a field read on demand (`place` holds the value). */
  checkCode(f: IrField, place: string, o: string, env: Env): string[] {
    const info = this.sm.byDecl.get(f)!;
    const saved = this.out;
    const out: string[] = [];
    this.out = out;
    this.checks(f.checks, info, place, o, env);
    this.out = saved;
    return out;
  }

  /** Views: a `from` field read at the reader's position (the stream is built and kept). */
  fromRead(f: IrField, env: Env): string {
    const info = this.sm.byDecl.get(f)!;
    const ty = this.m.rustType(info.shape);
    const sub = tmp("fr");
    const ssp = tmp("ssp");
    const inner = this.readType(f.type, { ...env, rv: sub, field: f.name });
    return `{ let ${ssp}: Rc<yr::Space> = ${this.stream(f, env)}?; let mut ${sub}_v = ${env.rv}.sub_space(&${ssp}); let ${sub} = &mut ${sub}_v; let __x: ${ty} = ${boxed(info.shape, inner)}; __x }`;
  }

  private checks(
    checks: IrField["checks"],
    info: FieldInfo,
    place: string,
    o: string,
    env: Env
  ): void {
    const disp = strLit(fieldDisplayName(info.name));
    const zeroSelf = info.ir?.zeroSelf;
    for (const c of checks) {
      if (c.deferred) {
        // `@verify`: once all members (and `@base` `max_end`) are resolved.
        const at = info.conditional ? "(*__vf)" : place;
        const ctx = this.ctx(env, { place: at, shape: info.shape }, zeroSelf);
        const cond = asBool(compile(ctx, c.expr));
        const check = `if !${cond} { return Err(yr::check_failed(${info.conditional ? `${env.rv}.pos` : o}, ${strLit(c.message)}).in_field(${disp})); }`;
        this.verifyChecks.push(
          info.conditional ? `if let Some(__vf) = &${info.local} { ${check} }` : check
        );
        continue;
      }
      const ctx = this.ctx(env, { place, shape: info.shape }, zeroSelf);
      const cond = asBool(compile(ctx, c.expr));
      const guard = c.strictOnly ? `${env.rv}.strict && !${cond}` : `!${cond}`;
      this.emit(
        `if ${guard} { return Err(yr::check_failed(${o}, ${strLit(c.message)}).in_field(${disp})); }`
      );
    }
  }

  private bits(b: IrBits, env: Env): void {
    const pi = primInfo(b.storage);
    const u = tmp("u");
    const o = tmp("o");
    const first = b.fields.find(f => f.name !== null)?.name ?? "bits";
    this.emit(`let ${o} = ${env.rv}.pos;`);
    this.emit(
      `let ${u}: u64 = ${env.rv}.uint(${pi.bytes}, ${endianCode(b.endian, env.endian)}).rf(${strLit(first)}, ${o})?;`
    );
    for (const bf of b.fields) {
      const mask =
        bf.width >= 64 ? "u64::MAX" : `0x${((1n << BigInt(bf.width)) - 1n).toString(16)}u64`;
      const raw = `((${u} >> ${bf.shift}) & ${mask})`;
      if (bf.name === null) {
        this.emit(
          `if ${env.rv}.strict && ${raw} != 0 { return Err(yr::YaffleError::check(${o}, "reserved bits are not zero")); }`
        );
        continue;
      }
      const info = this.sm.byDecl.get(bf)!;
      const target = info.conditional ? tmp("v") : info.local;
      const ty = this.m.rustType(info.shape);
      /** The bits as a value of the plain type `t` (Rust type `rt`). */
      const plain = (t: IrType, rt: string): string => {
        if (t.kind === "layered") return plain(t.inner, rt);
        if (t.kind === "bool") return `(${raw} != 0)`;
        if (t.kind === "enum") {
          const en = this.m.enum(t.enum);
          const st = en.storage;
          const rawT =
            st.k === "int" && st.signed
              ? `(yr::prim::sign_extend(${raw}, ${bf.width}) as ${st.rust})`
              : `(${raw} as ${this.m.rustType(st)})`;
          return `${en.name}::from_raw(${rawT}).ok_or_else(|| yr::YaffleError::check(${o}, "not a member of ${en.name}").in_field(${strLit(bf.name!)}))?`;
        }
        if (t.kind === "prim") {
          const pinfo = primInfo(t.prim);
          return pinfo.signed
            ? `(yr::prim::sign_extend(${raw}, ${bf.width}) as ${rt})`
            : `(${raw} as ${rt})`;
        }
        throw new BackendError(`unsupported bitfield type ${t.kind}`);
      };
      const t = bf.type.kind === "layered" ? bf.type.inner : bf.type;
      let val: string;
      if (t.kind === "transform") {
        // `as` on a bit field: the bits are the inner type's value, then `read` applies.
        const it = tmp("it");
        const innerShape = this.m.shapeOfType(t.inner, "");
        const innerTy = this.m.rustType(innerShape);
        const ctx = this.ctx(env, { place: it, shape: innerShape });
        const v = toStored(ctx, compile(ctx, t.read), this.m.shapeOfValue(t.valueType, ""));
        val = t.write
          ? `{ let ${it}: ${innerTy} = ${plain(t.inner, innerTy)}; ${v} }`
          : `{ let ${it}: ${innerTy} = ${plain(t.inner, innerTy)}; yr::OneWay { value: ${v}, raw: ${it} } }`;
      } else val = plain(t, ty);
      this.emit(`let ${target}: ${ty} = ${val};`);
      this.checks(bf.checks, info, target, o, env);
      if (info.conditional) this.emit(`${info.local} = Some(${target});`);
    }
  }

  private streamBytes(st: IrStreamExpr, env: Env): string {
    switch (st.kind) {
      case "field": {
        const f = fieldAt(this.sm, st.field, env.scope ?? []);
        if (!f) throw new BackendError(`unknown stream field ${st.field}`);
        return `${localPlace(f, f.conditional)}.clone()`;
      }
      case "each": {
        const f = fieldAt(this.sm, st.array, env.scope ?? []);
        if (!f || f.shape.k !== "array" || f.shape.elem.k !== "struct")
          throw new BackendError(`stream ${st.array}[*] is not an array of structs`);
        const esm = this.m.struct(f.shape.elem.id);
        const ef = esm.fields.get(st.field);
        if (!ef) throw new BackendError(`${esm.name} has no field ${st.field}`);
        return `${localPlace(f, f.conditional)}.iter().flat_map(|__e| __e.${ef.ident}.iter().copied()).collect()`;
      }
    }
  }

  // ─── Types (expressions) ───────────────────────────────────────────────────

  readType(t: IrType, env: Env): string {
    const { inner, layers } = effectiveLayers(this.m, t);
    return this.layered(inner, layers, env);
  }

  private layered(inner: IrType, layers: IrLayer[], env: Env): string {
    if (layers.length === 0) return this.plain(inner, env);
    const l = layers[layers.length - 1]!;
    const rest = layers.slice(0, -1);
    const rv = env.rv;
    const ctx = this.ctx(env);
    const v = tmp("lv");
    switch (l.kind) {
      case "align":
        return `{ ${this.alignRead(l, env)} ${this.layered(inner, rest, env)} }`;
      case "padBefore":
        return `{ ${this.padRead(l, env)} ${this.layered(inner, rest, env)} }`;
      case "padAfter":
        return `{ let ${v} = ${this.layered(inner, rest, env)}; ${this.padRead(l, env)} ${v} }`;
      case "alignEnd":
        return `{ let ${v} = ${this.layered(inner, rest, env)}; ${this.alignRead(l, env)} ${v} }`;
      case "size": {
        const e = tmp("e");
        const fill = l.fill ? this.fill(l.fill, env) : "yr::Fill::Byte(0)";
        return `{ let ${e} = ${rv}.narrow(yr::int::len(${asInt(compile(ctx, l.size))})?)?; let ${v} = ${this.layered(inner, rest, env)}; ${rv}.close_window(${e}, ${fill}, ${this.check(l, env)})?; ${v} }`;
      }
      case "endian": {
        const e = tmp("en");
        return `{ let ${e} = ${compile(ctx, l.value).code}; ${this.layered(inner, rest, { ...env, endian: e })} }`;
      }
      case "strict": {
        const s = tmp("st");
        return `{ let ${s} = ${rv}.strict; ${rv}.strict = true; let ${v} = ${this.layered(inner, rest, env)}; ${rv}.strict = ${s}; ${v} }`;
      }
      case "via": {
        const codec = this.m.extern(l.codec);
        // (a field whose value the struct's reads use is decoded now)
        const used = env.field !== undefined && this.valueRefs.has(env.field);
        if (this.scan && codec.kind === "codec" && !codec.streaming && !used) {
          // Scans don't decode: the region is the window [pos, end), read on demand.
          return `{ ${rv}.need(0)?; ${rv}.pos = ${rv}.end; Default::default() }`;
        }
        const { setup, sub } = this.viaSetup(l, rest, env, "value");
        return `{ ${setup.join(" ")} let ${v} = ${this.layered(inner, rest, { ...env, rv: sub })}; ${v} }`;
      }
    }
  }

  /** A length or count (`usize`). */
  lengthOf(e: IrExpr, env: Env): string {
    return `yr::int::len(${asInt(compile(this.ctx(env), e))})?`;
  }

  /** A `from` field's stream: its bytes as a region keyed by the field (views keep it). */
  private stream(f: IrField, env: Env): string {
    const tag = strLit(`${this.sm.ir.id}.${f.name}`);
    // (and by the struct value: two values of a struct may start at one position)
    const parts = this.sm.params.flatMap(p => identityPart(p, p.v) ?? []).join(", ");
    return `${env.rv}.stream(yr::view::tag_of(yr::view::tag(${tag}), &[${parts}]), || -> yr::Result<Vec<u8>> { Ok(${this.streamBytes(f.from!.stream, env)}) })`;
  }

  private plain(t: IrType, env: Env): string {
    const rv = env.rv;
    switch (t.kind) {
      case "prim":
        return readPrim(rv, t.prim, endianCode(t.endian, env.endian));
      case "dynInt": {
        const w = asInt(compile(this.ctx(env), t.width));
        return `${rv}.${t.signed ? "dyn_sint" : "dyn_uint"}(${w}, ${endianCode(t.endian, env.endian)})?`;
      }
      case "bool":
        return `${rv}.bool()?`;
      case "string": {
        const len =
          t.length.kind === "count"
            ? `yr::StrLen::${t.exact ? "Exact" : "Count"}(${this.lengthOf(t.length.expr, env)})`
            : t.length.kind === "until"
              ? `yr::StrLen::Until(yr::int::to::<u64>(${asInt(compile(this.ctx(env), t.length.terminator))})?)`
              : `yr::StrLen::${t.exact ? "RestExact" : "Rest"}(${t.length.kind === "rest" && t.length.reserveEnd ? `${t.length.reserveEnd}usize` : "0"})`;
        return `${rv}.string(${encodingRust(t.encoding)}, ${endianCode(t.endian, env.endian)}, ${len})?`;
      }
      case "bytes":
        if (t.length.kind === "count") return `${rv}.bytes(${this.lengthOf(t.length.expr, env)})?`;
        if (t.length.kind === "until") {
          const term = `yr::int::to::<u8>(${asInt(compile(this.ctx(env), t.length.terminator))})?`;
          return `${rv}.bytes_until(${term})?`;
        }
        if (t.length.kind === "untilPredicate") {
          const b = tmp("b");
          const x = tmp("x");
          const p = tmp("up");
          const pred = asBool(
            compile(
              this.ctx(env, { place: x, shape: { k: "int", rust: "u8", bits: 8, signed: false } }),
              t.length.predicate
            )
          );
          return `{ let mut ${b}: Vec<u8> = Vec::new(); loop { let ${x} = ${rv}.u8()?; let ${p} = ${pred}; ${b}.push(${x}); if ${p} { break; } } ${b} }`;
        }
        if (t.length.kind === "while") {
          const b = tmp("b");
          const i = tmp("i");
          const si = tmp("si");
          const cond = asBool(compile(this.ctx(env), t.length.condition));
          return `{ let mut ${b}: Vec<u8> = Vec::new(); let ${si} = ${rv}.index; for ${i} in 0usize.. { ${rv}.index = Some(${i}); if !${cond} { break; } ${b}.push(${rv}.u8()?); } ${rv}.index = ${si}; ${b} }`;
        }
        return `${rv}.bytes_rest(${t.length.reserveEnd ? `${t.length.reserveEnd}usize` : "0"})?`;
      case "array":
        return this.array(t, env);
      case "struct": {
        const sm = this.m.struct(t.struct);
        const ctx = this.ctx(env);
        const args = sm.params.map((p, i) => {
          const a = t.args[i];
          if (!a) throw new BackendError(`missing argument ${p.ir.name} for ${sm.name}`);
          return toParamValue(ctx, compile(ctx, a), p.shape);
        });
        if (this.wantScan)
          return `${sm.name}::scan_body(${rv}${args.map(a => ", " + a).join("")})?`;
        if (this.scan)
          return `${sm.name}::scan_body(${rv}${args.map(a => ", " + a).join("")})?.value`;
        return `${sm.name}::read_body(${rv}${args.map(a => ", " + a).join("")})?`;
      }
      case "enum": {
        const en = this.m.enum(t.enum);
        const raw = tmp("raw");
        const at = tmp("at");
        const st = en.ir.storage;
        return `{ let ${at} = ${rv}.pos; let ${raw} = ${readPrim(rv, st, endianCode(t.endian, env.endian))}; ${en.name}::from_raw(${raw}).ok_or_else(|| yr::YaffleError::check(${at}, format!("{} is not a member of ${en.name}", ${raw})))? }`;
      }
      case "extern": {
        const ex = this.m.extern(t.extern);
        if (ex.kind !== "type") throw new BackendError(`${ex.name} is not an extern type`);
        const path = this.m.externPath(t.extern);
        const ctx = this.ctx(env);
        const args = tmp("args");
        const at = tmp("at");
        const b = tmp("b");
        const fixed = ex.fixedSize !== undefined ? `Some(${ex.fixedSize})` : "None";
        return `{ let ${at} = ${rv}.pos; let ${args}: Vec<yr::Arg> = vec![${t.args.map((a, i) => codecArg(compile(ctx, a), ex.params[i]?.type.kind)).join(", ")}]; let ${b} = ${rv}.extern_bytes(|__x| yr::ExternType::size(&${path}, __x, &${args}), ${fixed})?; yr::ExternType::read(&${path}, ${b}, &${args}).map_err(|__m| yr::YaffleError::at(yr::ErrorCode::Codec, ${at}, __m))? }`;
      }
      case "union": {
        const u = this.m.unionFor(t, "");
        const lbl = tmp("u").replace("__", "'");
        const snap = tmp("snap");
        const errs = tmp("errs");
        const parts = u.variants.map(v => {
          const ty = this.ty(v.shape.k === "box" ? v.shape.inner : v.shape);
          return `match (|| -> yr::Result<${ty}> { Ok(${this.readType(v.type, env)}) })() { Ok(__x) => break ${lbl} ${u.name}::${v.name}(${v.shape.k === "box" ? "Box::new(__x)" : "__x"}), Err(__e) => { ${errs}.push((${strLit(v.irName)}.to_string(), __e)); ${rv}.restore(${snap}); } }`;
        });
        return `${lbl}: { let ${snap} = ${rv}.snapshot(); let mut ${errs}: Vec<(String, yr::YaffleError)> = Vec::new(); ${parts.join(" ")} return Err(yr::union_error(${rv}.pos, ${errs})); }`;
      }
      case "transform": {
        const it = tmp("it");
        const innerShape = this.m.shapeOfType(t.inner, "");
        const innerTy = this.m.rustType(innerShape);
        const ctx = this.ctx(env, { place: it, shape: innerShape });
        const valShape = this.m.shapeOfValue(t.valueType, "");
        const val = toStored(ctx, compile(ctx, t.read), valShape);
        if (t.write) return `{ let ${it}: ${innerTy} = ${this.readType(t.inner, env)}; ${val} }`;
        return `{ let ${it}: ${innerTy} = ${this.readType(t.inner, env)}; yr::OneWay { value: ${val}, raw: ${it} } }`;
      }
      case "layered":
        return this.readType(t, env);
    }
  }

  private array(t: Extract<IrType, { kind: "array" }>, env: Env): string {
    const rv = env.rv;
    const a = tmp("a");
    const i = tmp("i");
    const si = tmp("si");
    const sc = tmp("sc");
    const ep = t.elementPlacement;
    const isRc = Boolean(env.elemPtr || ep?.ownership === "ref");
    const isNull = ep?.nullWhen !== undefined && !ep.emptyIsNull;
    const rawElemShape = this.m.shapeOfType(t.element, "", !isRc, false);
    const wrappedShape: Shape = ep
      ? isNull
        ? { k: "option", inner: isRc ? { k: "rc", inner: rawElemShape } : rawElemShape }
        : isRc
          ? { k: "rc", inner: rawElemShape }
          : rawElemShape
      : rawElemShape;
    const elemTy = this.ty(wrappedShape);
    const selfRef = arraySelfRefs(t, env.field);
    // `elementSizes(arr)` in the elements: the bytes of each element read so far
    const sizes =
      selfRef && !env.selfArray && usesElementSizes(t, env.field) ? tmp("z") : undefined;
    if (sizes && ep) throw new BackendError("elementSizes() needs inline elements");
    const eenv: Env = {
      ...env,
      indices: [...env.indices, i],
      elemPtr: false,
      selfArray:
        selfRef && env.field && !env.selfArray
          ? {
              name: env.field,
              // views scan struct elements (`yr::Scan`): expressions see their values
              local:
                this.wantScan && wrappedShape.k === "struct"
                  ? `(${a}.iter().map(|__s| __s.value.clone()).collect::<Vec<${this.m.rustType(wrappedShape)}>>())`
                  : a,
              elemShape: wrappedShape,
              ...(sizes ? { sizes } : {})
            }
          : env.selfArray
    };
    const ectx = this.ctx(eenv);
    const pre = `let mut ${a}: Vec<${elemTy}> = Vec::new(); let ${si} = ${rv}.index; let ${sc} = ${rv}.array_count;${sizes ? ` let mut ${sizes}: Vec<i128> = Vec::new();` : ""}`;
    const post = `${rv}.index = ${si}; ${rv}.array_count = ${sc}; ${a}`;
    if (ep) {
      const isRef = ep.ownership === "ref";
      const readVal = (targetEnv: Env, targetIdx: string): string => {
        const off = asInt(compile(this.ctx(targetEnv), ep.offset));
        const resCheck =
          t.length.kind === "rest"
            ? `if ${off} >= ${rv}.end_rel()${t.length.reserveEnd ? ` - ${t.length.reserveEnd}_i128` : ""} { break; }`
            : "";
        const ad = tmp("ad");
        const readOne = (): string => {
          if (this.scan && !this.wantScan && isRc) {
            return `Rc::new(<${this.ty(rawElemShape)}>::default())`;
          }
          if (isRc) {
            return this.followTargetExpr(t.element, rawElemShape, ad, targetEnv, isRef);
          }
          const sp = tmp("sp");
          const valTy = this.ty(rawElemShape);
          const inner = `(|| -> yr::Result<${valTy}> { Ok(${this.readType(t.element, targetEnv)}) })()`;
          return `{ let ${sp} = ${rv}.enter_rel(${ad} - ${rv}.base as i128).ri(${targetIdx})?; let __el = ${inner}.ri(${targetIdx})?; ${rv}.leave_target(${sp}, ${isRef}); __el }`;
        };
        if (ep.nullWhen) {
          const isNullExpr = asBool(compile(this.ctx(targetEnv), ep.nullWhen));
          const nullVal = ep.emptyIsNull
            ? isRc
              ? `Rc::new(<${this.ty(rawElemShape)}>::default())`
              : "Default::default()"
            : "None";
          return `{ if ${isNullExpr} { ${nullVal} } else { let ${ad} = ${rv}.base as i128 + ${off}; ${resCheck} let __el = ${readOne()}; ${ep.emptyIsNull ? "__el" : "Some(__el)"} } }`;
        }
        return `{ let ${ad} = ${rv}.base as i128 + ${off}; ${resCheck} ${readOne()} }`;
      };
      if (t.length.kind === "count") {
        const n = tmp("n");
        return `{ let ${n} = ${this.lengthOf(t.length.expr, env)}; ${pre} ${rv}.array_count = Some(${n}); for ${i} in 0..${n} { ${rv}.index = Some(${i}); let __v = ${readVal(eenv, i)}; ${a}.push(__v); } ${post} }`;
      }
      if (t.length.kind === "rest") {
        return `{ ${pre} ${rv}.array_count = None; for ${i} in 0usize.. { ${rv}.index = Some(${i}); let __v = ${readVal(eenv, i)}; ${a}.push(__v); } ${post} }`;
      }
      if (t.length.kind === "while") {
        const cond = asBool(compile(ectx, t.length.condition));
        return `{ ${pre} ${rv}.array_count = None; for ${i} in 0usize.. { ${rv}.index = Some(${i}); if !${cond} { break; } let __v = ${readVal(eenv, i)}; ${a}.push(__v); } ${post} }`;
      }
      if (t.length.kind === "until") {
        const term = compile(this.ctx(env), t.length.terminator);
        const x = tmp("x");
        const innerPlace = isNull ? `${x}.as_ref()` : x;
        const eq = eqExpr(load(innerPlace, rawElemShape), term);
        return `{ ${pre} ${rv}.array_count = None; for ${i} in 0usize.. { ${rv}.index = Some(${i}); let ${x}: ${elemTy} = ${readVal(eenv, i)}; if ${eq} { break; } ${a}.push(${x}); } ${post} }`;
      }
      const x = tmp("x");
      const itPlace = this.wantScan && rawElemShape.k === "struct" ? `${x}.value` : x;
      const stop = asBool(
        compile(this.ctx(eenv, { place: itPlace, shape: rawElemShape }), t.length.predicate)
      );
      return `{ ${pre} ${rv}.array_count = None; for ${i} in 0usize.. { ${rv}.index = Some(${i}); let ${x}: ${elemTy} = ${readVal(eenv, i)}; let __stop = ${stop}; ${a}.push(${x}); if __stop { break; } } ${post} }`;
    }
    const rawElemTy = this.ty(rawElemShape);
    const read1 = `(|| -> yr::Result<${rawElemTy}> { Ok(${this.readType(t.element, eenv)}) })().ri(${i})?`;
    const elem = sizes
      ? `{ let __p = ${rv}.pos; let __e = ${read1}; ${sizes}.push((${rv}.pos - __p) as i128); __e }`
      : read1;
    switch (t.length.kind) {
      case "count": {
        const n = tmp("n");
        return `{ let ${n} = ${this.lengthOf(t.length.expr, env)}; ${pre} ${rv}.array_count = Some(${n}); ${a}.reserve(${n}.min(1 << 16)); for ${i} in 0..${n} { ${rv}.index = Some(${i}); ${a}.push(${elem}); } ${post} }`;
      }
      case "until": {
        const term = compile(this.ctx(env), t.length.terminator);
        const x = tmp("x");
        const eq = eqExpr(load(x, rawElemShape), term);
        return `{ ${pre} ${rv}.array_count = None; let mut ${i}: usize = 0; loop { ${rv}.index = Some(${i}); let ${x}: ${rawElemTy} = ${elem}; if ${eq} { break; } ${a}.push(${x}); ${i} += 1; } ${post} }`;
      }
      case "rest": {
        if (t.length.reserveEnd) {
          const res = tmp("res");
          const avail = tmp("av");
          const rw = tmp("rw");
          return `{ let ${res}: usize = ${t.length.reserveEnd}; let ${avail} = ${rv}.end.saturating_sub(${rv}.pos); if ${avail} < ${res} { return Err(yr::YaffleError::eof(${rv}.pos, format!("need {} trailing bytes at 0x{:x}, only {} left", ${res}, ${rv}.pos, ${avail}))); } let ${rw} = ${rv}.narrow(${avail} - ${res})?; ${pre} ${rv}.array_count = None; let mut ${i}: usize = 0; while ${rv}.pos < ${rv}.end { ${rv}.index = Some(${i}); ${a}.push(${elem}); ${i} += 1; } ${rv}.end = ${rw}; ${post} }`;
        }
        return `{ ${pre} ${rv}.array_count = None; let mut ${i}: usize = 0; while ${rv}.pos < ${rv}.end { ${rv}.index = Some(${i}); ${a}.push(${elem}); ${i} += 1; } ${post} }`;
      }
      case "while": {
        const cond = asBool(compile(ectx, t.length.condition));
        return `{ ${pre} ${rv}.array_count = None; let mut ${i}: usize = 0; loop { ${rv}.index = Some(${i}); if !${cond} { break; } ${a}.push(${elem}); ${i} += 1; } ${post} }`;
      }
      case "untilPredicate": {
        // Stop after the first element satisfying the predicate (`it` = that element).
        const x = tmp("x");
        const itPlace = this.wantScan && rawElemShape.k === "struct" ? `${x}.value` : x;
        const stop = asBool(
          compile(this.ctx(eenv, { place: itPlace, shape: rawElemShape }), t.length.predicate)
        );
        return `{ ${pre} ${rv}.array_count = None; let mut ${i}: usize = 0; loop { ${rv}.index = Some(${i}); let ${x}: ${rawElemTy} = ${elem}; let __stop = ${stop}; ${a}.push(${x}); if __stop { break; } ${i} += 1; } ${post} }`;
      }
    }
  }

  /** The identity parts of a struct type's arguments (see `identityPart`), evaluated in `env`. */
  private structIdParts(t: Extract<IrType, { kind: "struct" }>, env: Env): string[] {
    const ctx = this.ctx(env);
    return this.m.struct(t.struct).params.flatMap((pm, i) => {
      const a = t.args[i];
      return (a && identityPart(pm, toParamValue(ctx, compile(ctx, a), pm.shape))) ?? [];
    });
  }
}

export function readPrim(rv: string, p: string, e: string): string {
  switch (p) {
    case "u8":
      return `${rv}.u8()?`;
    case "i8":
      return `${rv}.i8()?`;
    case "u16":
    case "i16":
    case "u32":
    case "i32":
    case "u64":
    case "i64":
    case "f16":
    case "f32":
    case "f64":
      return `${rv}.${p}(${e})?`;
    case "u24":
      return `(${rv}.uint(3, ${e})? as u32)`;
    case "i24":
      return `(${rv}.sint(3, ${e})? as i32)`;
    default: {
      const bits = Number(p.slice(1));
      return p.startsWith("i")
        ? `${rv}.sint(${bits / 8}, ${e})?`
        : `${rv}.uint(${bits / 8}, ${e})?`;
    }
  }
}

export function codecArg(c: CExpr, kind: string | undefined): string {
  switch (c.t.k) {
    case "int":
      return `yr::Arg::Int(${c.code})`;
    case "float":
      return `yr::Arg::Float(${c.code})`;
    case "bool":
      return `yr::Arg::Bool(${c.code})`;
    case "str":
      return `yr::Arg::Str(${c.code}.to_string())`;
    case "bytes":
      return `yr::Arg::Bytes(${c.code}.to_vec())`;
    case "endian":
      return `yr::Arg::Endian(${c.code})`;
    case "enum":
      return `yr::Arg::Int(${asInt(c)})`;
    default:
      throw new BackendError(`unsupported codec argument (${c.t.k}${kind ? ", " + kind : ""})`);
  }
}

/** Wraps a read value for a boxed (recursive) field. */
function boxed(s: Shape, code: string): string {
  return s.k === "box" ? `Box::new(${code})` : code;
}

/**
 * A struct argument as a part of a target's identity (`Blob(1)` and `Blob(2)` at one address are
 * different values): integers, bools, enums, endianness, and arrays of integers (hashed). Other
 * arguments are not compared.
 */
export function identityPart(p: ParamModel, code: string): string | undefined {
  switch (p.shape.k) {
    case "int":
    case "bool":
      return `((${code}) as i128)`;
    case "enum":
      return `((${code}).to_raw() as i128)`;
    case "endian":
      return `(matches!(${code}, yr::Endian::Be) as i128)`;
    case "bytes":
      return `yr::array_part(&(${code})[..])`;
    case "array":
      // arrays of integers (two values of a struct may start at one position, arrays apart)
      return p.shape.elem.k === "int" || p.shape.elem.k === "bool"
        ? `yr::array_part(&(${code})[..])`
        : undefined;
    default:
      return undefined;
  }
}

/** A struct target type with its own `@size` windows (which are part of its identity). */
export function isWindowedStruct(t: IrType): boolean {
  let x = t;
  while (x.kind === "layered") x = x.inner;
  return x.kind === "struct" && windowSizes(t).length > 0;
}

/** An owned copy of a reader parameter (for a view's stored arguments). */
export function ownedArg(p: ParamModel): string {
  const s = p.shape;
  if (s.k === "string") return `${p.v}.to_string()`;
  if (s.k === "bytes" || s.k === "array") return `${p.v}.to_vec()`;
  if (byReference(s)) return `(*${p.v}).clone()`;
  return s.k === "option" ? `${p.v}.cloned()` : p.v;
}

/** A stored (owned) argument passed back as a reader/writer parameter. */
export function argAsParam(p: ParamModel, place: string): string {
  const s = p.shape;
  if (s.k === "string") return `${place}.as_str()`;
  if (s.k === "bytes" || s.k === "array") return `${place}.as_slice()`;
  if (byReference(s)) return `&${place}`;
  return s.k === "option" ? `${place}.as_ref()` : place;
}

export function cacheKey(field: string, indices: string[]): string {
  if (indices.length === 0) return `${strLit(field)}.to_string()`;
  return `format!("${field.replace(/[{}"\\]/g, "_")}${indices.map(() => "/{}").join("")}", ${indices.join(", ")})`;
}
