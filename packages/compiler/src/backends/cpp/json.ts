/**
 * Canonical JSON emitter (docs/CONFORMANCE.md §3): `to_json_X` / `from_json_X` per struct, and
 * `yaffle_struct_equal` (value equality of structs is equality of their canonical JSON).
 */
import type { IrStruct, IrSwitchCaseValue, IrType, IrValueType } from "../../ir/index.ts";
import { isOneWay, stripLayers, valueTypeOf } from "./analysis.ts";
import { Code, str } from "./code.ts";
import type { ExprCompiler, ExprCtx } from "./expr.ts";
import type { FieldRef, Frame, Model, SlotRef } from "./model.ts";
import type { Names } from "./names.ts";
import { intCppType, type TypeMapper } from "./types.ts";

type Transform = Extract<IrType, { kind: "transform" }>;

export class JsonEmitter {
  readonly model: Model;
  readonly types: TypeMapper;
  readonly names: Names;
  /** For branch tests (fields declared again in exclusive branches). */
  readonly x: ExprCompiler | undefined;
  private code!: Code;

  constructor(model: Model, types: TypeMapper, names: Names, x?: ExprCompiler) {
    this.model = model;
    this.types = types;
    this.names = names;
    this.x = x;
  }

  prototypes(s: IrStruct): string[] {
    const n = this.model.structName(s.id);
    return [
      `${this.toPrototype(n)};`,
      `${this.fromPrototype(n)};`,
      `static bool yaffle_struct_equal(const ${n}& a, const ${n}& b);`
    ];
  }

  private toPrototype(n: string): string {
    return `static yaffle::Json to_json_${n}([[maybe_unused]] const ${n}& v, [[maybe_unused]] yaffle::ToJsonCtx& c, [[maybe_unused]] const std::string& p)`;
  }

  private fromPrototype(n: string): string {
    return `static void from_json_${n}(const yaffle::Json& j, [[maybe_unused]] yaffle::FromJsonCtx& c, [[maybe_unused]] const std::string& p, [[maybe_unused]] ${n}& o)`;
  }

  /** `to_json_X`, `from_json_X` and `yaffle_struct_equal`. */
  emitStruct(out: Code, s: IrStruct): void {
    const n = this.model.structName(s.id);
    const output = (f: FieldRef): boolean => (f.field ? f.field.output : f.bit!.output);
    const decls = this.model.fields(s).filter(output);
    /** Output declarations of a name (several when exclusive branches declare it again). */
    const named = (name: string): FieldRef[] => decls.filter(f => f.name === name);
    this.code = out;
    out.block(this.toPrototype(n), () => {
      out.line(`yaffle::Json o = yaffle::Json::object();`);
      for (const f of decls) {
        const slot = this.model.slotOf(s, f);
        const all = named(f.name);
        if (all.length > 1) {
          // A name declared in exclusive branches: its key goes where the taken branch
          // declares it, converted as that declaration says.
          const tests = all.map(d => this.branchTest(s, d.frames, "v"));
          if (tests.every(t => t !== undefined)) {
            this.fieldToJson(s, f, slot, tests[all.indexOf(f)]);
            continue;
          }
          // Not decidable from the value: each member at its first declaration, the first one
          // set (a value from JSON may have several).
          const slots = this.model.uniqueFields(s).filter(x => x.name === f.name);
          const i = slots.findIndex(x => x.slot === slot);
          if (slots[i]!.decls.find(output) !== f) continue;
          const unset = slots
            .slice(0, i)
            .filter(x => this.model.isOptionalMember(s, x.slot))
            .map(x => `!v.${this.model.member(x.slot)}.has_value()`);
          this.fieldToJson(s, f, slot, unset.length ? unset.join(" && ") : undefined);
          continue;
        }
        this.fieldToJson(s, f, slot);
      }
      out.line("return o;");
    });
    out.line("");
    out.block(this.fromPrototype(n), () => {
      out.line(`[[maybe_unused]] const yaffle::Json& s_ = yaffle::object_from_json(j);`);
      out.line(`yaffle::Frame fr;`);
      out.rethrow(() => {
        const done = new Set<string>();
        for (const f of this.model.uniqueFields(s)) {
          if (!output(f) || done.has(f.name)) continue;
          done.add(f.name);
          const slots = this.model.uniqueFields(s).filter(x => x.name === f.name && output(x));
          this.fieldFromJson(s, slots);
        }
      }, "e.prefix(fr);");
    });
    out.line("");
    out.block(`static bool yaffle_struct_equal(const ${n}& a, const ${n}& b)`, () => {
      out.line(`yaffle::ToJsonCtx ca, cb;`);
      out.line(`return to_json_${n}(a, ca, "") == to_json_${n}(b, cb, "");`);
    });
  }

