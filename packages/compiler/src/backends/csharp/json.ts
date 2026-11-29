/** Canonical JSON emitter (docs/CONFORMANCE.md §3): `ToJson_X` / `FromJson_X` per struct. */
import type { IrField, IrStruct, IrType, IrValueType } from "../../ir/index.ts";
import { stripLayers, valueTypeOf } from "./analysis.ts";
import { Code, str } from "./code.ts";
import { ExprCompiler, ckName, paren, type ExprCtx } from "./expr.ts";
import type { FieldRef, Frame, Model } from "./model.ts";
import type { ModuleCtx } from "./module.ts";
import type { Types } from "./types.ts";

const UNKNOWN_VARIANT = `throw new Rt.YaffleException(Rt.ErrorCode.INPUT, "unknown union variant")`;

export class JsonEmitter {
  readonly model: Model;
  readonly types: Types;
  readonly mod: ModuleCtx;
  private code!: Code;

  constructor(model: Model, types: Types, mod: ModuleCtx) {
    this.model = model;
    this.types = types;
    this.mod = mod;
  }

  private fresh(p: string): string {
    return this.code.fresh(p);
  }

  /**
   * Code testing (with `Rt.Values.Taken`) that the branches `frames` were taken, from the values
   * of `obj`; undefined if the conditions depend on more than the struct's values.
   */
  private branchTest(s: IrStruct, frames: readonly Frame[], obj: string): string | undefined {
    const x = new ExprCompiler(this.model, this.types);
    const fail = (): never => {
      throw new Error("not decidable from the value");
    };
    const ctx: ExprCtx = {
      field: (n, t) => {
        const f = this.model.field(s, n, frames) ?? fail();
        const info = this.types.field(s, f);
        let code = `${obj}.${info.member}`;
        // A missing value throws (the test is false).
        if (info.base === "object") code = `Rt.Values.As<${this.types.valueType(t)}>(${code})`;
        else if (info.nullable) code = info.valueType ? `${code}!.Value` : `${code}!`;
        const c = x.typed(code, t);
        if (info.base !== "object" && info.base !== c.cs && c.kind !== "other") c.cs = info.base;
        return c;
      },
      param: fail,
      it: fail,
      lambda: n => n,
      builtin: fail,
      sizeof: fail,
      offsetof: fail,
      encodedSize: fail,
      bytesof: fail,
      encode: fail,
      externFn: fail,
      hoist: (c, t, h) => this.mod.hoist(c, t, h),
      fieldType: n => this.model.field(s, n, frames)?.field?.type,
      fresh: p => this.fresh(p)
    };
    try {
      const parts = frames.map(fr => {
        const m = fr.member;
        if (m.kind === "block") {
          const c = paren(x.compile(m.condition!, ctx).code);
          return fr.branch === 0 ? c : `!${c}`;
        }
        if (m.kind !== "switch") return fail();
        const d = x.compile(m.discriminant, ctx);
        const eq = (vals: (typeof m.cases)[number]["values"]): string =>
          vals.map(v => x.switchCaseCond(d, v, m.discriminant.type, ctx)).join(" || ");
        if (fr.branch < m.cases.length) return `(${eq(m.cases[fr.branch]!.values) || "false"})`;
        const all = eq(m.cases.flatMap(c => c.values));
        return all ? `!(${all})` : "true";
      });
      return `Rt.Values.Taken(() => ${parts.join(" && ") || "true"})`;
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
    const decls = this.model.fields(s).filter(d => d.name === name && (d.field ?? d.bit!).output);
    if (
      decls.length < 2 ||
      decls.some(d => !d.conditional || (d.field && this.types.oneWay(d.field)))
    )
      return undefined;
    const out: { f: FieldRef; test: string }[] = [];
    for (const f of decls) {
      const test = this.branchTest(s, f.frames, obj);
      if (test === undefined) return undefined;
      out.push({ f, test });
    }
    return out;
  }

  emitStruct(code: Code, s: IrStruct): void {
    this.code = code;
    const fields = this.model.uniqueFields(s).filter(f => (f.field ?? f.bit!).output);
    this.emitToJson(s, fields);
    this.emitFromJson(s, fields);
  }

  private emitToJson(s: IrStruct, fields: FieldRef[]): void {
    const code = this.code;
    const name = this.model.className(s.id);
    code.block(
      `internal static JsonObject ToJson_${name}(${name} __v, Rt.ToJsonCtx __c, Rt.JPath __p)`,
      () => {
        code.line(`var __o = new JsonObject();`);
        for (const d of this.model.fields(s)) {
          if (!(d.field ?? d.bit!).output) continue;
          const info = this.types.field(s, d);
          const value = `__v.${info.member}`;
          // A name declared in exclusive branches: its key goes where the taken branch declares
          // it, converted as that declaration says.
          const branches = this.branchDecls(s, d.name, "__v");
          if (branches) {
            const { test } = branches.find(b => b.f === d)!;
            const t = (d.field ?? d.bit!).type;
            const key = str(d.name);
            const cs = this.types.nonNull(this.types.type(t));
            const x = this.fresh("x");
            const conv = this.toJson(t, x, `__p.Field(${key})`, !!d.field?.placement);
            if (info.base === "object")
              code.line(
                `if (${value} is not null && ${test}) { var ${x} = Rt.Values.As<${cs}>(${value}); __o[${key}] = ${conv}; }`
              );
            else code.line(`if (${value} is ${info.base} ${x} && ${test}) __o[${key}] = ${conv};`);
            continue;
          }
          if (!fields.includes(d)) continue;
          const f = d;
          const t = (f.field ?? f.bit!).type;
          const key = str(f.name);
          const path = `__p.Field(${key})`;
          if (info.base === "object") {
            // Branches not decidable from the value: the type of the value decides.
            const parts: string[] = [];
            const seen = new Set<string>();
            for (const o of this.model.fieldsNamed(s, f.name)) {
              const ot = (o.field ?? o.bit!).type;
              const cs = this.types.nonNull(this.types.type(ot));
              if (seen.has(cs)) continue;
              seen.add(cs);
              const x = this.fresh("x");
              parts.push(
                `if (${value} is ${cs} ${x}) __o[${key}] = ${this.toJson(ot, x, path, !!o.field?.placement)};`
              );
            }
            parts.push(`if (${value} is not null) __o[${key}] = Rt.Json.Any(${value});`);
            code.line(parts.join(" else "));
            continue;
          }
          const emit = (v: string): string => this.toJson(t, v, path, !!f.field?.placement);
          const oneWay = f.field ? this.types.oneWay(f.field) : undefined;
          if (oneWay) {
            // One-way transforms: the raw value, when the value came from a parse.
            const rv = this.fresh("rv");
            const rawCs = this.types.nonNull(this.types.type(oneWay.inner));
            code.line(
              `if (__v.${this.model.rawMember(s, f.name)} is ${rawCs} ${rv}) __o[${key}] = ${this.toJson(oneWay.inner, rv, path)};`
            );
            if (info.nullable) {
              const x = this.fresh("x");
              code.line(`else if (${value} is ${info.base} ${x}) __o[${key}] = ${emit(x)};`);
            } else code.line(`else __o[${key}] = ${emit(value)};`);
            continue;
          }
          if (!info.nullable) {
            code.line(`__o[${key}] = ${emit(value)};`);
            continue;
          }
          const x = this.fresh("x");
          code.line(`if (${value} is ${info.base} ${x}) __o[${key}] = ${emit(x)};`);
          // A null nullable-placement field (not a field of an untaken branch) is JSON null.
          const optional = f.field?.input === "optional";
          if (!f.conditional && !optional && isNullablePlacement(f.field))
            code.line(`else __o[${key}] = null;`);
        }
        code.line("return __o;");
      }
    );
  }

  private emitFromJson(s: IrStruct, fields: FieldRef[]): void {
    const code = this.code;
    const name = this.model.className(s.id);
    // Fields a stream writes (their content comes from the `from` field): not required.
    const streamSources = new Set<string>();
    for (const f of this.model.fields(s)) {
      const st = f.field?.from?.stream;
      if (st?.kind === "field") streamSources.add(st.field);
      else if (st?.kind === "each") streamSources.add(st.array);
    }
    code.block(
      `internal static ${name} FromJson_${name}(JsonNode? __j, Rt.FromJsonCtx __c, Rt.JPath __p)`,
      () => {
        code.line(`var __s = Rt.Json.Obj(__j);`);
        code.line(`var __o = new ${name}();`);
        code.line(`__c.Register(__p, __o);`);
        code.line(`string __f = "";`);
        code.chain([
          [
            "try",
            () => {
              const missing: string[] = [];
              for (const f of fields) {
                const info = this.types.field(s, f);
                const decl = f.field ?? f.bit!;
                const key = str(f.name);
                const path = `__p.Field(${key})`;
                const j = this.fresh("j");
                code.line(`__f = ${key};`);
                code.line(`if (__s.TryGetPropertyValue(${key}, out var ${j}))`);
                code.block("", () => {
                  const oneWay = f.field ? this.types.oneWay(f.field) : undefined;
                  const fromField = (fr: FieldRef): string => {
                    const ft = (fr.field ?? fr.bit!).type;
                    const placed = !!fr.field?.placement;
                    const inner = this.fromJson(ft, j, path, placed);
                    if (!isNullablePlacement(fr.field)) return inner;
                    const cs = this.types.nonNull(this.types.type(ft));
                    return `(${j} is null ? default(${cs}?) : ${inner})`;
                  };
                  // A name declared in exclusive branches: converted as the branch the earlier
                  // fields select.
                  const branches = this.branchDecls(s, f.name, "__o");
                  if (branches) {
                    const parts: [string, () => void][] = branches.map((b, i) => [
                      `${i ? "else if" : "if"} (${b.test})`,
                      () => code.line(`__o.${info.member} = ${fromField(b.f)};`)
                    ]);
                    const fallback = info.base === "object" ? `Rt.Json.Any(${j})` : fromField(f);
                    code.chain([
                      ...parts,
                      ["else", () => code.line(`__o.${info.member} = ${fallback};`)]
                    ]);
                  } else if (info.base === "object" && this.types.altsMember(s, f.name)) {
                    // Different types (one composite) in branches the values don't decide: each
                    // conversion that succeeds, kept for the writer (it takes its branch's).
                    const alts = this.types.altsMember(s, f.name)!;
                    const all = this.model.fields(s).filter(d => d.name === f.name);
                    const ts: FieldRef[] = [];
                    for (const d of all) {
                      const k = this.types.nonNull(this.types.type(d.field!.type));
                      if (!ts.some(x => this.types.nonNull(this.types.type(x.field!.type)) === k))
                        ts.push(d);
                    }
                    const groups = ts.map(x => {
                      const k = this.types.nonNull(this.types.type(x.field!.type));
                      return all.flatMap((d, i) =>
                        this.types.nonNull(this.types.type(d.field!.type)) === k ? [i] : []
                      );
                    });
                    code.line(
                      `__o.${alts} = Rt.Values.Decls(${all.length}, new int[][] { ${groups.map(g => `new[] { ${g.join(", ")} }`).join(", ")} }, ${ts.map(x => `() => (object?)${fromField(x)}`).join(", ")});`
                    );
                    code.line(`__o.${info.member} = Rt.Values.FirstDecl(__o.${alts});`);
                  } else if (info.base === "object") {
                    code.line(`__o.${info.member} = Rt.Json.Any(${j});`);
                  } else if (oneWay) {
                    // One-way transform: the JSON holds the raw value.
                    code.line(`try`);
                    code.block("", () =>
                      code.line(
                        `__o.${this.model.rawMember(s, f.name)} = ${this.fromJson(oneWay.inner, j, path)};`
                      )
                    );
                    code.line(`catch (Rt.YaffleException) { }`);
                  } else code.line(`__o.${info.member} = ${fromField(f)};`);
                });
                const hidden = f.field?.hidden ?? false;
                if (
                  !f.conditional &&
                  decl.input === "required" &&
                  !hidden &&
                  !f.field?.from &&
                  !streamSources.has(f.name)
                )
                  missing.push(f.name);
              }
              // Required inputs the JSON leaves out (checked after converting what is there).
              for (const m of missing) {
                code.line(
                  `if (!__s.ContainsKey(${str(m)})) { __f = ${str(m)}; throw new Rt.YaffleException(Rt.ErrorCode.INPUT, ${str(`missing required field ${m}`)}); }`
                );
              }
            }
          ],
          [`catch (Rt.YaffleException __e) when (__e.Prefix(__f))`, () => code.line("throw;")]
        ]);
        code.line(`return __o;`);
      }
    );
  }

  /** Canonical JSON of a value of IR type `t` (code of `v`). */
  private toJson(t: IrType, v: string, path: string, placed = false): string {
    if (t.kind === "extern" && this.model.extern(t.extern).kind !== "type")
      return `Rt.Json.Any(${v})`;
    // a shared byte array target is a `$ref` too (D3)
    const st = stripLayers(t);
    if (placed && st.kind === "bytes")
      return `(__c.RefBytes(${v}, ${path}) ?? ${this.valueToJson(valueTypeOf(this.model, t), v, path)})`;
    if (st.kind === "array" && st.elementPlacement) {
      const nullable = st.elementPlacement.nullWhen && !st.elementPlacement.emptyIsNull;
      const baseCs = this.types.nonNull(this.types.type(st.element));
      const elCs = nullable ? `${baseCs}?` : baseCs;
      const e = this.fresh("e");
      const p = this.fresh("q");
      let inner: string;
      if (nullable) {
        const x = this.fresh("x");
        inner = `(${e} is ${baseCs} ${x} ? ${this.toJson(st.element, x, p, true)} : null)`;
      } else {
        inner = this.toJson(st.element, e, p, true);
      }
      return `__c.Arr<${elCs}>(${v}, ${path}, (${e}, ${p}) => ${inner})`;
    }
    return this.valueToJson(valueTypeOf(this.model, t), v, path);
  }

  private valueToJson(t: IrValueType, v: string, path: string): string {
    switch (t.kind) {
      case "int":
        return t.bits > 48 ? `Rt.Json.BigStr(${v})` : `Rt.Json.Num(${v})`;
      case "bigint":
        return `Rt.Json.BigStr(${v})`;
      case "float":
        return `Rt.Json.FloatJson(${v})`;
      case "bool":
        return `Rt.Json.OfBool(${v})`;
      case "string":
        return `Rt.Json.OfStr(${v})`;
      case "bytes":
        return `Rt.Json.OfHex(${v})`;
      case "struct":
        return `__c.Struct(${v}, ${path}, ${this.mod.structFn(t.struct, "ToJson")})`;
      case "enum":
        return `${this.mod.enumFn(t.enum, "Json")}(${v})`;
      case "array": {
        const e = this.fresh("e");
        const p = this.fresh("q");
        return `__c.Arr<${this.types.valueType(t.element)}>(${v}, ${path}, (${e}, ${p}) => ${this.valueToJson(t.element, e, p)})`;
      }
      case "nullable": {
        const x = this.fresh("x");
        const cs = this.types.valueType(t.inner);
        return `(${v} is ${cs} ${x} ? ${this.valueToJson(t.inner, x, path)} : null)`;
      }
      case "extern":
        return this.valueToJson(t.valueType, v, path);
      case "endian":
        return `Rt.Json.OfStr(${v} == Rt.Endian.Le ? "le" : "be")`;
      case "union": {
        const u = this.fresh("u");
        const cases = t.variants.map(vr => {
          const cs = this.types.nonNull(this.types.valueType(vr.type));
          return `${str(vr.name)} => Rt.Json.Union(${str(vr.name)}, ${this.valueToJson(vr.type, `Rt.Check.Variant<${cs}>(${u})`, `${path}.Field("value")`)})`;
        });
        // a union value shared by two targets is a `$ref` too (to the union, not its variant)
        return `(${v} is Rt.UnionValue ${u} ? __c.Ref(${u}, ${path}) ?? ${u}.Type switch { ${cases.join(", ")}, _ => ${UNKNOWN_VARIANT} } : null)`;
      }
    }
  }

  /**
   * A value of IR type `t` from JSON node `j`. One-way transforms (also nested in arrays, placed
   * fields and unions) take their raw value.
   */
  private fromJson(t: IrType, j: string, path: string, placed = false): string {
    const inner = this.fromJsonCore(t, j, path);
    if (placed && stripLayers(t).kind === "bytes") {
      return `__c.BytesRef(${j}, ${path}, __jb => ${this.fromJsonCore(t, "__jb", path)})`;
    }
    return inner;
  }

  private fromJsonCore(t: IrType, j: string, path: string): string {
    switch (t.kind) {
      case "array": {
        const e = this.fresh("e");
        const p = this.fresh("q");
        const baseCs = this.types.nonNull(this.types.type(t.element));
        const nullable = t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull;
        const elemCs = nullable ? `${baseCs}?` : this.types.type(t.element);
        const conv = this.fromJson(t.element, e, p, !!t.elementPlacement);
        const body = nullable ? `(${e} is null ? default(${baseCs}?) : ${conv})` : conv;
        return `__c.Arr<${elemCs}>(${j}, ${path}, (${e}, ${p}) => ${body})`;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        return x.kind === "type" ? this.valueFromJson(x.valueType, j, path) : j;
      }
      case "union":
        return this.unionFromJson(t.variants, (vt, jj, pp) => this.fromJson(vt, jj, pp), j, path);
      case "transform":
        return t.write ? this.valueFromJson(t.valueType, j, path) : this.fromJson(t.inner, j, path);
      case "layered":
        return this.fromJsonCore(t.inner, j, path);
      default:
        return this.valueFromJson(valueTypeOf(this.model, t), j, path);
    }
  }

  private unionFromJson<V>(
    variants: readonly { name: string; type: V }[],
    conv: (type: V, j: string, p: string) => string,
    j: string,
    path: string
  ): string {
    const ty = this.fresh("ty");
    const jj = this.fresh("jj");
    const pp = this.fresh("pp");
    const cases = variants.map(v => `${str(v.name)} => (object?)${conv(v.type, jj, pp)}`);
    const uj = this.fresh("uj");
    const up = this.fresh("up");
    return `__c.Obj(${j}, ${path}, (${uj}, ${up}) => __c.Register(${up}, Rt.Json.UnionFrom(${uj}, ${up}, (${ty}, ${jj}, ${pp}) => ${ty} switch { ${cases.join(", ")}, _ => throw new Rt.YaffleException(Rt.ErrorCode.INPUT, $"unknown union variant {${ty}}") })))`;
  }

  /** A value of value type `t` from JSON node `j` (also root parameters in options). */
  valueFromJson(t: IrValueType, j: string, path: string): string {
    switch (t.kind) {
      case "int":
        return `Rt.Ck.${ckName(t.bits, t.signed)}(${t.bits > 48 ? `Rt.Json.Big(${j})` : `Rt.Json.Int(${j})`})`;
      case "bigint":
        return `Rt.Json.Big(${j})`;
      case "float":
        return t.bits === 64
          ? `Rt.Json.Float(${j})`
          : t.bits === 32
            ? `(float)Rt.Json.Float(${j})`
            : `Rt.HalfBits.ToHalf(Rt.Json.Float(${j}))`;
      case "bool":
        return `Rt.Json.Bool(${j})`;
      case "string":
        return `Rt.Json.Str(${j})`;
      case "bytes":
        return `Rt.Json.Bytes(${j})`;
      case "struct": {
        const jj = this.fresh("jj");
        const pp = this.fresh("pp");
        const cls = this.model.className(t.struct);
        return `__c.Obj<${cls}>(${j}, ${path}, (${jj}, ${pp}) => ${this.mod.structFn(t.struct, "FromJson")}(${jj}, __c, ${pp}))`;
      }
      case "enum":
        return `${this.mod.enumFn(t.enum, "Parse")}(${j})`;
      case "array": {
        const e = this.fresh("e");
        const p = this.fresh("q");
        return `__c.Arr<${this.types.valueType(t.element)}>(${j}, ${path}, (${e}, ${p}) => ${this.valueFromJson(t.element, e, p)})`;
      }
      case "nullable": {
        const cs = this.types.valueType(t.inner);
        return `(${j} is null ? default(${cs}?) : ${this.valueFromJson(t.inner, j, path)})`;
      }
      case "extern":
        return this.valueFromJson(t.valueType, j, path);
      case "endian":
        return `Rt.Json.Endian(${j})`;
      case "union":
        return this.unionFromJson(
          t.variants,
          (vt, jj, pp) => this.valueFromJson(vt, jj, pp),
          j,
          path
        );
    }
  }
}

function isNullablePlacement(f: IrField | undefined): boolean {
  const pl = f?.placement;
  return pl?.nullWhen !== undefined && !pl.emptyIsNull;
}
