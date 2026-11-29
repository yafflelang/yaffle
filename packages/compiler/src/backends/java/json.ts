/**
 * Canonical JSON emitter (docs/CONFORMANCE.md §3): `toJson` / `fromJson` per struct and union.
 * JSON values are plain Java objects: Map (insertion ordered), List, String, Boolean, Long,
 * Double and null.
 */
import type { IrStruct, IrType, IrValueType } from "../../ir/index.ts";
import { unlayer } from "./analysis.ts";
import { Code, str, wrap } from "./code.ts";
import type { ClassCtx } from "./ctx.ts";
import { ExprCompiler, type CExpr, type ExprCtx } from "./expr.ts";
import {
  isPrimitive,
  refInput,
  refOutput,
  refType,
  type FieldRef,
  type Frame,
  type Model
} from "./model.ts";

export class JsonEmitter {
  readonly model: Model;
  readonly cls: ClassCtx;
  /** Lambda parameter counter (reset per field). */
  private lambdas = 0;
  /** Qualify user type names (inside union interfaces, whose records may shadow them). */
  private readonly qualify: boolean;

  constructor(model: Model, cls: ClassCtx, qualify = false) {
    this.model = model;
    this.cls = cls;
    this.qualify = qualify;
  }

  private tn(name: string): string {
    return this.qualify ? this.model.fq(name) : name;
  }

  private use(n: string): string {
    return this.cls.use(n);
  }

  private fresh(p: string): string {
    return `${p}${++this.lambdas}`;
  }

  /**
   * The JSON form of a field: its type and Java field. One-way transforms show their raw value,
   * and a field with different Java types in different branches lists them (`alts`).
   */
  private jsonField(
    s: IrStruct,
    f: FieldRef
  ): { t: IrType; java: string; javaType: string; alts: { t: IrType; java: string }[] } {
    const fi = this.model.fieldInfo(s, f.name);
    const t = unlayer(refType(f));
    if (f.field && t.kind === "transform" && !t.write && fi.raw) {
      return { t: t.inner, java: fi.raw.java, javaType: fi.raw.type, alts: [] };
    }
    return {
      t: refType(f),
      java: fi.java,
      javaType: fi.type,
      alts: fi.raw ? [] : this.branchTypes(s, f.name)
    };
  }

  /**
   * Code testing (with `Rt.taken`) that the branches `frames` were taken, from the values of
   * `obj`; undefined if the conditions depend on more than the struct's values.
   */
  private branchTest(s: IrStruct, frames: readonly Frame[], obj: string): string | undefined {
    const x = new ExprCompiler(this.model);
    const fail = (): never => {
      throw new Error("not decidable from the value");
    };
    const ctx: ExprCtx = {
      ...this.cls.constExprCtx(),
      field: (n, t) => {
        const fi = this.model.fieldInfos(s).get(n) ?? fail();
        return x.fieldValue(`${obj}.${fi.java}`, fi.boxed, fi.type, t);
      },
      param: fail,
      it: fail,
      builtin: fail,
      sizeof: fail,
      offsetof: fail,
      encodedSize: fail,
      bytesof: fail,
      encode: fail,
      fieldType: n => this.model.field(s, n, frames)?.field?.type
    };
    try {
      const parts = frames.map(fr => {
        const m = fr.member;
        if (m.kind === "block") {
          const c = wrap(x.compile(m.condition!, ctx).code);
          return fr.branch === 0 ? c : `!${c}`;
        }
        if (m.kind !== "switch") return fail();
        const d: CExpr = x.compile(m.discriminant, ctx);
        const eq = (vals: (typeof m.cases)[number]["values"]): string =>
          vals.map(v => x.switchCaseCond(d, v, m.discriminant.type, ctx)).join(" || ");
        if (fr.branch < m.cases.length) return `(${eq(m.cases[fr.branch]!.values) || "false"})`;
        const all = eq(m.cases.flatMap(c => c.values));
        return all ? `!(${all})` : "true";
      });
      return `${this.use("Rt")}.taken(() -> ${parts.join(" && ") || "true"})`;
    } catch {
      return undefined;
    }
  }

