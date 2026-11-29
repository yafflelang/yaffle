/**
 * yaffle IR: the contract between the compiler frontend and every backend.
 *
 * Properties every IR program has (the frontend guarantees them; backends may rely on them):
 *
 * - **Plain JSON.** No classes, Maps, bigints or undefined-vs-missing tricks. `yaffle ir` prints
 *   it and fixtures are JSON files. Big integers are decimal strings.
 * - **Monomorphized.** Generics are instantiated (`Span<Point>` → struct id `Span<Point>`,
 *   name `Span_Point`), type aliases are inlined, constants are folded.
 * - **No dynamic scoping.** Bound values (`$version`) and references to fields of lexically
 *   enclosing structs are lowered to *implicit parameters*, passed explicitly at every use site.
 *   `$endian` is the implicit `endian` parameter. So expressions only ever reference the current
 *   struct's fields, its parameters, `it`, lambda parameters and the built-ins `$offset`, `$end`
 *   and `$index`.
 * - **Derivation resolved.** Every value the writer must compute (derived lengths, offsets, sizes,
 *   constants, computed fields) is an explicit `derive` expression. Backends never invert
 *   expressions themselves.
 * - **Checked.** Names resolve, types agree, every path that needs a bound value has one, and
 *   layout paths exist.
 *
 * Semantics are specified in docs/IR.md. When this file and IR.md disagree, fix one of them.
 */

export const IR_VERSION = 1 as const;

// ─────────────────────────────────────────────────────────────────────────────
// Program
// ─────────────────────────────────────────────────────────────────────────────

export interface IrProgram {
  version: typeof IR_VERSION;
  /** One entry per source file, in dependency order (imports before importers). */
  modules: IrModule[];
  structs: IrStruct[];
  enums: IrEnum[];
  externs: IrExtern[];
  /** Exported constants, for codegen to re-export. Uses are already folded into expressions. */
  consts: IrConst[];
  /** Exported structs: they get parse/serialize/view/toJson/fromJson entry points. */
  roots: IrRoot[];
}

export interface IrModule {
  /** Project-relative path with forward slashes, e.g. "formats/demo/archive.yfl". */
  path: string;
  /** Suggested output module name (path without extension, e.g. "formats/demo/archive"). */
  name: string;
}

export interface IrRoot {
  struct: StructId;
  /** Public name in generated code (the declared struct name). */
  name: string;
  module: string;
}

export interface IrConst {
  name: string;
  module: string;
  type: IrValueType;
  value: IrLiteral;
}

/** Stable identifier of a monomorphized struct, e.g. "Chunk", "Chunk.Record", "Span<Point>". */
export type StructId = string;
export type EnumId = string;
export type ExternId = string;

export interface IrSourceRef {
  module: string;
  /** 0-based line/character (UTF-16 code units). */
  start: { line: number; character: number };
  end: { line: number; character: number };
}

// ─────────────────────────────────────────────────────────────────────────────
// Structs
// ─────────────────────────────────────────────────────────────────────────────

export interface IrStruct {
  id: StructId;
  /** A valid identifier for generated code, unique in the program. "Chunk_Record", "Span_Point". */
  name: string;
  module: string;
  source: IrSourceRef;
  doc?: string;
  /**
   * Parameters in call order. Every struct-typed IrType passes `args` in this order.
   * Implicit parameters (origin != "explicit") are added by the frontend's lowering.
   */
  params: IrParam[];
  members: IrMember[];
  /** `@base`: pointers and `at` offsets inside count from this struct's first byte. */
  base: boolean;
  /** `@strict`: padding fill and reserved bits are checked on read (for this struct's own members). */
  strict: boolean;
  /**
   * Layers that apply to the struct as a whole wherever it is used (`struct H @size(0x80) {`),
   * innermost first. Backends apply them exactly as if they were written on every use site,
   * inside any use-site layers. Their expressions may read the struct's parameters, which there
   * mean the use site's arguments (`boundStructLayers` in walk.ts substitutes them).
   */
  layers: IrLayer[];
  /** `layout { … }`: ordering of this struct's own pointer/`at` targets on write. See IR.md §4. */
  layout?: IrLayoutItem[];
  /** True if reading or writing this struct can reach an async codec (transitively). */
  async: boolean;
  /** True if any primitive inside (transitively) inherits endianness, i.e. the `endian` param matters. */
  usesEndian: boolean;
}