  /**
   * C++ code testing that the branches `frames` were taken, from the members of `obj`; undefined
   * if that isn't decidable from the values (parameters, positions, sizes, …, and for JSON input
   * `o` fields it may not give).
   */
  private branchTest(s: IrStruct, frames: readonly Frame[], obj: string): string | undefined {
    const x = this.x;
    if (!x) return undefined;
    const fail = (): never => {
      throw new Error("not decidable from the value");
    };
    try {
      const present = new Set<string>();
      const parts = frames.map((fr, i) => {
        const scope = frames.slice(0, i);
        const ctx: ExprCtx = {
          field: (name, t) => {
            const f = this.model.field(s, name, scope);
            if (!f || (obj === "o" && !givenInJSON(f))) return fail();
            const slot = this.model.slotOf(s, f);
            const m = `${obj}.${this.model.member(slot)}`;
            if (!this.model.isOptionalMember(s, slot)) return x.typed(m, t);
            present.add(`${m}.has_value()`);
            return x.typed(`(*${m})`, t);
          },
          param: fail,
          it: fail,
          lambda: fail,
          builtin: fail,
          peek: fail,
          sizeof: fail,
          offsetof: fail,
          encodedSize: fail,
          bytesof: fail,
          encode: fail,
          externFn: fail,
          fieldType: name => this.model.field(s, name, scope)?.field?.type
        };
        const m = fr.member;
        if (m.kind === "block") {
          const c = x.compile(m.condition!, ctx).code;
          return fr.branch === 0 ? `(${c})` : `!(${c})`;
        }
        if (m.kind !== "switch") return fail();
        const d = x.compile(m.discriminant, ctx);
        const eq = (vals: readonly IrSwitchCaseValue[]): string[] =>
          vals.map(v => x.switchCaseCond(d, v, m.discriminant.type));
        if (fr.branch < m.cases.length) {
          const conds = eq(m.cases[fr.branch]!.values);
          return conds.length > 1 ? `(${conds.join(" || ")})` : (conds[0] ?? "false");
        }
        const conds = eq(m.cases.flatMap(c => c.values));
        return conds.length ? `!(${conds.join(" || ")})` : "true";
      });
      const all = [...present, ...parts];
      return all.length ? all.join(" && ") : "true";
    } catch {
      return undefined;
    }
  }

