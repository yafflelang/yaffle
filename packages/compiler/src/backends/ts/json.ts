/**
 * Canonical JSON emitter (docs/CONFORMANCE.md §3): `toJson_X` / `fromJson_X` per struct.
 */
import type { IrStruct, IrType, IrValueType } from "../../ir/index.ts";
import { Code, group, indexProp, prop, propKey, str } from "./code.ts";
import { ExprCompiler, constCtx, type ExprCtx } from "./expr.ts";
import { isOneWay, stripLayers, type FieldRef, type Frame, type Model } from "./model.ts";
import type { ModuleCtx } from "./module.ts";
import type { TypeEmitter } from "./types.ts";

export class JsonEmitter {
  readonly model: Model;
  readonly types: TypeEmitter;
  readonly mod: ModuleCtx;
  private depth = 0;

  constructor(model: Model, types: TypeEmitter, mod: ModuleCtx) {
    this.model = model;
    this.types = types;
    this.mod = mod;
  }

  /** Code testing that the branches `frames` were taken, from the values in `obj`; undefined if unknown. */
  private branchTest(frames: readonly Frame[], obj: string): string | undefined {
    const x = new ExprCompiler(this.model);
    const fail = (): never => {
      throw new Error("not decidable from the value");
    };
    const ctx: ExprCtx = {
      ...constCtx({ extern: fail, hoist: (code, hint) => this.mod.hoist(code, hint) }),
      field: (n, t) => x.typed(prop(obj, n), t),
      param: fail,
      it: fail,
      builtin: fail,
      sizeof: fail,
      offsetof: fail,
      encodedSize: fail,
      bytesof: fail,
      encode: fail
    };
    try {
      const parts = frames.map(fr => {
        const m = fr.member;
        if (m.kind === "block") {
          const c = x.compile(m.condition!, ctx).code;
          return fr.branch === 0 ? group(c) : `!${group(c)}`;
        }
        if (m.kind !== "switch") return fail();
        const d = x.compile(m.discriminant, ctx);
        const eq = (vals: (typeof m.cases)[number]["values"]): string =>
          vals.map(v => x.switchCaseCond(d, v, m.discriminant.type, ctx)).join(" || ");
        if (fr.branch < m.cases.length) return group(eq(m.cases[fr.branch]!.values) || "false");
        const all = eq(m.cases.flatMap(c => c.values));
        return all ? `!(${all})` : "true";
      });
      return parts.length ? parts.join(" && ") : "true";
    } catch {
      return undefined;
    }
  }

  /** A runtime test that a value has the JSON-relevant shape of `t`, if one exists. */
  private shapeTest(t: IrType, v: string): string | undefined {
    switch (t.kind) {
      case "prim":
        return t.prim[0] !== "f" && Number(t.prim.slice(1)) > 48
          ? `typeof ${v} === "bigint"`
          : `typeof ${v} === "number"`;
      case "dynInt":
        return `typeof ${v} === "bigint"`;
      case "bool":
        return `typeof ${v} === "boolean"`;
      case "string":
        return `typeof ${v} === "string"`;
      case "bytes":
        return `${v} instanceof Uint8Array`;
      case "array":
        return `Array.isArray(${v})`;
      case "struct":
      case "union":
        return `(typeof ${v} === "object" && ${v} !== null && !Array.isArray(${v}) && !(${v} instanceof Uint8Array))`;
      case "transform":
        return t.write ? undefined : this.shapeTest(t.inner, v);
      case "layered":
        return this.shapeTest(t.inner, v);
      default:
        return undefined;
    }
  }

