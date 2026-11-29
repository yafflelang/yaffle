/**
 * Canonical JSON emitter (docs/CONFORMANCE.md §3): `_to_json_X` / `_from_json_X` per struct.
 */
import type {
  IrElementPlacement,
  IrPlacement,
  IrStruct,
  IrType,
  IrValueType
} from "../../ir/index.ts";
import { isOneWay } from "./analysis.ts";
import { paren, pyBool, pyStr, type Code } from "./code.ts";
import { ExprCompiler, detachedCtx, type ExprCtx } from "./expr.ts";
import { unlayer, type FieldRef, type Frame, type Model } from "./model.ts";
import type { ModuleCtx } from "./module.ts";
import type { Names } from "./names.ts";

function isNullablePlacement(pl?: IrPlacement | IrElementPlacement): boolean {
  return Boolean(pl?.nullWhen && !pl.emptyIsNull);
}

function isNullableField(f: FieldRef): boolean {
  return isNullablePlacement(f.field?.placement);
}

/** Converts the value `v` (or JSON `j`) at JSON pointer `path` to code. */
type Conv = (v: string, path: string) => string;

export class JsonEmitter {
  readonly model: Model;
  readonly names: Names;
  readonly mod: ModuleCtx;
  /** Numbers the lambda parameters within one field's conversion. */
  private depth = 0;
  private readonly x: ExprCompiler;

  constructor(model: Model, names: Names, mod: ModuleCtx) {
    this.model = model;
    this.names = names;
    this.mod = mod;
    this.x = new ExprCompiler(model);
  }

  /** Fresh lambda parameter names: an element and its JSON pointer. */
  private params(): [string, string] {
    const e = `_e${++this.depth}`;
    return [e, `_q${++this.depth}`];
  }

  /** `lambda _eN, _qM: conv(_eN, _qM)`. */
  private lambda(conv: Conv): string {
    const [e, q] = this.params();
    return `lambda ${e}, ${q}: ${conv(e, q)}`;
  }

  /**
   * Code testing that the branches `frames` were taken, from the field values of `obj`;
   * undefined if that isn't decidable from the values (parameters, positions, …).
   */
  private branchTest(s: IrStruct, frames: readonly Frame[], obj: string): string | undefined {
    const fail = (): never => {
      throw new Error("not decidable from the value");
    };
    const x = this.x;
    const ctx: ExprCtx = {
      ...detachedCtx(fail),
      ...this.mod.exprBase(),
      field: (n, t) => x.typed(`getattr(${obj}, ${pyStr(this.names.attr(s, n))}, None)`, t),
      fieldType: n => this.model.field(s, n)?.field?.type
    };
    try {
      const parts = frames.map(fr => {
        const m = fr.member;
        if (m.kind === "block") {
          const c = paren(x.compile(m.condition!, ctx).code);
          return fr.branch === 0 ? c : `not ${c}`;
        }
        if (m.kind !== "switch") return fail();
        const d = paren(x.compile(m.discriminant, ctx).code);
        if (fr.branch < m.cases.length) {
          return `(${x.caseCond(d, m.discriminant.type, m.cases[fr.branch]!.values, ctx)})`;
        }
        const all = x.caseCond(
          d,
          m.discriminant.type,
          m.cases.flatMap(c => c.values),
          ctx
        );
        return all && all !== "False" ? `not (${all})` : "True";
      });
      return `_rt.branch_taken(lambda: ${parts.length ? parts.join(" and ") : "True"})`;
    } catch {
      return undefined;
    }
  }

  /** A runtime test that a value has the JSON-relevant shape of `t`, if one exists. */
  private shapeTest(t: IrType, v: string): string | undefined {
    switch (t.kind) {
      case "prim":
        return t.prim[0] === "f"
          ? `isinstance(${v}, float)`
          : `(isinstance(${v}, int) and not isinstance(${v}, bool))`;
      case "dynInt":
        return `(isinstance(${v}, int) and not isinstance(${v}, bool))`;
      case "bool":
        return `isinstance(${v}, bool)`;
      case "string":
        return `isinstance(${v}, str)`;
      case "struct":
      case "union":
        return `not isinstance(${v}, (bool, int, float, str, bytes, bytearray, list, tuple))`;
      case "transform":
        return t.write ? undefined : this.shapeTest(t.inner, v);
      case "layered":
        return this.shapeTest(t.inner, v);
      default:
        return undefined;
    }
  }

