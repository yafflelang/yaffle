/** Canonical JSON emitter (docs/CONFORMANCE.md §3): `toJSONX` / `fromJSONX` per struct. */
import type { IrLiteral, IrStruct, IrType, IrValueType } from "../../ir/index.ts";
import { Code, fixUnused, goStr, stripParens } from "./code.ts";
import { formatInt, type ExprCompiler, type ExprCtx } from "./expr.ts";
import { stripLayers } from "./irutil.ts";
import {
  BackendError,
  isNilable,
  primGo,
  type FieldRef,
  type Frame,
  type GoField,
  type Model
} from "./model.ts";
import type { ModuleCtx } from "./module.ts";

export class JsonEmitter {
  readonly model: Model;
  private counter = 0;
  private readonly pathMemo = new Map<string, boolean>();

  /** For branch tests (fields declared again in exclusive branches). */
  private readonly x: ExprCompiler | undefined;
  private readonly mod: ModuleCtx | undefined;

  constructor(model: Model, x?: ExprCompiler, mod?: ModuleCtx) {
    this.model = model;
    this.x = x;
    this.mod = mod;
  }

  private v(prefix: string): string {
    return `${prefix}${++this.counter}`;
  }

  /** True if values of this type can contain shared objects (so their JSON paths matter). */
  needsPath(t: IrType): boolean {
    switch (t.kind) {
      case "struct":
        return this.structNeedsPath(t.struct);
      case "array":
        return true;
      case "pointer":
        // a shared byte array target is a `$ref` too (D3)
        return (
          this.needsPath(t.target) ||
          t.target.kind === "array" ||
          stripLayers(t.target).kind === "bytes"
        );
      case "union":
        return true;
      case "transform":
      case "layered":
        return this.needsPath(t.inner);
      default:
        return false;
    }
  }

  structNeedsPath(id: string): boolean {
    const hit = this.pathMemo.get(id);
    if (hit !== undefined) return hit;
    this.pathMemo.set(id, true);
    const s = this.model.struct(id);
    let v = this.model.identityStructs.has(id);
    if (!v) {
      for (const f of this.model.fields(s)) {
        if (f.field && f.field.output && this.needsPath(f.field.type)) {
          v = true;
          break;
        }
      }
    }
    this.pathMemo.set(id, v);
    return v;
  }

  /**
   * Go code testing that the branches `frames` were taken, from the field values in `v`;
   * undefined if that isn't decidable from the values (parameters, positions, sizes, …, and
   * with `input` fields that JSON input may not give).
   */
  private branchTest(s: IrStruct, frames: readonly Frame[], input = false): string | undefined {
    if (!this.x || !this.mod) return undefined;
    const x = this.x;
    const mod = this.mod;
    const fail = (): never => {
      throw new BackendError("not decidable from the value");
    };
    try {
      const present = new Set<string>();
      const parts = frames.map((fr, i) => {
        const scope = frames.slice(0, i);
        const ctx: ExprCtx = {
          mode: "read",
          field: (n, t) => {
            const f = this.model.field(s, n, scope);
            if (!f || (input && !givenInJSON(f))) return fail();
            const g = this.model.goFieldOf(s, f);
            if (g.ptr) present.add(`v.${g.go} != nil`);
            return x.typed(g.ptr ? `(*v.${g.go})` : `v.${g.go}`, t);
          },
          param: fail,
          it: fail,
          lambda: fail,
          builtin: fail,
          sizeof: fail,
          offsetof: fail,
          encodedSize: fail,
          bytesof: fail,
          encode: fail,
          externFn: fail,
          hoist: (code, hint) => mod.hoist(code, hint),
          use: pkg => mod.use(pkg),
          fieldType: n => this.model.field(s, n, scope)?.field?.type
        };
        const m = fr.member;
        if (m.kind === "block") {
          const c = x.compile(m.condition!, ctx).code;
          return fr.branch === 0 ? c : `!(${stripParens(c)})`;
        }
        if (m.kind !== "switch") return fail();
        const d = x.compile(m.discriminant, ctx);
        const eq = (vals: readonly IrLiteral[]): string[] =>
          vals.map(v => x.equality("==", d, x.literal(v, ctx), ctx));
        if (fr.branch < m.cases.length) {
          const conds = eq(m.cases[fr.branch]!.values);
          return conds.length ? `(${conds.map(stripParens).join(" || ")})` : "false";
        }
        const conds = eq(m.cases.flatMap(c => c.values));
        return conds.length ? `!(${conds.map(stripParens).join(" || ")})` : "true";
      });
      const all = [...present, ...parts];
      return all.length ? all.join(" && ") : "true";
    } catch {
      return undefined;
    }
  }