  /** The key and value of one declaration of a field (stored in `slot`), under `test` if given. */
  private fieldToJson(s: IrStruct, f: FieldRef, slot: string, test?: string): void {
    const c = this.code;
    const t = f.field ? f.field.type : f.bit!.type;
    const hasPtr = f.field ? this.model.hasPtrSlot(s, f.name, f.frames) : false;
    const m = `v.${this.model.member(slot)}`;
    const path = `yaffle::ptr(p, ${str(f.name)})`;
    const set = (type: IrType, value: string): void => {
      const x = stripLayers(type);
      const pl = f.field?.placement;
      if (pl && hasPtr && this.types.sharedTarget(type) && x.kind !== "struct") {
        c.line(
          `o.set(${str(f.name)}, ${this.sharedTargetToJson(type, value, path, Boolean(pl.emptyIsNull))});`
        );
      } else if (
        pl?.nullWhen &&
        !pl.emptyIsNull &&
        x.kind !== "struct" &&
        !(hasPtr && this.types.sharedTarget(type))
      ) {
        const j = c.fresh("jn");
        c.line(`yaffle::Json ${j};`);
        c.block(`if (${value})`, () =>
          c.line(`${j} = ${this.toJson(type, `(*${value})`, path, hasPtr)};`)
        );
        c.line(`o.set(${str(f.name)}, ${j});`);
      } else {
        c.line(`o.set(${str(f.name)}, ${this.toJson(type, value, path, hasPtr)});`);
      }
    };
    const emit = (value: string): void => {
      if (!(f.field && isOneWay(f.field.type))) {
        set(t, value);
        return;
      }
      // A one-way transform shows its raw value when the value came from a parse.
      const raw = `v.${this.names.rawMember(s, slot)}`;
      const tt = stripLayers(f.field.type) as Transform;
      c.chain([
        [`if (${raw})`, () => set(tt.inner, `(*${raw})`)],
        ["else", () => set(tt, value)]
      ]);
    };
    const conds = [
      ...(this.model.isOptionalMember(s, slot) ? [`${m}.has_value()`] : []),
      ...(test ? [test] : [])
    ];
    const value = this.model.isOptionalMember(s, slot) ? `(*${m})` : m;
    if (conds.length) c.block(`if (${conds.join(" && ")})`, () => emit(value));
    else emit(value);
  }

  private sharedTargetToJson(t: IrType, v: string, path: string, emptyIsNull: boolean): string {
    const c = this.code;
    const x = stripLayers(t);
    const j = c.fresh("jp");
    const nullJson = emptyIsNull
      ? x.kind === "bytes"
        ? `yaffle::Json("")`
        : "yaffle::Json::array()"
      : "yaffle::Json()";
    c.line(`yaffle::Json ${j};`);
    c.chain([
      [`if (!${v})`, () => c.line(`${j} = ${nullJson};`)],
      [
        "else",
        () => {
          const checkEmpty = x.kind === "bytes" || x.kind === "array";
          const emitInner = (): void => {
            c.line(`${j} = ${this.toJson(t, `(*${v})`, path)};`);
          };
          const tryRef = (): void => {
            const r = c.fresh("r");
            c.chain([
              [
                `if (auto ${r} = c.ref(${v}.get(), ${path}))`,
                () => c.line(`${j} = std::move(*${r});`)
              ],
              ["else", emitInner]
            ]);
          };
          if (checkEmpty) {
            c.chain([
              [`if (!${v}->empty())`, tryRef],
              ["else", emitInner]
            ]);
          } else tryRef();
        }
      ]
    ]);
    return j;
  }