export interface IrParam {
  name: string;
  type: IrValueType;
  /**
   * explicit: declared by the user (`struct Blob(u32 n)`).
   * bound:    lowered `$name` (from `u32 $version` somewhere above). `boundName` holds the name without `$`.
   * endian:   the implicit endianness parameter (`$endian`). Type is { kind: "endian" }.
   */
  origin: "explicit" | "bound" | "endian";
  boundName?: string;
  /** Root parameters with a default (or `endian`, default "le") are optional in parse options. */
  default?: IrExpr;
}

export type IrMember = IrField | IrBlock | IrSwitch | IrBits;

/**
 * A named field.
 *
 * Inline fields occupy bytes at the current position. A field with `placement` (`at expr`) or
 * `from` occupies no inline bytes. `placement` puts it at an offset from the base, and `from`
 * parses it from a stream.
 */
export interface IrField {
  kind: "field";
  name: string;
  source: IrSourceRef;
  doc?: string;
  type: IrType;
  /** `T x at expr`. The offset is relative to the current base. */
  placement?: IrPlacement;
  /**
   * Write side: members of this field's struct value (`each`: of every element of this array of
   * structs) that the input may leave out, filled in by this struct before anything reads them
   * (`H h  T arr[h.count]`: `h.count` is `len(arr)`). `value` is evaluated at the start of the
   * struct, in the write context (with `each`, an array: element i gets `value[i]`). A member the
   * input gives is used as is (and checked as before). The member is `input: "optional"` in its
   * struct, with `it` as its derive (required where nothing fills it).
   */
  memberFills?: { member: string; value: IrExpr; each?: true }[];
  /** `T x from stream`. */
  from?: IrFrom;
  /**
   * The raw value the writer stores, ignoring any input value. Present for constants
   * (`u16 magic = 42`), computed fields (`u32 size = sizeof(body)`) and derived
   * fields (`count` from `entries[count]`). Evaluated in the *write context* (IR.md §3.2).
   */
  derive?: IrExpr;
  deriveKind?: "constant" | "formula" | "auto";
  /** Read-side validation. All must hold after reading (and are re-checked on write where noted). */
  checks: IrCheck[];
  /** Not in the input or output types (`@hidden`). Must be derived or computed. */
  hidden: boolean;
  /** Presence in the generated output (parse result) type. False only for hidden fields. */
  output: boolean;
  /**
   * Presence in the generated input (serialize argument) type.
   * absent:   derived, computed, constant or hidden. The writer computes it, and any value given is ignored.
   * required: the caller must supply it.
   * optional: the caller may supply it, or the writer uses `derive` (e.g. split points of `from arr[*].piece` streams).
   */
  input: "required" | "optional" | "absent";
  /** For `in ("II", "MM")`: the literal values the output type narrows to. */
  literals?: IrLiteral[];
  /** Name this field is bound under (`u32 $version` → "version"). Informational: uses are already lowered to params. */
  bind?: string;
  /**
   * Set when the field's `@verify` check or `derive` evaluates `bytesof(this)`.
   * When computing `bytesof(this)` for this field, its own inline bytes read as zero, and so do
   * those of later self-zeroing fields (higher `zeroSelf`).
   */
  zeroSelf?: number;
  /**
   * Write side: the order (>= 0) of a formula over encoded bytes (`bytesof`, `encode`, `crc32` of
   * a field or `this`) among the struct's own: it is computed after every one whose bytes it
   * covers or whose value it reads (`u32 a = crc32(bytesof(b))  u32 b = crc32(h)`: `b` 0, `a` 1;
   * `bytesof(this)` covers every field but itself and higher `zeroSelf` ones). Content fixups run
   * innermost struct first, then in ascending `2 + contentRank` phase. Absent: 0.
   */
  contentRank?: number;
  /**
   * Set when an earlier variable-width field (such as a derived `extern type` length for `@size(len)`)
   * measures this field before its encoded length is known. The writer pre-encodes this field before
   * emitting that earlier field and reuses the pre-encoded bytes here.
   */
  preEncode?: true;
  /**
   * `virtual u40 size = (sizeHigh << 32) | sizeLow`.
   * A virtual field occupies **no bytes**. Its `type` is the declared type (for type mapping and
   * JSON only; nothing is read or written for it).
   * - Read: `read` is evaluated where the field is declared (earlier fields only). The value is
   *   visible to later expressions under the field's name.
   * - Write: the value comes from the input (`input` is "required", or "optional" with `derive` as
   *   the default), or is derived from its use as a length, size or offset ("absent", `derive`). The fields it was computed from are derived from it: their `derive` references
   *   this field by name (e.g. `sizeHigh = size >> 32`), and they are `input: "absent"`. After
   *   writing, `read` must give back the input value, otherwise it's a `DERIVE` error.
   */
  virtual?: { read: IrExpr };
}