  /** The toJson conversion of one declaration of a field. */
  private fieldToJson(f: FieldRef, redeclared: boolean): string {
    const t = f.field ? f.field.type : f.bit!.type;
    // a name declared in several branches has the union of their types in `$x`
    const pl = f.field?.placement;
    const nullable = pl?.nullWhen && !pl.emptyIsNull;
    const baseT = this.types.type(t, "out");
    const vType = nullable ? `${baseT} | null` : baseT;
    const v = redeclared ? `(${prop("$x", f.name)} as ${vType})` : prop("$x", f.name);
    const val = nullable ? `${v}!` : v;
    const path = `$rt.ptr($p, ${str(f.name)})`;
    this.depth = 0;
    let conv =
      pl && stripLayers(t).kind === "bytes"
        ? `($c.refBytes(${val}, ${path}) ?? ${this.toJson(t, val, path)})`
        : this.toJson(t, val, path);
    if (nullable) conv = `(${v} === null ? null : ${conv})`;
    const tt = f.field && stripLayers(f.field.type);
    if (tt?.kind === "transform" && !tt.write) {
      // One-way transforms: the raw value, when the value came from a parse.
      const rawT = this.types.type(tt.inner, "out");
      const raw = this.toJson(tt.inner, `($rt.getRaw($v, ${str(f.name)}) as ${rawT})`, path);
      conv = `($rt.getRaw($v, ${str(f.name)}) !== undefined ? ${raw} : ${conv})`;
    }
    return conv;
  }

