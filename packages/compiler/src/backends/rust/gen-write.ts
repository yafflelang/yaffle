/** Writers: `write_body` per struct (docs/IR.md §3), relocation style on `yr::Writer`. */
import type {
  IrBitField,
  IrBits,
  IrExpr,
  IrField,
  IrFill,
  IrLayer,
  IrLayoutItem,
  IrMember,
  IrSwitch,
  IrStruct,
  IrType
} from "../../ir/index.ts";
import { blocksAround, someExpr, usesElementSizes, visitStruct, visitType } from "../../ir/walk.ts";
import { indent } from "./emit.ts";
import {
  asBool,
  asInt,
  compile,
  eqExpr,
  load,
  tmp,
  toParamValue,
  toStored,
  encodingRust,
  switchCaseCond,
  type CExpr,
  type ExprCtx,
  type FieldRef
} from "./expr.ts";
import { cacheKey, codecArg, endianCode, findParam, paramRef, typeHash } from "./gen-read.ts";
import {
  BackendError,
  allFields,
  allMembers,
  declInfo,
  fieldAt,
  fieldsAt,
  framesOf,
  inBranch,
  layoutExprs,
  measuredFields,
  memberExprs,
  effectiveLayers,
  endianVar,
  fieldAccess,
  fieldDisplayName,
  fieldPlace,
  intShape,
  literalInt,
  primInfo,
  splitLeading,
  structLayerCount,
  switchAccess,
  typeKey,
  walkExpr,
  type FieldInfo,
  type Frame,
  type Model,
  type Shape,
  type StructModel
} from "./model.ts";
import { sanitize, strLit } from "./names.ts";

type Level = number | "all";

interface Val {
  /** A place expression holding the stored value. */
  place: string;
  /** Borrowed from the input value (lives for `'a`). */
  input: boolean;
}

/** A member encoded ahead of time (`preEncode`), written later from its bytes. */
interface PreEncoded {
  /** The variable holding `(Rc<Vec<u8>>, Vec<yr::UnitId>)` (an `Option` of it with `cond`). */
  v: string;
  /** The `@size` layers written around the bytes, innermost first. */
  outer: IrLayer[];
  /** The number of layers inside them (encoded with the content). */
  innerLen: number;
  /** A conditional block's condition (a `bool` variable). */
  cond?: string;
  /** A field's value (for its checks). */
  val?: Val;
}

/** A write environment at the top of a struct (or root value). */
function topEnv(endian: string, field = "", key = ""): WEnv {
  return { endian, indices: [], field, inVia: false, slots: new Map(), levels: 0, key };
}

/**
 * Binds what a late closure captures: the position, `$index` and `$end` (the enclosing `@size`
 * window) where it was registered.
 */
const LATE_CAPTURES =
  "let __at = w.mark(); let __idx = w.index; let __cnt = w.array_count; let __end = w.end_at(); let _ = (__at, __idx, __cnt, __end);";

/** A check run after layout: `body` returns its errors; `pre` binds values captured now. */
function lateCheck(body: string, pre = "", root = false): string {
  const fn = root ? "late_check_root" : "late_check";
  return `{ ${pre}${LATE_CAPTURES} w.${fn}(Box::new(move |__r: &yr::Resolver| -> yr::Result<()> { ${body} Ok(()) }))?; }`;
}

interface WEnv {
  endian: string;
  indices: string[];
  field: string;
  /** Inside a codec's decoded side (marks there don't survive the sub-base). */
  inVia: boolean;
  /** Slots of the field being written: level → slot variable. */
  slots: Map<Level, string[]>;
  /** Number of layers of the field's type (level "all" = this). */
  levels: number;
  /** Scope key of the value being written (pointer placeables). */
  key: string;
  /** Value of a late derived field (closure body expression) instead of `val`. */
  late?: { field: FieldInfo; it?: ExprCtx["it"] };
  /** `$count` of the innermost array being written (a `usize` local). */
  count?: string;
  /** The bytes a `preEncode` field was encoded to ahead of time: written instead of its value. */
  raw?: string;
  /** The field whose own value (not an element) is being written, with its index depth. */
  self?: { field: string; depth: number };
  /** Inside the elements of array `name`: the sizes of the elements written so far. */
  selfSizes?: { name: string; local: string };
  /** Compiling the arguments of `self`'s struct type. */
  selfArgs?: boolean;
  /** Compiled outside a writer (views): positions, `$index` and measurements are errors. */
  noWriter?: boolean;
  /** The conditional branches being written (which declaration a field name means). */
  scope?: readonly Frame[] | undefined;
}

/** An expression that reads `$end`. */
function mentionsEnd(e: IrExpr): boolean {
  let hit = false;
  walkExpr(e, x => void (hit ||= x.kind === "builtinValue" && x.name === "end"));
  return hit;
}

/** A formula that uses `it` (normalizes the field's input). */
function usesIt(e: IrExpr): boolean {
  let hit = false;
  walkExpr(e, x => void (hit ||= x.kind === "it"));
  return hit;
}

/** Whether values of this type contain generated structs (written by reference, borrowed for 'a). */
function holdsStructs(t: IrType): boolean {
  switch (t.kind) {
    case "struct":
    case "union":
      return true;
    case "array":
      return holdsStructs(t.element);
    case "layered":
      return holdsStructs(t.inner);
    case "transform":
      return holdsStructs(t.inner);
    default:
      return false;
  }
}

export class WriteGen {
  private measured: Map<string, Set<Level>>;
  private slotVars = new Map<string, string>();
  /** Carrier fields of streams: the variable holding the piece (`&'a Vec<u8>`). */
  private sources = new Map<string, string>();
  /** Stream arrays whose elements were synthesized: the variable holding them (`&'a Vec<E>`). */
  private overrides = new Map<string, string>();
  /**
   * Read side (`sizeof`/`bytesof`/`encode` of an expression): the struct's fields the encoded
   * type refers to, as values the reader has (it has no `v`).
   */
  private readValues = new Map<string, string>();
  /**
   * A standalone encoding (generalized `sizeof`/`bytesof`/`encode`): the `$index`, `$count`
   * and lambda parameters of the expression that asked for it (`blocks[$index].key`).
   */
  callerScope: Pick<ExprCtx, "index" | "count" | "lambda" | "lambdaVals"> | undefined;
  private out: string[] = [];
  /** `zeroSelf` fields: zeroed (rank and up) when a formula of rank `rank` reads `bytesof(this)`. */
  private zeroFields: { name: string; rank: number }[];
  /** Members encoded ahead of time (`preEncode`): the variable holding `(bytes, units)`. */
  private preEncoded = new Map<IrMember, PreEncoded>();
  /** Lowered pointers (`T *p : S` → `_ptr_p` and `p`): the names of their targets. */
  private ptrNames: Set<string>;

  private m: Model;
  private sm: StructModel;
  constructor(m: Model, sm: StructModel) {
    this.m = m;
    this.sm = sm;
    this.measured = measuredFields([
      ...memberExprs(sm.ir.members, true),
      ...layoutExprs(sm.ir.layout ?? [])
    ]);
    this.ptrNames = new Set(
      allFields(sm.ir.members)
        .filter(f => f.hidden && f.name.startsWith("_ptr_"))
        .map(f => f.name.slice(5))
    );
    this.zeroFields = allFields(sm.ir.members)
      .filter(f => f.zeroSelf !== undefined)
      .map(f => ({ name: f.name, rank: f.zeroSelf! }));
    // `bytesof(this)` of a self-zeroing formula zeroes the bytes of the `zeroSelf` fields
    if (this.measured.has("$this"))
      for (const z of this.zeroFields) {
        const l = this.measured.get(z.name) ?? new Set<Level>();
        l.add("all");
        this.measured.set(z.name, l);
      }
    // A laid-out target's position is checked against its offset expression after layout.
    for (const f of allFields(sm.ir.members)) {
      const pl = f.placement;
      if (!pl || pl.fixed || pl.trailer || pl.ownership === "ref") continue;
      const l = this.measured.get(f.name) ?? new Set<Level>();
      l.add("all");
      this.measured.set(f.name, l);
    }
    for (const [f, levels] of this.measured) {
      for (const l of levels) this.slotVars.set(`${f}|${l}`, `m_${sanitize(f)}_${l}`);
    }
  }

  private slotVar(field: string, level: Level): string {
    const info = this.sm.fields.get(field);
    // IR layer indices count the use-site layers only.
    const n = info?.type
      ? effectiveLayers(this.m, info.type).layers.length - structLayerCount(this.m, info.type)
      : 0;
    const l: Level = level === n ? "all" : level;
    const v = this.slotVars.get(`${field}|${l}`) ?? this.slotVars.get(`${field}|${level}`);
    if (!v) throw new BackendError(`internal: no slot for ${field} level ${level}`);
    return v;
  }

  /**
   * `it` in an optional input's derive: where nothing measures the field, the input is required
   * (an INPUT error when it is left out).
   */
  private requiredIt(f: FieldInfo): ExprCtx["it"] {
    // (an extern integer type, `uleb128`, loads as its value)
    const int = f.shape.k === "int" || (f.shape.k === "extern" && f.shape.value.k === "int");
    if (f.input !== "optional" || !int) return undefined;
    const value = load("(*__x)", f.shape).code;
    const missing = `yr::YaffleError::input(${strLit(`missing required field ${f.name}`)})`;
    return {
      e: {
        code: `(match ${fieldAccess(f, "v").code} { Some(__x) => Ok(${value} as i128), None => Err(${missing}) }?)`,
        t: { k: "int" }
      }
    };
  }

  /** B4: `v` rebound to a copy whose field values get the members the input leaves out. */
  private emitMemberFills(s: IrStruct, env: WEnv): void {
    for (const f of s.members) {
      if (f.kind !== "field" || !f.memberFills?.length) continue;
      const holder = fieldAt(this.sm, f.name, []);
      if (!holder) continue;
      for (const fill of f.memberFills) {
        let t = effectiveLayers(this.m, f.type).inner;
        if (fill.each && t.kind === "array") t = effectiveLayers(this.m, t.element).inner;
        if (t.kind !== "struct") continue;
        const m = this.m.struct(t.struct).fields.get(fill.member);
        if (!m || m.shape.k !== "int") continue;
        const it = this.m.rustType(m.shape);
        const v = compile(this.ctx(env, "eager"), fill.value);
        if (!fill.each) {
          this.emit(
            `let v: &'a Self = if v.${holder.ident}.${m.ident}.is_none() { let __x: i128 = ${asInt(v)}; let mut __c = v.clone(); __c.${holder.ident}.${m.ident} = Some(yr::int::to::<${it}>(__x)?); w.arena()?.alloc(__c) } else { v };`
          );
          continue;
        }
        this.emit(
          `let v: &'a Self = if v.${holder.ident}.iter().any(|__e| __e.${m.ident}.is_none()) { let __vals: Vec<i128> = (${v.code}).iter().map(|__x| *__x as i128).collect(); let mut __c = v.clone(); for (__i, __e) in __c.${holder.ident}.iter_mut().enumerate() { if __e.${m.ident}.is_none() { if let Some(__x) = __vals.get(__i) { __e.${m.ident} = Some(yr::int::to::<${it}>(*__x)?); } } } w.arena()?.alloc(__c) } else { v };`
        );
      }
    }
  }

  /** Expression context in the write context (eager or late). */
  ctx(
    env: WEnv,
    mode: "eager" | "late",
    it?: ExprCtx["it"],
    visiting: Set<string> = new Set(),
    /** The `zeroSelf` rank of the formula being computed (`bytesof(this)` zeroes from it up). */
    zeroSelf?: number
  ): ExprCtx {
    const sm = this.sm;
    // `$index`: the innermost array of this struct being written (a loop variable, which late
    // closures capture), else the element index the caller set.
    const idx = env.indices[env.indices.length - 1];
    const ctx: ExprCtx = {
      ...(env.self && env.selfArgs ? { selfField: env.self.field } : {}),
      m: this.m,
      sm,
      mode,
      elementSizes: name => {
        if (env.selfSizes?.name !== name)
          throw new BackendError(`elementSizes(${name}) outside its array`);
        return env.selfSizes.local;
      },
      given: name => {
        const f = fieldAt(sm, name, env.scope ?? []);
        if (!f) throw new BackendError(`${sm.name} has no field ${name}`);
        return `${fieldAccess(f, "v").code}.is_some()`;
      },
      field: (name): FieldRef => {
        const f = fieldAt(sm, name, env.scope ?? []);
        if (!f) throw new BackendError(`${sm.name} has no field ${name}`);
        const rv = this.readValues.get(name);
        if (rv) return { kind: "place", place: rv, shape: f.shape };
        if (f.derive && f.input !== "required") {
          if (visiting.has(name))
            throw new BackendError(`${sm.name}.${name}: cyclic derived values`);
          const inner = this.ctx(env, mode, this.requiredIt(f), new Set([...visiting, name]));
          let e = compile(inner, f.derive);
          e = this.derivedValueView(f, e, inner);
          if (f.input === "optional") {
            const acc = fieldAccess(f, "v");
            const loaded = load("(*__x)", f.shape);
            // an integer array derived as i128s (`offsets(items)`): both sides as i128s
            if (
              (f.shape.k === "bytes" || f.shape.k === "array") &&
              e.t.k === "ref" &&
              e.t.shape.k === "array" &&
              e.t.shape.elem.k === "int"
            )
              return {
                kind: "expr",
                e: {
                  code: `(&match ${acc.code} { Some(__x) => (*__x).iter().map(|__y| *__y as i128).collect::<Vec<i128>>(), None => (${e.code}).clone() })`,
                  t: e.t
                }
              };
            if (loaded.t.k !== e.t.k)
              throw new BackendError(`${sm.name}.${name}: optional input of this type`);
            return {
              kind: "expr",
              e: {
                code: `(match ${acc.code} { Some(__x) => ${loaded.code}, None => ${e.code} })`,
                t: e.t
              }
            };
          }
          return { kind: "expr", e };
        }
        const src = this.sources.get(name) ?? this.overrides.get(name);
        if (src) return { kind: "place", place: `(*${src})`, shape: f.shape };
        // a field normalized on write (`= k == 1 ? d.length : it`): the value written
        if (
          f.derive &&
          f.input === "required" &&
          usesIt(f.derive) &&
          !visiting.has(name) &&
          (mode === "late" || !this.m.isLateExpr(sm, f.derive, env.scope ?? []))
        ) {
          const inner = this.ctx(
            env,
            mode,
            { e: load(fieldPlace(f, "v"), f.shape) },
            new Set([...visiting, name])
          );
          return { kind: "expr", e: compile(inner, f.derive) };
        }
        if (!f.output) throw new BackendError(`${sm.name}.${name}: hidden field without a formula`);
        return { kind: "place", place: fieldPlace(f, "v"), shape: f.shape };
      },
      param: name => {
        const p = findParam(sm, name);
        if (p.ir.origin === "endian")
          return { kind: "expr", e: { code: env.endian, t: { k: "endian" } } };
        return paramRef(p);
      },
      slot: (field, level) => this.slotVar(field, level),
      offsets: field => offsetsVar(field),
      offset: () => (mode === "late" ? `__r.offset_at(__at)` : `w.offset_now()?`),
      end: () =>
        mode === "late"
          ? `__r.end_of(__end)`
          : `(Err::<i128, yr::YaffleError>(yr::YaffleError::derive("$end is not known while encoding")))?`,
      index: () =>
        idx !== undefined
          ? `(${idx} as i128)`
          : mode === "late"
            ? `__idx.map(|__i| __i as i128).ok_or_else(|| yr::YaffleError::range("$index outside an array"))?`
            : `w.index_value()?`,
      count: () =>
        env.count !== undefined
          ? `(${env.count} as i128)`
          : mode === "late"
            ? `__cnt.map(|__i| __i as i128).ok_or_else(|| yr::YaffleError::range("$count outside an array"))?`
            : `w.array_count_value()?`,
      zeroBytes:
        zeroSelf !== undefined && this.zeroFields.length
          ? slot => {
              const zs = this.zeroFields
                .filter(z => z.rank >= zeroSelf)
                .map(z => this.slotVar(z.name, "all"));
              return `__r.bytes_zeroed(${slot}, &[${zs.join(", ")}])?`;
            }
          : undefined,
      encodeExpr: (val, argType, plain, scope) =>
        exprEncodeCode(this.m, this.sm, ctx, val, argType, plain, env.endian, scope)
    };
    if (it) ctx.it = it;
    const cs = this.callerScope;
    if (cs) {
      ctx.index = cs.index;
      if (cs.count) ctx.count = cs.count;
      ctx.lambda = { ...cs.lambda, ...ctx.lambda };
      ctx.lambdaVals = { ...cs.lambdaVals, ...ctx.lambdaVals };
    }
    if (env.noWriter) {
      const no = (): never => {
        throw new BackendError(`${sm.name}: needs the writer`);
      };
      Object.assign(ctx, { slot: no, offset: no, end: no, index: no, count: no });
    }
    return ctx;
  }