  /** Writes the key and value of one declaration of a field (stored in g). */
  private fieldToJSON(c: Code, g: GoField, f: FieldRef): void {
    const { go, type } = jsonValue(g, f);
    c.line(`j.Key(${goStr(f.name)})`);
    this.toJSON(c, type, g.ptr ? `(*v.${go})` : `v.${go}`, `yaffle.JPtr(p, ${goStr(f.name)})`);
  }

  emitStruct(code: Code, s: IrStruct): void {
    const name = this.model.structName(s.id);
    const output = (f: FieldRef): boolean => (f.field ? f.field.output : f.bit!.output);
    const decls = this.model.fields(s).filter(output);
    /** Output declarations of a name (several when exclusive branches declare it again). */
    const named = (n: string): FieldRef[] => decls.filter(f => f.name === n);
    // toJSON
    const tj = new Code();
    tj.block(`func toJSON${name}(j *yaffle.JSONWriter, v *${name}, p string)`, () => {
      tj.line("j.BeginObject()");
      for (const f of decls) {
        const g = this.model.goFieldOf(s, f);
        const emit = (): void => this.fieldToJSON(tj, g, f);
        const all = named(f.name);
        if (all.length > 1) {
          // A name declared in exclusive branches: its key goes where the taken branch
          // declares it, converted as that declaration says.
          const tests = all.map(d => this.branchTest(s, d.frames));
          if (tests.every(t => t !== undefined)) {
            const test = tests[all.indexOf(f)]!;
            tj.block(`if ${g.nilAbsent ? `v.${g.go} != nil && ${test}` : stripParens(test)}`, emit);
            continue;
          }
          // Not decidable from the value: each Go field at its first declaration, the first one
          // set (a value from JSON may have several).
          if (g.decls.find(output) !== f) continue;
          const earlier = this.model
            .goFieldsNamed(s, f.name)
            .filter(
              x =>
                x.nilAbsent &&
                x !== g &&
                this.model.goFieldsOf(s).indexOf(x) < this.model.goFieldsOf(s).indexOf(g)
            );
          if (g.nilAbsent || earlier.length) {
            const conds = [
              ...(g.nilAbsent ? [`v.${g.go} != nil`] : []),
              ...earlier.map(x => `v.${x.go} == nil`)
            ];
            tj.block(`if ${conds.join(" && ")}`, emit);
          } else emit();
          continue;
        }
        if (g.nilAbsent) tj.block(`if v.${g.go} != nil`, emit);
        else emit();
      }
      tj.line("j.EndObject()");
    });
    code.line(fixUnused(tj.toString()));
    code.line("");
    // fromJSON
    const fj = new Code();
    fj.block(`func fromJSON${name}(c *yaffle.FromJSON, j any, p string) *${name}`, () => {
      fj.line("o := yaffle.JObject(j)");
      fj.line(`v := &${name}{}`);
      fj.line("c.Register(p, v)");
      fj.line("fr := c.PS.Enter()");
      const done = new Set<string>();
      for (const g of this.model.goFieldsOf(s)) {
        if (g.hidden || done.has(g.name)) continue;
        done.add(g.name);
        const f = g.ref;
        const input = f.field ? f.field.input : f.bit!.input;
        const required =
          input === "required" &&
          !f.conditional &&
          !f.field?.from &&
          !this.model.streamSources.has(`${s.id}.${g.name}`);
        fj.line(`c.PS.Field(fr, ${goStr(g.name)})`);
        const x = this.v("x");
        const all = named(g.name);
        const assigns = all.map(d => {
          const dg = this.model.goFieldOf(s, d);
          const { go, type } = jsonValue(dg, d);
          const conv = this.fromJSON(type, x, `yaffle.JPtr(p, ${goStr(g.name)})`);
          return dg.ptr ? `v.${go} = yaffle.Ptr(${conv})` : `v.${go} = ${conv}`;
        });
        const body = (): void => {
          if (assigns.every(a => a === assigns[0])) {
            fj.line(assigns[0]!);
            return;
          }
          // Declarations of different types: the branch the earlier fields select.
          const tests = all.map(d => this.branchTest(s, d.frames, true));
          if (tests.every(t => t !== undefined)) {
            fj.chain(
              all.map((_, i) => [
                `${i ? "else if" : "if"} ${stripParens(tests[i]!)}`,
                () => fj.line(assigns[i]!)
              ])
            );
            return;
          }
          // Not decidable from the value: every Go field the value converts to (the writer
          // takes the one of its branch); the first one's error if none.
          const unique = [...new Set(assigns)];
          const errs = unique.map(() => this.v("err"));
          unique.forEach((a, i) => fj.line(`${errs[i]} := yaffle.Try(c.PS, func() { ${a} })`));
          fj.block(`if ${errs.map(e => `${e} != nil`).join(" && ")}`, () =>
            fj.line(`panic(${errs[0]!})`)
          );
        };
        if (required) {
          fj.chain([
            [`if ${x}, ok := o[${goStr(g.name)}]; ok`, body],
            [
              "else",
              () =>
                fj.line(
                  `yaffle.FailMsg(yaffle.INPUT, ${goStr(`missing required field ${g.name}`)})`
                )
            ]
          ]);
        } else {
          fj.block(`if ${x}, ok := o[${goStr(g.name)}]; ok`, body);
        }
      }
      fj.line("c.PS.Leave(fr)");
      fj.line("return v");
    });
    code.line(fixUnused(fj.toString()));
  }