/**
 * A block: `{ … }` with layers, `if (…) { … } else { … }`, or both.
 * Members flatten into the enclosing struct's value. Fields of a conditional block without an
 * else branch are optional in the output and input types. Fields in both branches of an if/else
 * produce a union of the two shapes (IR.md §7).
 */
export interface IrBlock {
  kind: "block";
  source: IrSourceRef;
  condition?: IrExpr;
  members: IrMember[];
  else?: IrMember[];
  /** Innermost first. `@endian(x) { … }` → [{ kind: "endian", value: x }]. */
  layers: IrLayer[];
  /** Set when an earlier variable-width field measures this block before writing it. */
  preEncode?: true;
}

export type IrSwitchCaseValue = IrLiteral | { kind: "range"; low: IrLiteral; high: IrLiteral };

/** `switch (expr) { case …: members  default: members }`. Generates a discriminated union. */
export interface IrSwitch {
  kind: "switch";
  source: IrSourceRef;
  discriminant: IrExpr;
  /** Set when the discriminant is a plain field reference: the field TS narrows on. */
  discriminantField?: string;
  cases: { values: IrSwitchCaseValue[]; members: IrMember[] }[];
  default?: IrMember[];
}

/** `bits u8 { … }`, or a run of C-style bitfields. */
export interface IrBits {
  kind: "bits";
  source: IrSourceRef;
  storage: IrPrimKind;
  endian: IrEndianSpec;
  bitOrder: "lsb" | "msb";
  fields: IrBitField[];
}

export interface IrBitField {
  /** null for reserved bits (unnamed). Reserved bits are written as 0 and checked in strict mode. */
  name: string | null;
  /** Bit position of the field's least significant bit within the storage unit (0 = LSB), already resolved from bitOrder. */
  shift: number;
  width: number;
  /**
   * prim (unsigned or signed: sign-extended), bool (width 1) or enum, possibly as the inner type of a
   * `transform` (`u8 w : 4 as it + 1`: the bits hold the raw value).
   */
  type: IrType;
  derive?: IrExpr;
  deriveKind?: "constant" | "formula" | "auto";
  checks: IrCheck[];
  output: boolean;
  input: "required" | "optional" | "absent";
}

// ─────────────────────────────────────────────────────────────────────────────
// Types (how bytes become values)
// ─────────────────────────────────────────────────────────────────────────────

export type IrPrimKind =
  | "u8"
  | "u16"
  | "u24"
  | "u32"
  | "u40"
  | "u48"
  | "u56"
  | "u64"
  | "i8"
  | "i16"
  | "i24"
  | "i32"
  | "i40"
  | "i48"
  | "i56"
  | "i64"
  | "f16"
  | "f32"
  | "f64";

/** Fixed endianness, or the struct's `endian` parameter. */
export type IrEndianSpec = "le" | "be" | "inherit";

export type IrType =
  | IrPrimType
  | IrDynIntType
  | IrBoolType
  | IrStringType
  | IrBytesType
  | IrArrayType
  | IrStructType
  | IrEnumType
  | IrExternType
  | IrUnionType
  | IrTransformType
  | IrLayeredType;

export interface IrPrimType {
  kind: "prim";
  prim: IrPrimKind;
  endian: IrEndianSpec;
}

/** Dynamic-width integer (`uint(n)` / `int(n)`, 0..8 bytes). */
export interface IrDynIntType {
  kind: "dynInt";
  signed: boolean;
  endian: IrEndianSpec;
  width: IrExpr;
}

/** One byte. Reads nonzero as true (strict: must be 0 or 1), writes 0/1. */
export interface IrBoolType {
  kind: "bool";
}