  /** A derived field's value as seen by expressions (transforms read the raw derive). */
  private derivedValueView(f: FieldInfo, raw: CExpr, _ctx: ExprCtx): CExpr {
    // a transform field's derive is its value (IR.md §3.2), not the raw one
    void f;
    return raw;
  }

  /** A transform field's derived value as the raw value it stores (through `write`). */
  private derivedRaw(info: FieldInfo, value: CExpr, ctx: ExprCtx): CExpr {
    const t = info.type ? effectiveLayers(this.m, info.type).inner : undefined;
    if (t?.kind !== "transform" || !t.write) return value;
    return compile({ ...ctx, it: { e: value } }, t.write);
  }

  generate(): string[] {
    const sm = this.sm;
    const s = sm.ir;
    const params = sm.params.map(p => `${p.v}: ${this.m.paramType(p.shape, "'a ")}`);
    const lines: string[] = [];
    lines.push(
      `pub(crate) fn write_body<'a>(w: &mut yr::Writer<'a>, v: &'a Self${params.map(p => ", " + p).join("")}) -> yr::Result<()> {`
    );
    const body: string[] = [];
    this.out = body;
    // members of other structs this one fills in (B4), on a copy, before anything reads them
    this.emitMemberFills(s, topEnv(endianVar(sm)));
    if (s.base) this.emit("w.begin_base();");
    for (const sv of new Set(this.slotVars.values())) this.emit(`let ${sv} = w.slot();`);
    // shared with the fixups that read the element positions (`offsets(items)`)
    for (const f of offsetLists(s))
      this.emit(
        `let ${offsetsVar(f)}: std::rc::Rc<std::cell::RefCell<Vec<Option<yr::PlaceId>>>> = Default::default();`
      );
    const env = topEnv(endianVar(sm));
    if (s.layout && (s.base || this.m.structBearing(s.id))) {
      this.emit(`w.set_layout(vec![${s.layout.map(it => this.layoutItem(it, env)).join(", ")}]);`);
    }
    // `sizeof(this)`, `bytesof(this)` and `encode(this)` (level 0: a struct has no layers of its own)
    const thisSlots = [
      ...new Set([this.slotVars.get("$this|all"), this.slotVars.get("$this|0")].filter(x => !!x))
    ];
    if (thisSlots.length) this.emit("let __this_start = w.mark();");
    this.streams(env);
    this.takeSources();
    this.members(s.members, env);
    if (thisSlots.length)
      this.emit(
        `{ let __sp = w.span_from(__this_start); ${thisSlots.map(s => `w.set_slot(${s}, __sp.clone());`).join(" ")} }`
      );
    if (s.base) {
      // `@alignEnd` of a `@base` struct pads its whole region, after its targets.
      for (const l of s.layers) {
        if (l.kind !== "alignEnd") continue;
        this.emit(this.baseAlignEnd(l, env));
      }
      this.emit("w.end_base_inline()?;");
    }
    this.emit("Ok(())");
    lines.push(...indent(body));
    lines.push("}");
    return lines;
  }

  /**
   * Whether writing a value of this type opens a layout scope: inline values that contain
   * placeables (`@ref` arrays don't own theirs).
   */
  private scoped(t: IrType): boolean {
    return this.m.bearing(t);
  }

  /**
   * Statements writing the value at `place` of type `t` with the writer `w` (generalized
   * `sizeof`/`bytesof`/`encode` of an expression, encoded by a writer of its own).
   */
  standaloneTypeCode(
    t: IrType,
    place: string,
    endian: string,
    readValues = new Map<string, string>()
  ): string[] {
    this.readValues = readValues;
    return this.capture(() => this.writeType(t, { place, input: false }, topEnv(endian)));
  }

  /** Statements writing one field of `v` (views: re-encoding a field for an in-place patch). */
  fieldCode(f: IrField, endian: string): string[] {
    return this.capture(() => this.field(f, topEnv(endian)));
  }

  /**
   * Views ("append"): the placement alignments and the encoding statements of a target's content
   * (a placed field's type or a pointer's target type) held at `place`.
   */
  targetContent(
    t: IrType,
    place: string,
    endian: string,
    field: string
  ): { aligns: string[]; code: string[] } {
    const env = topEnv(endian, field);
    const { inner, layers } = effectiveLayers(this.m, t);
    const { aligns, rest } = leadingAligns(layers);
    const alignCode = aligns.map(a => this.alignExpr(a, { ...env, noWriter: true }));
    const code = this.capture(() =>
      this.layered(inner, rest, { place, input: true }, { ...env, levels: rest.length })
    );
    return { aligns: alignCode, code };
  }

  /** Declarations of every measurement slot of the struct. */
  slotDecls(): string[] {
    return [
      ...[...new Set(this.slotVars.values())].map(sv => `let ${sv} = w.slot();`),
      ...[...offsetLists(this.sm.ir)].map(
        f =>
          `let ${offsetsVar(f)}: std::rc::Rc<std::cell::RefCell<Vec<Option<yr::PlaceId>>>> = Default::default();`
      )
    ];
  }

  /** Statements writing a root value `v` (with struct-level layers) in `serialize_with`. */
  rootWrite(t: IrType, endian: string): string[] {
    const env = topEnv(endian, "$self", `yr::Key::Field("$root")`);
    return this.capture(() => {
      const s = t.kind === "struct" ? this.m.struct(t.struct).ir : undefined;
      const own: IrLayer[] = s && !s.base ? s.layers.filter(l => l.kind === "alignEnd") : [];
      if (own.length === 0) return this.writeType(t, { place: "(*v)", input: true }, env);
      // The root is the outermost base: its `@alignEnd` pads the whole file, after its targets.
      const { inner, layers } = effectiveLayers(this.m, t);
      const rest = layers.filter(l => !own.includes(l));
      this.layered(inner, rest, { place: "(*v)", input: true }, { ...env, levels: rest.length });
      for (const l of own) {
        if (l.kind !== "alignEnd") continue;
        this.emit(this.baseAlignEnd(l, env));
      }
    });
  }

  /** A check run after layout (the shared `offsets(items)` lists are cloned into it). */
  private lateCheck(body: string, pre = "", root = false): string {
    const lists = [...offsetLists(this.sm.ir)].map(
      f => `let ${offsetsVar(f)} = ${offsetsVar(f)}.clone(); `
    );
    return lateCheck(body, lists.join("") + pre, root);
  }

  private emit(...l: string[]) {
    this.out.push(...l);
  }

  private capture(lines: () => void): string[] {
    const saved = this.out;
    const out: string[] = [];
    this.out = out;
    lines();
    this.out = saved;
    return out;
  }

  // ─── Streams ───────────────────────────────────────────────────────────────

  private streams(env: WEnv): void {
    const froms = allFields(this.sm.ir.members).filter(f => f.from);
    // A `from` field in a conditional branch is encoded only when its branch is taken.
    const taken = new Map(froms.map(f => [f, this.branchCondition(f, env)]));
    /** The encoding of `mem`: a `Vec<u8>`, or an `Option<Vec<u8>>` when it is conditional. */
    const encode = (mem: IrField): string => {
      const place = fieldPlace(this.sm.byDecl.get(mem)!, "v");
      const sx = tmp("sx");
      // the `@endian` of the blocks the field sits in
      const genv = this.blockEndian(blocksAround(this.sm.ir.members, mem) ?? [], env);
      const inner = this.capture(() =>
        this.writeType(
          mem.type,
          { place, input: true },
          { ...genv, field: mem.name, inVia: true, slots: new Map(), levels: 0, key: mem.name }
        )
      );
      const block = ["{", "    w.begin_space();", ...indent(inner), "    w.end_base()?", "}"];
      const cond = taken.get(mem);
      this.emit(`w.push_field(${strLit(fieldDisplayName(mem.name))});`);
      if (cond) {
        this.emit(
          `let ${sx}: Option<Vec<u8>> = if ${cond} {`,
          ...indent(["Some(" + block[0]!, ...block.slice(1, -1), "})"]),
          "} else { None };"
        );
      } else this.emit(`let ${sx}: Vec<u8> = ${block[0]!}`, ...block.slice(1, -1), "};");
      this.emit("w.pop_path();");
      return sx;
    };
    for (const mem of froms) {
      const st = mem.from!.stream;
      if (st.kind === "field") {
        // One stream per consumer (exclusive branches): pushed when its branch is taken; where
        // none is, the stream's field is the input's value.
        const id = this.m.streamId(this.sm.ir.id, st.field);
        const sx = encode(mem);
        this.emit(
          taken.get(mem)
            ? `if let Some(__b) = ${sx} { w.push_pieces(${id}, vec![__b]); }`
            : `w.push_pieces(${id}, vec![${sx}]);`
        );
        continue;
      }
      // `arr[*].piece` streams are rebuilt whatever branch the consumer is in.
      taken.delete(mem);
      const bytes = encode(mem);
      const split = mem.from!.split;
      this.eachStream(
        st.array,
        st.field,
        bytes,
        env,
        split?.policy === "fit",
        split?.policy === "every" ? split.every : undefined
      );
    }
  }

  /** The environment inside the `@endian` layers of `blocks` (outermost first). */
  private blockEndian(blocks: readonly Extract<IrMember, { kind: "block" }>[], env: WEnv): WEnv {
    let x = env;
    for (const b of blocks) {
      for (let i = b.layers.length - 1; i >= 0; i--) {
        const l = b.layers[i]!;
        if (l.kind !== "endian") continue;
        const e = tmp("en");
        this.emit(`let ${e} = ${compile(this.ctx(x, "eager"), l.value).code};`);
        x = { ...x, endian: e };
      }
    }
    return x;
  }

  /** Code testing that the branches of declaration `f` are taken; undefined if it is in none. */
  private branchCondition(f: IrField, env: WEnv): string | undefined {
    const frames = framesOf(this.sm, declInfo(this.sm, f));
    if (!frames.length) return undefined;
    const ctx = this.ctx(env, "eager");
    return frames
      .map(fr => {
        const m = fr.member;
        if (m.kind === "block") {
          const c = mentionsEnd(m.condition!)
            ? this.branchPresence(m)
            : `(${asBool(compile(ctx, m.condition!))})`;
          return fr.branch === 0 ? c : `!${c}`;
        }
        if (m.kind !== "switch") throw new BackendError("internal: a frame that is not a branch");
        const d = compile(ctx, m.discriminant);
        const eq = (vals: IrSwitch["cases"][number]["values"]): string =>
          vals.map(v => switchCaseCond(ctx, d.code, d.t, v)).join(" || ");
        if (fr.branch < m.cases.length) return `(${eq(m.cases[fr.branch]!.values) || "false"})`;
        const all = eq(m.cases.flatMap(c => c.values));
        return all ? `!(${all})` : "true";
      })
      .join(" && ");
  }