  /** Emits statements writing value v of IR type t. */
  toJSON(c: Code, t: IrType, v: string, path: string): void {
    switch (t.kind) {
      case "prim":
        c.line(this.primToJSON(t.prim, v));
        return;
      case "bool":
        c.line(`j.Bool(${v})`);
        return;
      case "string":
        c.line(`j.Str(${v})`);
        return;
      case "bytes":
        c.line(`j.Hex(${v})`);
        return;
      case "array": {
        const e = this.v("e");
        const i = this.v("i");
        const pp = this.needsPath(t.element) ? this.v("q") : undefined;
        const body = (): void => {
          c.line("j.BeginArray()");
          c.block(`for ${pp ? i : "_"}, ${e} := range ${v}`, () => {
            if (pp) c.line(`${pp} := yaffle.JPtrI(${path}, ${i})`);
            this.toJSON(c, t.element, e, pp ?? `""`);
          });
          c.line("j.EndArray()");
        };
        c.block(`if !j.Ref(yaffle.SliceID(${v}), ${path})`, body);
        return;
      }
      case "struct": {
        const fn = `toJSON${this.model.structName(t.struct)}`;
        const share = this.model.identityStructs.has(t.struct);
        const pathArg = this.structNeedsPath(t.struct) ? path : `""`;
        c.chain([
          [`if ${v} == nil`, () => c.line("j.Null()")],
          ...(share
            ? ([[`else if !j.Ref(${v}, ${path})`, () => c.line(`${fn}(j, ${v}, ${pathArg})`)]] as [
                string,
                () => void
              ][])
            : ([["else", () => c.line(`${fn}(j, ${v}, ${pathArg})`)]] as [string, () => void][]))
        ]);
        return;
      }
      case "enum":
        c.line(`toJSON${this.model.enumName(t.enum)}(j, ${v})`);
        return;
      case "pointer": {
        const goT = this.model.goType(t);
        const targetGo = this.model.goType(t.target);
        if (t.nullValue !== undefined && !t.emptyIsNull) {
          const inner = goT !== targetGo ? `(*${v})` : v;
          if (isNilable(targetGo) && targetGo.startsWith("*")) {
            this.toJSON(c, t.target, inner, path);
            return;
          }
          c.chain([
            [`if ${v} == nil`, () => c.line("j.Null()")],
            ["else", () => this.toJSON(c, t.target, inner, path)]
          ]);
          return;
        }
        if (stripLayers(t.target).kind === "bytes") {
          // a shared byte array target is a `$ref` (D3)
          c.block(`if !j.Ref(yaffle.SliceID(${v}), ${path})`, () =>
            this.toJSON(c, t.target, v, path)
          );
          return;
        }
        this.toJSON(c, t.target, v, path);
        return;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        if (x.kind !== "type") throw new BackendError("extern value of a non-type");
        this.valueToJSON(c, x.valueType, v, path);
        return;
      }
      case "union": {
        const info = this.model.unionOf(t);
        c.chain([
          [`if ${v} == nil`, () => c.line("j.Null()")],
          [
            "else",
            () => {
              c.line("j.BeginObject()");
              c.line(`j.Key("type")`);
              c.line(`j.Str(${v}.Type)`);
              c.line(`j.Key("value")`);
              c.line(`switch ${v}.Type {`);
              t.variants.forEach((vr, i) => {
                c.line(`case ${goStr(vr.name)}:`);
                c.indent(() =>
                  this.toJSON(
                    c,
                    vr.type,
                    `${v}.${info.variants[i]!.go}`,
                    `yaffle.JPtr(${path}, "value")`
                  )
                );
              });
              c.line("default:");
              c.indent(() => c.line("j.Null()"));
              c.line("}");
              c.line("j.EndObject()");
            }
          ]
        ]);
        return;
      }
      case "transform":
        this.valueToJSON(c, t.valueType, v, path);
        return;
      case "layered":
        this.toJSON(c, t.inner, v, path);
        return;
    }
  }