/**
 * Text. Code units of `unit` size; `length` counts code units (for `until`, the terminator is
 * one code unit with value 0). Read: decode the units, stopping at the first NUL unit (NUL and
 * everything after it is dropped from the value). Write: encode, then pad with NUL units up to
 * the length. A value longer than the length is a write error. With `until`, write the units,
 * then one NUL unit.
 */
export interface IrStringType {
  kind: "string";
  unit: 1 | 2 | 4;
  encoding: "utf8" | "ascii" | "latin1" | "utf16" | "utf32";
  /** Endianness of 2- and 4-byte units. */
  endian: IrEndianSpec;
  length: IrLength;
  /**
   * A counted string whose length field is derived from it (`u8 n  char s[n]`, also in each
   * branch it is measured in): the value is every code unit, NULs included, and a NUL in the value
   * is written as is. Also a string whose length is a parameter that every use of its struct
   * derives from it (`struct T(u8 n) { char s[n] }` as `u8 n  T(n) t`), a counted string whose
   * length is a computed formula over its own length or size (`u16 n = s.length * 2`), and a `rest`
   * string that ends a `@size` window whose size is derived from it, also through a union
   * variant (it reads every unit to the window's end).
   */
  exact?: true;
}

/** u8 arrays: the value is a byte array (Uint8Array, Vec<u8>, …). */
export interface IrBytesType {
  kind: "bytes";
  length: IrLength;
}

export interface IrElementPlacement {
  /** Offset expression per element (`$index` is in scope). */
  offset: IrExpr;
  /** If true, read yields null (or `[]` when `emptyIsNull`) without following `offset`. */
  nullWhen?: IrExpr;
  /** `@nullable(empty)` on element placement: empty array encodes as sentinel, null reads as `[]`. */
  emptyIsNull?: true;
  /** "owned" (default): writer places elements; "ref": writer points at an equal placed value. */
  ownership?: "owned" | "ref";
  /**
   * With `elementPlacement` (`T items[n] at offsets[$index]`): the fields holding the offsets,
   * optional in the input and derived as `offsets(items)`. When the input gives every one,
   * element i goes exactly at its offset (existing files keep their gaps); otherwise the elements
   * are laid out, in order, and the fields derived from where they went. Absent: every element
   * goes exactly at its offset, unless `laidOut`.
   */
  givenBy?: string[];
  /**
   * The offset is known only after layout (like a placement that isn't `fixed`): it is derived
   * from where the elements go (`Record *recs[n] : u64` → `offsets(recs)`), or uses positions or
   * the size or bytes of a target placed later. The elements are laid out in order, and the same
   * object placed twice is one target. Absent (and no `givenBy`): each element goes exactly at its
   * offset, evaluated where the array is written.
   */
  laidOut?: true;
}

export interface IrArrayType {
  kind: "array";
  element: IrType;
  length: IrLength;
  /**
   * `T items[] at expr(\$index)`: each element sits at its own offset (from the base) instead of
   * consecutively. Combined with `length: rest`, elements are read while the next element's
   * offset is below the region end.
   */
  elementPlacement?: IrElementPlacement;
}

export type IrLength =
  /** Exactly `expr` elements (or code units / bytes). */
  | { kind: "count"; expr: IrExpr }
  /** Elements until one equal to `terminator`. It is consumed, not part of the value, and written back. */
  | { kind: "until"; terminator: IrExpr }
  /**
   * `[until it.next == 0]`: elements until one satisfies `predicate` (`it` = the element just
   * read); that element *is* included. On write, the last element must satisfy it and no earlier
   * one may.
   */
  | { kind: "untilPredicate"; predicate: IrExpr }
  /** `[while cond]`: read elements while `cond` is true before each element. */
  | { kind: "while"; condition: IrExpr }
  /** Elements until `$end - (reserveEnd ?? 0)`. */
  | { kind: "rest"; reserveEnd?: number };

export interface IrStructType {
  kind: "struct";
  struct: StructId;
  /** One expression per IrStruct.params entry, in order (implicit params included). */
  args: IrExpr[];
}

export interface IrEnumType {
  kind: "enum";
  enum: EnumId;
  endian: IrEndianSpec;
}

export interface IrExternType {
  kind: "extern";
  extern: ExternId;
  args: IrExpr[];
}

/** `union U { A  B }`: try each variant in order; the first whose read succeeds (checks included) wins. */
export interface IrUnionType {
  kind: "union";
  variants: { name: string; type: IrType }[];
}

