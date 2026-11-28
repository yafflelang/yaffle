/**
 * Program model for the Go backend: lookups, Go names and types, and the static analyses the
 * emitters need (placeables, static sizes, field tables, type keys).
 */
import type {
  IrBitField,
  IrEnum,
  IrExpr,
  IrExtern,
  IrExternCodec,
  IrField,
  IrLayer,
  IrMember,
  IrProgram,
  IrStruct,
  IrType,
  IrValueType
} from "../../ir/index.ts";
import { NameSet, exported, unexported } from "./code.ts";
import { leafMembers, literalInt, stripLayers } from "./irutil.ts";

export class BackendError extends Error {}

/** A named value in a struct (an IrField or a named bitfield), in declaration order. */
export interface FieldRef {
  name: string;
  field?: IrField;
  bit?: IrBitField;
  /** Inside an `if` without else, an if/else branch, or a switch case. */
  conditional: boolean;
  /** The conditional branches the field sits in, outermost first. */
  frames: Frame[];
}

/**
 * A conditional branch: of a block with a condition (0 = then, 1 = else) or of a switch (the
 * case index; `cases.length` = default). A field name may be declared again in an exclusive
 * branch: a reference means the declaration whose branch it sits in (docs/IR.md §2.2).
 */
export interface Frame {
  member: IrMember;
  branch: number;
}

/** True if two frame paths are in different branches of a shared block or switch. */
export function exclusiveFrames(a: readonly Frame[], b: readonly Frame[]): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i]!.member !== b[i]!.member) return false;
    if (a[i]!.branch !== b[i]!.branch) return true;
  }
  return false;
}

/** How a field is stored in the generated Go struct. */
export interface GoField {
  name: string;
  /** Go field name (exported for output fields, unexported for hidden ones). */
  go: string;
  /** Go type as declared (pointer-wrapped when optional). */
  type: string;
  /** Go type of the value itself. */
  valueType: string;
  /** Pointer-wrapped (conditional or optional input) scalar: read through `*`. */
  ptr: boolean;
  /** Absent means nil (conditional fields of nilable types, pointer-wrapped ones). */
  nilAbsent: boolean;
  /** One-way transform: the raw value's field and Go type. */
  raw?: { go: string; type: string; valueType: string };
  conditional: boolean;
  hidden: boolean;
  /** The first declaration stored here. */
  ref: FieldRef;
  /**
   * Every declaration stored here: a name declared again in an exclusive branch shares the Go
   * field when its Go type is the same, and gets a field of its own (`Value2`) otherwise.
   */
  decls: FieldRef[];
}

/** A union Go type: its name and one field per variant. */
export interface UnionInfo {
  go: string;
  variants: { name: string; go: string; type: string }[];
}

type UnionType = Extract<IrType, { kind: "union" }>;

export class Model {
  readonly program: IrProgram;
  readonly structs = new Map<string, IrStruct>();
  readonly enums = new Map<string, IrEnum>();
  readonly externs = new Map<string, IrExtern>();
  private readonly placeableMemo = new Map<string, boolean>();
  private readonly fieldsMemo = new Map<string, FieldRef[]>();
  private readonly sizeMemo = new Map<string, number | null>();
  /** Type keys of `@ref` pointer targets: values of these types register as ref sites. */
  readonly refTargetKeys = new Set<string>();
  /** "structId.field" of bytes fields that `from arr[*].field` streams join. */
  readonly streamPieces = new Set<string>();
  /** "structId.field" of fields a `from` stream reads (their content comes from the stream on write). */
  readonly streamSources = new Set<string>();
  /** Structs that pointers or `at` fields can target: their inline values join the identity map. */
  readonly identityStructs = new Set<string>();

  // Go names (one namespace for the whole package: every module is a file of it)
  readonly names = new NameSet();
  private readonly structGo = new Map<string, string>();
  private readonly viewGo = new Map<string, string>();
  private readonly enumGo = new Map<string, string>();
  private readonly enumMemberGo = new Map<string, string>();
  readonly unions = new Map<string, UnionInfo>();
  /** Unions whose fromJSON helper the JSON emitter used (emitted once, in the support file). */
  readonly unionFromJSON = new Map<string, UnionType>();
  private readonly goFields = new Map<string, GoField[]>();
  /** Counter for hoisted package-level variables. */
  readonly hoistCounter = { n: 0 };