  /** The members of a name (several when exclusive branches declare it with other types). */
  private fieldFromJson(s: IrStruct, slots: readonly SlotRef[]): void {
    const c = this.code;
    const f = slots[0]!;
    const input = f.field ? f.field.input : f.bit!.input;
    const jf = c.fresh("jf");
    const path = `yaffle::ptr(p, ${str(f.name)})`;
    c.line(`fr.field = ${str(f.name)};`);
    const assign = (f: SlotRef): void => {
      const t = f.field ? f.field.type : f.bit!.type;
      const input = f.field ? f.field.input : f.bit!.input;
      const m = `o.${this.model.member(f.slot)}`;
      const lenient = input === "absent";
      if (f.field && isOneWay(f.field.type) && !lenient) {
        // A one-way transform: the JSON holds the raw value.
        const raw = `o.${this.names.rawMember(s, f.slot)}`;
        c.line(`${raw}.emplace();`);
        this.fromJson(
          (stripLayers(f.field.type) as Transform).inner,
          `(*${jf})`,
          `(*${raw})`,
          path,
          false,
          0
        );
        return;
      }
      let dst = m;
      if (this.model.isOptionalMember(s, f.slot)) {
        c.line(`${m}.emplace();`);
        dst = `(*${m})`;
      }
      if (f.field?.placement) {
        const hasPtr = this.model.hasPtrSlot(s, f.name, f.frames);
        this.placedFromJson(
          f.field.type,
          `(*${jf})`,
          dst,
          path,
          lenient,
          0,
          hasPtr,
          f.field.placement
        );
      } else {
        const hasPtr = f.field ? this.model.hasPtrSlot(s, f.name, f.frames) : false;
        this.fromJson(t, `(*${jf})`, dst, path, lenient, 0, hasPtr);
      }
    };
    const body = (): void => {
      if (slots.length === 1) {
        assign(f);
        return;
      }
      // Members of different types: the branch the earlier fields select, else the shape of
      // the JSON value.
      const tests = slots.map(x => {
        const ts = x.decls.map(d => this.branchTest(s, d.frames, "o"));
        if (!ts.every(t => t !== undefined)) return undefined;
        return ts.length > 1 ? ts.map(t => `(${t})`).join(" || ") : ts[0];
      });
      if (tests.every(t => t !== undefined)) {
        c.chain(slots.map((x, i) => [`${i ? "else if" : "if"} (${tests[i]!})`, () => assign(x)]));
        return;
      }
      // Not decidable from the value: every member the value converts to (the writer takes the
      // one of its branch); the first one's error if none.
      const err = c.fresh("err");
      c.line(`std::optional<yaffle::Error> ${err};`);
      const ok = c.fresh("ok");
      c.line(`bool ${ok} = false;`);
      for (const x of slots) {
        c.chain([
          [
            "try",
            () => {
              assign(x);
              c.line(`${ok} = true;`);
            }
          ],
          [
            "catch (yaffle::Error& e)",
            () => {
              c.line(`if (!${err}) ${err} = e;`);
              c.line(`o.${this.model.member(x.slot)}.reset();`);
            }
          ]
        ]);
      }
      c.line(`if (!${ok}) throw *${err};`);
    };
    // Arrays carrying stream pieces may be left out (the @split policy creates them).
    const required =
      input === "required" &&
      !this.model.isOptionalMember(s, f.slot) &&
      !(f.field?.hidden ?? false) &&
      !this.model.streamArrays.has(`${s.id}.${f.name}`);
    const parts: [string, () => void][] = [
      [`if (const yaffle::Json* ${jf} = s_.find(${str(f.name)}))`, body]
    ];
    if (required)
      parts.push([
        "else",
        () =>
          c.line(
            `yaffle::fail(yaffle::ErrorCode::Input, ${str(`missing required field ${f.name}`)});`
          )
      ]);
    c.chain(parts);
  }

  // ── to JSON ───────────────────────────────────────────────────────────────

  /** Emits statements as needed and returns an expression of the JSON of `v` (type `t`). */
  private toJson(t: IrType, v: string, path: string, hasPtr = false): string {
    switch (t.kind) {
      case "prim":
      case "dynInt":
      case "bool":
      case "string":
      case "bytes":
      case "struct":
      case "enum":
        return this.valueToJson(valueTypeOf(this.model, t), v, path);
      case "array": {
        const ep = t.elementPlacement;
        return this.arrayToJson(v, path, (e, p) => {
          const x = stripLayers(t.element);
          if (ep && hasPtr && this.types.sharedTarget(t.element) && x.kind !== "struct")
            return this.sharedTargetToJson(t.element, e, p, Boolean(ep.emptyIsNull));
          if (
            ep?.nullWhen &&
            !ep.emptyIsNull &&
            x.kind !== "struct" &&
            !(hasPtr && this.types.sharedTarget(t.element))
          ) {
            const j = this.code.fresh("jn");
            this.code.line(`yaffle::Json ${j};`);
            this.code.block(`if (${e})`, () =>
              this.code.line(`${j} = ${this.toJson(t.element, `(*${e})`, p)};`)
            );
            return j;
          }
          return this.toJson(t.element, e, p);
        });
      }
      case "extern": {
        const xd = this.model.extern(t.extern);
        return xd.kind === "type"
          ? this.valueToJson(xd.valueType, v, path)
          : `yaffle::Json(yaffle::to_hex(${v}))`;
      }
      case "union":
        return this.unionToJson(t.variants, v, (vt, e) =>
          this.toJson(vt, e, `yaffle::ptr(${path}, "value")`)
        );
      case "transform":
        return this.valueToJson(t.valueType, v, path);
      case "layered":
        return this.toJson(t.inner, v, path, hasPtr);
    }
  }