  primToJSON(p: string, v: string): string {
    if (p[0] === "f") return p === "f64" ? `j.Float(${v})` : `j.Float(float64(${v}))`;
    const bits = Number(p.slice(1));
    const signed = p[0] === "i";
    if (bits > 48)
      return signed
        ? `j.IntStr(${primGo(p) === "int64" ? v : `int64(${v})`})`
        : `j.UintStr(${primGo(p) === "uint64" ? v : `uint64(${v})`})`;
    return signed ? `j.Int(int64(${v}))` : `j.Uint(uint64(${v}))`;
  }

  valueToJSON(c: Code, t: IrValueType, v: string, path: string): void {
    switch (t.kind) {
      case "int":
        c.line(this.primToJSON(`${t.signed ? "i" : "u"}${t.bits}`, v));
        return;
      case "bigint":
        c.line(`j.IntStr(${v})`);
        return;
      case "float":
        c.line(t.bits === 64 ? `j.Float(${v})` : `j.Float(float64(${v}))`);
        return;
      case "bool":
        c.line(`j.Bool(${v})`);
        return;
      case "string":
        c.line(`j.Str(${v})`);
        return;
      case "bytes":
        c.line(`j.Hex(${v})`);
        return;
      case "endian":
        c.line(`j.Str(${v}.String())`);
        return;
      case "enum":
        c.line(`toJSON${this.model.enumName(t.enum)}(j, ${v})`);
        return;
      case "struct":
        this.toJSON(c, { kind: "struct", struct: t.struct, args: [] }, v, path);
        return;
      case "array": {
        const e = this.v("e");
        c.line("j.BeginArray()");
        c.block(`for _, ${e} := range ${v}`, () => this.valueToJSON(c, t.element, e, `""`));
        c.line("j.EndArray()");
        return;
      }
      case "nullable": {
        const inner = this.model.goValueType(t.inner);
        const deref = isNilable(inner) ? v : `(*${v})`;
        c.chain([
          [`if ${v} == nil`, () => c.line("j.Null()")],
          ["else", () => this.valueToJSON(c, t.inner, deref, path)]
        ]);
        return;
      }
      case "extern":
        this.valueToJSON(c, t.valueType, v, path);
        return;
      case "union":
        throw new BackendError("not implemented: union-valued transforms");
    }
  }