  constructor(input: IrProgram) {
    const program = structuredClone(input);
    this.program = program;
    for (const s of program.structs) this.structs.set(s.id, s);
    for (const e of program.enums) this.enums.set(e.id, e);
    for (const x of program.externs) this.externs.set(x.id, x);
    const noteTarget = (t: IrType): void => {
      let x = t;
      while (x.kind === "layered" || x.kind === "transform") x = x.inner;
      if (x.kind === "struct") this.identityStructs.add(x.struct);
      else if (x.kind === "array") noteTarget(x.element);
    };
    const notePlacement = (t: IrType, ownership?: "owned" | "ref"): void => {
      if (ownership === "ref") this.refTargetKeys.add(this.typeKey(t));
      noteTarget(t);
    };
    for (const s of program.structs) {
      this.walkTypes(s.members, t => {
        if (t.kind === "array" && t.elementPlacement) {
          notePlacement(t.element, t.elementPlacement.ownership);
        }
      });
      for (const m of leafMembers(s.members))
        if (m.kind === "field" && m.placement) notePlacement(m.type, m.placement.ownership);
      for (const f of this.fields(s)) {
        const st = f.field?.from?.stream;
        if (st?.kind === "field") this.streamSources.add(`${s.id}.${st.field}`);
        if (st?.kind === "each") {
          this.streamSources.add(`${s.id}.${st.array}`);
          const es = this.elementStruct(s, st.array);
          if (es) this.streamPieces.add(`${es.id}.${st.field}`);
        }
      }
    }
    this.assignNames();
  }

  // ── naming ────────────────────────────────────────────────────────────────

  private assignNames(): void {
    for (const s of this.program.structs)
      this.structGo.set(s.id, this.names.take(exported(s.name)));
    for (const s of this.program.structs) this.viewName(s.id);
    for (const e of this.program.enums) this.enumGo.set(e.id, this.names.take(exported(e.name)));
    for (const e of this.program.enums) {
      const en = this.enumGo.get(e.id)!;
      for (const m of e.members)
        this.enumMemberGo.set(`${e.id}.${m.name}`, this.names.take(en + exported(m.name)));
    }
    // Unions are named after their variants; collect them up front so names are stable.
    for (const s of this.program.structs) {
      this.walkTypes(s.members, t => {
        if (t.kind === "union") this.unionOf(t);
      });
    }
  }

  structName(id: string): string {
    const n = this.structGo.get(id);
    if (!n) throw new BackendError(`unknown struct ${id}`);
    return n;
  }

  /** Go name of a struct's view type. */
  viewName(id: string): string {
    let n = this.viewGo.get(id);
    if (!n) {
      n = this.names.take(`${this.structName(id)}View`);
      this.viewGo.set(id, n);
    }
    return n;
  }

  enumName(id: string): string {
    const n = this.enumGo.get(id);
    if (!n) throw new BackendError(`unknown enum ${id}`);
    return n;
  }

  enumMember(id: string, member: string): string {
    const n = this.enumMemberGo.get(`${id}.${member}`);
    if (!n) throw new BackendError(`unknown enum member ${id}.${member}`);
    return n;
  }

  /** The union Go type with these variants (created on first use). */
  union(variants: { name: string; type: string }[]): UnionInfo {
    const key = variants.map(v => `${v.name}:${v.type}`).join("|");
    let u = this.unions.get(key);
    if (!u) {
      const fields = new NameSet(["Type"]);
      u = {
        go: this.names.take(variants.map(v => exported(v.name)).join("Or") || "Union"),
        variants: variants.map(v => ({ ...v, go: fields.take(exported(v.name)) }))
      };
      this.unions.set(key, u);
    }
    return u;
  }

  /** The union Go type of a union IR type. */
  unionOf(t: UnionType): UnionInfo {
    return this.union(t.variants.map(v => ({ name: v.name, type: this.goType(v.type) })));
  }