  emitStruct(code: Code, s: IrStruct): void {
    const cls = this.names.structClass(s.id);
    const output = (f: FieldRef): boolean => (f.field ?? f.bit!).output;
    const fields = this.model.fields(s).filter(output);
    const typeOf = (f: FieldRef): IrType => (f.field ?? f.bit!).type;
    // Every declaration of a name (several in exclusive branches) shares one key.
    const declsOf = new Map<string, FieldRef[]>();
    for (const f of fields) declsOf.set(f.name, [...(declsOf.get(f.name) ?? []), f]);
    code.block(
      `def _to_json_${cls}(_v: ${cls}, _c: _rt.ToJsonCtx, _q: str) -> dict[str, _t.Any]`,
      () => {
        code.line(`_o: dict[str, _t.Any] = {}`);
        for (const f of fields) {
          const attr = this.names.attr(s, f.name);
          const key = pyStr(f.name);
          this.depth = 0;
          const path = `_rt.ptr(_q, ${key})`;
          if (!f.conditional) {
            code.line(`_o[${key}] = ${this.fieldToJson(f, `_v.${attr}`, path, attr)}`);
            continue;
          }
          const decls = declsOf.get(f.name)!;
          const x = code.fresh("x");
          const present = (fs: FieldRef[]): string =>
            fs.some(isNullableField) ? `_rt.has_field(_v, ${pyStr(attr)})` : `${x} is not None`;
          if (decls.length > 1) {
            // A name declared in exclusive branches: its key goes where the taken branch
            // declares it, converted as that declaration says.
            const tests = decls.map(d => this.branchTest(s, d.frames, "_v"));
            if (tests.every(tt => tt !== undefined)) {
              code.line(`${x} = getattr(_v, ${pyStr(attr)}, None)`);
              const test = tests[decls.indexOf(f)]!;
              code.line(
                `if ${present([f])} and ${test}: _o[${key}] = ${this.fieldToJson(f, x, path, attr)}`
              );
              continue;
            }
            if (f !== decls[0]) continue;
          }
          // Branches not decidable from the value: the shape of the value decides.
          code.line(`${x} = getattr(_v, ${pyStr(attr)}, None)`);
          const convs = decls.map(d => this.fieldToJson(d, x, path, attr));
          if (convs.every(cv => cv === convs[0])) {
            code.line(`if ${present(decls)}: _o[${key}] = ${convs[0]!}`);
            continue;
          }
          // The declaration a parse read it as (or fromJson converted it as) first, then
          // declarations whose shape is testable; the others in declaration order.
          const dis = decls.map(d => (d.field ? this.model.declIndex(s, d.field) : undefined));
          const dk = dis.some(d => d !== undefined) ? code.fresh("dk") : undefined;
          if (dk) code.line(`${dk} = _rt.decl_of(_v, ${pyStr(attr)})`);
          const tested = decls.map((d, i) => {
            const shape = this.shapeTest(typeOf(d), x);
            const di = dis[i];
            return {
              test:
                dk && di !== undefined
                  ? `(${dk} == ${di} or (${dk} < 0 and ${shape ?? "True"}))`
                  : shape,
              conv: convs[i]!
            };
          });
          const order = [...tested.filter(a => a.test), ...tested.filter(a => !a.test)];
          code.block(`if ${present(decls)}`, () =>
            code.chain(
              order.map((a, i): [string, () => void] => [
                i === order.length - 1 ? "else" : `${i ? "elif" : "if"} ${a.test ?? "True"}`,
                () => code.line(`_o[${key}] = ${a.conv}`)
              ])
            )
          );
        }
        code.line("return _o");
      }
    );
    code.line("");
    code.block(`def _from_json_${cls}(_j: _t.Any, _c: _rt.FromJsonCtx, _q: str) -> ${cls}`, () => {
      code.line(`_s = _rt.object_from_json(_j)`);
      code.line(`_o = ${cls}.__new__(${cls})`);
      code.line(`_c.register(_q, _o)`);
      code.line(`_f = ""`);
      const fieldFromJson = (d: FieldRef, jExpr: string, pExpr: string): string => {
        const inner = this.fromJson(typeOf(d), jExpr, pExpr);
        return isNullableField(d) ? `(None if ${jExpr} is None else ${inner})` : inner;
      };
      code.block("try", () => {
        for (const [fname, decls] of declsOf) {
          // The distinct types (and nullabilities) the field is declared with.
          const ts: FieldRef[] = [];
          for (const d of decls) {
            const k = this.model.typeKey(typeOf(d));
            if (
              !ts.some(
                x =>
                  this.model.typeKey(typeOf(x)) === k && isNullableField(x) === isNullableField(d)
              )
            ) {
              ts.push(d);
            }
          }
          const key = pyStr(fname);
          const attr = this.names.attr(s, fname);
          const j = `_s[${key}]`;
          const path = `_rt.ptr(_q, ${key})`;
          code.line(`_f = ${key}`);
          this.depth = 0;
          const fr = decls[0]!.field;
          const tests = decls.map(d => this.branchTest(s, d.frames, "_o"));
          if (ts.length > 1 && tests.every(t => t !== undefined)) {
            // Declarations of different types: the branch the earlier fields select.
            code.block(`if ${key} in _s`, () => {
              const parts = decls.map((d, i): [string, () => void] => [
                `${i ? "elif" : "if"} ${tests[i]!}`,
                () => {
                  this.depth = 0;
                  code.line(`_o.${attr} = ${fieldFromJson(d, j, path)}`);
                }
              ]);
              const alts = ts.map(d => `lambda: ${fieldFromJson(d, j, path)}`);
              parts.push([
                "else",
                () => code.line(`_o.${attr} = _rt.first_of([${alts.join(", ")}])`)
              ]);
              code.chain(parts);
            });
          } else if (ts.length === 1 && fr && isOneWay(fr.type)) {
            // The JSON holds the raw value of a one-way transform: kept only if it converts.
            code.block(`if ${key} in _s`, () => {
              code.block("try", () =>
                code.line(`setattr(_o, ${pyStr(attr)}, ${fieldFromJson(ts[0]!, j, path)})`)
              );
              code.block("except _rt.YaffleError", () => code.line("pass"));
            });
          } else if (ts.length === 1) {
            code.line(`if ${key} in _s: _o.${attr} = ${fieldFromJson(ts[0]!, j, path)}`);
          } else if (decls.every(d => d.field && this.model.declIndex(s, d.field) !== undefined)) {
            // Each conversion that succeeds, for the declarations of its type (the writer takes
            // its branch's).
            const alts = ts.map(d => {
              const k = this.model.typeKey(typeOf(d));
              const ds = decls
                .filter(x => this.model.typeKey(typeOf(x)) === k)
                .map(x => this.model.declIndex(s, x.field!)!);
              return `([${ds.join(", ")}], lambda: ${fieldFromJson(d, j, path)})`;
            });
            code.line(
              `if ${key} in _s: _rt.decls_from_json(_o, ${pyStr(attr)}, [${alts.join(", ")}])`
            );
          } else {
            const alts = ts.map(d => `lambda: ${fieldFromJson(d, j, path)}`);
            code.line(`if ${key} in _s: _o.${attr} = _rt.first_of([${alts.join(", ")}])`);
          }
        }
      });
      code.block("except _rt.YaffleError as _e", () => {
        code.line("_e.prefix(_f)");
        code.line("raise");
      });
      code.line("return _o");
    });
  }