  emitStruct(code: Code, s: IrStruct): void {
    const name = this.model.structName(s.id);
    const output = (f: FieldRef): boolean => (f.field ? f.field.output : f.bit!.output);
    // One key per name, at its first declaration (a name may be declared in exclusive branches).
    const groups = this.model
      .fieldsByName(s)
      .map(g => ({ first: g.first, all: g.all.filter(output) }))
      .filter(g => g.all.length);
    const fields = this.model.fields(s).filter(output);
    code.block(
      `export function toJson_${name}($v: ${name}, $c: $rt.ToJsonCtx, $p: string): { [key: string]: unknown }`,
      () => {
        code.line(`const $x = $v as unknown as ${name}$R;`);
        code.line(`const $o: { [key: string]: unknown } = {};`);
        for (const f of fields) {
          const g = groups.find(x => x.first.name === f.name)!;
          const v = prop("$x", f.name);
          if (g.all.length === 1) {
            const assign = `${indexProp("$o", f.name)} = ${this.fieldToJson(f, false)};`;
            if (f.conditional) code.line(`if (${v} !== undefined) ${assign}`);
            else code.line(assign);
            continue;
          }
          // A name declared in exclusive branches: its key goes where the taken branch declares
          // it, converted as that declaration says.
          const tests = g.all.map(d => this.branchTest(d.frames, "$x"));
          if (tests.every(t => t !== undefined)) {
            const test = tests[g.all.indexOf(f)]!;
            code.line(
              `if (${v} !== undefined && ${test}) ${indexProp("$o", f.name)} = ${this.fieldToJson(f, true)};`
            );
            continue;
          }
          if (f !== g.first) continue;
          // Branches not decidable from the value: the shape of the value decides.
          const convs = g.all.map(d => this.fieldToJson(d, false));
          if (convs.every(c => c === convs[0])) {
            code.line(`if (${v} !== undefined) ${indexProp("$o", f.name)} = ${convs[0]!};`);
            continue;
          }
          // The declaration a parse read it as (or fromJson converted it as) first, else its shape.
          const dk = g.all.some(d => d.field && this.model.declIndex(s, d.field) !== undefined)
            ? `$d_${f.name.replace(/\W/g, "_")}`
            : undefined;
          if (dk) code.line(`const ${dk} = $rt.declOf($x, ${str(f.name)});`);
          const parts: [string, () => void][] = [];
          g.all.forEach(d => {
            const shape = this.shapeTest(d.field?.type ?? d.bit!.type, v) ?? "true";
            const di = d.field && this.model.declIndex(s, d.field);
            const test =
              dk && di !== undefined ? `(${dk} === ${di} || (${dk} < 0 && ${shape}))` : shape;
            const assign = `${indexProp("$o", f.name)} = ${this.fieldToJson(d, true)};`;
            parts.push([
              `${parts.length ? "else if" : "if"} (${v} !== undefined && ${test})`,
              () => code.line(assign)
            ]);
          });
          code.chain(parts);
        }
        code.line("return $o;");
      }
    );
    code.block(
      `export function fromJson_${name}($j: unknown, $c: $rt.FromJsonCtx, $p: string): ${name}Input`,
      () => {
        code.line(`const $s = $rt.objectFromJson($j);`);
        code.line(`const $o = {} as ${name}$W;`);
        code.line(`$c.register($p, $o);`);
        code.line(`let $f = "";`);
        code.chain([
          [
            "try",
            () => {
              // A field may appear in several branches with different types: try each conversion.
              const byName = new Map<string, FieldRef[]>();
              for (const f of fields) {
                const t = f.field ? f.field.type : f.bit!.type;
                const list = byName.get(f.name) ?? [];
                if (
                  !list.some(
                    x =>
                      this.model.typeKey(x.field?.type ?? x.bit!.type) === this.model.typeKey(t) &&
                      !!x.field?.placement?.nullWhen === !!f.field?.placement?.nullWhen
                  )
                )
                  list.push(f);
                byName.set(f.name, list);
              }
              const fieldFromJson = (f: FieldRef, jExpr: string, pExpr: string): string => {
                const ft = f.field ? f.field.type : f.bit!.type;
                const inner = this.fromJson(ft, jExpr, pExpr);
                const pl = f.field?.placement;
                return pl?.nullWhen && !pl.emptyIsNull
                  ? `(${jExpr} === null ? null : ${inner})`
                  : inner;
              };
              for (const [fname, decls] of byName) {
                const j = prop("$s", fname);
                const path = `$rt.ptr($p, ${str(fname)})`;
                code.line(`$f = ${str(fname)};`);
                this.depth = 0;
                const fr = this.model.field(s, fname)?.field;
                // every declaration has its branch, also those of a type seen before
                const all = fields.filter(f => f.name === fname);
                const tests = all.map(f => this.branchTest(f.frames, "$o"));
                if (decls.length > 1 && tests.every(t => t !== undefined)) {
                  // Declarations of different types: the branch the earlier fields select.
                  const parts: [string, () => void][] = all.map((f, i) => [
                    `${i ? "else if" : "if"} (${j} !== undefined && ${tests[i]!})`,
                    () => {
                      this.depth = 0;
                      code.line(`${prop("$o", fname)} = ${fieldFromJson(f, j, path)};`);
                    }
                  ]);
                  code.chain(parts);
                } else if (decls.length === 1 && fr && isOneWay(fr.type)) {
                  // One-way transform: the JSON holds the transformed value; accept the raw value if given.
                  code.line(
                    `if (${j} !== undefined) ${prop("$o", fname)} = $rt.tryOr(() => ${fieldFromJson(decls[0]!, j, path)}, undefined) as never;`
                  );
                } else if (decls.length === 1) {
                  code.line(
                    `if (${j} !== undefined) ${prop("$o", fname)} = ${fieldFromJson(decls[0]!, j, path)};`
                  );
                } else if (
                  all.every(f => f.field && this.model.declIndex(s, f.field) !== undefined)
                ) {
                  // Each conversion that succeeds, for the declarations of its type (the writer
                  // takes its branch's).
                  const alts = decls.map(d => {
                    const ds = all
                      .filter(
                        f => this.model.typeKey(f.field!.type) === this.model.typeKey(d.field!.type)
                      )
                      .map(f => this.model.declIndex(s, f.field!)!);
                    return `[[${ds.join(", ")}], () => ${fieldFromJson(d, j, path)}]`;
                  });
                  code.line(
                    `if (${j} !== undefined) $rt.declsFromJson($o, ${str(fname)}, [${alts.join(", ")}]);`
                  );
                } else {
                  const alts = decls.map(f => `() => ${fieldFromJson(f, j, path)}`);
                  code.line(
                    `if (${j} !== undefined) ${prop("$o", fname)} = $rt.firstOf([${alts.join(", ")}]) as never;`
                  );
                }
              }
            }
          ],
          ["catch ($e)", () => code.line("$rt.rethrowAt($e, $f);")]
        ]);
        code.line(`return $o as unknown as ${name}Input;`);
      }
    );
  }

  private v(): string {
    return `$e${++this.depth}`;
  }