  /**
   * Splits a stream's encoded content into the pieces of `arr[*].field`: by the pieces' size
   * fields when the input gives them all, else by `@split(fit)` (the longest prefix whose encoded
   * element ends before the next element's offset). Missing elements are synthesized.
   */
  private eachStream(
    arrName: string,
    field: string,
    sx: string,
    env: WEnv,
    fitPolicy: boolean,
    /** `@split(every: n)`: pieces of n bytes, the last one shorter. */
    every?: number
  ): void {
    const arrDecl = allFields(this.sm.ir.members).find(f => f.name === arrName);
    const arr = this.sm.fields.get(arrName);
    if (!arrDecl || !arr) throw new BackendError(`unknown stream array ${arrName}`);
    const at = effectiveLayers(this.m, arrDecl.type).inner;
    if (at.kind !== "array") throw new BackendError(`stream ${arrName} is not an array`);
    const et = effectiveLayers(this.m, at.element).inner;
    if (et.kind !== "struct")
      throw new BackendError(`stream ${arrName} is not an array of structs`);
    const esm = this.m.struct(et.struct);
    const src = esm.fields.get(field);
    if (!src?.type) throw new BackendError(`${esm.name} has no field ${field}`);
    const id = this.m.streamId(esm.ir.id, field);
    const elemTy = esm.name;
    const ctx = this.ctx(env, "eager");
    const args = esm.params.map((pm, i) => toParamValue(ctx, compile(ctx, et.args[i]!), pm.shape));
    const hasInput = arr.output;
    const aplace = fieldPlace(arr, "v");
    // The pieces' decoded sizes: the innermost @size of the carrier, or its count field.
    const { inner: srcInner, layers } = effectiveLayers(this.m, src.type);
    const sizeLayer = layers.find(l => l.kind === "size");
    let sizeName: string | undefined;
    if (sizeLayer && sizeLayer.kind === "size" && sizeLayer.size.kind === "field")
      sizeName = sizeLayer.size.name;
    else if (
      srcInner.kind === "bytes" &&
      srcInner.length.kind === "count" &&
      srcInner.length.expr.kind === "field"
    )
      sizeName = srcInner.length.expr.name;
    const sizeField = sizeName ? esm.fields.get(sizeName) : undefined;
    const sizeOpt = !!sizeField && (sizeField.input === "optional" || sizeField.optionalTop);
    let sizes = "None";
    if (hasInput && sizeField) {
      sizes = sizeOpt
        ? `${aplace}.iter().map(|__e| __e.${sizeField.ident}.map(|__x| __x as usize)).collect::<Option<Vec<usize>>>()`
        : `Some(${aplace}.iter().map(|__e| __e.${sizeField.ident} as usize).collect::<Vec<usize>>())`;
      // No pieces in the input: the split policy decides.
      sizes = `if ${aplace}.is_empty() && !${sx}.is_empty() { None } else { ${sizes} }`;
    }
    // Split points measured from the piece (optional inputs) are recomputed for a new split.
    const measures = (e: IrExpr) => {
      let hit = false;
      walkExpr(e, x => {
        if (x.kind === "field" && x.name === field) hit = true;
      });
      return hit;
    };
    const clearSize = [...esm.fields.values()]
      .filter(x => x.derive && x.input === "optional" && measures(x.derive))
      .map(x => `__t.${x.ident} = None;`)
      .join(" ");
    const template = (k: string) =>
      hasInput
        ? `{ let mut __t: ${elemTy} = ${aplace}.get(${k}).cloned().unwrap_or_default(); ${clearSize} __t }`
        : `{ let mut __t: ${elemTy} = ${elemTy}::default(); ${clearSize} __t }`;
    let fit: string;
    if (every !== undefined) {
      fit = `${sx}.chunks(${every}).map(|__c| __c.to_vec()).collect::<Vec<Vec<u8>>>()`;
    } else if (!fitPolicy) {
      fit = `if ${sx}.is_empty() { Vec::new() } else { return Err(yr::YaffleError::input(${strLit(`the piece sizes of ${arrName}[*].${field} are required`)})) }`;
    } else if (at.elementPlacement) {
      const off = asInt(compile(ctx, at.elementPlacement.offset));
      fit = [
        `{ let __si0 = w.index; let __r = yr::split_fit(&${sx},`,
        `    |__k: usize| -> yr::Result<u64> { w.index = Some(__k); yr::int::to::<u64>(${off}) },`,
        `    |__k: usize, __piece: &[u8]| -> yr::Result<usize> { let __tt: ${elemTy} = ${template("__k")}; let __ar = yr::Arena::new(); let mut __w2 = yr::Writer::with_arena(&__ar); __w2.begin_space(); __w2.push_pieces(${id}, vec![__piece.to_vec()]); ${elemTy}::write_body(&mut __w2, &__tt${args.map(a => ", " + a).join("")})?; Ok(__w2.end_base()?.len()) });`,
        `  w.index = __si0; __r? }`
      ].join("\n");
    } else {
      fit = `if ${sx}.is_empty() { Vec::new() } else { vec![${sx}.clone()] }`;
    }
    const ov = `__ov_${sanitize(arrName)}`;
    this.overrides.set(arrName, ov);
    this.emit(
      `let __sizes: Option<Vec<usize>> = ${sizes};`,
      `let (__pieces, __synth): (Vec<Vec<u8>>, bool) = match __sizes { Some(__s) => (yr::split_sizes(&${sx}, &__s)?, false), None => (${fit}, true) };`,
      `let ${ov}: &'a Vec<${elemTy}> = if __synth { let __n = __pieces.len(); w.arena()?.alloc((0..__n).map(|__k| ${template("__k")}).collect::<Vec<${elemTy}>>()) } else { ${hasInput ? `&${aplace}` : "unreachable!()"} };`,
      `w.push_pieces(${id}, __pieces);`
    );
  }

  /** Carrier fields of streams in this struct: their content is the stream's piece. */
  private takeSources(): void {
    for (const f of allFields(this.sm.ir.members)) {
      const sid = this.m.streamIds.get(`${this.sm.ir.id}.${f.name}`);
      if (sid === undefined) continue;
      const info = this.sm.byDecl.get(f)!;
      const v = `__src_${sanitize(f.name)}`;
      this.sources.set(f.name, v);
      let fallback = "w.arena()?.alloc(Vec::new())";
      if (info.output) {
        const acc = fieldAccess(info, "v");
        fallback = acc.opt
          ? `match ${acc.code} { Some(__x) => __x, None => w.arena()?.alloc(Vec::new()) }`
          : `&${acc.code}`;
      }
      this.emit(
        `let ${v}: &'a Vec<u8> = match w.take_piece(${sid}) { Some(__p) => w.arena()?.alloc(__p), None => ${fallback} };`,
        // formulas of other structs read it with `written(v.field)`
        `w.record(yr::ident(v), ${JSON.stringify(f.name)}, ${v});`
      );
    }
  }

  // ─── Members ───────────────────────────────────────────────────────────────

  private members(ms: IrMember[], env: WEnv): void {
    this.preEncodeMembers(ms, env);
    for (const mem of ms) {
      if (mem.kind === "field") this.field(mem, env);
      else if (mem.kind === "bits") this.bits(mem, env);
      else if (mem.kind === "block") {
        const pe = this.preEncoded.get(mem);
        if (pe) this.preEncodedBlock(mem, pe, env);
        else if (mem.condition) {
          const c = this.blockCond(mem, env);
          const thenEnv = inBranch(env, mem, 0);
          const thenL = this.capture(() =>
            this.blockLayers(mem.layers, thenEnv, e => this.members(mem.members, e))
          );
          const elseEnv = inBranch(env, mem, 1);
          const elseL = mem.else
            ? this.capture(() =>
                this.blockLayers(mem.layers, elseEnv, e => this.members(mem.else!, e))
              )
            : [];
          this.emit(`if ${c} {`, ...indent(thenL));
          if (elseL.length) this.emit("} else {", ...indent(elseL));
          this.emit("}");
        } else this.blockLayers(mem.layers, env, e => this.members(mem.members, e));
      } else this.switch_(mem, env);
    }
  }

  /** The condition of a conditional block (code; statements it needs are emitted first). */
  private blockCond(mem: Extract<IrMember, { kind: "block" }>, env: WEnv): string {
    if (!mentionsEnd(mem.condition!))
      return asBool(compile(this.ctx(env, "eager"), mem.condition!));
    // `$end` is only known once the region is written: the input's fields choose the branch,
    // and the condition must agree once it is known.
    const taken = tmp("taken");
    this.emit(`let ${taken}: bool = ${this.branchPresence(mem)};`);
    const cond = asBool(compile(this.ctx(env, "late"), mem.condition!));
    const msg = "a condition on $end disagrees with the fields given";
    this.emit(
      this.lateCheck(
        `if ${cond} != __taken { return Err(yr::YaffleError::derive(${strLit(msg)})); }`,
        `let __taken: bool = ${taken}; `
      )
    );
    return taken;
  }

  // ─── Pre-encoded members (`preEncode`) ─────────────────────────────────────

  /**
   * Encodes the members an earlier variable-width field measures (`uleb128 len  u8 d[] @size(len)`)
   * before that field is written: into a byte space of their own, so their sizes are known while
   * encoding. They are written later from those bytes.
   */
  private preEncodeMembers(ms: IrMember[], env: WEnv): void {
    for (const m of ms) {
      if (m.kind === "field" && m.preEncode && !m.from && !m.virtual) this.preEncodeField(m, env);
      else if (m.kind === "block" && m.preEncode) this.preEncodeBlock(m, env);
    }
  }

  /**
   * The outermost `@size` layers whose size depends on what is inside (written around the
   * pre-encoded bytes), and the layers inside them (pre-encoded with the content).
   */
  private splitTrailingSizes(
    layers: IrLayer[],
    env: WEnv
  ): { innerLayers: IrLayer[]; outer: IrLayer[] } {
    let cut = layers.length;
    while (cut > 0) {
      const l = layers[cut - 1]!;
      if (l.kind === "size" && this.m.isLateExpr(this.sm, l.size, env.scope)) cut--;
      else break;
    }
    return { innerLayers: layers.slice(0, cut), outer: layers.slice(cut) };
  }

  /** Code of a sub-region holding what `body` writes: `(Rc<Vec<u8>>, Vec<yr::UnitId>)`. */
  private subRegion(body: string[]): string[] {
    return [
      "{",
      "    w.begin_space();",
      ...indent(body),
      "    let (__b, __u) = w.end_sub_region()?;",
      "    (Rc::new(__b), __u)",
      "}"
    ];
  }

  private preEncodeField(f: IrField, env: WEnv): void {
    const info = declInfo(this.sm, f);
    const fenv = this.fieldEnv(f, env);
    const fv = this.fieldValue(f, info, env, fenv);
    if (fv.late) return;
    const { layers } = effectiveLayers(this.m, fv.type);
    const { rest } = splitLeading(layers);
    const { innerLayers, outer } = this.splitTrailingSizes(rest, env);
    const n = innerLayers.length;
    const slots = this.fieldSlots(f.name, fv.type, rest.length);
    const pre = new Map<Level, string[]>();
    const data: string[] = [];
    for (const [k, v] of slots) {
      if (k === "all" ? outer.length === 0 : k <= n) pre.set(k, v);
      if (k === "all" ? outer.length === 0 : k === n) data.push(...v);
    }
    const inner = effectiveLayers(this.m, fv.type).inner;
    const pv = tmp("pre");
    const body = this.capture(() =>
      this.layered(inner, innerLayers, fv.val, { ...fenv, slots: pre, levels: n })
    );
    const [first, ...more] = this.subRegion(body);
    this.emit(
      `w.push_field(${strLit(fieldDisplayName(f.name))});`,
      `let ${pv}: (Rc<Vec<u8>>, Vec<yr::UnitId>) = ${first!}`,
      ...more.slice(0, -1),
      "};",
      // the size of what was encoded is known now (`encodedSize(d, k)` of the field measuring it)
      ...[...new Set(data)].map(s => `w.set_slot(${s}, yr::Span::Data(${pv}.0.clone()));`),
      "w.pop_path();"
    );
    this.preEncoded.set(f, { v: pv, outer, innerLen: n, val: fv.val });
  }

  private preEncodeBlock(b: Extract<IrMember, { kind: "block" }>, env: WEnv): void {
    const { innerLayers, outer } = this.splitTrailingSizes(b.layers, env);
    const pv = tmp("pre");
    let cond: string | undefined;
    if (b.condition) {
      cond = tmp("c");
      this.emit(`let ${cond}: bool = ${this.blockCond(b, env)};`);
    }
    const benv = b.condition ? inBranch(env, b, 0) : env;
    const body = this.capture(() =>
      this.blockLayers(innerLayers, benv, e => this.members(b.members, e))
    );
    const sub = this.subRegion(body);
    if (cond)
      this.emit(
        `let ${pv}: Option<(Rc<Vec<u8>>, Vec<yr::UnitId>)> = if ${cond} { Some(${sub[0]!}`,
        ...sub.slice(1, -1),
        "}) } else { None };"
      );
    else
      this.emit(
        `let ${pv}: (Rc<Vec<u8>>, Vec<yr::UnitId>) = ${sub[0]!}`,
        ...sub.slice(1, -1),
        "};"
      );
    this.preEncoded.set(b, {
      v: pv,
      outer,
      innerLen: innerLayers.length,
      ...(cond ? { cond } : {})
    });
  }

  /** A pre-encoded block where it goes: its bytes, in the `@size` layers around them. */
  private preEncodedBlock(
    b: Extract<IrMember, { kind: "block" }>,
    pe: PreEncoded,
    env: WEnv
  ): void {
    const write = (raw: string, benv: WEnv): void => {
      const mk = tmp("mk");
      this.emit(`let ${mk} = w.mark();`, `w.attach_units(${mk}, &${raw}.1);`);
      this.blockLayers(pe.outer, benv, () => this.emit(`w.bytes(&${raw}.0);`));
    };
    if (!pe.cond) return write(pe.v, env);
    const x = tmp("px");
    const thenL = this.capture(() => write(x, inBranch(env, b, 0)));
    this.emit(`if let Some(${x}) = &${pe.v} {`, ...indent(thenL));
    if (b.else) {
      const elseL = this.capture(() =>
        this.blockLayers(b.layers, inBranch(env, b, 1), e => this.members(b.else!, e))
      );
      if (elseL.length) this.emit("} else {", ...indent(elseL));
    }
    this.emit("}");
  }