  private arrayToJson(v: string, path: string, elem: (e: string, p: string) => string): string {
    const c = this.code;
    const j = c.fresh("ja");
    const i = c.fresh("i");
    c.line(`yaffle::Json ${j} = yaffle::Json::array();`);
    c.line(`${j}.as_array().reserve(${v}.size());`);
    c.block(`for (std::size_t ${i} = 0; ${i} < ${v}.size(); ${i}++)`, () => {
      const e = elem(`${v}[${i}]`, `yaffle::ptr(${path}, static_cast<std::int64_t>(${i}))`);
      c.line(`${j}.push(${e});`);
    });
    return j;
  }

  private structToJson(id: string, v: string, path: string): string {
    const n = this.model.structName(id);
    if (!this.model.isShared(id)) return `to_json_${n}(${v}, c, ${path})`;
    const c = this.code;
    const j = c.fresh("js");
    const r = c.fresh("r");
    c.line(`yaffle::Json ${j};`);
    c.chain([
      [`if (!${v})`, () => c.line(`${j} = yaffle::Json();`)],
      [
        `else if (auto ${r} = c.ref(${v}.get(), ${path}))`,
        () => c.line(`${j} = std::move(*${r});`)
      ],
      ["else", () => c.line(`${j} = to_json_${n}(*${v}, c, ${path});`)]
    ]);
    return j;
  }

  /** `{"type": variant, "value": …}`. */
  private unionToJson<T>(
    variants: readonly { name: string; type: T }[],
    v: string,
    value: (t: T, e: string) => string
  ): string {
    const c = this.code;
    const j = c.fresh("ju");
    c.line(`yaffle::Json ${j} = yaffle::Json::object();`);
    c.block(`switch (${v}.index())`, () => {
      variants.forEach((vr, i) => {
        c.line(`case ${i}: {`);
        c.indent(() => {
          c.line(`${j}.set("type", ${str(vr.name)});`);
          c.line(`${j}.set("value", ${value(vr.type, `std::get<${i}>(${v})`)});`);
          c.line("break;");
        });
        c.line("}");
      });
      c.line("default: break;");
    });
    return j;
  }

  private valueToJson(t: IrValueType, v: string, path: string): string {
    const c = this.code;
    switch (t.kind) {
      case "int":
        return intToJson(t.bits, v);
      case "bigint":
        return intToJson(128, v);
      case "float":
        return `yaffle::float_to_json(static_cast<double>(${v}))`;
      case "bool":
        return `yaffle::Json(static_cast<bool>(${v}))`;
      case "string":
        return `yaffle::Json(${v})`;
      case "bytes":
        return `yaffle::Json(yaffle::to_hex(${v}))`;
      case "endian":
        return `yaffle::Json(${v} == yaffle::Endian::le ? "le" : "be")`;
      case "struct":
        return this.structToJson(t.struct, v, path);
      case "enum":
        return `enum_to_json_${this.model.enumName(t.enum)}(${v})`;
      case "array":
        return this.arrayToJson(v, path, (e, p) => this.valueToJson(t.element, e, p));
      case "nullable": {
        const j = c.fresh("jn");
        c.line(`yaffle::Json ${j};`);
        const shared = this.types.valueType(t.inner).startsWith("std::shared_ptr<");
        c.block(`if (${v})`, () =>
          c.line(`${j} = ${this.valueToJson(t.inner, shared ? v : `(*${v})`, path)};`)
        );
        return j;
      }
      case "union":
        return this.unionToJson(t.variants, v, (vt, e) => this.valueToJson(vt, e, path));
      case "extern":
        return this.valueToJson(t.valueType, v, path);
    }
  }