  /** A Go expression converting JSON value j (any) of IR type t. */
  fromJSON(t: IrType, j: string, path: string): string {
    switch (t.kind) {
      case "prim":
        return this.primFromJSON(t.prim, j);
      case "bool":
        return `yaffle.JBool(${j})`;
      case "string":
        return `yaffle.JString(${j})`;
      case "bytes":
        return `yaffle.JBytes(${j})`;
      case "array": {
        const e = this.v("e");
        const q = this.v("q");
        const elemGo = this.model.goType(t.element);
        return `yaffle.Arr(c, ${j}, ${path}, func(${e} any, ${q} string) ${elemGo} { return ${this.fromJSON(t.element, e, q)} })`;
      }
      case "struct":
        return `yaffle.Obj(c, ${j}, ${path}, fromJSON${this.model.structName(t.struct)})`;
      case "enum":
        return `fromJSON${this.model.enumName(t.enum)}(${j})`;
      case "pointer": {
        let inner = this.fromJSON(t.target, "jj", path);
        // a shared byte array target may be a `$ref` (D3)
        if (stripLayers(t.target).kind === "bytes") {
          const outer = this.fromJSON(t.target, "jb", path);
          inner = `yaffle.BytesRef(c, jj, ${path}, func(jb any) []byte { return ${outer} })`;
          if (t.nullValue === undefined || t.emptyIsNull)
            return `yaffle.BytesRef(c, ${j}, ${path}, func(jb any) []byte { return ${outer} })`;
        }
        if (t.nullValue !== undefined && !t.emptyIsNull) {
          const goT = this.model.goType(t);
          const targetGo = this.model.goType(t.target);
          if (goT !== targetGo)
            return `yaffle.JNullablePtr(${j}, func(jj any) ${targetGo} { return ${inner} })`;
          return `yaffle.JNullable(${j}, func(jj any) ${targetGo} { return ${inner} })`;
        }
        return this.fromJSON(t.target, j, path);
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        if (x.kind !== "type") throw new BackendError("extern value of a non-type");
        return this.valueFromJSON(x.valueType, j, path);
      }
      case "union": {
        const info = this.model.unionOf(t);
        if (!this.model.unionFromJSON.has(info.go)) this.model.unionFromJSON.set(info.go, t);
        return `fromJSON${info.go}(c, ${j}, ${path})`;
      }
      case "transform":
        if (!t.write) return this.fromJSON(t.inner, j, path);
        return this.valueFromJSON(t.valueType, j, path);
      case "layered":
        return this.fromJSON(t.inner, j, path);
    }
  }

  primFromJSON(p: string, j: string): string {
    const go = primGo(p);
    if (p === "f64") return `yaffle.JFloat(${j})`;
    if (p === "f32") return `float32(yaffle.JFloat(${j}))`;
    if (p === "f16") return `yaffle.RoundToHalf(yaffle.JFloat(${j}))`;
    const bits = Number(p.slice(1));
    const str = bits > 48 ? "true" : "false";
    if (p[0] === "i") {
      const lo = -(1n << BigInt(bits - 1));
      const hi = (1n << BigInt(bits - 1)) - 1n;
      const call = `yaffle.JInt(${j}, ${lo}, ${formatInt(hi)}, ${str}, ${goStr(p)})`;
      return go === "int64" ? call : `${go}(${call})`;
    }
    const hi = (1n << BigInt(bits)) - 1n;
    const call = `yaffle.JUint(${j}, ${formatInt(hi)}, ${str}, ${goStr(p)})`;
    return go === "uint64" ? call : `${go}(${call})`;
  }