  /**
   * Whether the input takes the then-branch of a conditional block, from the fields it gives
   * (for conditions only known after writing): any input field of the then-branch, else none of
   * the else-branch's.
   */
  private branchPresence(m: Extract<IrMember, { kind: "block" }>): string {
    const present = (ms: IrMember[]): string[] => {
      const out: string[] = [];
      const add = (d: IrField | IrBitField): void => {
        const acc = fieldAccess(declInfo(this.sm, d), "v");
        out.push(acc.opt ? `${acc.code}.is_some()` : "true");
      };
      for (const x of allMembers(ms)) {
        if (x.kind === "field" && x.input !== "absent" && !x.hidden && x.output) add(x);
        else if (x.kind === "bits")
          for (const b of x.fields) if (b.name !== null && b.input !== "absent" && b.output) add(b);
      }
      return out;
    };
    const then = present(m.members);
    if (then.length) return `(${then.join(" || ")})`;
    const els = present(m.else ?? []);
    return els.length ? `!(${els.join(" || ")})` : "true";
  }

  private switch_(sw: IrSwitch, env: WEnv): void {
    const swm = this.sm.switches.find(x => x.ir === sw)!;
    const ctx = this.ctx(env, "eager");
    const d = compile(ctx, sw.discriminant);
    const dv = tmp("d");
    const cs = tmp("cs");
    this.emit(`let ${dv} = ${d.code};`);
    const conds = sw.cases.map(
      (c, i) =>
        `if ${c.values.map(v => switchCaseCond(ctx, dv, d.t, v)).join(" || ") || "false"} { ${i} }`
    );
    const fallback = sw.default
      ? "-1"
      : `return Err(yr::YaffleError::new(yr::ErrorCode::Check, "no switch case matches the discriminant"))`;
    this.emit(
      `let ${cs}: i32 = ${conds.length ? conds.join(" else ") + ` else { ${fallback} }` : `{ ${fallback} }`};`
    );
    const acc = switchAccess(swm, "v");
    const arms: string[] = [];
    for (const variant of swm.variants) {
      const pat = swm.tuple
        ? `${swm.enumName}::${variant.name}(..)`
        : variant.members.length === 0
          ? `${swm.enumName}::${variant.name}`
          : `${swm.enumName}::${variant.name} { .. }`;
      const members = variant.caseIndex === -1 ? sw.default! : sw.cases[variant.caseIndex]!.members;
      const branch = variant.caseIndex === -1 ? sw.cases.length : variant.caseIndex;
      const body = this.capture(() => this.members(members, inBranch(env, sw, branch)));
      arms.push(`(${variant.caseIndex}, Some(${pat})) => {`, ...indent(body), "}");
    }
    arms.push(`(_, None) => return Err(yr::YaffleError::input("missing switch value")),`);
    arms.push(
      `_ => return Err(yr::YaffleError::input("the switch value's variant does not match the discriminant")),`
    );
    this.emit(`match (${cs}, ${acc}) {`, ...indent(arms), "}");
  }

  /** Writes `layers` (innermost first) around a block's members. */
  private blockLayers(layers: IrLayer[], env: WEnv, inner: (env: WEnv) => void): void {
    if (layers.length === 0) return inner(env);
    const rest = layers.slice(0, -1);
    this.layer(layers[layers.length - 1]!, rest, env, "block", e =>
      this.blockLayers(rest, e, inner)
    );
  }

  /**
   * Writes the outermost layer `l` around `next` (the `rest` of the layers and the content,
   * written in the environment inside). A codec layer encodes what `next` writes in a byte space
   * of its own; `decoded` gets those bytes first.
   */
  private layer(
    l: IrLayer,
    rest: IrLayer[],
    env: WEnv,
    key: "block" | "value",
    next: (env: WEnv) => void,
    decoded: (pl: string) => void = () => {}
  ): void {
    const ctx = this.ctx(env, "eager");
    switch (l.kind) {
      case "align":
        this.emit(this.alignStmt(l, env));
        return next(env);
      case "padBefore":
        this.emit(this.padStmt(l, env));
        return next(env);
      case "padAfter":
        next(env);
        this.emit(this.padStmt(l, env));
        return;
      case "alignEnd":
        next(env);
        this.emit(this.alignStmt(l, env));
        return;
      case "size": {
        // A size that depends on the layout is not known while encoding: no padding, the
        // window ends where its content does.
        if (this.m.isLateExpr(this.sm, l.size, env.scope)) {
          const win = tmp("win");
          this.emit(`let ${win} = w.open_window();`);
          next(env);
          this.emit(`w.close_window_here(${win});`);
          return;
        }
        const s = tmp("s");
        // `$end` inside is the window's end
        const win = tmp("win");
        this.emit(`let ${s} = w.mark();`, `let ${win} = w.open_window();`);
        next(env);
        const n = tmp("n");
        this.emit(
          `let ${n} = yr::int::to::<u64>(${asInt(compile(ctx, l.size))})?;`,
          `w.close_window(${win}, ${n});`,
          // content that reads to the window's end can't be padded (it would read back longer)
          `w.size_end(${s}, ${n}, ${l.fill ? this.fill(l.fill, env) : "yr::WFill::Byte(0)"}, ${Boolean(l.fills)})?;`
        );
        return;
      }
      case "endian": {
        const e = tmp("en");
        this.emit(`let ${e} = ${compile(ctx, l.value).code};`);
        return next({ ...env, endian: e });
      }
      case "strict":
        return next(env);
      case "via": {
        const pl = tmp("pl");
        const body = this.capture(() => next({ ...env, inVia: true }));
        this.emit(
          `let ${pl}: Rc<Vec<u8>> = {`,
          "    w.begin_space();",
          ...indent(body),
          "    Rc::new(w.end_base()?)",
          "};"
        );
        decoded(pl);
        this.viaEncode(l, rest, pl, env, key);
        return;
      }
    }
  }

  /** The statement writing a `padBefore`/`padAfter` layer's padding. */
  private padStmt(l: Extract<IrLayer, { kind: "padBefore" | "padAfter" }>, env: WEnv): string {
    const n = asInt(compile(this.ctx(env, "eager"), l.count));
    return `w.fill(yr::int::len(${n})?, &${this.fill(l.fill, env)})?;`;
  }

  /**
   * `yr::Align` of an `align`/`alignEnd` layer, evaluated in the write context (layout items
   * may read the owning struct's fields); below 1 is `RANGE`.
   */
  alignExpr(l: Extract<IrLayer, { kind: "align" | "alignEnd" }>, env: WEnv): string {
    const ctx = this.ctx(env, "eager");
    const to = asInt(compile(ctx, l.to));
    const fill = l.fill.kind === "byte" ? l.fill.value & 0xff : 0;
    return `yr::Align::checked(${to}, ${fill}u8, ${l.from === "file"})?`;
  }

  /** A base's (or the root's) `@alignEnd`: pads its whole region, after its targets. */
  private baseAlignEnd(l: Extract<IrLayer, { kind: "alignEnd" }>, env: WEnv): string {
    if (l.fill.kind === "byte") return `w.base_align_end(${this.alignExpr(l, env)})?;`;
    return `w.base_align_end_fn(${this.alignExpr(l, env)}, ${this.fill(l.fill, env)})?;`;
  }

  /** The padding statement of an `align`/`alignEnd` layer. */
  private alignStmt(l: Extract<IrLayer, { kind: "align" | "alignEnd" }>, env: WEnv): string {
    const ctx = this.ctx(env, "eager");
    const to = `yr::int::to::<u64>(${asInt(compile(ctx, l.to))})?`;
    return `w.align(${to}, ${l.from === "file"}, ${this.fill(l.fill, env)})?;`;
  }

  /**
   * Views (`replace_`): the alignment the struct's own layout gives field `field` (an item naming
   * exactly that field), evaluated over `v`; undefined if none.
   */
  ownLayoutAlign(field: string, endian: string): string | undefined {
    const it = (this.sm.ir.layout ?? []).find(
      i =>
        i.path !== "this" &&
        i.path.length === 1 &&
        i.path[0]!.kind === "field" &&
        i.path[0]!.name === field
    );
    const al = it?.layers.find(l => l.kind === "align");
    if (!al || al.kind !== "align") return undefined;
    return this.alignExpr(al, { ...topEnv(endian, field), noWriter: true });
  }

  /** A `yr::LayoutItem`. */
  private layoutItem(it: IrLayoutItem, env: WEnv): string {
    const path =
      it.path === "this"
        ? "None"
        : `Some(vec![${it.path.map(seg => (seg.kind === "each" ? "yr::LSeg::Each" : `yr::LSeg::Field(${strLit(seg.name)})`)).join(", ")}])`;
    const al = it.layers.find(l => l.kind === "align");
    const align = al && al.kind === "align" ? `Some(${this.alignExpr(al, env)})` : "None";
    return `yr::LayoutItem { path: ${path}, align: ${align} }`;
  }

  private fill(f: IrFill, env: WEnv): string {
    if (f.kind === "byte") return `yr::WFill::Byte(${f.value & 0xff})`;
    const ctx = this.ctx(env, "eager");
    ctx.lambda = { [f.param]: "__fi" };
    return `yr::WFill::Fn(Rc::new(move |__fi: i128| -> yr::Result<u8> { Ok((${asInt(compile(ctx, f.expr))} & 255) as u8) }))`;
  }

  /** Encodes the plain bytes `pl` with the codec (reusing cached original bytes). */
  private viaEncode(
    l: Extract<IrLayer, { kind: "via" }>,
    rest: IrLayer[],
    pl: string,
    env: WEnv,
    key: string
  ): void {
    const codec = this.m.extern(l.codec);
    if (codec.kind !== "codec") throw new BackendError(`${codec.name} is not a codec`);
    const path = this.m.externPath(l.codec);
    const ctx = this.ctx(env, "eager");
    const args = tmp("args");
    const enc = tmp("enc");
    const hasSize = rest.some(x => x.kind === "size");
    this.emit(
      `let ${args}: Vec<yr::Arg> = vec![${l.args.map((a, i) => codecArg(compile(ctx, a), codec.params[i]?.type.kind)).join(", ")}];`
    );
    const encode = `w.codec_encode(&${path}, &${pl}, &${args}, ${hasSize ? `Some(${pl}.len())` : "None"})?`;
    if (this.sm.hasCache) {
      this.emit(
        `let ${enc}: Vec<u8> = match v.__cache.lookup(&${cacheKey(env.field || key, env.indices)}, &${pl}, &${args}) { Some(__c) => __c.as_ref().clone(), None => ${encode} };`
      );
    } else this.emit(`let ${enc}: Vec<u8> = ${encode};`);
    this.emit(`w.byte_vec(${enc});`);
  }

  // ─── Fields ────────────────────────────────────────────────────────────────

  /**
   * A virtual field writes no bytes; its parts are derived from it. The read expression
   * must give the value back (else `DERIVE`).
   */
  private virtualField(f: IrField, env: WEnv): void {
    this.emit(`w.push_field(${strLit(f.name)});`);
    const self: IrExpr = { kind: "field", name: f.name, type: { kind: "bigint" } };
    const late = this.m.isLateExpr(this.sm, f.virtual!.read, env.scope);
    const mode = late ? "late" : "eager";
    const ctx = this.ctx({ ...env, field: f.name }, mode);
    const cond = eqExpr(compile(ctx, f.virtual!.read), compile(ctx, self));
    const fail = `return Err(yr::YaffleError::derive(${strLit(`the parts of ${f.name} don't give back its value`)}));`;
    if (late) this.emit(this.lateCheck(`if !${cond} { ${fail} }`));
    else this.emit(`if !${cond} { ${fail} }`);
    // Checks on the virtual value (`where …`) apply to the input value on write too.
    const info = this.sm.byDecl.get(f);
    if (info && f.checks.length > 0) {
      const place = deref(info.shape, fieldPlace(info, "v"));
      this.fieldChecks(f.checks, info, false, { place, input: true }, env, false);
    }
    this.emit("w.pop_path();");
  }

  /** The write environment of field `f`'s own value. */
  private fieldEnv(f: IrField, env: WEnv): WEnv {
    return {
      ...env,
      field: f.name,
      slots: new Map(),
      levels: 0,
      key: `yr::Key::Field(${strLit(f.name)})`,
      self: { field: f.name, depth: env.indices.length }
    };
  }

  /**
   * What field `f` writes: its input value, a value derived now, or (`late`) a derived value
   * computed after layout into reserved bytes. Emits the statements computing a value derived now.
   */
  private fieldValue(
    f: IrField,
    info: FieldInfo,
    env: WEnv,
    fenv: WEnv
  ): { late: boolean; type: IrType; val: Val } {
    // A normalizing formula (`= … it …`) that measures sizes, positions or content: computed
    // after layout from the input.
    const normalizing =
      !!f.derive &&
      f.input === "required" &&
      effectiveLayers(this.m, f.type).inner.kind !== "transform" &&
      usesIt(f.derive) &&
      this.m.isLateExpr(this.sm, f.derive, env.scope) &&
      !this.sources.has(f.name) &&
      !this.overrides.has(f.name);
    // A value behind a codec is encoded with its field: computed now from what is already
    // written (`u32 c = crc32(bytesof(s)) @via(x)`; DERIVE when it isn't yet), not after layout.
    const behindCodec =
      !normalizing &&
      effectiveLayers(this.m, f.type).layers.some(l => l.kind === "via") &&
      !!f.derive &&
      f.input !== "required";
    // A value of variable size can't wait for layout: it is computed where it is written (the
    // fields it measures are encoded ahead, `preEncode`).
    const late =
      !behindCodec &&
      (normalizing || this.m.isLateDecl(this.sm, info)) &&
      this.deferrable(f.type, f.derive, e => !this.m.isLateExpr(this.sm, e, env.scope));
    if (late) {
      fenv.late = normalizing
        ? {
            field: info,
            it: { place: deref(info.shape, fieldPlace(info, "v")), shape: info.shape }
          }
        : { field: info };
      return { late, type: stripTransform(f.type), val: { place: "", input: false } };
    }
    if (f.derive && f.input !== "required") {
      const type = stripTransform(f.type);
      const d = tmp("d");
      const dctx = this.ctx(env, "eager", this.requiredIt(info));
      const raw = this.derivedRaw(info, compile(dctx, f.derive), dctx);
      const shape = this.m.shapeOfType(type, "");
      // Computed values that contain structs (derived arrays) are borrowed by the writer for
      // its whole lifetime ('a), like inputs, so they live in the writer's arena.
      const pinned = holdsStructs(type);
      const rt = this.m.rustType(shape);
      const isTransform = effectiveLayers(this.m, f.type).inner.kind === "transform";
      // a given transform value is stored through `write` too
      const given = isTransform
        ? toStored(dctx, this.derivedRaw(info, load("(*__x)", info.shape), dctx), shape)
        : "__x.clone()";
      const value =
        f.input === "optional"
          ? `match ${fieldAccess(info, "v").code} { Some(__x) => ${given}, None => ${toStored(this.ctx(env, "eager"), raw, shape)} }`
          : toStored(this.ctx(env, "eager"), raw, shape);
      this.emit(
        pinned ? `let ${d}: &'a ${rt} = w.arena()?.alloc(${value});` : `let ${d}: ${rt} = ${value};`
      );
      return { late, type, val: { place: pinned ? `(*${d})` : d, input: false } };
    }
    let val: Val;
    const src = this.sources.get(f.name) ?? this.overrides.get(f.name);
    if (src) val = { place: `(*${src})`, input: true };
    else {
      if (!f.output)
        throw new BackendError(`${this.sm.name}.${f.name}: hidden field without a formula`);
      val = { place: deref(info.shape, fieldPlace(info, "v")), input: true };
    }
    if (f.derive && effectiveLayers(this.m, f.type).inner.kind !== "transform") {
      // `= expr` using `it` on an input field: normalize the input value on write.
      const d = tmp("d");
      const ictx = this.ctx(env, "eager", { place: val.place, shape: info.shape });
      this.emit(
        `let ${d}: ${this.m.rustType(info.shape)} = ${toStored(ictx, compile(ictx, f.derive), info.shape)};`
      );
      val = { place: d, input: false };
    }
    return { late, type: f.type, val };
  }