  // ── from JSON ─────────────────────────────────────────────────────────────

  /** Converts JSON `j` of a value type into `dst`, emitting into `code` (root options). */
  valueFromJsonInto(code: Code, t: IrValueType, j: string, dst: string): void {
    this.code = code;
    this.valueFromJson(t, j, dst, '""', false, 0);
  }

  /** Emits statements converting JSON `j` into the lvalue `dst` (type `t`). */
  private fromJson(
    t: IrType,
    j: string,
    dst: string,
    path: string,
    lenient: boolean,
    depth: number,
    hasPtr = false
  ): void {
    const c = this.code;
    switch (t.kind) {
      case "prim":
      case "dynInt":
      case "bool":
      case "string":
      case "bytes":
      case "struct":
      case "enum":
        this.valueFromJson(valueTypeOf(this.model, t), j, dst, path, lenient, depth);
        return;
      case "array": {
        const ep = t.elementPlacement;
        const elemT = ep
          ? this.types.placedType(t.element, hasPtr, ep)
          : this.types.type(t.element);
        this.arrayFromJson(elemT, j, dst, path, depth, (e, d, p) => {
          if (ep) this.placedFromJson(t.element, e, d, p, lenient, depth + 1, hasPtr, ep);
          else this.fromJson(t.element, e, d, p, lenient, depth + 1);
        });
        return;
      }
      case "extern": {
        const xd = this.model.extern(t.extern);
        if (xd.kind === "type") this.valueFromJson(xd.valueType, j, dst, path, lenient, depth);
        else c.line(`${dst} = yaffle::bytes_from_json(${j});`);
        return;
      }
      case "union":
        this.unionFromJson(this.types.type(t), t.variants, j, dst, (vt, uj, udst) =>
          c.rethrow(
            () => this.fromJson(vt, uj, udst, `yaffle::ptr(${path}, "value")`, lenient, depth),
            `e.prefix("value");`
          )
        );
        return;
      case "transform":
        // The JSON holds the transformed value (one-way transforms below the field level too).
        this.valueFromJson(t.valueType, j, dst, path, lenient, depth);
        return;
      case "layered":
        this.fromJson(t.inner, j, dst, path, lenient, depth, hasPtr);
        return;
    }
  }

  private placedFromJson(
    t: IrType,
    j: string,
    dst: string,
    path: string,
    lenient: boolean,
    depth: number,
    hasPtr: boolean,
    pl: { nullWhen?: unknown; emptyIsNull?: boolean }
  ): void {
    const c = this.code;
    const x = stripLayers(t);
    const isShared = hasPtr && this.types.sharedTarget(t) && x.kind !== "struct";
    const isOpt = !isShared && x.kind !== "struct" && Boolean(pl.nullWhen && !pl.emptyIsNull);
    const body = (): void => {
      if (isShared) {
        this.sharedFromJson(this.types.type(x), j, dst, path, obj =>
          this.fromJson(t, j, `(*${obj})`, path, lenient, depth)
        );
      } else if (isOpt) {
        c.line(`${dst}.emplace();`);
        this.fromJson(t, j, `(*${dst})`, path, lenient, depth);
      } else {
        this.fromJson(t, j, dst, path, lenient, depth);
      }
    };
    if (!pl.nullWhen) {
      body();
      return;
    }
    const nullValue = pl.emptyIsNull
      ? isShared
        ? `std::make_shared<${this.types.type(x)}>()`
        : "{}"
      : isShared || x.kind === "struct"
        ? "nullptr"
        : "std::nullopt";
    c.chain([
      [`if (${j}.is_null())`, () => c.line(`${dst} = ${nullValue};`)],
      ["else", body]
    ]);
  }