  toJson(t: IrType, v: string, path: string): string {
    switch (t.kind) {
      case "prim":
        if (t.prim[0] === "f") return `$rt.floatToJson(${v})`;
        return Number(t.prim.slice(1)) > 48 ? `String(${v})` : v;
      case "dynInt":
        return `String(${v})`;
      case "bool":
      case "string":
        return v;
      case "bytes":
        return `$rt.toHex(${v})`;
      case "array": {
        const e = this.v();
        const i = `$i${this.depth}`;
        const p = `$rt.ptr(${path}, ${i})`;
        const nullable = t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull;
        const ev = nullable ? `${e}!` : e;
        const innerRaw = this.toJson(t.element, ev, p);
        const innerBytes =
          t.elementPlacement && stripLayers(t.element).kind === "bytes"
            ? `($c.refBytes(${ev}, ${p}) ?? ${innerRaw})`
            : innerRaw;
        const inner = nullable ? `(${e} === null ? null : ${innerBytes})` : innerBytes;
        if (!nullable && t.element.kind === "prim" && inner === e)
          return `($c.ref(${v}, ${path}) ?? [...${v}])`;
        return `($c.ref(${v}, ${path}) ?? ${v}.map((${e}, ${i}) => ${inner}))`;
      }
      case "struct": {
        const fn = this.mod.structFn(t.struct, "toJson");
        return `($c.ref(${v}, ${path}) ?? ${fn}(${v}, $c, ${path}))`;
      }
      case "enum":
        return this.model.enum(t.enum).open ? `$rt.enumToJson(${v})` : v;
      case "extern": {
        const x = this.model.extern(t.extern);
        return x.kind === "type" ? this.valueToJson(x.valueType, v, path) : v;
      }
      case "union": {
        const u = this.v();
        const cases = t.variants.map(
          vr =>
            `case ${str(vr.name)}: return { type: ${str(vr.name)}, value: ${this.toJson(vr.type, `(${u}.value as ${this.types.type(vr.type, "out")})`, `$rt.ptr(${path}, "value")`)} };`
        );
        // a union value shared by two targets is a `$ref` too (to the union, not its variant)
        return `($c.ref(${v}, ${path}) ?? ((${u}: { type: string; value: unknown }) => { switch (${u}.type) { ${cases.join(" ")} default: return $rt.fail("INPUT", "unknown union variant"); } })(${v}))`;
      }
      case "transform":
        return this.valueToJson(t.valueType, v, path);
      case "layered":
        return this.toJson(t.inner, v, path);
    }
  }

  valueToJson(t: IrValueType, v: string, path: string): string {
    switch (t.kind) {
      case "int":
        return t.bits > 48 ? `String(${v})` : v;
      case "bigint":
        return `String(${v})`;
      case "float":
        return `$rt.floatToJson(${v})`;
      case "bytes":
        return `$rt.toHex(${v})`;
      case "struct":
        return `($c.ref(${v}, ${path}) ?? ${this.mod.structFn(t.struct, "toJson")}(${v}, $c, ${path}))`;
      case "array": {
        const e = this.v();
        const i = `$i${this.depth}`;
        return `${v}.map((${e}, ${i}) => ${this.valueToJson(t.element, e, `$rt.ptr(${path}, ${i})`)})`;
      }
      case "nullable":
        return `(${v} === null ? null : ${this.valueToJson(t.inner, v, path)})`;
      case "extern":
        return this.valueToJson(t.valueType, v, path);
      case "union": {
        const u = this.v();
        const cases = t.variants.map(
          vr =>
            `case ${str(vr.name)}: return { type: ${str(vr.name)}, value: ${this.valueToJson(vr.type, `(${u}.value as ${this.types.valueType(vr.type, "out")})`, path)} };`
        );
        return `((${u}: { type: string; value: unknown }) => { switch (${u}.type) { ${cases.join(" ")} default: return $rt.fail("INPUT", "unknown union variant"); } })(${v})`;
      }
      default:
        return v;
    }
  }