  valueFromJSON(t: IrValueType, j: string, path: string): string {
    switch (t.kind) {
      case "int":
        return this.primFromJSON(`${t.signed ? "i" : "u"}${t.bits}`, j);
      case "bigint":
        return `yaffle.JInt(${j}, -9223372036854775808, 9223372036854775807, true, "i64")`;
      case "float":
        return t.bits === 64
          ? `yaffle.JFloat(${j})`
          : t.bits === 16
            ? `yaffle.RoundToHalf(yaffle.JFloat(${j}))`
            : `float32(yaffle.JFloat(${j}))`;
      case "bool":
        return `yaffle.JBool(${j})`;
      case "string":
        return `yaffle.JString(${j})`;
      case "bytes":
        return `yaffle.JBytes(${j})`;
      case "endian":
        return `yaffle.JEndian(${j})`;
      case "enum":
        return `fromJSON${this.model.enumName(t.enum)}(${j})`;
      case "struct":
        return `yaffle.Obj(c, ${j}, ${path}, fromJSON${this.model.structName(t.struct)})`;
      case "array": {
        const e = this.v("e");
        const q = this.v("q");
        const elemGo = this.model.goValueType(t.element);
        return `yaffle.Arr(c, ${j}, ${path}, func(${e} any, ${q} string) ${elemGo} { return ${this.valueFromJSON(t.element, e, q)} })`;
      }
      case "nullable": {
        const inner = this.model.goValueType(t.inner);
        const conv = this.valueFromJSON(t.inner, "jj", path);
        if (isNilable(inner))
          return `yaffle.JNullable(${j}, func(jj any) ${inner} { return ${conv} })`;
        return `yaffle.JNullablePtr(${j}, func(jj any) ${inner} { return ${conv} })`;
      }
      case "extern":
        return this.valueFromJSON(t.valueType, j, path);
      case "union":
        throw new BackendError("not implemented: union-valued transforms");
    }
  }

  /** Helpers of a union type (toJSON is inline; fromJSON is a function). */
  emitUnionFromJSON(code: Code, go: string, t: Extract<IrType, { kind: "union" }>): void {
    const info = this.model.unionOf(t);
    code.block(`func fromJSON${go}(c *yaffle.FromJSON, j any, p string) *${go}`, () => {
      code.line(`t, x := yaffle.JUnion(j${t.variants.map(v => `, ${goStr(v.name)}`).join("")})`);
      code.line(`u := &${go}{Type: t}`);
      code.line("fr := c.PS.Enter()");
      code.line(`c.PS.Field(fr, "value")`);
      code.line("switch t {");
      t.variants.forEach((vr, i) => {
        code.line(`case ${goStr(vr.name)}:`);
        code.indent(() =>
          code.line(
            `u.${info.variants[i]!.go} = ${this.fromJSON(vr.type, "x", `yaffle.JPtr(p, "value")`)}`
          )
        );
      });
      code.line("}");
      code.line("c.PS.Leave(fr)");
      code.line("return u");
    });
  }
}

/**
 * The Go field and IR type the JSON of declaration f (stored in g) shows: the raw value of a
 * one-way transform.
 */
function jsonValue(g: GoField, f: FieldRef): { go: string; type: IrType } {
  const t = f.field ? f.field.type : f.bit!.type;
  if (!g.raw) return { go: g.go, type: t };
  const tt = stripLayers(t);
  return { go: g.raw.go, type: tt.kind === "transform" ? tt.inner : tt };
}

/** True if JSON input gives the field's value (an output and a required input). */
function givenInJSON(f: FieldRef): boolean {
  const fld = f.field ?? f.bit!;
  return fld.output && fld.input === "required";
}