/**
 * `as` / `=` with `it`. Read: value = read(it = inner value). Write: inner value = write(it = value).
 * Without `write`, the transform is one-way: the input type is the inner type's input, and the
 * value is read-only in views.
 */
export interface IrTransformType {
  kind: "transform";
  inner: IrType;
  read: IrExpr;
  write?: IrExpr;
  /** Static type of the transformed value. */
  valueType: IrValueType;
  /** True if `write` was inferred by the compiler (shown as an LSP hint), false if explicit. */
  writeInferred?: boolean;
}

/**
 * Attributes wrapped around a type, innermost first:
 * `T x @size(a) @via(c) @size(b)` → layers [size(a), via(c), size(b)].
 */
export interface IrLayeredType {
  kind: "layered";
  inner: IrType;
  layers: IrLayer[];
}

export type IrLayer =
  /**
   * Exactly N bytes. The inner content is read within this window; bytes after it are padding (fill 0 by default, checked in strict mode or when `strict` is set).
   * `fills`: the content reads to the window's end (`u8 d[] @size(n)`, a struct ending in such a field), so padding
   * would read back as content: on write, content shorter than N is a `DERIVE` error instead of being padded.
   */
  | { kind: "size"; size: IrExpr; fill?: IrFill; strict?: true; fills?: true }
  /** A codec (`@via`). The inner bytes are the codec's decoded side, the outer bytes its encoded side. */
  | { kind: "via"; codec: ExternId; args: IrExpr[] }
  /**
   * Pad before until (position - origin) % to == 0. The origin is the current base
   * (default) or, with `from: "file"`, the start of the current byte space: the root source, a
   * codec's decoded region, or a stream.
   * `strict`: this padding's fill is checked on read even outside strict mode.
   */
  | {
      kind: "align";
      to: IrExpr;
      fill: IrFill;
      from?: "base" | "file";
      strict?: true;
    }
  | { kind: "padBefore"; count: IrExpr; fill: IrFill; strict?: true }
  | { kind: "padAfter"; count: IrExpr; fill: IrFill; strict?: true }
  /** Pad after the content until (end position - origin) % to == 0 (origin as for `align`). */
  | {
      kind: "alignEnd";
      to: IrExpr;
      fill: IrFill;
      from?: "base" | "file";
      strict?: true;
    }
  /** Sets the `endian` argument for everything inside. */
  | { kind: "endian"; value: IrExpr }
  /** `@strict` on a field or block: padding fill and reserved bits inside are checked on read. */
  | { kind: "strict" };

export type IrFill =
  | { kind: "byte"; value: number }
  /** `i => expr`: `expr` uses the lambda parameter (the byte's index within the padding) and returns a byte. */
  | { kind: "fn"; param: string; expr: IrExpr };

export interface IrPlacement {
  /** Offset from the current base. */
  offset: IrExpr;
  /**
   * When present, read evaluates this boolean before following `offset`. If true, the field reads
   * as null (or `[]` when `emptyIsNull` is true).
   */
  nullWhen?: IrExpr;
  /**
   * `@nullable(empty)` on a placed array: an empty array writes its offset field as null, and null
   * reads as an empty array.
   */
  emptyIsNull?: true;
  /**
   * "owned" (default): writer places the target via the layout engine.
   * "ref": `@ref`: writer points at an equal value already placed in this base or an enclosing one.
   */
  ownership?: "owned" | "ref";
  /**
   * True when `offset` or `nullWhen` depends on fields/`offsetof` after this placement slot
   * (e.g. `@origin(offsetof(laterField))`). Read follows the target after inline members finish.
   */
  deferred?: true;
  /** For `at $end - K`: the byte offset subtracted from `$end`, placed as a trailer on write. */
  trailer?: IrExpr;
  /**
   * Write side: the placement constraint implied by a derived linear offset (`at sector * 0x800` → the
   * target's offset must be ≡ 0 mod 0x800). The layout engine must pick a position satisfying it.
   */
  constraint?: { modulus: string; remainder: string };
  /**
   * True if the offset expression is not derivable: the offset comes from input fields, and
   * the target must be written exactly there (overlaps are an error).
   */
  fixed: boolean;
  /**
   * With `fixed: false`: optional offset fields (`at base + start`, `start` derived but
   * `input: "optional"`). When the input gives every one of them, the target is written exactly at
   * the offset, like a fixed placement; otherwise it is laid out and they are derived.
   */
  givenBy?: string[];
  /**
   * With `fixed: false`: the smallest offset the layout may pick, evaluated before layout
   * (`at base + start` with `start` unsigned: `base`). Uses no sizes or positions.
   */
  min?: IrExpr;
}