  /**
   * Go fields of a struct, in declaration order. Declarations of a name in exclusive branches
   * share a Go field when their Go types agree; each other type gets one of its own (`Value2`).
   */
  goFieldsOf(s: IrStruct): GoField[] {
    const hit = this.goFields.get(s.id);
    if (hit) return hit;
    const names = new NameSet(["yfl"]);
    const out: GoField[] = [];
    const byKey = new Map<string, GoField>();
    for (const f of this.fields(s)) {
      const t = f.field ? f.field.type : f.bit!.type;
      const hidden = f.field ? !f.field.output : !f.bit!.output;
      const optionalInput = (f.field?.input ?? f.bit?.input) === "optional";
      const nullablePlace = Boolean(f.field?.placement?.nullWhen && !f.field.placement.emptyIsNull);
      const baseType = this.goType(t);
      const valueType = nullablePlace && !isNilable(baseType) ? `*${baseType}` : baseType;
      const tt = stripLayers(t);
      const rawType = tt.kind === "transform" && !tt.write && !hidden ? tt.inner : undefined;
      const key = `${f.name}:${valueType}:${rawType ? this.goType(rawType) : ""}`;
      const prev = byKey.get(key);
      if (prev) {
        prev.conditional = true;
        prev.decls.push(f);
        continue;
      }
      const nilable = isNilable(valueType);
      const wrap = (f.conditional || optionalInput) && !nilable;
      const go = names.take(hidden ? unexported(f.name) : exported(f.name));
      const g: GoField = {
        name: f.name,
        go,
        type: wrap ? `*${valueType}` : valueType,
        valueType,
        ptr: wrap,
        nilAbsent: wrap || ((f.conditional || optionalInput) && nilable),
        conditional: f.conditional,
        hidden,
        ref: f,
        decls: [f]
      };
      if (rawType) {
        const rvBase = this.goType(rawType);
        const rv = nullablePlace && !isNilable(rvBase) ? `*${rvBase}` : rvBase;
        g.raw = { go: names.take(go + "Raw"), valueType: rv, type: wrap ? `*${rv}` : rv };
      }
      byKey.set(key, g);
      out.push(g);
    }
    this.goFields.set(s.id, out);
    return out;
  }

  /** The Go field a declaration is stored in. */
  goFieldOf(s: IrStruct, f: FieldRef): GoField {
    const g = this.goFieldsOf(s).find(x => x.decls.includes(f));
    if (!g) throw new BackendError(`unknown field ${f.name} of ${s.name}`);
    return g;
  }

  /** The Go field of a declared field or bit field of the struct. */
  goFieldOfDecl(s: IrStruct, decl: IrField | IrBitField): GoField {
    return this.goFieldOf(s, this.refOf(s, decl));
  }

  /** The Go field of `name` as seen from `scope` (see field). */
  goField(s: IrStruct, name: string, scope?: readonly Frame[]): GoField {
    const f = this.field(s, name, scope);
    if (!f) throw new BackendError(`unknown field ${name} of ${s.name}`);
    return this.goFieldOf(s, f);
  }

  /** The Go fields of a name (several when exclusive branches declare it with other types). */
  goFieldsNamed(s: IrStruct, name: string): GoField[] {
    return this.goFieldsOf(s).filter(g => g.name === name);
  }

  // ── Go types ──────────────────────────────────────────────────────────────

  /** Go type of a value read with IR type t. */
  goType(t: IrType): string {
    switch (t.kind) {
      case "prim":
        return primGo(t.prim);
      case "dynInt":
        return t.signed ? "int64" : "uint64";
      case "bool":
        return "bool";
      case "string":
        return "string";
      case "bytes":
        return "[]byte";
      case "array": {
        let elem = this.goType(t.element);
        if (t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull && !isNilable(elem)) {
          elem = `*${elem}`;
        }
        return `[]${elem}`;
      }
      case "struct":
        return `*${this.structName(t.struct)}`;
      case "enum":
        return this.enumName(t.enum);
      case "extern": {
        const x = this.extern(t.extern);
        return x.kind === "type" ? this.goValueType(x.valueType) : "[]byte";
      }
      case "union":
        return `*${this.unionOf(t).go}`;
      case "transform":
        return this.goValueType(t.valueType);
      case "layered":
        return this.goType(t.inner);
    }
  }

  /** Go type of a value type. */
  goValueType(t: IrValueType): string {
    switch (t.kind) {
      case "int":
        return intGo(t.bits, t.signed);
      case "bigint":
        return "int64";
      case "float":
        return t.bits === 64 ? "float64" : "float32";
      case "bool":
        return "bool";
      case "string":
        return "string";
      case "bytes":
        return "[]byte";
      case "endian":
        return "yaffle.Endian";
      case "struct":
        return `*${this.structName(t.struct)}`;
      case "enum":
        return this.enumName(t.enum);
      case "array":
        return `[]${this.goValueType(t.element)}`;
      case "nullable": {
        const inner = this.goValueType(t.inner);
        return isNilable(inner) ? inner : `*${inner}`;
      }
      case "union":
        return `*${this.union(t.variants.map(v => ({ name: v.name, type: this.goValueType(v.type) }))).go}`;
      case "extern":
        return this.goValueType(t.valueType);
    }
  }