  /**
   * The declarations of a name declared in exclusive branches, each with the test that its branch
   * was taken; undefined if the name has one output declaration or a test isn't decidable.
   */
  private branchDecls(
    s: IrStruct,
    name: string,
    obj: string
  ): { f: FieldRef; test: string }[] | undefined {
    const decls = this.model.fields(s).filter(d => d.name === name && refOutput(d));
    if (decls.length < 2 || decls.some(d => !d.conditional)) return undefined;
    const out: { f: FieldRef; test: string }[] = [];
    for (const f of decls) {
      const test = this.branchTest(s, f.frames, obj);
      if (test === undefined) return undefined;
      out.push({ f, test });
    }
    return out;
  }

  /** The JSON form of one declaration of a field name: its type and value code. */
  private declJson(s: IrStruct, f: FieldRef, obj: string): { t: IrType; v: string } {
    const fi = this.model.fieldInfo(s, f.name);
    const t = unlayer(refType(f));
    if (f.field && t.kind === "transform" && !t.write && fi.raw) {
      return { t: t.inner, v: `${obj}.${fi.raw.java}` };
    }
    const v = `${obj}.${fi.java}`;
    if (fi.type !== this.model.lang("Object")) return { t: refType(f), v };
    const jt = this.model.javaType(refType(f), true);
    return { t: refType(f), v: `(${this.cls.castFromObject(jt, v)})` };
  }

  emitStruct(code: Code, s: IrStruct): void {
    const name = this.model.className(s.id);
    const M = this.use("Map");
    const S = this.model.lang("String");
    const fields = this.model.outputFields(s);
    const output = this.model.fields(s).filter(refOutput);
    code.block(
      `static ${M}<${S}, Object> toJson(${name} $v, ${this.use("ToJsonCtx")} $c, ${S} $p)`,
      () => {
        code.line(`final ${M}<${S}, Object> $o = new ${this.use("LinkedHashMap")}<>();`);
        for (const d of output) {
          // A name declared in exclusive branches: its key goes where the taken branch declares
          // it, converted as that declaration says.
          const branches = this.branchDecls(s, d.name, "$v");
          if (branches) {
            const { test } = branches.find(b => b.f === d)!;
            const fi = this.model.fieldInfo(s, d.name);
            const { t, v } = this.declJson(s, d, "$v");
            const path = `${this.use("ToJsonCtx")}.ptr($p, ${str(d.name)})`;
            this.lambdas = 0;
            const has = fi.present
              ? `($v.${fi.java} != null || $v.${fi.present})`
              : `$v.${fi.java} != null`;
            const conv = this.fieldToJson(d, t, v, path);
            code.line(`if (${has} && ${test}) $o.put(${str(d.name)}, ${conv});`);
            continue;
          }
          const f = fields.find(x => x === d);
          if (!f) continue;
          const { t, java, alts } = this.jsonField(s, f);
          const present = this.model.fieldInfo(s, f.name).present;
          const v = `$v.${java}`;
          const path = `${this.use("ToJsonCtx")}.ptr($p, ${str(f.name)})`;
          this.lambdas = 0;
          // Different Java types in different branches: convert by the value's class.
          const conv =
            alts.length > 1
              ? alts.reduceRight((rest, a) => {
                  const x = this.fresh("$bt");
                  const cls = a.java.replace(/<.*>$/, "");
                  const at = unlayer(a.t);
                  if (cls !== a.java && at.kind === "array") {
                    // Lists that differ by their element type: the elements' class decides.
                    const el = this.model.javaType(at.element, true).replace(/<.*>$/, "");
                    const test = `${v} instanceof ${this.use("List")}<?> ${x} && ${this.use("Rt")}.elementsAre(${x}, ${el}.class)`;
                    const typed = `${this.use("Rt")}.<${a.java}>cast(${x})`;
                    return `${test} ? ${this.fieldToJson(f, a.t, typed, path)} : ${rest}`;
                  }
                  return `${v} instanceof ${cls} ${x} ? ${this.fieldToJson(f, a.t, x, path)} : ${rest}`;
                }, v)
              : this.fieldToJson(f, t, v, path);
          const put = `$o.put(${str(f.name)}, ${conv});`;
          if (!this.model.isConditional(s, f.name)) code.line(put);
          else if (present) code.line(`if (${v} != null || $v.${present}) ${put}`);
          else code.line(`if (${v} != null) ${put}`);
        }
        code.line("return $o;");
      }
    );
    code.line("");
    code.block(`static ${name} fromJson(Object $j, ${this.use("FromJsonCtx")} $c, ${S} $p)`, () => {
      code.line(`final ${M}<${S}, Object> $s = ${this.use("Canon")}.objectFromJson($j);`);
      code.line(`final ${name} $o = new ${name}();`);
      code.line(`$c.register($p, $o);`);
      if (fields.length) {
        const F = this.use("Frame");
        code.line(`final ${F} $fr = new ${F}();`);
        code.chain([
          ["try", () => fields.forEach(f => this.fieldFromJson(code, s, f))],
          [`catch (${this.use("YaffleException")} $e)`, () => code.line("throw $fr.rethrow($e);")]
        ]);
      }
      code.line("return $o;");
    });
  }