  fromJson(t: IrType, j: string, path: string): string {
    switch (t.kind) {
      case "prim":
        if (t.prim[0] === "f") return `$rt.floatFromJson(${j})`;
        return Number(t.prim.slice(1)) > 48 ? `$rt.bigFromJson(${j})` : `$rt.intFromJson(${j})`;
      case "dynInt":
        return `$rt.bigFromJson(${j})`;
      case "bool":
        return `$rt.boolFromJson(${j})`;
      case "string":
        return `$rt.stringFromJson(${j})`;
      case "bytes":
        return `$c.bytes(${j}, ${path})`;
      case "array": {
        const e = this.v();
        const p = `$q${this.depth}`;
        const nullable = t.elementPlacement?.nullWhen && !t.elementPlacement.emptyIsNull;
        const elemT = this.types.type(t.element, "in") + (nullable ? " | null" : "");
        const conv = this.fromJson(t.element, e, p);
        const body = nullable ? `(${e} === null ? null : ${conv})` : conv;
        return `$c.arr<${elemT}>(${j}, ${path}, (${e}, ${p}) => ${body})`;
      }
      case "struct":
        return `$c.obj(${j}, ${path}, ($jj, $pp) => ${this.mod.structFn(t.struct, "fromJson")}($jj, $c, $pp))`;
      case "enum": {
        const en = this.model.enum(t.enum);
        return `$rt.enumFromJson(${this.mod.enumRef(t.enum, "values")}, ${j}, ${en.open}) as ${this.model.enumName(t.enum)}`;
      }
      case "extern": {
        const x = this.model.extern(t.extern);
        return x.kind === "type" ? this.valueFromJson(x.valueType, j, path) : j;
      }
      case "union": {
        const alts = t.variants.map(
          vr =>
            `${propKey(vr.name)}: ($jj: unknown, $pp: string) => ${this.fromJson(vr.type, "$jj", "$pp")}`
        );
        return `$c.obj(${j}, ${path}, ($ju, $pu) => $c.register($pu, $rt.unionFromJson($ju, { ${alts.join(", ")} }, $pu))) as ${this.types.type(t, "in")}`;
      }
      case "transform":
        if (!t.write) return this.fromJson(t.inner, j, path);
        return this.valueFromJson(t.valueType, j, path);
      case "layered":
        return this.fromJson(t.inner, j, path);
    }
  }

  valueFromJson(t: IrValueType, j: string, path: string): string {
    switch (t.kind) {
      case "int":
        return t.bits > 48 ? `$rt.bigFromJson(${j})` : `$rt.intFromJson(${j})`;
      case "bigint":
        return `$rt.bigFromJson(${j})`;
      case "float":
        return `$rt.floatFromJson(${j})`;
      case "bool":
        return `$rt.boolFromJson(${j})`;
      case "string":
        return `$rt.stringFromJson(${j})`;
      case "bytes":
        return `$c.bytes(${j}, ${path})`;
      case "struct":
        return `$c.obj(${j}, ${path}, ($jj, $pp) => ${this.mod.structFn(t.struct, "fromJson")}($jj, $c, $pp))`;
      case "enum": {
        const en = this.model.enum(t.enum);
        return `$rt.enumFromJson(${this.mod.enumRef(t.enum, "values")}, ${j}, ${en.open}) as ${this.model.enumName(t.enum)}`;
      }
      case "array": {
        const e = this.v();
        const p = `$q${this.depth}`;
        return `$c.arr(${j}, ${path}, (${e}, ${p}) => ${this.valueFromJson(t.element, e, p)})`;
      }
      case "nullable":
        return `(${j} === null ? null : ${this.valueFromJson(t.inner, j, path)})`;
      case "extern":
        return this.valueFromJson(t.valueType, j, path);
      case "endian":
        return `$rt.stringFromJson(${j}) as $rt.Endian`;
      case "union": {
        const alts = t.variants.map(
          vr =>
            `${propKey(vr.name)}: ($jj: unknown, $pp: string) => ${this.valueFromJson(vr.type, "$jj", "$pp")}`
        );
        return `$rt.unionFromJson(${j}, { ${alts.join(", ")} }, ${path}) as ${this.types.valueType(t, "in")}`;
      }
    }
  }
}