  /**
   * A transform whose value type is the exact intermediate `bigint` gets a concrete integer type
   * from the range of its read expression (`range` computes it).
   */
  normalizeTransforms(range: (e: IrExpr, it: IrValueType) => [bigint, bigint] | undefined): void {
    for (const s of this.program.structs) {
      this.walkTypes(s.members, t => {
        if (t.kind !== "transform" || t.valueType.kind !== "bigint") return;
        let r: [bigint, bigint] | undefined;
        try {
          r = range(t.read, valueTypeOf(this, t.inner));
        } catch {
          r = undefined;
        }
        if (r && r[0] >= -(1n << 47n) && r[1] < 1n << 47n)
          t.valueType = { kind: "int", bits: 48, signed: true };
        else if (r && r[0] >= 0n && r[1] < 1n << 48n)
          t.valueType = { kind: "int", bits: 48, signed: false };
        else t.valueType = { kind: "int", bits: 64, signed: r ? r[0] < 0n : true };
      });
    }
    this.goFields.clear();
  }

  // ── lookups ───────────────────────────────────────────────────────────────

  struct(id: string): IrStruct {
    const s = this.structs.get(id);
    if (!s) throw new BackendError(`unknown struct ${id}`);
    return s;
  }

  enum(id: string): IrEnum {
    const e = this.enums.get(id);
    if (!e) throw new BackendError(`unknown enum ${id}`);
    return e;
  }

  extern(id: string): IrExtern {
    const x = this.externs.get(id);
    if (!x) throw new BackendError(`unknown extern ${id}`);
    return x;
  }

  codec(id: string): IrExternCodec {
    const x = this.extern(id);
    if (x.kind !== "codec") throw new BackendError(`extern ${id} is not a codec`);
    return x;
  }

  /** Calls f for every type reachable from the members (not descending into other structs). */
  walkTypes(members: readonly IrMember[], f: (t: IrType) => void): void {
    const visit = (t: IrType): void => {
      f(t);
      switch (t.kind) {
        case "array":
          visit(t.element);
          break;
        case "union":
          for (const v of t.variants) visit(v.type);
          break;
        case "transform":
        case "layered":
          visit(t.inner);
          break;
      }
    };
    for (const m of leafMembers(members)) {
      if (m.kind === "field") visit(m.type);
      else for (const b of m.fields) visit(b.type);
    }
  }

  /** Every named field of a struct, flattened in declaration order. */
  fields(s: IrStruct): FieldRef[] {
    const hit = this.fieldsMemo.get(s.id);
    if (hit) return hit;
    const out: FieldRef[] = [];
    const walk = (ms: readonly IrMember[], cond: boolean, frames: Frame[]): void => {
      for (const m of ms) {
        if (m.kind === "field") out.push({ name: m.name, field: m, conditional: cond, frames });
        else if (m.kind === "bits") {
          for (const b of m.fields)
            if (b.name !== null) out.push({ name: b.name, bit: b, conditional: cond, frames });
        } else if (m.kind === "block") {
          if (m.condition === undefined) walk(m.members, cond, frames);
          else walk(m.members, true, [...frames, { member: m, branch: 0 }]);
          if (m.else) walk(m.else, true, [...frames, { member: m, branch: 1 }]);
        } else {
          m.cases.forEach((c, i) => walk(c.members, true, [...frames, { member: m, branch: i }]));
          if (m.default) walk(m.default, true, [...frames, { member: m, branch: m.cases.length }]);
        }
      }
    };
    walk(s.members, false, []);
    this.fieldsMemo.set(s.id, out);
    return out;
  }

  /**
   * The field `name` as seen from `scope` (the branches a reference sits in): the first
   * declaration that isn't in a branch exclusive with it. Without a scope, the first declaration.
   */
  field(s: IrStruct, name: string, scope?: readonly Frame[]): FieldRef | undefined {
    const all = this.fields(s);
    if (scope)
      for (const f of all) if (f.name === name && !exclusiveFrames(f.frames, scope)) return f;
    return all.find(f => f.name === name);
  }

  /** Every declaration of `name` (several in exclusive branches) visible from `scope`. */
  fieldsNamed(s: IrStruct, name: string, scope: readonly Frame[] = []): FieldRef[] {
    return this.fields(s).filter(f => f.name === name && !exclusiveFrames(f.frames, scope));
  }