  private fieldFromJson(code: Code, s: IrStruct, f: FieldRef): void {
    const { java, javaType, alts } = this.jsonField(s, f);
    const present = this.model.fieldInfo(s, f.name).present;
    const key = str(f.name);
    const j = `$s.get(${key})`;
    const path = `${this.use("ToJsonCtx")}.ptr($p, ${key})`;
    this.lambdas = 0;
    const fieldFromJson = (fr: FieldRef): string => {
      const ft = refType(fr);
      const inner = this.fromJson(ft, j, path, !isPrimitive(javaType));
      const pl = fr.field?.placement;
      if (pl?.nullWhen && !pl.emptyIsNull) {
        return `${j} == null ? null : ${this.boxValue(this.model.valueTypeOf(ft), inner)}`;
      }
      return inner;
    };
    // Different Java types in different branches: every type the JSON converts to, kept for the
    // writer (it takes its branch's), the first one as the value.
    const fi = this.model.fieldInfo(s, f.name);
    const all = this.model.fields(s).filter(d => d.name === f.name);
    let conv =
      alts.length > 1 && fi.alts
        ? `${this.use("Rt")}.firstDecl($o.${fi.alts} = ${this.use("Rt")}.decls(${all.length}, new int[][] {${alts
            .map(
              a =>
                `{${all.flatMap((d, i) => (this.model.javaType(refType(d), true) === a.java ? [i] : [])).join(", ")}}`
            )
            .join(
              ", "
            )}}, ${alts.map(a => `() -> ${this.fromJson(a.t, j, path, true)}`).join(", ")}))`
        : alts.length > 1
          ? `${this.use("Rt")}.firstOf(${alts.map(a => `() -> ${this.fromJson(a.t, j, path, true)}`).join(", ")})`
          : fieldFromJson(f);
    // A name declared in exclusive branches: converted as the branch the earlier fields select.
    const branches = this.branchDecls(s, f.name, "$o");
    if (branches && !this.model.fieldInfo(s, f.name).raw) {
      conv = branches.reduceRight((rest, b) => {
        const bt = refType(b.f);
        const c = fieldFromJson(b.f);
        return `${b.test} ? ${alts.length > 1 ? this.boxed(bt, c) : c} : ${rest}`;
      }, conv);
    }
    const required =
      !this.model.isConditional(s, f.name) && refInput(f) === "required" && !f.field?.hidden;
    code.line(`$fr.f = ${key};`);
    if (required && isPrimitive(javaType)) {
      // Primitives cannot be missing: a missing required one is an error here.
      code.chain([
        [`if ($s.containsKey(${key}))`, () => code.line(`$o.${java} = ${conv};`)],
        [
          "else",
          () =>
            code.line(
              `throw new ${this.use("YaffleException")}(${this.use("ErrorCode")}.INPUT, ${str(`missing required field ${f.name}`)});`
            )
        ]
      ]);
    } else if (present) {
      code.block(`if ($s.containsKey(${key}))`, () => {
        code.line(`$o.${java} = ${conv};`);
        code.line(`$o.${present} = true;`);
      });
    } else {
      code.line(`if ($s.containsKey(${key})) $o.${java} = ${conv};`);
    }
  }