  /**
   * Whether a value of type `t` can be written as a fixup (its size known without its value): a
   * `uint(w)` whose width is `known` where it is written (not after layout).
   */
  private deferrable(
    t: IrType,
    derive: IrExpr | undefined,
    known: (e: IrExpr) => boolean
  ): boolean {
    const x = effectiveLayers(this.m, t).inner;
    if (x.kind === "transform") return this.deferrable(x.inner, derive, known);
    if (x.kind === "prim" || x.kind === "bool" || x.kind === "enum") return true;
    if (x.kind === "dynInt") return literalInt(x.width) !== undefined || known(x.width);
    if (x.kind === "extern") {
      const ex = this.m.extern(x.extern);
      return ex.kind === "type" && ex.fixedSize !== undefined;
    }
    const isOffsets =
      derive?.kind === "call" &&
      derive.callee.kind === "builtin" &&
      derive.callee.name === "offsets" &&
      derive.args[0]?.kind === "field";
    if (x.kind === "array" || x.kind === "bytes") {
      if (x.kind === "array" && !this.deferrable(x.element, undefined, known)) return false;
      if (x.length.kind === "count") return true;
      return (x.length.kind === "rest" || x.length.kind === "until") && isOffsets;
    }
    return false;
  }

  /**
   * The fixup phase of a derived value: `2 + zeroSelf` for self-zeroing checksums, `2` when it
   * reads final bytes, `1` when it reads `@ref` offsets (resolved after layout), else `0`.
   */
  private phaseOf(
    e: IrExpr | undefined,
    scope: readonly Frame[],
    zeroSelf: number | undefined
  ): number {
    if (zeroSelf !== undefined) return 2 + zeroSelf;
    if (!e) return 0;
    if (this.readsContent(e, scope)) return 2;
    return this.m.usesRefExpr(this.sm, e, scope) ? 1 : 0;
  }

  /** Whether an expression reads final bytes (`bytesof`, `encode`, `written`, checksums), transitively. */
  private readsContent(e: IrExpr, scope: readonly Frame[], seen = new Set<string>()): boolean {
    let hit = false;
    walkExpr(e, x => {
      if (hit) return;
      if (x.kind === "call" && x.callee.kind === "builtin" && !x.argType) {
        const n = x.callee.name;
        const a = x.args[0];
        if (n === "bytesof" || n === "encode" || n === "written") hit = true;
        else if ((n === "crc32" || n === "adler32") && a && a.type.kind !== "bytes") hit = true;
      } else if (x.kind === "field" && !seen.has(x.name)) {
        seen.add(x.name);
        for (const f of fieldsAt(this.sm, x.name, scope))
          if (
            f.derive &&
            f.input !== "required" &&
            this.readsContent(f.derive, framesOf(this.sm, f), seen)
          )
            hit = true;
      }
    });
    return hit;
  }

  private field(f: IrField, env: WEnv): void {
    if (f.from) return;
    if (f.virtual) return this.virtualField(f, env);
    const info = declInfo(this.sm, f);
    const pe = this.preEncoded.get(f);
    if (pe) return this.preEncodedField(f, info, pe, env);
    const fenv = this.fieldEnv(f, env);
    this.emit(`w.push_field(${strLit(fieldDisplayName(f.name))});`);
    const { late, type, val } = this.fieldValue(f, info, env, fenv);
    if (f.placement) this.placed(f, type, val, fenv);
    else {
      // Leading alignment and padding are written before the field's measured span.
      const { inner, layers } = effectiveLayers(this.m, type);
      const { leading, rest } = splitLeading(layers);
      this.leadingPads(leading, fenv);
      const slots = this.fieldSlots(f.name, type, rest.length);
      const bearing = this.scoped(type);
      if (bearing) this.emit(`w.enter(yr::Key::Field(${strLit(f.name)}));`);
      this.layered(inner, rest, val, { ...fenv, slots, levels: rest.length });
      if (bearing) this.emit("w.leave();");
    }
    this.fieldChecks(f.checks, info, late, val, env, !!f.derive && f.input !== "required");
    this.emit("w.pop_path();");
  }

  /** A field encoded ahead of time where it goes: its bytes, in the `@size` layers around them. */
  private preEncodedField(f: IrField, info: FieldInfo, pe: PreEncoded, env: WEnv): void {
    const fenv = this.fieldEnv(f, env);
    this.emit(`w.push_field(${strLit(fieldDisplayName(f.name))});`);
    const { layers } = effectiveLayers(this.m, f.type);
    const { leading, rest } = splitLeading(layers);
    this.leadingPads(leading, fenv);
    // the levels from the pre-encoded bytes outwards
    const slots = new Map<Level, string[]>();
    for (const [k, v] of this.fieldSlots(f.name, f.type, rest.length)) {
      if (k === "all") slots.set(k, v);
      else if (k >= pe.innerLen) slots.set(k - pe.innerLen, v);
    }
    const mk = tmp("mk");
    this.emit(`let ${mk} = w.mark();`, `w.attach_units(${mk}, &${pe.v}.1);`);
    this.layered(effectiveLayers(this.m, f.type).inner, pe.outer, pe.val!, {
      ...fenv,
      slots,
      levels: pe.outer.length,
      raw: pe.v
    });
    this.fieldChecks(f.checks, info, false, pe.val!, env, !!f.derive && f.input !== "required");
    this.emit("w.pop_path();");
  }

  /**
   * The slots of a field keyed by effective level (struct-level layers first, then the use-site
   * layers the IR's `encodedSize(x, k)` indices count). Levels at or above `restLen` are "all".
   */
  private fieldSlots(name: string, type: IrType, restLen: number): Map<Level, string[]> {
    const nStruct = structLayerCount(this.m, type);
    const slots = new Map<Level, string[]>();
    const add = (k: Level, v: string) => {
      const l = slots.get(k) ?? [];
      if (!l.includes(v)) l.push(v);
      slots.set(k, l);
    };
    for (const l of this.measured.get(name) ?? []) {
      const v = this.slotVar(name, l);
      if (l === "all") add("all", v);
      else {
        const eff = l + nStruct;
        add(eff >= restLen ? "all" : eff, v);
      }
    }
    return slots;
  }

  private leadingPads(leading: IrLayer[], env: WEnv): void {
    for (const l of leading) {
      if (l.kind === "align") this.emit(this.alignStmt(l, env));
      else if (l.kind === "padBefore") this.emit(this.padStmt(l, env));
    }
  }

  private fieldChecks(
    checks: IrField["checks"],
    info: FieldInfo,
    late: boolean,
    val: Val,
    env: WEnv,
    derived: boolean
  ): void {
    for (const c of checks) {
      // `@verify` holds: the writer stores the formula.
      if (c.strictOnly || c.deferred) continue;
      if (late || this.m.isLateExpr(this.sm, c.expr, env.scope)) {
        const lctx = this.ctx(
          env,
          "late",
          late ? { e: this.lateValue(info, env) } : { place: val.place, shape: unbox(info.shape) }
        );
        if (!late && !val.input) continue;
        const cond = asBool(compile(lctx, c.expr));
        this.emit(
          this.lateCheck(
            `if !${cond} { return Err(yr::YaffleError::new(yr::ErrorCode::Check, ${strLit("check failed: " + c.message)})); }`
          )
        );
      } else {
        const cctx = this.ctx(env, "eager", { place: val.place, shape: unbox(info.shape) });
        if (derived && val.place === "") continue;
        const cond = asBool(compile(cctx, c.expr));
        this.emit(
          `if !${cond} { return Err(yr::YaffleError::new(yr::ErrorCode::Check, ${strLit("check failed: " + c.message)})); }`
        );
      }
    }
  }

  /** The late value of a derived field, as an expression evaluated in a fixup closure. */
  private lateValue(info: FieldInfo, env: WEnv): CExpr {
    if (!info.derive) throw new BackendError("lateValue of a field without a formula");
    const ctx = this.ctx(
      env,
      "late",
      env.late?.it ?? this.requiredIt(info),
      new Set(),
      info.ir?.zeroSelf
    );
    const v = compile(ctx, info.derive);
    // a normalizer's `it` is the raw input; a derive is the field's value
    return env.late?.it ? v : this.derivedRaw(info, v, ctx);
  }

  /** Late byte-reads (slots read by bytesof/encode/crc of non-bytes) of an expression, transitively. */
  private lateReads(e: IrExpr, scope: readonly Frame[], seen = new Set<string>()): string[] {
    const out: string[] = [];
    walkExpr(e, x => {
      if (x.kind === "call" && x.callee.kind === "builtin") {
        const n = x.callee.name;
        const a = x.args[0];
        if (a?.kind === "field") {
          if (n === "bytesof" || ((n === "crc32" || n === "adler32") && a.type.kind !== "bytes"))
            out.push(this.slotVar(a.name, "all"));
          if (n === "encode") out.push(this.slotVar(a.name, 0));
        }
        // `bytesof(this)`: the struct's bytes (it waits for the formulas computed in them, except
        // later self-zeroing ones: their phase is higher)
        if (a?.kind === "this" && (n === "bytesof" || n === "encode")) {
          const v = this.slotVars.get(n === "encode" ? "$this|0" : "$this|all");
          if (v) out.push(v);
        }
      } else if (x.kind === "field" && !seen.has(x.name)) {
        // every declaration the reference may mean (one per exclusive branch)
        for (const f of fieldsAt(this.sm, x.name, scope)) {
          if (!f.derive || !this.m.isLateDecl(this.sm, f)) continue;
          seen.add(x.name);
          out.push(...this.lateReads(f.derive, framesOf(this.sm, f), seen));
        }
      }
    });
    return [...new Set(out)];
  }

  /**
   * The layout key of a placed field: a pointer table `_ptr_<name>` of a `@ref` `<name>` is laid
   * out as `<name>` (`layout { <name> }` orders the table).
   */
  private layoutKey(name: string, env: WEnv): string {
    if (!name.startsWith("_ptr_")) return name;
    const base = name.slice(5);
    const bf = fieldAt(this.sm, base, env.scope ?? [])?.ir;
    if (!bf) return name;
    const bt = effectiveLayers(this.m, bf.type).inner;
    return bf.placement?.ownership === "ref" ||
      (bt.kind === "array" && bt.elementPlacement?.ownership === "ref")
      ? base
      : name;
  }