  /** The FieldRef of a declared field or bit field of the struct. */
  refOf(s: IrStruct, decl: IrField | IrBitField): FieldRef {
    const f = this.fields(s).find(x => x.field === decl || x.bit === decl);
    if (!f) throw new BackendError(`unknown field ${decl.name ?? "_"} of ${s.name}`);
    return f;
  }

  /** The element struct of an array-of-structs field (`arr` of `arr[*].field`). */
  elementStruct(s: IrStruct, array: string): IrStruct | undefined {
    const t = this.field(s, array)?.field?.type;
    const at = t && stripLayers(t);
    const et = at?.kind === "array" ? stripLayers(at.element) : undefined;
    return et?.kind === "struct" ? this.struct(et.struct) : undefined;
  }

  // ── placeables ────────────────────────────────────────────────────────────

  hasPlaceables(t: IrType): boolean {
    switch (t.kind) {
      case "struct":
        return this.structHasPlaceables(t.struct);
      case "array":
        if (t.elementPlacement?.ownership === "ref") return false;
        return t.elementPlacement !== undefined || this.hasPlaceables(t.element);
      case "union":
        return t.variants.some(v => this.hasPlaceables(v.type));
      case "transform":
        return this.hasPlaceables(t.inner);
      case "layered":
        return !t.layers.some(l => l.kind === "via") && this.hasPlaceables(t.inner);
      default:
        return false;
    }
  }

  structHasPlaceables(id: string): boolean {
    const hit = this.placeableMemo.get(id);
    if (hit !== undefined) return hit;
    const s = this.struct(id);
    this.placeableMemo.set(id, false);
    const v =
      !s.base && !s.layers.some(l => l.kind === "via") && this.membersHavePlaceables(s.members);
    this.placeableMemo.set(id, v);
    return v;
  }

  membersHavePlaceables(ms: readonly IrMember[]): boolean {
    return leafMembers(ms).some(
      m =>
        m.kind === "field" &&
        ((!!m.placement && m.placement.ownership !== "ref") ||
          (!m.from && this.hasPlaceables(m.type)))
    );
  }

  // ── static sizes ──────────────────────────────────────────────────────────

  staticSize(t: IrType): number | undefined {
    switch (t.kind) {
      case "prim":
        return primSize(t.prim);
      case "dynInt": {
        const w = literalInt(t.width);
        return w !== undefined && w >= 0 && w <= 8 ? w : undefined;
      }
      case "bool":
        return 1;
      case "enum":
        return primSize(this.enum(t.enum).storage);
      case "string": {
        const n = t.length.kind === "count" ? literalInt(t.length.expr) : undefined;
        return n === undefined ? undefined : n * t.unit;
      }
      case "bytes":
        return t.length.kind === "count" ? literalInt(t.length.expr) : undefined;
      case "array": {
        if (t.elementPlacement) return 0;
        const n = t.length.kind === "count" ? literalInt(t.length.expr) : undefined;
        const e = this.staticSize(t.element);
        return n === undefined || e === undefined ? undefined : n * e;
      }
      case "struct":
        return this.structStaticSize(t.struct);
      case "extern": {
        const x = this.extern(t.extern);
        return x.kind === "type" ? x.fixedSize : undefined;
      }
      case "transform":
        return this.staticSize(t.inner);
      case "layered": {
        const inner = this.staticSize(t.inner);
        return inner === undefined ? undefined : this.layersStatic(inner, t.layers);
      }
      case "union":
        return undefined;
    }
  }

  structStaticSize(id: string): number | undefined {
    if (this.sizeMemo.has(id)) return this.sizeMemo.get(id) ?? undefined;
    this.sizeMemo.set(id, null);
    const s = this.struct(id);
    let size = s.base ? undefined : this.membersStaticSize(s.members);
    if (size !== undefined) size = this.layersStatic(size, s.layers);
    this.sizeMemo.set(id, size ?? null);
    return size;
  }

  private membersStaticSize(ms: readonly IrMember[]): number | undefined {
    let size = 0;
    for (const m of ms) {
      let n: number | undefined;
      if (m.kind === "field") {
        if (m.placement || m.from || m.virtual) continue;
        n = this.staticSize(m.type);
      } else if (m.kind === "bits") n = primSize(m.storage);
      else if (m.kind === "block" && m.condition === undefined) {
        const inner = this.membersStaticSize(m.members);
        n = inner === undefined ? undefined : this.layersStatic(inner, m.layers);
      }
      if (n === undefined) return undefined;
      size += n;
    }
    return size;
  }