export interface IrFrom {
  stream: IrStreamExpr;
  /**
   * How the writer splits the encoded value into pieces when the stream joins several:
   * - "sizes": use the pieces' size fields from the input (each piece's `derive` is then optional).
   * - "fit":   largest piece whose encoded (outer) form fits its block, which ends at the next higher
   *            element offset (the last piece, and one with no higher offset, take the rest).
   * - "every": pieces of `every` decoded bytes (the last one shorter), as many as the stream needs.
   * Size fields given in the input win under every policy.
   * Present only when the stream joins several pieces.
   */
  split?: { policy: "fit" | "sizes" } | { policy: "every"; every: number };
}

export type IrStreamExpr =
  /** An earlier bytes field of this struct (its decoded/inner bytes). */
  | { kind: "field"; field: string }
  /** `arr[*].field`: the given bytes field of every element of an earlier array field, joined in order. */
  | { kind: "each"; array: string; field: string };

export interface IrCheck {
  /** Boolean expression over `it` (the field's value after reading; for transforms, the transformed value) and earlier fields. */
  expr: IrExpr;
  /** Human-readable form for error messages, e.g. `magic == 42`, `order in ("II", "MM")`. */
  message: string;
  /** Only checked when strict (struct or layer). Constant/in/where checks are never strict-only. */
  strictOnly: boolean;
  /**
   * `@verify` on a computed field (`it == formula`): checked on read once the struct's members
   * are read (the formula may read later fields), never on write (the writer stores the formula).
   */
  deferred?: true;
}

export interface IrLayoutItem {
  /** Path relative to the struct ("this" = the struct's own inline bytes). */
  path: IrLayoutPath;
  /** Layers applied to every structure this item places (in practice `align`). */
  layers: IrLayer[];
}

export type IrLayoutPath = "this" | IrPathSegment[];
export type IrPathSegment = { kind: "field"; name: string } | { kind: "each" };

// ─────────────────────────────────────────────────────────────────────────────
// Enums and externs
// ─────────────────────────────────────────────────────────────────────────────

export interface IrEnum {
  id: EnumId;
  name: string;
  module: string;
  storage: IrPrimKind;
  members: { name: string; value: string }[];
  /** `@open`: unknown values pass through as numbers instead of failing. */
  open: boolean;
}

export type IrExtern = IrExternFn | IrExternCodec | IrExternTypeDecl;

/** `extern fn name(params) -> type`. The host implements `name(...args)`. */
export interface IrExternFn {
  kind: "fn";
  id: ExternId;
  name: string;
  module: string;
  params: { name: string; type: IrValueType }[];
  returns: IrValueType;
}

/**
 * `extern [async] codec name(params) [@ranged] [@streaming]`.
 * Host shape: { decode(input, ctx), encode(input, ctx) } where ctx = { args, outputSize?, position? }.
 * See IR.md §5.
 */
export interface IrExternCodec {
  kind: "codec";
  id: ExternId;
  name: string;
  module: string;
  params: { name: string; type: IrValueType }[];
  async: boolean;
  ranged: boolean;
  streaming: boolean;
}

/**
 * `extern type Name(params) : T [@size(n)]`.
 * Host shape: { size(bytes, ...args): number | undefined, read(bytes, ...args): T, write(value, ...args): bytes }.
 */