  private placed(f: IrField, type: IrType, val: Val, env: WEnv): void {
    const pl = f.placement!;
    const ctx = this.ctx(env, "eager");
    const { inner, layers } = effectiveLayers(this.m, type);
    const { aligns, rest } = leadingAligns(layers);
    const slots = this.fieldSlots(f.name, type, rest.length);
    const allSlots = slots.get("all") ?? [];
    const isRef = pl.ownership === "ref";
    const hash = strLit(typeHash(inner));
    const identStruct = inner.kind === "struct" && this.m.identStructs.has(inner.struct);
    // The value as stored: `Option<…>` when nullable, `Rc<…>` for pointers and `@ref` targets.
    const info = declInfo(this.sm, f);
    const shape: Shape = val.input && !env.late ? unbox(info.shape) : this.m.shapeOfType(type, "");
    const nullable = !!pl.nullWhen && !pl.emptyIsNull && shape.k === "option";
    const held = shape.k === "option" ? shape.inner : shape;
    /** The statements placing the target held at `place` (of shape `held`). */
    const placeTarget = (place: string): string[] => {
      const tp = held.k === "rc" ? `(*${place})` : place;
      const pid = tmp("pid");
      const out: string[] = [];
      if (isRef) {
        if (!val.input)
          throw new BackendError(`${this.sm.name}.${f.name}: @ref targets need an input value`);
        out.push(
          `let ${pid} = w.ref_target(&${tp}, ${identStruct ? `${tp}.__id.id` : "0"}, ${hash}, None)?;`,
          ...allSlots.map(s => `w.set_slot(${s}, yr::Span::Place(${pid}));`)
        );
        return out;
      }
      const opts = [`align: vec![${aligns.map(a => this.alignExpr(a, env)).join(", ")}]`];
      if (pl.constraint)
        opts.push(`constraint: Some((${pl.constraint.modulus}u64, ${pl.constraint.remainder}u64))`);
      if (pl.trailer)
        opts.push(`trailer: Some(yr::int::to::<u64>(${asInt(compile(ctx, pl.trailer))})?)`);
      else if (pl.fixed)
        opts.push(`fixed: Some(yr::int::to::<u64>(${asInt(compile(ctx, pl.offset))})?)`);
      else if (pl.givenBy) {
        // optional offset fields: exactly at the offset when the input gives them
        const given = pl.givenBy
          .map(n => `${fieldAccess(fieldAt(this.sm, n, env.scope ?? [])!, "v").code}.is_some()`)
          .join(" && ");
        opts.push(
          `fixed: if ${given} { Some(yr::int::to::<u64>(${asInt(compile(ctx, pl.offset))})?) } else { None }`
        );
      }
      if (pl.min) opts.push(`min: Some(yr::int::to::<u64>(${asInt(compile(ctx, pl.min))})?)`);
      const body = this.capture(() =>
        this.layered(
          inner,
          rest,
          { place: tp, input: val.input },
          { ...env, slots: withoutAll(slots), levels: rest.length }
        )
      );
      // The same object placed twice (shared identity on read, `$ref` in JSON) is one target,
      // shared with pointers to it too.
      let ident = "None";
      if (held.k === "rc" && val.input && !env.late) {
        const addr = `Rc::as_ptr(&${place}) as *const () as usize`;
        ident = `Some((${identStruct ? `${tp}.__id.key(${addr})` : addr}, ${hash}))`;
      } else if (identStruct && val.input && !env.late)
        ident = `Some((${tp}.__id.key(&${tp} as *const _ as *const () as usize), ${hash}))`;
      const key = strLit(this.layoutKey(f.name, env));
      out.push(
        `let ${pid} = w.place(${ident}, yr::Key::Field(${key}), yr::PlaceOpts { ${opts.join(", ")}, ..Default::default() }, |w: &mut yr::Writer<'a>| -> yr::Result<()> {`,
        ...indent(body),
        "    Ok(())",
        "})?;",
        ...allSlots.map(s => `w.set_slot(${s}, yr::Span::Place(${pid}));`)
      );
      // the same object placed again isn't written again: what it measured is the first's
      const innerSlots = [...withoutAll(slots).values()].flat();
      if (ident !== "None" && innerSlots.length)
        out.push(`w.share_slots(${pid}, &[${innerSlots.join(", ")}]);`);
      // The offset expression must agree with where the layout put the target.
      const sv = allSlots[0] ?? this.slotVars.get(`${f.name}|all`);
      if (!pl.fixed && !pl.trailer && sv && this.m.isLateExpr(this.sm, pl.offset, env.scope)) {
        const want = asInt(compile(this.ctx(env, "late"), pl.offset));
        // An empty target accepts any offset.
        const sized =
          !env.late &&
          (inner.kind === "array" || inner.kind === "bytes" || inner.kind === "string");
        const ne = sized ? `!${tp}.is_empty()` : "true";
        out.push(
          this.lateCheck(
            `if __ne && ${want} != __r.offset(${sv})? { return Err(yr::YaffleError::derive("the placement offset does not match where the target was placed")); }`,
            `let __ne: bool = ${ne}; `
          )
        );
      }
      return out;
    };
    const nullSlots = allSlots.map(s => `w.set_slot(${s}, yr::Span::Null);`);
    let isNull: string | undefined;
    if (nullable) {
      const t = tmp("t");
      isNull = `${val.place}.is_none()`;
      this.emit(
        `match &${val.place} {`,
        `    None => { ${nullSlots.join(" ")} }`,
        `    Some(${t}) => {`,
        ...indent(placeTarget(`(*${t})`), 2),
        "    }",
        "}"
      );
    } else if (pl.emptyIsNull && !env.late) {
      // `@nullable(empty)`: an empty array isn't placed, and its offset is the null value.
      isNull = `${val.place}.is_empty()`;
      this.emit(
        `if ${isNull} {`,
        ...indent(nullSlots),
        "} else {",
        ...indent(placeTarget(val.place)),
        "}"
      );
    } else this.emit(...placeTarget(val.place));
    // The null test of the offset must agree with whether the value is null.
    if (pl.nullWhen && isNull) {
      const cond = asBool(compile(this.ctx(env, "late"), pl.nullWhen));
      this.emit(
        this.lateCheck(
          `if ${cond} != __isn { return Err(yr::YaffleError::derive("nullable offset disagrees with target value")); }`,
          `let __isn: bool = ${isNull}; `
        )
      );
    }
  }

  private bits(b: IrBits, env: WEnv): void {
    const pi = primInfo(b.storage);
    // A bit field derived from a size, position or content (`u8 n:4` with `B body @size(n)`):
    // the whole unit is computed after layout.
    // a normalizing formula (`= k == 1 ? d.length : it`) applies to the input
    const normalizing = (bf: IrBitField): boolean =>
      !!bf.derive && bf.input === "required" && usesIt(bf.derive);
    const late = b.fields.some(
      bf =>
        bf.name !== null &&
        (this.m.isLateDecl(this.sm, declInfo(this.sm, bf)) ||
          (normalizing(bf) &&
            this.m.isLateExpr(this.sm, bf.derive!, framesOf(this.sm, declInfo(this.sm, bf)))))
    );
    const mode = late ? "late" : "eager";
    const u = tmp("u");
    const body: string[] = [`let mut ${u}: u64 = 0;`];
    const reads: string[] = [];
    let phase = 0;
    for (const bf of b.fields) {
      if (bf.name === null) continue;
      const info = declInfo(this.sm, bf);
      if (late && bf.derive)
        phase = Math.max(phase, this.phaseOf(bf.derive, framesOf(this.sm, info), undefined));
      if (!late) body.push(`w.push_field(${strLit(bf.name)});`);
      let value: CExpr;
      const t = bf.type.kind === "layered" ? bf.type.inner : bf.type;
      if (bf.derive && (bf.input !== "required" || normalizing(bf))) {
        const it = normalizing(bf) ? { e: load(fieldPlace(info, "v"), info.shape) } : undefined;
        value = compile(it ? this.ctx(env, mode, it) : this.ctx(env, mode), bf.derive);
        if (late) reads.push(...this.lateReads(bf.derive, framesOf(this.sm, info)));
      } else if (t.kind === "transform" && !t.write) {
        // a one-way transform keeps the raw bits
        const p = fieldPlace(info, "v");
        value = load(`${p}.raw`, this.m.shapeOfType(t.inner, ""));
      } else value = load(fieldPlace(info, "v"), info.shape);
      let x = asInt(value);
      if (t.kind === "transform" && t.write) {
        // `as` on a bit field: the bits hold `write(value)`, which must read back as the value
        const innerShape = this.m.shapeOfType(t.inner, "");
        const raw = tmp("raw");
        const wctx = this.ctx(env, mode, { e: value });
        body.push(
          `let ${raw}: ${this.m.rustType(innerShape)} = ${toStored(wctx, compile(wctx, t.write), innerShape)};`
        );
        if (t.valueType.kind !== "float") {
          const rctx = this.ctx(env, mode, { place: raw, shape: innerShape });
          const back = compile(rctx, t.read);
          body.push(
            `if !${eqExpr(back, value)} { return Err(yr::YaffleError::input("the value does not round-trip through its transform")); }`
          );
        }
        x = asInt(load(raw, innerShape));
      }
      const xv = tmp("bx");
      const signed =
        (bf.type.kind === "prim" && primInfo(bf.type.prim).signed) ||
        (bf.type.kind === "enum" && primInfo(this.m.enum(bf.type.enum).ir.storage).signed);
      const lo = signed ? `-(1i128 << ${bf.width - 1})` : "0";
      const hi = signed ? `(1i128 << ${bf.width - 1})` : `(1i128 << ${bf.width})`;
      body.push(
        `let ${xv}: i128 = ${x};`,
        `if ${xv} < ${lo} || ${xv} >= ${hi} { return Err(yr::YaffleError::range(format!("{} does not fit in ${bf.width} bits", ${xv}))); }`,
        `${u} |= ((${xv} as u64) & ${bf.width >= 64 ? "u64::MAX" : `0x${((1n << BigInt(bf.width)) - 1n).toString(16)}u64`}) << ${bf.shift};`
      );
      for (const c of bf.checks) {
        if (c.strictOnly) continue;
        // `it` is the raw integer: checks that don't apply to it (enum members) are skipped.
        let cond: string;
        try {
          cond = asBool(compile(this.ctx(env, mode, { e: { code: xv, t: { k: "int" } } }), c.expr));
        } catch {
          continue;
        }
        body.push(
          `if !${cond} { return Err(yr::YaffleError::new(yr::ErrorCode::Check, ${strLit("check failed: " + c.message)})); }`
        );
      }
      if (!late) body.push("w.pop_path();");
    }
    const en = endianCode(b.endian, env.endian);
    if (!late) {
      this.emit(...body, `w.uint(${u}, ${pi.bytes}, ${en});`);
      return;
    }
    this.emit(
      `{ ${LATE_CAPTURES} w.fixup(${pi.bytes}, ${phase}, vec![${[...new Set(reads)].join(", ")}], Box::new(move |__r: &yr::Resolver| -> yr::Result<Vec<u8>> { ${body.join(" ")} Ok(yr::prim::enc_uint(${u}, ${pi.bytes}, ${en})) }))?; }`
    );
  }

  // ─── Types ─────────────────────────────────────────────────────────────────

  writeType(t: IrType, val: Val, env: WEnv): void {
    const { inner, layers } = effectiveLayers(this.m, t);
    this.layered(inner, layers, val, { ...env, levels: layers.length });
  }

  /** Writes `inner` wrapped in `layers` (innermost first); records measured levels. */
  private layered(inner: IrType, layers: IrLayer[], val: Val, env: WEnv): void {
    const isAll = layers.length === env.levels;
    const slots = [
      ...(env.slots.get(layers.length) ?? []),
      ...(isAll ? (env.slots.get("all") ?? []) : [])
    ];
    const mk = slots.length > 0 && !env.inVia ? tmp("mk") : undefined;
    if (mk) this.emit(`let ${mk} = w.mark();`);
    this.layeredInner(inner, layers, val, env);
    if (mk)
      this.emit(
        `{ let __sp = w.span_from(${mk}); ${slots.map(s => `w.set_slot(${s}, __sp.clone());`).join(" ")} }`
      );
  }

  private layeredInner(inner: IrType, layers: IrLayer[], val: Val, env: WEnv): void {
    if (layers.length === 0) return this.plain(inner, val, env);
    const l = layers[layers.length - 1]!;
    const rest = layers.slice(0, -1);
    if (l.kind === "via" && env.late)
      throw new BackendError(
        `${this.sm.name}.${env.field}: a layout-dependent value inside a codec`
      );
    const next = (e: WEnv) => this.layered(inner, rest, val, e);
    this.layer(l, rest, env, "value", next, pl => {
      // Levels inside this codec (above any inner codec) measure its decoded bytes.
      const innerVia = rest.findLastIndex(x => x.kind === "via");
      for (let k = innerVia + 1; k < layers.length; k++)
        for (const sv of env.slots.get(k) ?? [])
          this.emit(`w.set_slot(${sv}, yr::Span::Data(${pl}.clone()));`);
    });
  }

  private plain(t: IrType, val: Val, env: WEnv): void {
    // a pre-encoded field: its bytes
    if (env.raw) return this.emit(`w.bytes(&${env.raw}.0);`);
    if (env.late) return this.latePlain(t, env);
    // a value `@ref` placements may point at
    const refKey = this.m.refKeys.has(typeKey(t)) && val.input ? typeHash(t) : undefined;
    const cm = refKey ? tmp("cm") : undefined;
    if (cm) this.emit(`let ${cm} = w.mark();`);
    this.plainInner(t, val, env);
    const cid =
      t.kind === "struct" && this.m.identStructs.has(t.struct) ? `${val.place}.__id.id` : "0";
    if (cm)
      this.emit(
        `{ let __ce = w.mark(); w.candidate(&${val.place}, ${cid}, ${strLit(refKey!)}, ${cm}, __ce)?; }`
      );
  }

  private plainInner(t: IrType, val: Val, env: WEnv): void {
    const p = val.place;
    switch (t.kind) {
      case "prim":
        return this.emit(writePrim(t.prim, p, endianCode(t.endian, env.endian)));
      case "dynInt": {
        const width = asInt(compile(this.ctx(env, "eager"), t.width));
        return this.emit(
          `w.dyn_int(${p} as i128, yr::int::len(${width})?, ${t.signed}, ${endianCode(t.endian, env.endian)})?;`
        );
      }
      case "bool":
        return this.emit(`w.bool(${p});`);
      case "string": {
        if (t.length.kind === "count" && this.m.isLateExpr(this.sm, t.length.expr, env.scope)) {
          // a count known only after the string is written (`u16 n = sizeof(name)  char name[n]`):
          // the string is written as it is, and its code units checked against the count after layout
          const so = tmp("so");
          this.emit(
            `let ${so} = w.mark().off;`,
            `w.string(&${p}, ${encodingRust(t.encoding)}, ${endianCode(t.endian, env.endian)}, yr::StrLen::${t.exact ? "RestExact" : "Rest"}(0))?;`
          );
          this.lengthCheck(t.length.expr, `((w.mark().off - ${so}) / ${t.unit})`, env);
          return;
        }
        const len =
          t.length.kind === "count"
            ? `yr::StrLen::${t.exact ? "Exact" : "Count"}(yr::int::len(${asInt(compile(this.ctx(env, "eager"), t.length.expr))})?)`
            : t.length.kind === "until"
              ? `yr::StrLen::Until(yr::int::to::<u64>(${asInt(compile(this.ctx(env, "eager"), t.length.terminator))})?)`
              : t.exact
                ? "yr::StrLen::RestExact(0)"
                : "yr::StrLen::Rest(0)";
        return this.emit(
          `w.string(&${p}, ${encodingRust(t.encoding)}, ${endianCode(t.endian, env.endian)}, ${len})?;`
        );
      }
      case "bytes": {
        if (t.length.kind === "count") this.lengthCheck(t.length.expr, `${p}.len()`, env);
        if (t.length.kind === "until") {
          const tb = tmp("tb");
          const term = asInt(compile(this.ctx(env, "eager"), t.length.terminator));
          this.emit(
            `let ${tb}: u8 = yr::int::to::<u8>(${term})?;`,
            `if ${p}.contains(&${tb}) { return Err(yr::YaffleError::input("bytes contain their terminator")); }`,
            `w.bytes(&${p});`,
            `w.u8(${tb});`
          );
          return;
        }
        if (t.length.kind === "untilPredicate") {
          // The last byte must end the bytes, and no earlier one may.
          const k = tmp("k");
          const x = tmp("x");
          const U8: Shape = { k: "int", rust: "u8", bits: 8, signed: false };
          const pred = asBool(
            compile(this.ctx(env, "eager", { place: `(*${x})`, shape: U8 }), t.length.predicate)
          );
          this.emit(
            `if ${p}.is_empty() { return Err(yr::YaffleError::new(yr::ErrorCode::Check, "until: the byte array needs an element that ends it")); }`,
            `for (${k}, ${x}) in ${p}.iter().enumerate() { if ${pred} != (${k} + 1 == ${p}.len()) { return Err(yr::YaffleError::new(yr::ErrorCode::Check, "until: only the last byte may (and must) end the array")); } }`
          );
        }
        return this.emit(`w.bytes(&${p});`);
      }
      case "array":
        return this.array(t, val, env);
      case "struct":
        return this.structValue(t, val, env);
      case "enum": {
        const en = this.m.enum(t.enum);
        const pi = primInfo(en.ir.storage);
        const e = endianCode(t.endian, env.endian);
        return this.emit(
          pi.signed
            ? `w.sint(${p}.to_raw() as i64, ${pi.bytes}, ${e});`
            : `w.uint(${p}.to_raw() as u64, ${pi.bytes}, ${e});`
        );
      }
      case "extern":
        return this.externValue(t, val, env);
      case "union":
        return this.unionValue(t, val, env);
      case "transform":
        return this.transformValue(t, val, env);
      case "layered":
        return this.writeType(t, val, env);
    }
  }