  private layersStatic(inner: number, layers: readonly IrLayer[]): number | undefined {
    let size: number | undefined = inner;
    for (const l of layers) {
      if (size === undefined) return undefined;
      if (l.kind === "size") size = literalInt(l.size);
      else if (l.kind === "padBefore" || l.kind === "padAfter") {
        const n = literalInt(l.count);
        size = n === undefined ? undefined : size + n;
      } else if (l.kind !== "endian" && l.kind !== "strict") return undefined;
    }
    return size;
  }

  // ── type keys ─────────────────────────────────────────────────────────────

  /** Canonical key of a type (identity of targets, `@ref` matching). Ignores expressions. */
  typeKey(t: IrType): string {
    switch (t.kind) {
      case "prim":
        return t.prim + (t.endian === "inherit" ? "" : t.endian);
      case "dynInt":
        return `dynInt:${t.signed ? "i" : "u"}`;
      case "bool":
        return "bool";
      case "string":
        return `str:${t.encoding}:${t.unit}:${t.endian}:${t.length.kind}`;
      case "bytes":
        return `bytes:${t.length.kind}`;
      case "array":
        return `[${this.typeKey(t.element)}:${t.length.kind}]`;
      case "struct":
        return this.struct(t.struct).name;
      case "enum":
        return `enum:${t.enum}`;
      case "extern":
        return `extern:${t.extern}`;
      case "union":
        return `union(${t.variants.map(v => v.name).join("|")})`;
      case "transform":
        return `as(${this.typeKey(t.inner)})`;
      case "layered":
        return `layers(${this.typeKey(t.inner)}:${t.layers.map(l => l.kind).join(",")})`;
    }
  }

  isRefTarget(t: IrType): boolean {
    return this.refTargetKeys.size > 0 && this.refTargetKeys.has(this.typeKey(t));
  }
}

export function isNilable(goType: string): boolean {
  return goType.startsWith("*") || goType.startsWith("[]");
}

export function primSize(p: string): number {
  return Number(p.slice(1)) / 8;
}

export function primGo(p: string): string {
  if (p[0] === "f") return p === "f64" ? "float64" : "float32";
  return intGo(Number(p.slice(1)), p[0] === "i");
}

export function intGo(bits: number, signed: boolean): string {
  const w = bits <= 8 ? 8 : bits <= 16 ? 16 : bits <= 32 ? 32 : 64;
  return `${signed ? "int" : "uint"}${w}`;
}

/** yaffle.Prim constant of a primitive kind. */
export function primConst(p: string): string {
  return `yaffle.${p.toUpperCase()}`;
}

/** The value type a field produces (nullable when `placement.nullWhen` is set). */
export function fieldValueTypeOf(model: Model, f: IrField): IrValueType {
  const inner = valueTypeOf(model, f.type);
  return f.placement?.nullWhen && !f.placement.emptyIsNull ? { kind: "nullable", inner } : inner;
}

/** The value type a read of t produces (for `it` and comparisons). */
export function valueTypeOf(model: Model, t: IrType): IrValueType {
  switch (t.kind) {
    case "prim":
      if (t.prim[0] === "f")
        return { kind: "float", bits: Number(t.prim.slice(1)) as 16 | 32 | 64 };
      return {
        kind: "int",
        bits: Number(t.prim.slice(1)) as 8 | 16 | 24 | 32 | 40 | 48 | 56 | 64,
        signed: t.prim[0] === "i"
      };
    case "dynInt":
      return { kind: "int", bits: 64, signed: t.signed };
    case "bool":
      return { kind: "bool" };
    case "string":
      return { kind: "string" };
    case "bytes":
      return { kind: "bytes" };
    case "array": {
      const inner = valueTypeOf(model, t.element);
      const element =
        t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull
          ? ({ kind: "nullable", inner } as const)
          : inner;
      return { kind: "array", element };
    }
    case "struct":
      return { kind: "struct", struct: t.struct };
    case "enum":
      return { kind: "enum", enum: t.enum };
    case "extern": {
      const x = model.extern(t.extern);
      return x.kind === "type" ? x.valueType : { kind: "bytes" };
    }
    case "union":
      return {
        kind: "union",
        variants: t.variants.map(v => ({ name: v.name, type: valueTypeOf(model, v.type) }))
      };
    case "transform":
      return t.valueType;
    case "layered":
      return valueTypeOf(model, t.inner);
  }
}