  /**
   * A shared object of type `T` from JSON: the earlier object a `$ref` names, or a new one
   * registered under `path` while `fill` converts its contents.
   */
  private sharedFromJson(
    T: string,
    j: string,
    dst: string,
    path: string,
    fill: (obj: string) => void
  ): void {
    const c = this.code;
    const rp = c.fresh("rp");
    c.chain([
      [
        `if (const std::string* ${rp} = yaffle::FromJsonCtx::ref_path(${j}))`,
        () => c.line(`${dst} = c.deref<${T}>(*${rp});`)
      ],
      [
        "else",
        () => {
          const obj = c.fresh("obj");
          c.line(`auto ${obj} = std::make_shared<${T}>();`);
          c.line(`c.enter(${path}, ${obj});`);
          fill(obj);
          c.line(`c.leave(${path});`);
          c.line(`${dst} = ${obj};`);
        }
      ]
    ]);
  }

  private arrayFromJson(
    elemT: string,
    j: string,
    dst: string,
    path: string,
    depth: number,
    elem: (j: string, dst: string, path: string) => void
  ): void {
    const c = this.code;
    if (depth >= 16) throw new Error("arrays nested deeper than 16 levels are not supported");
    const ja = c.fresh("ja");
    const a = c.fresh("a");
    const i = c.fresh("i");
    c.line(`const yaffle::Json::Array& ${ja} = yaffle::array_from_json(${j});`);
    c.line(`std::vector<${elemT}> ${a};`);
    c.line(`${a}.reserve(${ja}.size());`);
    c.block(`for (std::size_t ${i} = 0; ${i} < ${ja}.size(); ${i}++)`, () => {
      c.line(`fr.idx[${depth}] = static_cast<std::int64_t>(${i});`);
      c.line(`${a}.emplace_back();`);
      elem(`${ja}[${i}]`, `${a}.back()`, `yaffle::ptr(${path}, static_cast<std::int64_t>(${i}))`);
    });
    c.line(`fr.idx[${depth}] = -1;`);
    c.line(`${dst} = std::move(${a});`);
  }

  private structFromJson(id: string, j: string, dst: string, path: string): void {
    const c = this.code;
    const n = this.model.structName(id);
    if (this.model.isShared(id)) {
      this.sharedFromJson(n, j, dst, path, obj =>
        c.line(`from_json_${n}(${j}, c, ${path}, *${obj});`)
      );
      return;
    }
    c.line(
      `if (yaffle::FromJsonCtx::ref_path(${j})) yaffle::fail(yaffle::ErrorCode::Input, "not implemented: $ref to a value that is not shared");`
    );
    c.line(`from_json_${n}(${j}, c, ${path}, ${dst});`);
  }

  /** `{"type": variant, "value": …}` into `dst` (a `std::variant` of type `T`). */
  private unionFromJson<V>(
    T: string,
    variants: readonly { name: string; type: V }[],
    j: string,
    dst: string,
    value: (t: V, j: string, dst: string) => void
  ): void {
    const c = this.code;
    const uo = c.fresh("uo");
    const ut = c.fresh("ut");
    const uv = c.fresh("uv");
    const unknown = `yaffle::fail(yaffle::ErrorCode::Input, "unknown union variant");`;
    c.line(`const yaffle::Json& ${uo} = yaffle::object_from_json(${j});`);
    c.line(`const yaffle::Json* ${ut} = ${uo}.find("type");`);
    c.line(`static const yaffle::Json null_json_;`);
    c.line(`const yaffle::Json* ${uv} = ${uo}.find("value");`);
    c.line(`if (!${uv}) ${uv} = &null_json_;`);
    c.line(`if (!${ut} || !${ut}->is_string()) ${unknown}`);
    const parts: [string, () => void][] = variants.map((vr, i) => [
      `${i ? "else if" : "if"} (${ut}->as_string() == ${str(vr.name)})`,
      () => {
        const tmp = c.fresh("u");
        c.line(`${T} ${tmp}(std::in_place_index<${i}>);`);
        value(vr.type, `(*${uv})`, `std::get<${i}>(${tmp})`);
        c.line(`${dst} = std::move(${tmp});`);
      }
    ]);
    parts.push(["else", () => c.line(unknown)]);
    c.chain(parts);
  }