  private structValue(t: Extract<IrType, { kind: "struct" }>, val: Val, env: WEnv): void {
    const p = val.place;
    const sm = this.m.struct(t.struct);
    // `offsetof(<this field>)` in the arguments is the current position.
    const own = env.self && env.self.depth === env.indices.length ? env.self.field : undefined;
    const ctx = this.ctx(own ? { ...env, selfArgs: true } : env, "eager");
    const args = sm.params.map((pm, i) => {
      const a = t.args[i];
      if (!a) throw new BackendError(`missing argument ${pm.ir.name} for ${sm.name}`);
      return toParamValue(ctx, compile(ctx, a), pm.shape);
    });
    // a value pointers or `at` fields may refer to: they point here instead of writing a copy
    if (this.m.identStructs.has(t.struct) && val.input && !env.late && !sm.ir.base)
      this.emit(
        `w.anchor((${p}.__id.key(&${p} as *const _ as *const () as usize), ${strLit(typeHash(t))}))?;`
      );
    // Computed struct values (`filter`/`sortedBy` over struct arrays) are
    // values of the same generated type, so they are written like inputs.
    return this.emit(`${sm.name}::write_body(w, &${p}${args.map(a => ", " + a).join("")})?;`);
  }

  private externValue(t: Extract<IrType, { kind: "extern" }>, val: Val, env: WEnv): void {
    const p = val.place;
    const ex = this.m.extern(t.extern);
    if (ex.kind !== "type") throw new BackendError(`${ex.name} is not an extern type`);
    const path = this.m.externPath(t.extern);
    const ctx = this.ctx(env, "eager");
    const b = tmp("b");
    this.emit(
      `let ${b} = yr::ExternType::write(&${path}, &${p}, &[${t.args.map((a, i) => codecArg(compile(ctx, a), ex.params[i]?.type.kind)).join(", ")}]).map_err(yr::YaffleError::codec)?;`
    );
    if (ex.fixedSize !== undefined)
      this.emit(
        `if ${b}.len() != ${ex.fixedSize} { return Err(yr::YaffleError::input("extern type wrote the wrong number of bytes")); }`
      );
    return this.emit(`w.byte_vec(${b});`);
  }

  private unionValue(t: Extract<IrType, { kind: "union" }>, val: Val, env: WEnv): void {
    const p = val.place;
    const u = this.m.unionFor(t, "");
    const arms: string[] = [];
    for (const v of u.variants) {
      const x = tmp("ux");
      const body = this.capture(() =>
        this.writeType(v.type, { place: deref(v.shape, `(*${x})`), input: val.input }, env)
      );
      arms.push(`${u.name}::${v.name}(${x}) => {`, ...indent(body), "}");
    }
    return this.emit(`match &${p} {`, ...indent(arms), "}");
  }

  private transformValue(t: Extract<IrType, { kind: "transform" }>, val: Val, env: WEnv): void {
    const p = val.place;
    const innerShape = this.m.shapeOfType(t.inner, "");
    if (!t.write) return this.writeType(t.inner, { place: `${p}.raw`, input: val.input }, env);
    const raw = tmp("raw");
    const valShape = this.m.shapeOfValue(t.valueType, "");
    const wctx = this.ctx(env, "eager", { place: p, shape: valShape });
    this.emit(
      `let ${raw}: ${this.m.rustType(innerShape)} = ${toStored(wctx, compile(wctx, t.write), innerShape)};`
    );
    if (valShape.k !== "float") {
      const rctx = this.ctx(env, "eager", { place: raw, shape: innerShape });
      const back = compile(rctx, t.read);
      this.emit(
        `if !${eqExpr(back, load(p, valShape))} { return Err(yr::YaffleError::input("the value does not round-trip through its transform")); }`
      );
    }
    return this.writeType(t.inner, { place: raw, input: false }, env);
  }

  /**
   * The encoding of a scalar value `x` of type `t` written by a fixup: its width and the code of
   * a `yr::Result<Vec<u8>>`. Undefined if `t` is not a scalar of fixed width. A `uint(w)`'s width
   * is computed now, by `pre`, into the variable `width`.
   */
  private lateScalar(
    t: IrType,
    x: CExpr,
    env: WEnv
  ): { width: number | string; enc: string; pre?: string } | undefined {
    if (t.kind === "layered") return this.lateScalar(t.inner, x, env);
    if (t.kind === "transform") return this.lateScalar(t.inner, x, env);
    if (t.kind === "prim") {
      const pi = primInfo(t.prim);
      const en = endianCode(t.endian, env.endian);
      if (!pi.float)
        return {
          width: pi.bytes,
          enc: `yr::write::enc_int(${asInt(x)}, ${pi.bytes}, ${en}, ${pi.signed})`
        };
      const f = x.t.k === "int" ? `(${x.code} as f64)` : x.code;
      const enc =
        pi.bits === 16
          ? `Ok(yr::prim::enc_uint(yr::prim::f64_to_f16(${f}) as u64, 2, ${en}))`
          : pi.bits === 32
            ? `Ok(yr::prim::enc_uint((${f} as f32).to_bits() as u64, 4, ${en}))`
            : `Ok(yr::prim::enc_uint((${f}).to_bits(), 8, ${en}))`;
      return { width: pi.bytes, enc };
    }
    if (t.kind === "enum") {
      const pi = primInfo(this.m.enum(t.enum).ir.storage);
      return {
        width: pi.bytes,
        enc: `yr::write::enc_int(${asInt(x)}, ${pi.bytes}, ${endianCode(t.endian, env.endian)}, ${pi.signed})`
      };
    }
    if (t.kind === "bool") return { width: 1, enc: `Ok(vec![${asBool(x)} as u8])` };
    if (t.kind === "dynInt") {
      const w = literalInt(t.width);
      const en = endianCode(t.endian, env.endian);
      if (w !== undefined)
        return {
          width: Number(w),
          enc: `yr::write::enc_dyn_int(${asInt(x)}, ${Number(w)}, ${t.signed}, ${en})`
        };
      const v = tmp("dw");
      const now = asInt(compile(this.ctx(env, "eager"), t.width));
      return {
        width: v,
        enc: `yr::write::enc_dyn_int(${asInt(x)}, ${v}, ${t.signed}, ${en})`,
        pre: `let ${v}: usize = yr::int::len(${now})?;`
      };
    }
    if (t.kind === "extern") {
      const ex = this.m.extern(t.extern);
      if (ex.kind !== "type" || ex.fixedSize === undefined) return undefined;
      const lctx = this.ctx(env, "late");
      const vshape = this.m.shapeOfValue(ex.valueType, "");
      const args = t.args.map((a, i) => codecArg(compile(lctx, a), ex.params[i]?.type.kind));
      return {
        width: ex.fixedSize,
        enc: `{ let __ev: ${this.m.rustType(vshape)} = ${toStored(lctx, x, vshape)}; let __b = yr::ExternType::write(&${this.m.externPath(t.extern)}, &__ev, &[${args.join(", ")}]).map_err(yr::YaffleError::codec)?; if __b.len() != ${ex.fixedSize} { Err(yr::YaffleError::input("extern type wrote the wrong number of bytes")) } else { Ok(__b) } }`
      };
    }
    return undefined;
  }

  /** A late derived value: reserved bytes filled after layout. */
  private latePlain(t: IrType, env: WEnv): void {
    const info = env.late!.field;
    const e = this.lateValue(info, env);
    const scope = framesOf(this.sm, info);
    const reads = info.derive ? this.lateReads(info.derive, scope) : [];
    const phase = this.phaseOf(info.derive, scope, info.ir?.zeroSelf);
    const ectx = this.ctx(env, "eager");
    const pre: string[] = [];
    const after: string[] = [];
    let width: number | string;
    let enc: string;
    const scalar = this.lateScalar(t, e, env);
    if (scalar) {
      width = scalar.width;
      enc = scalar.enc;
      if (scalar.pre) pre.push(scalar.pre);
    } else if (t.kind === "array" || t.kind === "bytes") {
      // `u32 offsets[n] = offsets(items)`: n known now, the elements after layout
      const n = tmp("n");
      let count: string;
      // `offsets(items)`: one element per element of `items`
      const d = info.derive;
      const a = d?.kind === "call" ? d.args[0] : undefined;
      const src = a?.kind === "field" ? fieldAt(this.sm, a.name, scope) : undefined;
      if (t.length.kind === "count") {
        const isOffsets =
          d?.kind === "call" && d.callee.kind === "builtin" && d.callee.name === "offsets";
        if (src && isOffsets && this.m.isLateExpr(this.sm, t.length.expr, scope)) {
          // a count known only after layout (`let n = bytesof(h)[2]` over a size the layout
          // fills in) can't reserve the room now: checked against items' length after layout
          count = `${fieldPlace(src, "v")}.len()`;
          this.lengthCheck(t.length.expr, count, env);
        } else count = `yr::int::len(${asInt(compile(ectx, t.length.expr))})?`;
      } else {
        // `offsets(items)` with a `rest` or `until` length: one per element of `items`
        if (!src || (t.length.kind !== "rest" && t.length.kind !== "until"))
          throw new BackendError(
            `${this.sm.name}.${info.name}: a layout-dependent array of this length is not supported`
          );
        count = `${fieldPlace(src, "v")}.len()`;
        if (t.length.kind === "until") {
          const term = compile(ectx, t.length.terminator);
          if (t.kind === "bytes") after.push(`w.u8(yr::int::to::<u8>(${asInt(term)})?);`);
          else {
            const elemShape = this.m.shapeOfType(t.element, "", false);
            const tv = tmp("term");
            after.push(
              `let ${tv}: ${this.m.rustType(elemShape)} = ${toStored(ectx, term, elemShape)};`,
              ...this.capture(() =>
                this.writeType(t.element, { place: tv, input: false }, withoutLate(env))
              )
            );
          }
        }
      }
      pre.push(`let ${n}: usize = ${count};`);
      if (t.kind === "bytes") {
        width = n;
        enc = `{ let __b: Vec<u8> = (${e.code}).iter().map(|__x| u8::try_from(*__x as i128).map_err(|_| yr::YaffleError::range(format!("{} does not fit in u8", __x)))).collect::<yr::Result<Vec<u8>>>()?; if __b.len() != ${n} { Err(yr::YaffleError::derive(format!("{} bytes derived, the length expression says {}", __b.len(), ${n}))) } else { Ok(__b) } }`;
      } else {
        const elemShape =
          e.t.k === "ref" && e.t.shape.k === "array" ? e.t.shape.elem : intShape(64, true);
        const el = this.lateScalar(t.element, load("(*__x)", elemShape), env);
        if (!el)
          throw new BackendError(
            `${this.sm.name}.${info.name}: a layout-dependent array of ${t.element.kind} is not supported`
          );
        if (el.pre) pre.push(el.pre);
        width = `(${n} * ${el.width})`;
        enc = `{ let __v = ${e.code}; if __v.len() != ${n} { return Err(yr::YaffleError::derive(format!("{} elements derived, the length expression says {}", __v.len(), ${n}))); } let mut __o: Vec<u8> = Vec::with_capacity(${n} * ${el.width}); for __x in __v.iter() { __o.extend(${el.enc}?); } Ok(__o) }`;
      }
    } else
      throw new BackendError(
        `${this.sm.name}.${info.name}: a layout-dependent value of type ${t.kind} is not supported`
      );
    const lists = [...offsetLists(this.sm.ir)].map(
      f => `let ${offsetsVar(f)} = ${offsetsVar(f)}.clone();`
    );
    this.emit(
      `{ ${pre.join(" ")} ${LATE_CAPTURES} ${lists.join(" ")} w.fixup(${width}, ${phase}, vec![${reads.join(", ")}], Box::new(move |__r: &yr::Resolver| -> yr::Result<Vec<u8>> { ${enc} }))?; }`,
      ...after
    );
  }

  private lengthCheck(expr: IrExpr, actual: string, env: WEnv): void {
    if (this.m.isLateExpr(this.sm, expr, env.scope)) {
      // Checked after layout; the actual length is captured now.
      const n = tmp("ln");
      const lctx = this.ctx(env, "late");
      this.emit(
        this.lateCheck(
          `let __want = ${asInt(compile(lctx, expr))}; if __want != ${n} { return Err(yr::YaffleError::derive(format!("{} elements written, but the length expression gives {}", ${n}, __want))); }`,
          `let ${n} = ${actual} as i128; `,
          // inside a codec region, the check may read sizes of the layers around it: run it last
          env.inVia
        )
      );
      return;
    }
    const want = asInt(compile(this.ctx(env, "eager"), expr));
    this.emit(
      `{ let __want = ${want}; if __want != ${actual} as i128 { return Err(yr::YaffleError::derive(format!("{} elements written, but the length expression gives {}", ${actual}, __want))); } }`
    );
  }