  /** A field's JSON: placed bytes deduplicate by ref; one-way transforms prefer raw when known. */
  private fieldToJson(f: FieldRef, v: string, path: string, attr: string): string {
    const t = (f.field ?? f.bit!).type;
    const pl = f.field?.placement;
    const nullable = isNullablePlacement(pl);
    let conv = this.toJson(t, v, path);
    if (pl && unlayer(t).kind === "bytes") conv = `(_c.ref_bytes(${v}, ${path}) or ${conv})`;
    if (nullable) conv = `(None if ${v} is None else ${conv})`;
    const tt = unlayer(t);
    if (!isOneWay(t) || tt.kind !== "transform") return conv;
    const raw = `_rt.get_raw(_v, ${pyStr(attr)})`;
    let rawConv = this.toJson(tt.inner, raw, path);
    if (pl && unlayer(tt.inner).kind === "bytes")
      rawConv = `(_c.ref_bytes(${raw}, ${path}) or ${rawConv})`;
    return `(${rawConv} if ${raw} is not None else ${conv})`;
  }

  private structToJson(id: string, v: string, path: string): string {
    return `_c.obj(${v}, ${path}, ${this.mod.structFn(id, "to_json")})`;
  }

  private enumToJson(id: string, v: string): string {
    const big = Number(this.model.enum(id).storage.slice(1)) > 48;
    return `_rt.enum_to_json(${this.mod.enumRef(id, "names")}, ${v}, ${pyBool(big)})`;
  }