export interface IrExternTypeDecl {
  kind: "type";
  id: ExternId;
  name: string;
  module: string;
  params: { name: string; type: IrValueType }[];
  valueType: IrValueType;
  /** Fixed size in bytes, if declared with @size(n). */
  fixedSize?: number;
  /**
   * Implemented by every runtime, not the host (`uleb128`, `sleb128`). No yaffle.json extern
   * entry is needed; `module` is "".
   */
  builtin?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Values and expressions
// ─────────────────────────────────────────────────────────────────────────────

/** Static type of a value (what an expression evaluates to, or what a field holds). */
export type IrValueType =
  | { kind: "int"; bits: 8 | 16 | 24 | 32 | 40 | 48 | 56 | 64; signed: boolean }
  /** Intermediate result of integer arithmetic (exact; see IR.md §6). */
  | { kind: "bigint" }
  | { kind: "float"; bits: 16 | 32 | 64 }
  | { kind: "bool" }
  | { kind: "string" }
  | { kind: "bytes" }
  | { kind: "endian" }
  | { kind: "struct"; struct: StructId }
  | { kind: "enum"; enum: EnumId }
  | { kind: "array"; element: IrValueType }
  | { kind: "nullable"; inner: IrValueType }
  | { kind: "union"; variants: { name: string; type: IrValueType }[] }
  /** Opaque value of an extern type (its declared value type). */
  | { kind: "extern"; extern: ExternId; valueType: IrValueType };

export type IrLiteral =
  | { kind: "int"; value: string }
  | { kind: "float"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "string"; value: string }
  | { kind: "bytes"; hex: string }
  | { kind: "endian"; value: "le" | "be" }
  | { kind: "enum"; enum: EnumId; member: string };

export type IrBinaryOp =
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "<<"
  | ">>"
  | "&"
  | "|"
  | "^"
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "&&"
  | "||";

export type IrBuiltinFn =
  /** sizeof(field): bytes the field occupies on disk (all layers). Write context only, or an earlier field on read. */
  | "sizeof"
  /** encodedSize(field, layer): byte length after applying layers [0, layer) (0 = plain encoding). Used for derived @size values. */
  | "encodedSize"
  /** offsetof(field): offset of the field's first byte from the current base. */
  | "offsetof"
  /** bytesof(field): the field's bytes on disk (after all layers). */
  | "bytesof"
  /** encode(field): the field's plain encoding (before any layer). */
  | "encode"
  | "crc32"
  | "adler32"
  /** min(a, b, …) or min(array) (the aggregate form; an empty array is a RANGE error). */
  | "min"
  /** max(a, b, …) or max(array). */
  | "max"
  /** Float → integer, rounding half away from zero (used by inferred inverses of float transforms). */
  | "round"
  /** indexOf(array, value): first index, or a write error if absent (inverse of `names[it]`). */
  | "indexOf"
  /** findIndex(array, x => pred): first index matching predicate, or -1 if absent. */
  | "findIndex"
  /** contains(array | bytes, value): true if value equals an element. */
  | "contains"
  /** len(array | string | bytes): element count / code units / bytes. */
  | "len"
  /** Byte length of a string in a given unit size and encoding: encodedLength(str, unit, encoding). */
  | "encodedLength"
  /** sum(array): the sum of an array of numbers (0 for an empty array). */
  | "sum"
  /**
   * lengths(array): the element count of each element of an array of arrays (pointer targets are
   * transparent), as an array. Derives element-wise lengths: `lens = lengths(lists)` for
   * `u16[lens[$index]] *lists[9] : u64`.
   */
  | "lengths"
  /**
   * offsets(field[, origin[, nullValue]]): the offsets (minus optional origin; nullValue for null
   * elements) of an array placed element-wise, as an array. Write context only: known after layout.
   */
  | "offsets"
  /**
   * elementSizes(field): the bytes each element of the array `field` occupies where it was read
   * (its span) or written (its written size), as an array of integers: no re-encoding. Only inside
   * the array's own element type, where `field` is the elements read or written so far (the
   * elements before `$index`). Inline elements only. The frontend lowers `sizeof(cs[i])` and
   * `map(cs[a..b], c => sizeof(c))` there to it (`elementSizes(cs)[i]`, `elementSizes(cs)[a..b]`).
   */
  | "elementSizes"
  // Derived arrays: the second argument is a `lambda` expression.
  /** map(array, x => expr): the array of expr for each element. */
  | "map"
  /** filter(array, x => bool): the elements for which the predicate holds, in order. */
  | "filter"
  /** indicesWhere(array, x => bool): the indices (as integers) of the elements for which it holds. */
  | "indicesWhere"
  /** isSorted(array, x => key): true if consecutive elements satisfy key(a[i]) <= key(a[i + 1]). */
  | "isSorted"
  /** flatten(array): flattens array<array<T>> -> array<T> or array<bytes> -> bytes. */
  | "flatten"
  /** concat(a, b, …): arrays joined in order. */
  | "concat"
  /**
   * isNull(x): true if `x` (of a `nullable` type, i.e. a `@nullable` placement/pointer value) is null.
   * The frontend lowers `x == null` to `isNull(x)` and `x != null` to `!isNull(x)`.
   */
  | "isNull"
  /**
   * given(field): write side only. True if the input gives the field (a field of a conditional
   * branch). Derives a size that is also its block's condition (`if (n != 0) { u8 d[] @size(n) }`:
   * `n` is `d`'s size when the input gives `d`, else 0).
   */
  | "given"
  /**
   * written(obj.field): write side only. The bytes the writer produced for a field of another
   * struct's value that a `from` stream rebuilds (its input has none, or a stale one). The
   * argument is a `member`; a formula using it is computed once that value is written.
   */
  | "written";

export type IrExpr =
  | { kind: "literal"; value: IrLiteral; type: IrValueType }
  /** A field of the current struct (earlier field on read; any field in the write context). */
  | { kind: "field"; name: string; type: IrValueType }
  | { kind: "param"; name: string; type: IrValueType }
  /** The value being transformed or checked. */
  | { kind: "it"; type: IrValueType }
  /** Parameter of an inline lambda (fill functions). */
  | { kind: "lambdaParam"; name: string; type: IrValueType }
  /** $offset, $end, $index, $count. */
  | { kind: "builtinValue"; name: "offset" | "end" | "index" | "count"; type: IrValueType }
  | { kind: "member"; object: IrExpr; name: string; type: IrValueType }
  | { kind: "index"; object: IrExpr; index: IrExpr; type: IrValueType }
  /** `expr[start..end]`: slice of bytes or array (`start` defaults to 0, `end` defaults to len). */
  | { kind: "slice"; object: IrExpr; start?: IrExpr; end?: IrExpr; type: IrValueType }
  /** `arr[*].field` in an expression: the array of that field over all elements. */
  | { kind: "map"; array: IrExpr; field: string; type: IrValueType }
  | { kind: "unary"; op: "-" | "!" | "~"; operand: IrExpr; type: IrValueType }
  | { kind: "binary"; op: IrBinaryOp; left: IrExpr; right: IrExpr; type: IrValueType }
  | { kind: "cond"; test: IrExpr; then: IrExpr; else: IrExpr; type: IrValueType }
  | {
      kind: "call";
      callee: { kind: "builtin"; name: IrBuiltinFn } | { kind: "extern"; extern: ExternId };
      args: IrExpr[];
      /** Set for generalized sizeof/bytesof/encode when args[0] is a non-field expression. */
      argType?: IrType;
      type: IrValueType;
    }
  /** `peek<T>(delta)`: reads a value at current `$offset + delta` without advancing position. */
  | { kind: "peek"; targetType: IrType; offset: IrExpr; type: IrValueType }
  /** `expr is Variant`: true when a union holds the named variant. */
  | { kind: "isVariant"; value: IrExpr; variant: string; type: { kind: "bool" } }
  /** Membership: `value in (a, b, lo..hi)`. Ranges are inclusive. */
  | {
      kind: "in";
      value: IrExpr;
      items: ({ kind: "value"; value: IrExpr } | { kind: "range"; low: IrExpr; high: IrExpr })[];
      type: { kind: "bool" };
    }
  /** `value in /pattern/`. Portable RE2-style subset; the pattern must match the whole string. */
  | { kind: "regex"; value: IrExpr; pattern: string; type: { kind: "bool" } }
  /** Integer/float conversion inserted by the checker (e.g. u8 → bigint arithmetic, int → float). */
  | { kind: "convert"; operand: IrExpr; type: IrValueType }
  /**
   * `this`: the current struct, only as the argument of `sizeof` (its encoded size; for a `@base`
   * struct its whole region including targets and `@alignEnd`; write context only), `offsetof`
   * (its start from the base), `bytesof` and `encode`.
   */
  | { kind: "this"; type: IrValueType }
  /**
   * `x => body`: only as an argument of map/filter/indicesWhere/isSorted/findIndex. The body
   * references the parameter as `{ kind: "lambdaParam", name: param }`; it may also use the
   * enclosing context (fields, params). `type` is the parameter's type.
   */
  | { kind: "lambda"; param: string; body: IrExpr; type: IrValueType };