  private array(t: Extract<IrType, { kind: "array" }>, val: Val, env: WEnv): void {
    const p = val.place;
    const i = tmp("i");
    const e = tmp("e");
    const si = tmp("si");
    const sc = tmp("sc");
    const cnt = tmp("cnt");
    // `elementSizes(arr)` in the elements: the bytes of each element written so far
    const own = env.self && env.self.depth === env.indices.length ? env.self.field : undefined;
    const sizes = own !== undefined && usesElementSizes(t, own) ? tmp("z") : undefined;
    if (sizes && t.elementPlacement) throw new BackendError("elementSizes() needs inline elements");
    const eenv: WEnv = {
      ...env,
      indices: [...env.indices, i],
      count: cnt,
      slots: new Map(),
      levels: 0,
      key: `yr::Key::Index(${i})`,
      ...(sizes && own !== undefined ? { selfSizes: { name: own, local: sizes } } : {})
    };
    if (t.length.kind === "count") this.lengthCheck(t.length.expr, `${p}.len()`, env);
    // `$index` and `$count` of the structs written as elements
    const pre = [
      `let ${si} = w.index;`,
      `let ${sc} = w.array_count;`,
      `let ${cnt}: usize = ${p}.len();`,
      `w.array_count = Some(${cnt});`,
      ...(sizes ? [`let mut ${sizes}: Vec<i128> = Vec::new();`] : [])
    ];
    const post = [`w.index = ${si};`, `w.array_count = ${sc};`];
    if (t.elementPlacement) {
      this.emit(...pre, `for (${i}, ${e}) in ${p}.iter().enumerate() {`);
      this.emit(...indent(this.capture(() => this.placedElement(t, `(*${e})`, val, env, eenv))));
      this.emit("}", ...post);
      return;
    }
    const ctx = this.ctx(env, "eager");
    const elemBearing = this.scoped(t.element);
    const body = this.capture(() => {
      if (sizes) this.emit("let __p = w.mark();");
      if (elemBearing) this.emit(`w.enter(yr::Key::Index(${i}));`);
      this.writeType(t.element, { place: `(*${e})`, input: val.input }, eenv);
      if (elemBearing) this.emit("w.leave();");
      if (sizes) this.emit(`${sizes}.push(w.size_since(__p)?);`);
    });
    let termLines: string[] = [];
    if (t.length.kind === "until") {
      const term = compile(ctx, t.length.terminator);
      const elemShape = this.m.shapeOfType(t.element, "", false);
      body.unshift(
        `if ${eqExpr(load(`(*${e})`, elemShape), term)} { return Err(yr::YaffleError::input("an element equals the array's terminator")); }`
      );
      const tv = tmp("term");
      termLines = this.capture(() => {
        this.emit(
          `w.index = Some(${cnt});`,
          `let ${tv}: ${this.m.rustType(elemShape)} = ${toStored(ctx, term, elemShape)};`
        );
        this.writeType(
          t.element,
          { place: tv, input: false },
          { ...eenv, indices: [...env.indices, cnt], key: "yr::Key::Index(usize::MAX)" }
        );
      });
    }
    if (t.length.kind === "untilPredicate") {
      // The last element must satisfy the predicate and no earlier one may. Checked after the
      // element, which the predicate sees with `$offset` after it, as on read.
      const elemShape = this.m.shapeOfType(t.element, "", false);
      const pctx = this.ctx(eenv, "eager", { place: `(*${e})`, shape: elemShape });
      const pred = asBool(compile(pctx, t.length.predicate));
      body.push(
        `if ${pred} != (${i} + 1 == ${p}.len()) { return Err(yr::YaffleError::new(yr::ErrorCode::Check, "only the last element may satisfy the array's end condition")); }`
      );
      this.emit(
        `if ${p}.is_empty() { return Err(yr::YaffleError::new(yr::ErrorCode::Check, "an array ended by a condition can't be empty")); }`
      );
    }
    if (
      t.length.kind === "while" &&
      !someExpr(
        t.length.condition,
        x => x.kind === "peek" || (x.kind === "builtinValue" && x.name === "end")
      )
    ) {
      // Each element must satisfy the condition that lets it be read.
      const cond = asBool(compile(this.ctx(eenv, "eager"), t.length.condition));
      body.unshift(
        `if !${cond} { return Err(yr::YaffleError::new(yr::ErrorCode::Check, "while condition failed on write")); }`
      );
    }
    this.emit(
      ...pre,
      `for (${i}, ${e}) in ${p}.iter().enumerate() {`,
      `    w.index = Some(${i});`,
      `    w.push_index(${i});`,
      ...indent(body),
      "    w.pop_path();",
      "}",
      ...termLines,
      ...post
    );
  }

  /**
   * Element `elem` of an array placed element-wise (`T items[n] at offsets[$index]`, a pointer
   * array): a placeable (laid out, or exactly at its offset), a `@ref` target, or null.
   */
  private placedElement(
    t: Extract<IrType, { kind: "array" }>,
    elem: string,
    val: Val,
    env: WEnv,
    eenv: WEnv
  ): void {
    const ep = t.elementPlacement!;
    const i = eenv.indices[eenv.indices.length - 1]!;
    const isRef = ep.ownership === "ref";
    // pointer arrays (`T *items[n] : u32`) and `@ref` elements are `Rc`s
    const own = env.self && env.self.depth === env.indices.length ? env.self.field : undefined;
    const isRc = isRef || (own !== undefined && this.ptrNames.has(own));
    const nullable = !!ep.nullWhen && !ep.emptyIsNull;
    const inner = effectiveLayers(this.m, t.element).inner;
    const identStruct = inner.kind === "struct" && this.m.identStructs.has(inner.struct);
    const hash = strLit(typeHash(inner));
    const list =
      own !== undefined && offsetLists(this.sm.ir).has(own) ? offsetsVar(own) : undefined;
    const push = (x: string): string => (list ? `${list}.borrow_mut().push(${x});` : "");
    this.emit(`w.index = Some(${i});`, `w.push_index(${i});`);
    /** Statements placing the element held at `place` (an `Rc` when `isRc`). */
    const placeOne = (place: string): string[] => {
      const tp = isRc ? `(*${place})` : place;
      const pid = tmp("pid");
      if (isRef) {
        if (!val.input)
          throw new BackendError(`${this.sm.name}.${env.field}: @ref targets need an input value`);
        return [
          `let ${pid} = w.ref_target(&${tp}, ${identStruct ? `${tp}.__id.id` : "0"}, ${hash}, None)?;`,
          push(`Some(${pid})`)
        ];
      }
      const ectx = this.ctx(eenv, "eager");
      let fixed = "None";
      let ident = "None";
      if (ep.givenBy?.length) {
        // optional offsets (`at offsets[$index]`): exactly there when given, else laid out
        const given = ep.givenBy.map(n => {
          const gf = fieldAt(this.sm, n, env.scope ?? []);
          if (!gf) throw new BackendError(`${this.sm.name} has no field ${n}`);
          return `${fieldAccess(gf, "v").code}.is_some()`;
        });
        fixed = `if ${given.join(" && ")} { Some(yr::int::to::<u64>(${asInt(compile(ectx, ep.offset))})?) } else { None }`;
      } else if (!ep.laidOut) {
        fixed = `Some(yr::int::to::<u64>(${asInt(compile(ectx, ep.offset))})?)`;
      } else if (val.input) {
        // laid out: the same object placed again is one target
        if (isRc) {
          const addr = `Rc::as_ptr(&${place}) as *const () as usize`;
          ident = `Some((${identStruct ? `${tp}.__id.key(${addr})` : addr}, ${hash}))`;
        } else if (identStruct)
          ident = `Some((${tp}.__id.key(&${tp} as *const _ as *const () as usize), ${hash}))`;
      }
      const body = this.capture(() =>
        this.writeType(t.element, { place: tp, input: val.input }, eenv)
      );
      return [
        `let ${pid} = w.place(${ident}, yr::Key::Index(${i}), yr::PlaceOpts { fixed: ${fixed}, ..Default::default() }, |w: &mut yr::Writer<'a>| -> yr::Result<()> {`,
        ...indent(body),
        "    Ok(())",
        "})?;",
        push(`Some(${pid})`)
      ];
    };
    let isNull: string | undefined;
    if (nullable) {
      const x = tmp("x");
      isNull = `${elem}.is_none()`;
      this.emit(
        `match &${elem} {`,
        `    None => { ${push("None")} }`,
        `    Some(${x}) => {`,
        ...indent(placeOne(`(*${x})`), 2),
        "    }",
        "}"
      );
    } else if (ep.emptyIsNull) {
      isNull = `${elem}.is_empty()`;
      this.emit(`if ${isNull} { ${push("None")} } else {`, ...indent(placeOne(elem)), "}");
    } else this.emit(...placeOne(elem));
    if (ep.nullWhen && isNull) {
      // The null test of the element's offset must agree with whether it is null.
      const cond = asBool(compile(this.ctx(eenv, "late"), ep.nullWhen));
      this.emit(
        this.lateCheck(
          `if ${cond} != __isn { return Err(yr::YaffleError::derive("nullable element offset disagrees with value")); }`,
          `let __isn: bool = ${isNull}; `
        )
      );
    }
    this.emit("w.pop_path();");
  }
}

function withoutLate(env: WEnv): WEnv {
  const { late: _late, ...rest } = env;
  return rest;
}

/**
 * Code of the bytes (`&[u8]`) of an expression's value `val` encoded as `argType` (generalized
 * `sizeof`/`bytesof`/`encode`; `plain`: without the type's layers), by a writer of its own.
 */
export function exprEncodeCode(
  m: Model,
  sm: StructModel,
  ctx: ExprCtx,
  val: CExpr,
  argType: IrType,
  plain: boolean,
  endian: string,
  /** The context of the call (its `$index`, `$count` and lambda parameters); `ctx` if absent. */
  scope?: ExprCtx
): string {
  let t = argType;
  while (plain && t.kind === "layered") t = t.inner;
  const shape = m.shapeOfType(t, "", false);
  const v = tmp("ev");
  const tw = tmp("tw");
  // Read side: the fields the type refers to (struct arguments, lengths) are the reader's values.
  const readValues = new Map<string, string>();
  let pre = "";
  if (ctx.mode === "read") {
    const names = new Set<string>();
    visitType(t, { expr: e => void (e.kind === "field" && names.add(e.name)) });
    for (const name of names) {
      const f = fieldAt(sm, name, []);
      if (!f) continue;
      const r = ctx.field(name);
      const c = r.kind === "place" ? load(r.place, r.shape) : r.e;
      const rv = tmp("rv");
      pre += `let ${rv}: ${m.rustType(f.shape)} = ${toStored(ctx, c, f.shape)}; `;
      readValues.set(name, rv);
    }
  }
  const wg = new WriteGen(m, sm);
  const sc = scope ?? ctx;
  wg.callerScope = {
    index: sc.index,
    ...(sc.count ? { count: sc.count } : {}),
    ...(sc.lambda ? { lambda: sc.lambda } : {}),
    ...(sc.lambdaVals ? { lambdaVals: sc.lambdaVals } : {})
  };
  const code = wg.standaloneTypeCode(t, v, endian, readValues);
  return `(&{ ${pre}let ${v}: ${m.rustType(shape)} = ${toStored(ctx, val, shape)}; let __ar = yr::Arena::new(); let mut ${tw} = yr::Writer::with_arena(&__ar); ${tw}.begin_space(); { let w = &mut ${tw}; ${code.join(" ")} } ${tw}.end_base()? }[..])`;
}

function unbox(s: Shape): Shape {
  return s.k === "box" ? s.inner : s;
}

/** The value inside a boxed (recursive) field. */
function deref(s: Shape, place: string): string {
  return s.k === "box" ? `(*${place})` : place;
}

/** A type without its transform (derived values are raw). */
function stripTransform(t: IrType): IrType {
  if (t.kind === "transform") return t.inner;
  if (t.kind === "layered") return { ...t, inner: stripTransform(t.inner) };
  return t;
}

/** Outermost `align` layers of a placed target become placement alignments. */
function leadingAligns(layers: IrLayer[]): {
  aligns: Extract<IrLayer, { kind: "align" }>[];
  rest: IrLayer[];
} {
  const aligns: Extract<IrLayer, { kind: "align" }>[] = [];
  let n = layers.length;
  while (n > 0 && layers[n - 1]!.kind === "align") {
    aligns.unshift(layers[n - 1] as Extract<IrLayer, { kind: "align" }>);
    n--;
  }
  return { aligns: aligns.reverse(), rest: layers.slice(0, n) };
}

function withoutAll(slots: Map<Level, string[]>): Map<Level, string[]> {
  const m = new Map(slots);
  m.delete("all");
  return m;
}

function writePrim(p: string, place: string, e: string): string {
  const pi = primInfo(p as never);
  if (pi.float) {
    if (pi.bits === 16) return `w.f16(${place} as f32, ${e});`;
    if (pi.bits === 32) return `w.f32(${place} as f32, ${e});`;
    return `w.f64(${place} as f64, ${e});`;
  }
  const std = pi.bits === 8 || pi.bits === 16 || pi.bits === 32 || pi.bits === 64;
  if (pi.signed) {
    if (std) return `w.sint(${place} as i64, ${pi.bytes}, ${e});`;
    return `w.sint(yr::int::to_sbits(${place} as i128, ${pi.bits})?, ${pi.bytes}, ${e});`;
  }
  if (std) return `w.uint(${place} as u64, ${pi.bytes}, ${e});`;
  return `w.uint(yr::int::to_ubits(${place} as i128, ${pi.bits})?, ${pi.bytes}, ${e});`;
}

/** `offsets(items)`: the shared list of `items`' element placeables. */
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