  /**
   * The distinct Java types a field has in different branches (one entry when they agree), in
   * declaration order.
   */
  private branchTypes(s: IrStruct, name: string): { t: IrType; java: string }[] {
    const out: { t: IrType; java: string }[] = [];
    for (const f of this.model.fields(s)) {
      if (f.name !== name) continue;
      const t = refType(f);
      const java = this.model.javaType(t, true);
      if (!out.some(o => o.java === java)) out.push({ t, java });
    }
    return out;
  }

  // ── to JSON ─────────────────────────────────────────────────────────────────

  private fieldToJson(f: FieldRef, t: IrType, v: string, path: string): string {
    const pl = f.field?.placement;
    const bytesTarget = !!pl && unlayer(t).kind === "bytes";
    const inner = bytesTarget ? `$c.bytesOrRef(${v}, ${path})` : this.toJson(t, v, path);
    return pl?.nullWhen && !pl.emptyIsNull ? `${v} == null ? null : ${inner}` : inner;
  }

  toJson(t: IrType, v: string, path: string): string {
    switch (t.kind) {
      case "prim":
      case "dynInt":
        return this.valueToJson(this.model.valueTypeOf(t), v, path);
      case "bool":
      case "string":
        return v;
      case "bytes":
        return `${this.use("Hex")}.encode(${v})`;
      case "array": {
        const nullable = !!t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull;
        const bytesTarget = !!t.elementPlacement && unlayer(t.element).kind === "bytes";
        return this.listToJson(v, path, (e, p) => {
          const inner = bytesTarget ? `$c.bytesOrRef(${e}, ${p})` : this.toJson(t.element, e, p);
          return nullable ? `${e} == null ? null : ${inner}` : inner;
        });
      }
      case "struct":
        return this.structToJson(t.struct, v, path);
      case "enum":
        return this.enumToJson(t.enum, v);
      case "extern": {
        const x = this.model.extern(t.extern);
        return x.kind === "type" ? this.valueToJson(x.valueType, v, path) : v;
      }
      case "union":
        return `${this.tn(this.model.unionOfT(t).name)}.toJson(${v}, $c, ${path})`;
      case "transform":
        return this.valueToJson(t.valueType, v, path);
      case "layered":
        return this.toJson(t.inner, v, path);
    }
  }

  private structToJson(id: string, v: string, path: string): string {
    const name = this.tn(this.model.className(id));
    const x = this.fresh("$x");
    const pp = this.fresh("$pp");
    return `$c.obj(${v}, ${path}, (${x}, ${pp}) -> ${name}.toJson(${x}, $c, ${pp}))`;
  }

  private enumToJson(id: string, v: string): string {
    const en = this.model.enum(id);
    if (!en.open) return `${v}.member()`;
    return `${this.use("Canon")}.enumToJson(${v}, ${this.use("Prim")}.${en.storage.toUpperCase()})`;
  }

  /** An array: a `$ref` if already written, else the elements converted. */
  private listToJson(v: string, path: string, conv: (e: string, path: string) => string): string {
    const e = this.fresh("$e");
    const pp = this.fresh("$q");
    const inner = conv(e, pp);
    if (inner.includes(pp)) return `$c.list(${v}, ${path}, (${e}, ${pp}) -> ${inner})`;
    if (inner === e) return `$c.list(${v}, ${path})`;
    return `$c.list(${v}, ${path}, ${e} -> ${inner})`;
  }

  valueToJson(t: IrValueType, v: string, path: string): string {
    const C = this.use("Canon");
    switch (t.kind) {
      case "int":
        if (t.bits <= 48) return v;
        return t.signed || t.bits < 64 ? `${C}.bigToJson(${v})` : `${C}.u64ToJson(${v})`;
      case "bigint":
        return `${C}.bigToJson(${v})`;
      case "float":
        return `${C}.floatToJson(${v})`;
      case "bytes":
        return `${this.use("Hex")}.encode(${v})`;
      case "struct":
        return this.structToJson(t.struct, v, path);
      case "array":
        return this.listToJson(v, path, (e, p) => this.valueToJson(t.element, e, p));
      case "nullable":
        return `${v} == null ? null : ${this.valueToJson(t.inner, v, path)}`;
      case "extern":
        return this.valueToJson(t.valueType, v, path);
      case "union":
        return `${this.tn(this.model.unionOfV(t).name)}.toJson(${v}, $c, ${path})`;
      case "enum":
        return this.enumToJson(t.enum, v);
      case "endian":
        return `${v}.json()`;
      default:
        return v;
    }
  }