  private unionToJson(
    variants: { name: string }[],
    conv: (i: number) => Conv,
    v: string,
    path: string
  ): string {
    const alts = variants.map((vr, i) => `${pyStr(vr.name)}: ${this.lambda(conv(i))}`);
    // a union value shared by two targets is a `$ref` too (to the union, not its variant)
    return `_c.obj(${v}, ${path}, lambda _u, _cu, _qu: _rt.union_to_json(_u, {${alts.join(", ")}}, _qu))`;
  }

  private toJson(t: IrType, v: string, path: string): string {
    switch (t.kind) {
      case "prim":
        if (t.prim[0] === "f") return `_rt.float_to_json(${v})`;
        return Number(t.prim.slice(1)) > 48 ? `str(${v})` : v;
      case "dynInt":
        return `str(${v})`;
      case "bool":
      case "string":
        return v;
      case "bytes":
        return `_rt.to_hex(${v})`;
      case "array": {
        const [e, q] = this.params();
        const nullable = isNullablePlacement(t.elementPlacement);
        const placedBytes = Boolean(t.elementPlacement && unlayer(t.element).kind === "bytes");
        let inner = this.toJson(t.element, e, q);
        if (placedBytes) inner = `(_c.ref_bytes(${e}, ${q}) or ${inner})`;
        if (nullable) inner = `(None if ${e} is None else ${inner})`;
        // Elements that are JSON already are copied as they are.
        return inner === e
          ? `_c.arr_plain(${v}, ${path})`
          : `_c.arr(${v}, ${path}, lambda ${e}, ${q}: ${inner})`;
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
        return this.unionToJson(
          t.variants,
          i => (x, q) => this.toJson(t.variants[i]!.type, x, q),
          v,
          path
        );
      case "transform":
        return this.valueToJson(t.valueType, v, path);
      case "layered":
        return this.toJson(t.inner, v, path);
    }
  }

  private valueToJson(t: IrValueType, v: string, path: string): string {
    switch (t.kind) {
      case "int":
        return t.bits > 48 ? `str(${v})` : v;
      case "bigint":
        return `str(${v})`;
      case "float":
        return `_rt.float_to_json(${v})`;
      case "bytes":
        return `_rt.to_hex(${v})`;
      case "struct":
        return this.structToJson(t.struct, v, path);
      case "array": {
        const [e, q] = this.params();
        const inner = this.valueToJson(t.element, e, q);
        return inner === e ? `list(${v})` : `_c.map(${v}, ${path}, lambda ${e}, ${q}: ${inner})`;
      }
      case "nullable":
        return `(None if ${v} is None else ${this.valueToJson(t.inner, v, path)})`;
      case "extern":
        return this.valueToJson(t.valueType, v, path);
      case "enum":
        return this.enumToJson(t.enum, v);
      case "union":
        return this.unionToJson(
          t.variants,
          i => (x, q) => this.valueToJson(t.variants[i]!.type, x, q),
          v,
          path
        );
      default:
        return v;
    }
  }

  private structFromJson(id: string, j: string, path: string): string {
    return `_c.obj(${j}, ${path}, ${this.mod.structFn(id, "from_json")})`;
  }

  private enumFromJson(id: string, j: string): string {
    const open = pyBool(this.model.enum(id).open);
    return `_rt.enum_from_json(${this.mod.enumRef(id, "class")}, ${this.mod.enumRef(id, "values")}, ${j}, ${open})`;
  }

  private unionFromJson(
    variants: { name: string }[],
    conv: (i: number) => Conv,
    j: string,
    path: string
  ): string {
    const alts = variants.map((vr, i) => `${pyStr(vr.name)}: ${this.lambda(conv(i))}`);
    return `_c.obj(${j}, ${path}, lambda _ju, _cu, _qu: _cu.register(_qu, _rt.union_from_json(_ju, {${alts.join(", ")}}, _qu)))`;
  }

  private fromJson(t: IrType, j: string, path: string): string {
    switch (t.kind) {
      case "prim":
        if (t.prim[0] === "f") return `_rt.float_from_json(${j})`;
        return Number(t.prim.slice(1)) > 48 ? `_rt.big_from_json(${j})` : `_rt.int_from_json(${j})`;
      case "dynInt":
        return `_rt.big_from_json(${j})`;
      case "bool":
        return `_rt.bool_from_json(${j})`;
      case "string":
        return `_rt.string_from_json(${j})`;
      case "bytes":
        return `_c.bytes(${j}, ${path})`;
      case "array": {
        const nullable = isNullablePlacement(t.elementPlacement);
        return `_c.arr(${j}, ${path}, ${this.lambda((x, q) => {
          const inner = this.fromJson(t.element, x, q);
          return nullable ? `(None if ${x} is None else ${inner})` : inner;
        })})`;
      }
      case "struct":
        return this.structFromJson(t.struct, j, path);
      case "enum":
        return this.enumFromJson(t.enum, j);
      case "extern": {
        const x = this.model.extern(t.extern);
        return x.kind === "type" ? this.valueFromJson(x.valueType, j, path) : j;
      }
      case "union":
        return this.unionFromJson(
          t.variants,
          i => (x, q) => this.fromJson(t.variants[i]!.type, x, q),
          j,
          path
        );
      case "transform":
        return t.write ? this.valueFromJson(t.valueType, j, path) : this.fromJson(t.inner, j, path);
      case "layered":
        return this.fromJson(t.inner, j, path);
    }
  }

  valueFromJson(t: IrValueType, j: string, path: string): string {
    switch (t.kind) {
      case "int":
        return t.bits > 48 ? `_rt.big_from_json(${j})` : `_rt.int_from_json(${j})`;
      case "bigint":
        return `_rt.big_from_json(${j})`;
      case "float":
        return `_rt.float_from_json(${j})`;
      case "bool":
        return `_rt.bool_from_json(${j})`;
      case "string":
        return `_rt.string_from_json(${j})`;
      case "bytes":
        return `_c.bytes(${j}, ${path})`;
      case "struct":
        return this.structFromJson(t.struct, j, path);
      case "enum":
        return this.enumFromJson(t.enum, j);
      case "array":
        return `_c.arr(${j}, ${path}, ${this.lambda((x, q) => this.valueFromJson(t.element, x, q))})`;
      case "nullable":
        return `(None if ${j} is None else ${this.valueFromJson(t.inner, j, path)})`;
      case "extern":
        return this.valueFromJson(t.valueType, j, path);
      case "endian":
        return `_rt.endian_option(${j})`;
      case "union":
        return this.unionFromJson(
          t.variants,
          i => (x, q) => this.valueFromJson(t.variants[i]!.type, x, q),
          j,
          path
        );
    }
  }
}