  private valueFromJson(
    t: IrValueType,
    j: string,
    dst: string,
    path: string,
    lenient: boolean,
    depth: number
  ): void {
    const c = this.code;
    switch (t.kind) {
      case "int":
        c.line(`${dst} = ${intFromJson(t.bits, t.signed, j, lenient)};`);
        return;
      case "bigint":
        c.line(`${dst} = yaffle::big_from_json(${j});`);
        return;
      case "float":
        c.line(
          `${dst} = static_cast<${t.bits === 64 ? "double" : "float"}>(yaffle::float_from_json(${j}));`
        );
        return;
      case "bool":
        c.line(`${dst} = yaffle::bool_from_json(${j});`);
        return;
      case "string":
        c.line(`${dst} = yaffle::string_from_json(${j});`);
        return;
      case "bytes":
        c.line(`${dst} = yaffle::bytes_from_json(${j});`);
        return;
      case "endian":
        c.line(`${dst} = yaffle::endian_from_json(${j});`);
        return;
      case "struct":
        this.structFromJson(t.struct, j, dst, path);
        return;
      case "enum":
        c.line(`${dst} = enum_from_json_${this.model.enumName(t.enum)}(${j});`);
        return;
      case "array":
        this.arrayFromJson(this.types.valueType(t.element), j, dst, path, depth, (e, d, p) =>
          this.valueFromJson(t.element, e, d, p, lenient, depth + 1)
        );
        return;
      case "nullable": {
        const shared = this.types.valueType(t.inner).startsWith("std::shared_ptr<");
        c.chain([
          [`if (${j}.is_null())`, () => c.line(`${dst} = ${shared ? "nullptr" : "std::nullopt"};`)],
          [
            "else",
            () => {
              if (shared) this.valueFromJson(t.inner, j, dst, path, lenient, depth);
              else {
                c.line(`${dst}.emplace();`);
                this.valueFromJson(t.inner, j, `(*${dst})`, path, lenient, depth);
              }
            }
          ]
        ]);
        return;
      }
      case "union":
        this.unionFromJson(this.types.valueType(t), t.variants, j, dst, (vt, uj, udst) =>
          this.valueFromJson(vt, uj, udst, path, lenient, depth)
        );
        return;
      case "extern":
        this.valueFromJson(t.valueType, j, dst, path, lenient, depth);
        return;
    }
  }
}

/** Integers up to 48 bits are JSON numbers, wider ones decimal strings. */
function intToJson(bits: number, v: string): string {
  return bits > 48
    ? `yaffle::Json(yaffle::to_string(static_cast<yaffle::i128>(${v})))`
    : `yaffle::Json(static_cast<double>(${v}))`;
}

function intFromJson(bits: number, signed: boolean, j: string, lenient: boolean): string {
  const ct = intCppType(bits, signed);
  if (lenient)
    return `static_cast<${ct}>(${bits > 48 ? `yaffle::big_from_json(${j})` : `yaffle::int_from_json(${j})`})`;
  return `yaffle::int_from_json_as<${ct}>(${j}, ${bits}, ${signed})`;
}

/** True if JSON input gives the field's value (an output and a required input). */
function givenInJSON(f: FieldRef): boolean {
  const fld = f.field ?? f.bit!;
  return fld.output && fld.input === "required";
}