  // ── from JSON ───────────────────────────────────────────────────────────────

  /** JSON → the Java type of `t` (`boxed`: the destination is a reference type). */
  fromJson(t: IrType, j: string, path: string, boxed = false): string {
    switch (t.kind) {
      case "prim":
      case "dynInt":
      case "bool":
      case "string":
      case "bytes":
      case "struct":
      case "enum":
        return this.valueFromJson(this.model.valueTypeOf(t), j, path);
      case "array": {
        const e = this.fresh("$e");
        const p = this.fresh("$q");
        const inner = this.fromJson(t.element, e, p, true);
        const nullable = !!t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull;
        const elem = nullable
          ? `${e} == null ? null : ${this.boxValue(this.model.valueTypeOf(t.element), inner)}`
          : inner;
        return `$c.arr(${j}, ${path}, (${e}, ${p}) -> ${elem})`;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        return x.kind === "type" ? this.valueFromJson(x.valueType, j, path) : j;
      }
      case "union":
        return `${this.tn(this.model.unionOfT(t).name)}.fromJson(${j}, $c, ${path})`;
      case "transform":
        if (!t.write) return this.fromJson(t.inner, j, path, boxed);
        return this.valueFromJson(t.valueType, j, path);
      case "layered":
        return this.fromJson(t.inner, j, path, boxed);
    }
  }

  /** A conversion result of IR type `t` as an Object. */
  private boxed(t: IrType, code: string): string {
    return `(Object) ${this.boxValue(this.model.valueTypeOf(t), code)}`;
  }

  /** `code` of a primitive Java type boxed (`Integer.valueOf(…)`); reference types as they are. */
  private boxValue(t: IrValueType, code: string): string {
    const b = this.model.javaValueType(t, true);
    return this.model.javaValueType(t, false) !== b ? `${b}.valueOf(${code})` : code;
  }

  valueFromJson(t: IrValueType, j: string, path: string): string {
    const C = this.use("Canon");
    switch (t.kind) {
      case "int": {
        if (t.bits === 64 && !t.signed) return `${C}.u64FromJson(${j})`;
        if (t.bits > 48) return `${C}.i64FromJson(${j})`;
        const k = (t.signed && t.bits <= 32) || (!t.signed && t.bits <= 24);
        return k ? `${C}.int32FromJson(${j})` : `${C}.intFromJson(${j})`;
      }
      case "bigint":
        return `${C}.bigFromJson(${j})`;
      case "float":
        return t.bits === 32 ? `${C}.f32FromJson(${j})` : `${C}.floatFromJson(${j})`;
      case "bool":
        return `${C}.boolFromJson(${j})`;
      case "string":
        return `${C}.stringFromJson(${j})`;
      case "bytes":
        return `$c.bytes(${j}, ${path})`;
      case "struct": {
        const name = this.tn(this.model.className(t.struct));
        const jj = this.fresh("$jj");
        const pp = this.fresh("$pp");
        return `$c.obj(${j}, ${path}, ${name}.class, (${jj}, ${pp}) -> ${name}.fromJson(${jj}, $c, ${pp}))`;
      }
      case "enum":
        return `${this.tn(this.model.enumName(t.enum))}.fromJson(${j})`;
      case "array": {
        const e = this.fresh("$e");
        const p = this.fresh("$q");
        return `$c.arr(${j}, ${path}, (${e}, ${p}) -> ${this.valueFromJson(t.element, e, p)})`;
      }
      case "nullable":
        return `${j} == null ? null : ${this.boxValue(t.inner, this.valueFromJson(t.inner, j, path))}`;
      case "extern":
        return this.valueFromJson(t.valueType, j, path);
      case "endian":
        return `${this.use("Endian")}.fromJson(${j})`;
      case "union":
        return `${this.tn(this.model.unionOfV(t).name)}.fromJson(${j}, $c, ${path})`;
    }
  }
}
