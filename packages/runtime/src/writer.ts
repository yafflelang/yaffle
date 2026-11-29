/**
 * The relocation-style writer (docs/IR.md §3.2):
 *
 * 1. Generated writers encode bottom-up into **blocks**: inline bytes plus **fixups** (a position,
 *    a width and a closure computing the value once sizes and positions are final).
 * 2. Pointer and `at` targets become **placeables**, each with its own block. Generated code also
 *    records the structure (`LStruct` / `LArray`) the layout engine matches `layout` paths against.
 * 3. When a base **region** (the root, a `@base` struct, a codec's decoded side) is complete, the
 *    layout engine assigns every block a position, the blocks are assembled, and the fixups run.
 */
import {
  YaffleError,
  cleanPath,
  fail,
  rethrowWithPath,
  wrapHostError,
  type PathSegment
} from "./errors.ts";
import { PRIMS, checkDynInt, checkPrim, writeDynInt, writePrim, type PrimKind } from "./prim.ts";
import { encodeString, type StringEncoding, type StringUnit } from "./strings.ts";
import { fillByte, type ExternTypeHost, type Fill } from "./reader.ts";
import { toHex } from "./json.ts";
import { layoutRegion, type LayoutItem, type StickyPolicy } from "./layout.ts";

// ── structure for layout ───────────────────────────────────────────────────────

/** The placeables reachable from one struct instance, by field (declaration order). */
export class LStruct {
  readonly kind = "struct";
  /**
   * The struct's `layout { … }` items. When their arguments read fields, the generated writer
   * evaluates them per instance and sets this at the end of the struct.
   */
  layout: readonly LayoutItem[] | undefined;
  readonly fields = new Map<string, LEntry>();
  constructor(layout?: readonly LayoutItem[]) {
    this.layout = layout;
  }
  set(name: string, e: LEntry | undefined | void): void {
    if (e) this.fields.set(name, e);
  }
  /** Starts an array entry for field `name`. */
  arr(name: string): LArray {
    const a = new LArray();
    this.fields.set(name, a);
    return a;
  }
}

export class LArray {
  readonly kind = "array";
  readonly items: (LEntry | undefined)[] = [];
  push(e: LEntry | undefined | void): void {
    this.items.push(e || undefined);
  }
}

export interface PlaceOptions {
  /** `at` constraint from a derived linear offset: position ≡ remainder (mod modulus). */
  constraint?: { modulus: number; remainder: number };
  /** Fixed placement: exactly this base-relative offset. */
  fixed?: number | undefined;
  /** Laid out no lower than this base-relative offset (`at base + start`, `start` unsigned). */
  min?: number | undefined;
  /** Trailer placement (`at $end - K`): placed K bytes before the finished region's end. */
  trailer?: number | undefined;
}

/** A pointer or `at` target: its block plus the structure of its content. */
export class Placeable {
  readonly kind = "placeable";
  readonly block: Block;
  content: LEntry | undefined;
  constraint: { modulus: number; remainder: number } | undefined;
  fixed: number | undefined;
  /** Smallest base-relative position the layout may pick. */
  min: number | undefined;
  /** Trailer placement (`at $end - K`): bytes before the finished region's end. */
  trailer: number | undefined;
  /** Commit mode: original position and size (from a view). */
  orig: number | undefined;
  origSize: number | undefined;
  /** Field name, for error messages. */
  name: string;
  /** The extent of the field that placed it first (its recorded layer sizes). */
  extent: Extent | undefined;
  constructor(block: Block, name: string, opts: PlaceOptions = {}) {
    this.block = block;
    this.name = name;
    this.constraint = opts.constraint;
    this.fixed = opts.fixed;
    this.min = opts.min;
    this.trailer = opts.trailer;
    // A fixed placement's position is known before its content is written: inner alignment is
    // computed from it instead of constraining the block's start.
    if (opts.fixed !== undefined) block.fixedAt = opts.fixed;
  }
  get placed(): boolean {
    return this.block.pos >= 0;
  }
  /** Base-relative position (after layout), -1 before. */
  get pos(): number {
    return this.block.pos;
  }
}

/**
 * An inline struct value that a pointer or `at` field refers to (a pointer back to its own
 * container, or an `at` target that is the struct itself): its position is where the inline value
 * was written, and layout never moves it.
 */
export class AnchoredPlaceable extends Placeable {
  readonly anchor: Mark;
  constructor(block: Block, anchor: Mark, name: string) {
    super(block, name);
    this.anchor = anchor;
  }
  override get placed(): boolean {
    return true;
  }
  override get pos(): number {
    return this.anchor.block.pos < 0 ? -1 : this.anchor.block.pos + this.anchor.at;
  }
}

export type LEntry = LStruct | LArray | Placeable;

// ── blocks ──────────────────────────────────────────────────────────────────────

/** Provenance of a part copied unchanged from a source (views and codec reuse). */
export interface Provenance {
  /** Identifies the original byte space (a view's store). */
  space: object;
  offset: number;
}

interface Part {
  at: number;
  data: Uint8Array;
  prov?: Provenance;
}

export class Block {
  readonly parts: Part[] = [];
  private cur = new Uint8Array(64);
  private dv = new DataView(this.cur.buffer);
  private curLen = 0;
  private curAt = 0;
  size = 0;
  /** Required start alignment (from `align` layers inside, computed relative to the block start). */
  align = 1;
  /** The base-relative start when known before layout (fixed placements). */
  fixedAt: number | undefined;
  /** Base-relative position, assigned by layout (-1 until then). The region root is at 0. */
  pos = -1;
  /** An empty target kept at its original offset by a view commit (may lie past the end). */
  kept = false;
  readonly region: Region;
  constructor(region: Region) {
    this.region = region;
  }

  private ensure(n: number): void {
    if (this.curLen + n <= this.cur.length) return;
    let cap = this.cur.length * 2;
    while (cap < this.curLen + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.cur.subarray(0, this.curLen));
    this.cur = next;
    this.dv = new DataView(next.buffer);
  }

  private seal(): void {
    if (this.curLen) {
      this.parts.push({ at: this.curAt, data: this.cur.subarray(0, this.curLen) });
      this.cur = new Uint8Array(64);
      this.dv = new DataView(this.cur.buffer);
      this.curLen = 0;
    }
    this.curAt = this.size;
  }

  u8(v: number): void {
    this.ensure(1);
    this.cur[this.curLen++] = v;
    this.size++;
  }

  /** Writes a primitive whose value is already validated. */
  prim(kind: PrimKind, v: number | bigint, le: boolean): void {
    const n = PRIMS[kind].size;
    this.ensure(n);
    writePrim(this.cur, this.dv, this.curLen, kind, v, le);
    this.curLen += n;
    this.size += n;
  }

  /** Writes a validated dynamic-width integer (0..8 bytes). */
  dynInt(width: number, signed: boolean, v: bigint, le: boolean): void {
    if (width === 0) return;
    this.ensure(width);
    writeDynInt(this.cur, this.curLen, width, signed, v, le);
    this.curLen += width;
    this.size += width;
  }

  /** Appends bytes. Large arrays are referenced, not copied. */
  bytes(b: Uint8Array, prov?: Provenance): void {
    if (b.length >= 512 || prov) {
      this.seal();
      if (b.length) {
        const part: Part = { at: this.size, data: b };
        if (prov) part.prov = prov;
        this.parts.push(part);
      }
      this.size += b.length;
      this.curAt = this.size;
      return;
    }
    this.ensure(b.length);
    this.cur.set(b, this.curLen);
    this.curLen += b.length;
    this.size += b.length;
  }

  fill(n: number, fill: Fill): void {
    if (typeof fill === "number" && fill === 0 && n >= 512) {
      this.bytes(new Uint8Array(n));
      return;
    }
    this.ensure(n);
    for (let i = 0; i < n; i++) this.cur[this.curLen + i] = fillByte(fill, i);
    this.curLen += n;
    this.size += n;
  }

  /** All parts in order (the current buffer included). */
  allParts(): Part[] {
    if (!this.curLen) return this.parts;
    return [...this.parts, { at: this.curAt, data: this.cur.subarray(0, this.curLen) }];
  }

  /** Copies the block's bytes into `out` at `at`. */
  copyTo(out: Uint8Array, at: number): void {
    for (const p of this.parts) out.set(p.data, at + p.at);
    if (this.curLen) out.set(this.cur.subarray(0, this.curLen), at + this.curAt);
  }

  /** Bytes `[start, end)` of the block (fixups not applied). */
  slice(start: number, end: number): Uint8Array {
    const out = new Uint8Array(end - start);
    for (const p of this.allParts()) {
      const a = Math.max(start, p.at);
      const z = Math.min(end, p.at + p.data.length);
      if (a < z) out.set(p.data.subarray(a - p.at, z - p.at), a - start);
    }
    return out;
  }

  /** The block's bytes (fixups not applied). */
  toBytes(): Uint8Array {
    if (this.parts.length === 0) return this.cur.subarray(0, this.curLen);
    if (this.parts.length === 1 && !this.curLen && this.parts[0]!.at === 0)
      return this.parts[0]!.data;
    const out = new Uint8Array(this.size);
    this.copyTo(out, 0);
    return out;
  }
}

// ── fixups ──────────────────────────────────────────────────────────────────────

/**
 * Phases: 0 = sizes, positions, pointers; 1 = `@ref` pointers (need the assembled bytes);
 * 2 = content-dependent values (checksums, bytesof), innermost first.
 */
export interface Fixup {
  block: Block;
  at: number;
  /** Bytes reserved at `at` that `run` fills in (0 for a deferred check). */
  width: number;
  /** 0 = layout/owned offsets; 1 = `@ref` pointers; 2+ = content/self-zeroing fixups (ascending phase). */
  phase: number;
  depth: number;
  /** Path of the field that registered it (for errors). */
  path: PathSegment[];
  /** Computes and writes the value into the assembled region bytes at `abs`. */
  run(out: Uint8Array, abs: number): void;
}

/** Thrown internally when a `@ref` target must escalate to an enclosing `@base` region. */
class UnresolvedRefError extends Error {}

/** Pseudo-placeable representing a `@ref` pointer resolved after layout and block assembly. */
export class RefTarget extends Placeable {
  resolved = false;
  resolvedPos = 0;
  resolvedSize = 0;
  escalate: boolean;
  constructor(region: Region, name: string, escalate: boolean) {
    super(new Block(region), name);
    this.escalate = escalate;
  }
  override get placed(): boolean {
    return this.resolved;
  }
  override get pos(): number {
    if (this.resolved) return this.resolvedPos;
    if (this.escalate) throw new UnresolvedRefError();
    return fail("REF", `target ${this.name} was not resolved`);
  }
}

/** A position inside a block (absolute = block.pos + at once laid out). */
export interface Mark {
  block: Block;
  at: number;
}

/** An open `@size(n)` window: `$end` inside it is its end. `size` is set when it closes. */
export interface SizeWindow {
  block: Block;
  at: number;
  size: number | undefined;
  outer: SizeWindow | undefined;
}

/** Start/end of a field's encoding, for sizeof/offsetof/bytesof. */
export class Extent {
  block: Block;
  start: number;
  end = -1;
  /** Byte length after each layer stage (`encodedSize(field, k)`). */
  stages: number[] = [];
  /** Set for placed fields: the placeable that holds the field. */
  placeable: Placeable | undefined;
  /** An empty placed array whose offset is written as 0 (`@nullable(empty)`). */
  emptyIsNull = false;
  /** The plain encoding (before any codec), if a `via` layer recorded it. */
  plain: Uint8Array | undefined;
  /** Pre-encoded bytes before emission (for variable-width `@size` lengths). */
  preEncoded: Uint8Array | undefined;
  constructor(block: Block, start: number) {
    this.block = block;
    this.start = start;
  }
  get size(): number {
    if (this.preEncoded) return this.preEncoded.length;
    if (this.placeable instanceof RefTarget) return this.placeable.resolvedSize;
    if (this.placeable) return this.placeable.block.size;
    // While the field is still being written (its own size layer asks), the bytes so far.
    if (this.end < 0) return this.block.size - this.start;
    return this.end - this.start;
  }
  /** Base-relative position (valid after layout). */
  get pos(): number {
    if (this.placeable)
      return this.emptyIsNull && this.placeable.block.size === 0 ? 0 : this.placeable.pos;
    if (this.block.pos < 0) fail("DERIVE", "position used before layout");
    return this.block.pos + this.start;
  }
  /** Encoded size after `k` layer stages (0 = plain encoding). */
  stage(k: number): number {
    const v = this.stages[k];
    if (v === undefined) {
      if (k >= this.stages.length && (this.end >= 0 || this.preEncoded)) return this.size;
      fail("DERIVE", `encoded size at layer ${k} is not available yet`);
    }
    return v;
  }
  /** The field's bytes in the finished region (content-dependent fixups only). */
  bytes(): Uint8Array {
    if (this.preEncoded) return this.preEncoded;
    const b = this.placeable ? this.placeable.block : this.block;
    const out = b.region.output;
    if (!out) {
      // An inline field already written: its bytes are final unless a value in them is still
      // to be filled in (`B(f(bytesof(hdr))) b`: an argument reading an earlier field).
      if (!this.placeable && this.end >= 0 && !b.region.pending(b, this.start, this.end))
        return b.slice(this.start, this.end);
      return fail("DERIVE", "bytes of a field used before its region was assembled");
    }
    const pos = this.pos;
    return out.subarray(pos, pos + this.size);
  }
  /** The field's plain encoding (before layers). */
  plainBytes(): Uint8Array {
    if (this.plain) return this.plain;
    const all = this.bytes();
    return this.stages.length ? all.subarray(0, this.stages[0]) : all;
  }
}

/** `this` of a base struct: its whole region, whose size is known once the region is finished. */
class RegionExtent extends Extent {
  override get size(): number {
    const region = this.block.region;
    return region.output ? region.output.length : region.root.size;
  }
}

// ── regions ─────────────────────────────────────────────────────────────────────

interface RefSite {
  key: string;
  block: Block;
  start: number;
  end: number;
  /** The value object written there (identity matches for `@ref` pointers to objects). */
  value: object | undefined;
}

interface RefResolve {
  target: RefTarget;
  key: string;
  path: PathSegment[];
  /** Object targets: matched by identity first. */
  value: object | undefined;
  /** Lazily computed encoding (objects), or the encoding itself (primitives). */
  encode: (() => Uint8Array) | undefined;
  encoding: Uint8Array | undefined;
  /** Start of the pointer's own base (undefined: this region's start). */
  base: Mark | undefined;
}

/** A base region: the base's own block at offset 0, plus everything placed in it. */
export class Region {
  readonly root: Block;
  readonly blocks: Block[] = [];
  readonly placeables: Placeable[] = [];
  readonly fixups: Fixup[] = [];
  readonly identity = new Map<object, Map<string, Placeable>>();
  readonly refSites: RefSite[] = [];
  readonly refResolves: RefResolve[] = [];
  lroot: LStruct | undefined;
  layout: readonly LayoutItem[] | undefined;
  /** Minimum total region size (set by trailer layout). */
  minSize = 0;
  /** The region's total size is padded to a multiple of this (a base's `@alignEnd`). */
  alignEnd = 1;
  /**
   * A base's `@alignEnd` with `from: file`: total size is padded until
   * `(start + size) % to == 0`.
   */
  readonly alignEnds: { to: number; file: boolean }[] = [];
  /** The base's `@alignEnd` layers with a fill other than 0, innermost first. */
  readonly alignEndFills: { to: number; file: boolean; fill: Fill }[] = [];
  /**
   * Where this region's bytes go in the enclosing region, when it is a nested `@base` written
   * inline (`Writer.base`): `at` bytes into `block`. Undefined for a region that starts its own
   * byte space (the root, a codec's decoded side, a stream, a temporary encoding).
   */
  anchor: { block: Block; at: number } | undefined;
  /**
   * A nested `@base` struct's region: `@ref` targets and dependent fixups without a match here
   * escalate to the enclosing base.
   */
  escalate = false;
  readonly unresolvedRefs: RefResolve[] = [];
  readonly unresolvedFixups: Fixup[] = [];
  /** Commit mode (views): keep unchanged placeables where they were. */
  sticky: StickyPolicy | undefined;
  /** After finish: the assembled bytes and part provenance (for patches). */
  output: Uint8Array | undefined;
  readonly provenance: { at: number; len: number; prov: Provenance }[] = [];
  constructor() {
    this.root = new Block(this);
    this.root.pos = 0;
    this.blocks.push(this.root);
  }

  newBlock(): Block {
    const b = new Block(this);
    this.blocks.push(b);
    return b;
  }

  /** True if a value in `[start, end)` of `block` is still to be filled in after layout. */
  pending(block: Block, start: number, end: number): boolean {
    const hits = (b: Block, at: number, width: number) =>
      b === block && at < end && at + width > start;
    return this.fixups.some(f => hits(f.block, f.at, f.width));
  }

  /** Lays out, assembles and runs the fixups. Returns the region's bytes. */
  finish(): Uint8Array {
    layoutRegion(this);
    let size = this.minSize;
    for (const b of this.blocks) {
      // an empty target kept at its stored offset (view commits) doesn't extend the region
      if (b.pos < 0 || (b.size === 0 && b.kept)) continue;
      size = Math.max(size, b.pos + b.size);
    }
    const unpadded = size;
    size = alignRegionEndSize(this, size);
    const out = new Uint8Array(size);
    fillRegionEnd(this, out, unpadded);
    for (const b of this.blocks) {
      if (b.pos < 0) continue;
      for (const p of b.allParts()) {
        out.set(p.data, b.pos + p.at);
        if (p.prov) this.provenance.push({ at: b.pos + p.at, len: p.data.length, prov: p.prov });
      }
    }
    this.output = out;
    const run = (f: Fixup, allowEscalate = false): void => {
      try {
        f.run(out, f.block.pos + f.at);
      } catch (e) {
        if (e instanceof UnresolvedRefError && allowEscalate) {
          this.unresolvedFixups.push(f);
          return;
        }
        rethrowWithPath(e, f.path);
      }
    };
    for (const f of this.fixups) if (f.phase === 0) run(f);
    this.resolveRefs(out);
    for (const f of this.fixups) if (f.phase === 1) run(f, this.escalate);
    // content formulas: innermost struct first (an outer one may cover its bytes), then by phase
    for (const f of this.fixups
      .filter(x => x.phase >= 2)
      .sort((a, b) => b.depth - a.depth || a.phase - b.phase)) {
      run(f, this.escalate);
    }
    return out;
  }

  private resolveRefs(out: Uint8Array): void {
    if (!this.refResolves.length) return;
    let byEncoding: Map<string, { abs: number; len: number }> | undefined;
    const byIdentity = new Map<object, Map<string, { abs: number; len: number }>>();
    for (const s of this.refSites) {
      if (s.block.pos < 0 || !s.value) continue;
      const abs = s.block.pos + s.start;
      const len = s.end - s.start;
      let m = byIdentity.get(s.value);
      if (!m) byIdentity.set(s.value, (m = new Map()));
      const prev = m.get(s.key);
      if (prev === undefined || abs < prev.abs) m.set(s.key, { abs, len });
    }
    const encodingIndex = (): Map<string, { abs: number; len: number }> => {
      if (byEncoding) return byEncoding;
      byEncoding = new Map();
      for (const s of this.refSites) {
        if (s.block.pos < 0) continue;
        const abs = s.block.pos + s.start;
        const len = s.end - s.start;
        const key = `${s.key}|${toHex(out.subarray(abs, s.block.pos + s.end))}`;
        const prev = byEncoding.get(key);
        if (prev === undefined || abs < prev.abs) byEncoding.set(key, { abs, len });
      }
      return byEncoding;
    };
    for (const u of this.refResolves) {
      try {
        let hit = u.value ? byIdentity.get(u.value)?.get(u.key) : undefined;
        if (hit === undefined) {
          const enc = u.encoding ?? u.encode!();
          hit = encodingIndex().get(`${u.key}|${toHex(enc)}`);
        }
        if (hit === undefined) {
          if (this.escalate) {
            this.unresolvedRefs.push(u);
            continue;
          }
          throw new YaffleError("REF", "no equal value is placed in this base for a @ref pointer");
        }
        const base = u.base ? u.base.block.pos + u.base.at : 0;
        u.target.resolved = true;
        u.target.resolvedPos = hit.abs - base;
        u.target.resolvedSize = hit.len;
      } catch (e) {
        rethrowWithPath(e, u.path);
      }
    }
  }
}

/** Rounds `size` up to satisfy the region's `@alignEnd` rules. */
export function alignRegionEndSize(region: Region, size: number): number {
  if (region.alignEnd > 1) size = Math.ceil(size / region.alignEnd) * region.alignEnd;
  for (let changed = region.alignEnds.length > 0, guard = 0; changed && guard < 64; guard++) {
    changed = false;
    for (const a of region.alignEnds) {
      const start = a.file ? fileStart(region.root, a.to) : 0;
      const pad = modulo(-(start + size), a.to);
      if (pad) {
        size += pad;
        changed = true;
      }
    }
    if (region.alignEnd > 1 && size % region.alignEnd) {
      size = Math.ceil(size / region.alignEnd) * region.alignEnd;
      changed = true;
    }
  }
  return size;
}

/**
 * Writes the fill of a base's `@alignEnd` layers into the padding after `end` (innermost layer
 * first, each from where the previous one ended; `i` counts from the start of each padding).
 */
function fillRegionEnd(region: Region, out: Uint8Array, end: number): void {
  if (!region.alignEndFills.length) return;
  let pos = end;
  for (const a of region.alignEndFills) {
    const start = a.file ? fileStart(region.root, a.to) : 0;
    const next = Math.min(out.length, pos + modulo(-(start + pos), a.to));
    for (let i = 0; pos + i < next; i++) out[pos + i] = fillByte(a.fill, i);
    pos = next;
  }
}

/** Checks that a derived pointer offset does not equal its `@nullable` sentinel. */
export function checkNotNullSentinel(v: number | bigint, nullVal: number | bigint): void {
  if (BigInt(v) === BigInt(nullVal)) {
    fail("DERIVE", `pointer offset ${v} equals the null value`);
  }
}

/** `offsets(items[, origin[, nullVal]])` on write: offsets of placed elements. */
export function offsets(
  ps: readonly (Placeable | null)[],
  origin: number | bigint | ((i: number) => number | bigint) = 0,
  nullVal?: number | bigint
): bigint[] {
  const nv = nullVal !== undefined ? BigInt(nullVal) : undefined;
  return ps.map((p, i) => {
    if (p === null) return nv ?? 0n;
    const orig = BigInt(typeof origin === "function" ? origin(i) : origin);
    const v = BigInt(p.pos) - orig;
    if (nv !== undefined && v === nv) {
      fail("DERIVE", `pointer offset ${v} equals the null value`);
    }
    return v;
  });
}

/** Writes a validated primitive into assembled region bytes. */
function writePrimAt(
  out: Uint8Array,
  abs: number,
  kind: PrimKind,
  v: number | bigint,
  le: boolean
): void {
  writePrim(out, new DataView(out.buffer, out.byteOffset, out.byteLength), abs, kind, v, le);
}

// ── the writer used by generated code ───────────────────────────────────────────

type WriteEntry = LStruct | LEntry | undefined | void;

export class Writer {
  /** Current block (inline bytes go here). */
  b: Block;
  /** Current base region. */
  region: Region;
  /** Struct nesting depth (orders content-dependent fixups). */
  depth = 0;
  index = -1;
  count = -1;
  private readonly frames: (() => PathSegment[])[] = [];
  private readonly rootRegion: Region;
  /** The innermost open `@size` window of the current region. */
  private window: SizeWindow | undefined;

  constructor(region = new Region()) {
    this.region = region;
    this.b = region.root;
    this.rootRegion = region;
  }

  /** Enters a struct writer; `get` returns its current field/index (for fixup error paths). */
  enter(get: () => PathSegment[]): void {
    this.frames.push(get);
    this.depth++;
  }

  leave(): void {
    this.frames.pop();
    this.depth--;
  }

  /** The current path from the root (snapshot). */
  path(): PathSegment[] {
    return this.frames.flatMap(g => cleanPath(g()));
  }

  // ── commit mode (views) ──────────────────────────────────────────────────

  /** Original absolute position/size of a value (pointer targets, `at` values) in the view's source. */
  origin: ((value: unknown) => { pos: number; size: number } | undefined) | undefined;
  /** Original target of a field of a view struct (when the field got a new value). */
  slotOrigin:
    ((owner: unknown, field: string) => { pos: number; size: number } | undefined) | undefined;
  /** Original position of a nested base struct (its region keeps targets where they were). */
  regionOrigin:
    ((value: unknown) => { base: number; inline: number; size: number } | undefined) | undefined;
  /** Byte arrays from this buffer are recorded as copied from the original (for patches). */
  provenance: { buffer: ArrayBufferLike; start: number; length: number; space: object } | undefined;
  /** Absolute original position of the current region's base. */
  private originBase = 0;

  private provOf(v: Uint8Array): Provenance | undefined {
    const p = this.provenance;
    if (!p || v.buffer !== p.buffer || this.region !== this.rootRegion) return undefined;
    const offset = v.byteOffset - p.start;
    if (offset < 0 || offset + v.length > p.length) return undefined;
    return { space: p.space, offset };
  }

  private noteOrigin(p: Placeable, value: unknown, owner?: unknown): void {
    if (!this.origin || this.region.sticky?.origRootSize === undefined) return;
    const o =
      this.origin(value) ?? (owner !== undefined ? this.slotOrigin?.(owner, p.name) : undefined);
    if (o && o.pos >= this.originBase) {
      p.orig = o.pos - this.originBase;
      p.origSize = o.size;
    }
  }

  /** Offset of the next byte within the current block. */
  get offset(): number {
    return this.b.size;
  }

  /**
   * `$offset` on write: the base-relative position (exact in a region's own block and in a fixed
   * placement, whose start is known before layout).
   */
  get position(): number {
    const b = this.b;
    // a target the layout places: its start isn't known while it is encoded (M2)
    if (b.pos < 0 && b.fixedAt === undefined)
      fail("DERIVE", "$offset depends on the layout and is not known while encoding");
    return (b.pos >= 0 ? b.pos : b.fixedAt!) + b.size;
  }

  mark(): Mark {
    return { block: this.b, at: this.b.size };
  }

  extent(): Extent {
    return new Extent(this.b, this.b.size);
  }

  close(e: Extent): void {
    e.end = this.b.size;
  }

  // ── primitives (validated) ───────────────────────────────────────────────

  prim(kind: PrimKind, v: unknown, le: boolean, what?: string): void {
    this.b.prim(kind, checkPrim(v, kind, what), le);
  }
  /** Writes a dynamic-width integer (`uint(n)` / `int(n)`, 0..8 bytes). */
  dynInt(width: number, signed: boolean, v: unknown, le: boolean, what = "integer"): void {
    const val = checkDynInt(v, width, signed, what);
    this.b.dynInt(width, signed, val, le);
  }
  u8(v: unknown): void {
    this.b.prim("u8", checkPrim(v, "u8"), true);
  }
  bool(v: unknown): void {
    if (typeof v !== "boolean") fail("INPUT", `expected a boolean, got ${typeof v}`);
    this.b.u8(v ? 1 : 0);
  }
  bytes(v: unknown, prov?: Provenance): void {
    if (!(v instanceof Uint8Array)) fail("INPUT", "expected a Uint8Array");
    this.b.bytes(v, prov ?? this.provOf(v));
  }
  /** Raw bytes known to be valid. */
  raw(v: Uint8Array): void {
    this.b.bytes(v, this.provOf(v));
  }

  /** `u8 x[n]`: exactly `n` bytes (other lengths would read back differently: DERIVE). */
  bytesN(v: unknown, n: number): void {
    if (!(v instanceof Uint8Array)) fail("INPUT", "expected a Uint8Array");
    if (v.length !== n) fail("DERIVE", `${v.length} bytes given, the length expression says ${n}`);
    this.b.bytes(v, this.provOf(v));
  }

  /** Bytes followed by a terminator byte (which must not occur inside). */
  bytesUntil(v: unknown, term: number): void {
    if (!(v instanceof Uint8Array)) fail("INPUT", "expected a Uint8Array");
    if (v.includes(term & 0xff))
      fail("INPUT", `the bytes contain the terminator 0x${(term & 0xff).toString(16)}`);
    this.b.bytes(v);
    this.b.u8(term & 0xff);
  }

  /** Writes an extern type through its host `write`. */
  extern(host: ExternTypeHost<unknown>, value: unknown, args: unknown[], fixedSize: number): void {
    this.b.bytes(callExternWrite(host, value, args, fixedSize));
  }

  /** Marks an extent with pre-encoded bytes (before its bytes are emitted). */
  setPreEncoded(e: Extent, bytes: Uint8Array): void {
    e.preEncoded = bytes;
  }

  /** Rebinds a pre-encoded extent to where its bytes sit in the current block. */
  rebindExtent(e: Extent, start: number, end = this.b.size): void {
    e.block = this.b;
    e.start = start;
    e.end = end;
    e.preEncoded = undefined;
  }

  /** `this` of a base struct: its whole region (size known once the region is finished). */
  regionExtent(): Extent {
    return new RegionExtent(this.region.root, 0);
  }

  /** An extent for a placed field, created before its content is written (stages go into it). */
  pendingExtent(): Extent {
    return new Extent(this.b, this.b.size);
  }

  /**
   * Starts a pending extent where the placed content is written now (the placeable's block),
   * so a size layer inside that measures the field sees the bytes written so far.
   */
  anchorExtent(e: Extent): void {
    e.block = this.b;
    e.start = this.b.size;
  }

  /** Binds a pending extent to the placeable that holds the field. */
  bindExtent(e: Extent, p: Placeable, emptyIsNull = false): void {
    // A shared target (written once) keeps the layer sizes recorded when it was written.
    if (p.extent && p.extent !== e && !e.stages.length) e.stages = p.extent.stages;
    p.extent ??= e;
    e.placeable = p;
    e.block = p.block;
    e.start = 0;
    e.end = p.block.size;
    e.emptyIsNull = emptyIsNull;
  }

  /** Text: `count` pads with NUL units up to `n`, `until` appends the delimiter code unit. */
  str(
    v: unknown,
    unit: StringUnit,
    enc: StringEncoding,
    le: boolean,
    mode: "count" | "until" | "rest",
    n = 0,
    exact = false,
    term = 0
  ): void {
    const bytes = encodeString(v, enc, le, exact || (mode === "until" && term !== 0));
    if (mode === "count") {
      if (bytes.length > n * unit) {
        fail("INPUT", `string of ${bytes.length / unit} units exceeds the length ${n}`);
      }
      this.b.bytes(bytes);
      this.b.fill(n * unit - bytes.length, 0);
    } else if (mode === "until") {
      if (term !== 0) {
        const units = bytes.length / unit;
        for (let i = 0; i < units; i++) {
          const p = i * unit;
          let u = 0;
          if (unit === 1) u = bytes[p]!;
          else if (le) for (let k = unit - 1; k >= 0; k--) u = u * 256 + bytes[p + k]!;
          else for (let k = 0; k < unit; k++) u = u * 256 + bytes[p + k]!;
          if (u === term) {
            fail("INPUT", `string contains delimiter 0x${term.toString(16)}`);
          }
        }
        this.b.bytes(bytes);
        if (unit === 1) this.b.u8(term & 0xff);
        else if (unit === 2) this.b.prim("u16", term & 0xffff, le);
        else this.b.prim("u32", term >>> 0, le);
      } else {
        this.b.bytes(bytes);
        this.b.fill(unit, 0);
      }
    } else {
      this.b.bytes(bytes);
    }
  }

  // ── padding ──────────────────────────────────────────────────────────────

  pad(n: number, fill: Fill): void {
    if (!Number.isSafeInteger(n) || n < 0) fail("RANGE", `invalid padding length ${n}`);
    this.b.fill(n, fill);
  }

  /** Pads until the base-relative position is a multiple of `to`. */
  align(to: number, fill: Fill): void {
    this.alignAt(to, fill, false);
  }

  /**
   * `align(to, from: …)`: pads until `position % to == 0`, where the
   * position counts from the nearest base (`file` false) or from the start of the current byte
   * space (`file` true: the root, a codec's decoded side or a stream; nested `@base`
   * regions count from where they are written).
   */
  alignAt(to: number, fill: Fill, file: boolean): void {
    checkAlignment(to);
    const start = file ? fileStart(this.b, to) : blockStart(this.b, to);
    this.b.fill(modulo(-(start + this.b.size), to), fill);
  }

  /** A base's `@alignEnd(to, fill, from: …)`: pads the whole region. */
  regionAlignEnd(to: number, file: boolean, fill: Fill = 0): void {
    if (fill !== 0) this.region.alignEndFills.push({ to, file, fill });
    if (!file) {
      this.region.alignEnd = lcm(this.region.alignEnd, to);
      return;
    }
    checkAlignment(to);
    this.region.alignEnds.push({ to, file });
  }

  /** Opens a `size(n)` window at the current offset (`$end` inside it is its end). */
  openWindow(): SizeWindow {
    this.window = { block: this.b, at: this.b.size, size: undefined, outer: this.window };
    return this.window;
  }

  /**
   * `$end` on write, as a function evaluated after layout: the end of the innermost `@size`
   * window open now, else of the current region (both base-relative).
   */
  endAt(): () => number {
    const win = this.window;
    const region = this.region;
    return () => {
      if (win && win.size !== undefined) return Math.max(win.block.pos, 0) + win.at + win.size;
      return region.output ? region.output.length : region.root.size;
    };
  }

  /**
   * Closes a `size(n)` window opened at `start` (and `win`, if it was opened with
   * `openWindow`): content longer than n is DERIVE, shorter is padded (default fill 0), unless
   * it `fills` the window (reads to its end), then shorter is DERIVE too.
   */
  sizeWindow(start: number, n: number, win?: SizeWindow, fills = false, fill: Fill = 0): void {
    if (win) {
      win.size = n;
      this.window = win.outer;
    }
    if (!Number.isSafeInteger(n) || n < 0) fail("RANGE", `invalid size ${n}`);
    const used = this.b.size - start;
    if (used > n) fail("DERIVE", `content of ${used} bytes does not fit size ${n}`);
    if (fills && used < n)
      fail(
        "DERIVE",
        `content of ${used} bytes reads to the end of its window: shorter than size ${n}`
      );
    this.b.fill(n - used, fill);
  }

  // ── fixups ───────────────────────────────────────────────────────────────

  /** Reserves `n` zero bytes in the current block, filled in by `run` after layout. */
  private fixup(n: number, phase: number, run: (out: Uint8Array, abs: number) => void): void {
    const block = this.b;
    const at = block.size;
    block.fill(n, 0);
    this.region.fixups.push({
      block,
      at,
      width: n,
      phase,
      depth: this.depth,
      path: this.path(),
      run
    });
  }

  /** Reserves a primitive whose value is computed after layout. */
  deferPrim(kind: PrimKind, le: boolean, compute: () => unknown, phase = 0, what?: string): void {
    this.fixup(PRIMS[kind].size, phase, (out, abs) =>
      writePrimAt(out, abs, kind, checkPrim(compute(), kind, what), le)
    );
  }

  /** Reserves a dynamic-width integer whose value is computed after layout. */
  deferDynInt(
    width: number,
    signed: boolean,
    le: boolean,
    compute: () => unknown,
    phase = 0,
    what = "integer"
  ): void {
    if (!Number.isSafeInteger(width) || width < 0 || width > 8) {
      fail("RANGE", `dynamic integer width ${width} must be in 0..8`);
    }
    this.fixup(width, phase, (out, abs) => {
      const v = checkDynInt(compute(), width, signed, what);
      if (width > 0) writeDynInt(out, abs, width, signed, v, le);
    });
  }

  /** Reserves a fixed-size extern type whose value is computed after layout. */
  deferExtern(
    host: ExternTypeHost<unknown>,
    args: unknown[],
    fixedSize: number,
    compute: () => unknown,
    phase = 0
  ): void {
    this.fixup(fixedSize, phase, (out, abs) => {
      const res = callExternWrite(host, compute(), args, fixedSize);
      out.set(res, abs);
    });
  }

  /** Reserves `n` bytes whose content is computed after layout. */
  deferBytes(n: number, compute: () => Uint8Array, phase = 0): void {
    this.fixup(n, phase, (out, abs) => {
      const v = compute();
      if (v.length !== n) fail("DERIVE", `derived bytes have length ${v.length}, expected ${n}`);
      out.set(v, abs);
    });
  }

  /**
   * A check evaluated once the whole output is laid out (a check inside a codec's region that
   * reads sizes of the layers around the codec).
   */
  deferCheckLate(run: () => void): void {
    this.rootRegion.fixups.push({
      block: this.rootRegion.root,
      at: 0,
      width: 0,
      phase: 2,
      depth: this.depth,
      path: this.path(),
      run: () => run()
    });
  }

  /** A check evaluated after layout (e.g. read-side placement offsets must match). */
  deferCheck(run: () => void, phase = 0): void {
    this.region.fixups.push({
      block: this.b,
      at: 0,
      width: 0,
      phase,
      depth: this.depth,
      path: this.path(),
      run: () => run()
    });
  }

  // ── targets ──────────────────────────────────────────────────────────────

  /**
   * Places a pointer target: identical objects (by reference) with the same type key share one
   * placeable. `write` encodes the target into the placeable's block and returns its structure.
   */
  target(
    value: unknown,
    key: string,
    name: string,
    write: () => WriteEntry,
    opts?: PlaceOptions,
    owner?: unknown
  ): Placeable {
    const shared = this.sharedTarget(value, key);
    if (shared.hit) return shared.hit;
    const p = this.newPlaceable(name, opts, value, owner);
    shared.register?.(p);
    return this.fillPlaceable(p, write);
  }

  async targetAsync(
    value: unknown,
    key: string,
    name: string,
    write: () => Promise<WriteEntry>,
    opts?: PlaceOptions,
    owner?: unknown
  ): Promise<Placeable> {
    const shared = this.sharedTarget(value, key);
    if (shared.hit) return shared.hit;
    const p = this.newPlaceable(name, opts, value, owner);
    shared.register?.(p);
    return this.fillPlaceableAsync(p, write);
  }

  /**
   * Places an `at` field's value. `owner` is the struct holding the field. With a type `key`,
   * an object value already placed under that key (by an `at` field or a pointer) is the same
   * target, written once, unless the two are fixed at different offsets.
   */
  place(
    name: string,
    value: unknown,
    write: () => WriteEntry,
    opts?: PlaceOptions,
    owner?: unknown,
    key?: string
  ): Placeable {
    const shared = key === undefined ? {} : this.sharedTarget(value, key);
    if (shared.hit && this.reuses(shared.hit, opts)) return shared.hit;
    const p = this.newPlaceable(name, opts, value, owner);
    if (!shared.hit) shared.register?.(p);
    return this.fillPlaceable(p, write);
  }

  /**
   * Whether an `at` field reuses the target its value already has: the same fixed offset, or an
   * inline value (checked after layout to sit at the fixed offset, if any).
   */
  private reuses(hit: Placeable, opts: PlaceOptions | undefined): boolean {
    if (hit instanceof AnchoredPlaceable) {
      const fixed = opts?.fixed;
      if (fixed !== undefined)
        this.deferCheck(() => {
          if (hit.pos !== fixed)
            fail(
              "OVERLAP",
              `${hit.name} is at 0x${hit.pos.toString(16)}, not at 0x${fixed.toString(16)}`
            );
        });
      return true;
    }
    return hit.fixed === opts?.fixed;
  }

  /**
   * Records an inline struct value written here, so pointers and `at` fields whose value is the
   * same object point at it instead of writing a copy (and a struct that is its own target
   * doesn't recurse).
   */
  anchor(value: unknown, key: string, name: string): void {
    const shared = this.sharedTarget(value, key);
    if (shared.hit) return;
    shared.register?.(new AnchoredPlaceable(new Block(this.region), this.mark(), name));
  }

  /** Fields rebuilt by `from` streams, per value object (see `written`). */
  private readonly records = new WeakMap<object, Map<string, unknown>>();

  /** Remembers what was written for `owner`'s field `name`, rebuilt by a `from` stream. */
  record(owner: unknown, name: string, value: unknown): void {
    if (typeof owner !== "object" || owner === null) return;
    let m = this.records.get(owner);
    if (!m) this.records.set(owner, (m = new Map()));
    m.set(name, value);
  }

  /**
   * The value written for `owner`'s field `name` that a `from` stream rebuilt (a formula of
   * another struct reads it once written); the input's own value when it wasn't written.
   */
  written(owner: unknown, name: string): unknown {
    const o = owner as Record<string, unknown> | null | undefined;
    const m = typeof o === "object" && o !== null ? this.records.get(o) : undefined;
    if (m?.has(name)) return m.get(name);
    const v = o?.[name];
    if (v === undefined)
      fail("DERIVE", `'${name}' is rebuilt when its struct is written, and isn't written`);
    return v;
  }

  async placeAsync(
    name: string,
    value: unknown,
    write: () => Promise<WriteEntry>,
    opts?: PlaceOptions,
    owner?: unknown,
    key?: string
  ): Promise<Placeable> {
    const shared = key === undefined ? {} : this.sharedTarget(value, key);
    if (shared.hit && this.reuses(shared.hit, opts)) return shared.hit;
    const p = this.newPlaceable(name, opts, value, owner);
    if (!shared.hit) shared.register?.(p);
    return this.fillPlaceableAsync(p, write);
  }

  /**
   * The placeable an object value already has under `key` in this region, or a `register`
   * function recording a new one (before its content is written, so cycles find it).
   */
  private sharedTarget(
    value: unknown,
    key: string
  ): { hit?: Placeable | undefined; register?: (p: Placeable) => void } {
    if (typeof value !== "object" || value === null) return {};
    const identity = this.region.identity;
    const byKey = identity.get(value);
    const hit = byKey?.get(key);
    if (hit) return { hit };
    return {
      register: p => {
        if (byKey) byKey.set(key, p);
        else identity.set(value, new Map([[key, p]]));
      }
    };
  }

  private newPlaceable(
    name: string,
    opts: PlaceOptions | undefined,
    value: unknown,
    owner: unknown
  ): Placeable {
    const p = new Placeable(this.region.newBlock(), name, opts);
    this.noteOrigin(p, value, owner);
    this.region.placeables.push(p);
    return p;
  }

  private fillPlaceable(p: Placeable, write: () => WriteEntry): Placeable {
    const leave = this.enterBlock(p.block);
    try {
      p.content = write() || undefined;
    } finally {
      leave();
    }
    return p;
  }

  private async fillPlaceableAsync(
    p: Placeable,
    write: () => Promise<WriteEntry>
  ): Promise<Placeable> {
    const leave = this.enterBlock(p.block);
    try {
      p.content = (await write()) || undefined;
    } finally {
      leave();
    }
    return p;
  }

  /** Writes into `block` (index and count reset) until the returned function restores them. */
  private enterBlock(block: Block): () => void {
    const saveB = this.b;
    const saveIndex = this.index;
    const saveCount = this.count;
    this.b = block;
    this.index = -1;
    this.count = -1;
    return () => {
      this.b = saveB;
      this.index = saveIndex;
      this.count = saveCount;
    };
  }

  /**
   * Creates a `@ref` placement target resolved after layout to the first placed value in this base
   * (or an enclosing base) matching identity or encoded bytes.
   */
  refTarget(key: string, value: unknown, name: string, encode: () => Uint8Array): RefTarget {
    const target = new RefTarget(this.region, name, this.region.escalate);
    const isObj = typeof value === "object" && value !== null;
    this.region.refResolves.push({
      target,
      key,
      path: this.path(),
      value: isObj ? value : undefined,
      encode: isObj ? encode : undefined,
      encoding: isObj ? undefined : encode(),
      base: undefined
    });
    return target;
  }

  /** Registers an encoded value as a possible `@ref` target. */
  refSite(key: string, start: number, value?: unknown): void {
    this.region.refSites.push({
      key,
      block: this.b,
      start,
      end: this.b.size,
      value: typeof value === "object" && value !== null ? value : undefined
    });
  }

  // ── regions ──────────────────────────────────────────────────────────────

  /**
   * Encodes a nested base region (a codec's decoded side, a stream, a temporary encoding) and
   * returns its finished bytes. Nothing inside escapes to the enclosing region.
   */
  subRegion(
    layout: readonly LayoutItem[] | undefined,
    write: (w: Writer) => WriteEntry
  ): Uint8Array {
    const leave = this.enterRegion(layout, undefined);
    const region = this.region;
    try {
      return finishRegion(region, write(this));
    } finally {
      leave();
    }
  }

  async subRegionAsync(
    layout: readonly LayoutItem[] | undefined,
    write: (w: Writer) => Promise<WriteEntry>
  ): Promise<Uint8Array> {
    const leave = this.enterRegion(layout, undefined);
    const region = this.region;
    try {
      return finishRegion(region, await write(this));
    } finally {
      leave();
    }
  }

  /** Encodes a value standalone (its plain encoding as a fresh region). */
  encodeAlone(write: (w: Writer) => WriteEntry): Uint8Array {
    return this.subRegion(undefined, write);
  }

  /**
   * Writes a `@base` struct inline: its region (own block, targets, `@alignEnd`) is laid out and
   * finished on its own, then appended here. `@ref` pointers it can't resolve search this base and
   * the ones enclosing it. `value` is the struct being written (views keep its targets in place).
   */
  base(
    layout: readonly LayoutItem[] | undefined,
    write: (w: Writer) => WriteEntry,
    value?: unknown
  ): void {
    const leave = this.enterRegion(layout, value, true);
    const region = this.region;
    let out: Uint8Array;
    try {
      out = finishRegion(region, write(this));
    } finally {
      leave();
    }
    this.appendRegion(region, out);
  }

  async baseAsync(
    layout: readonly LayoutItem[] | undefined,
    write: (w: Writer) => Promise<WriteEntry>,
    value?: unknown
  ): Promise<void> {
    const leave = this.enterRegion(layout, value, true);
    const region = this.region;
    let out: Uint8Array;
    try {
      out = finishRegion(region, await write(this));
    } finally {
      leave();
    }
    this.appendRegion(region, out);
  }

  /**
   * Starts a nested region; the returned function restores the enclosing one. A nested base
   * (`anchored`) escalates its unresolved `@ref`s, and in a commit keeps its targets where they
   * were when `value` is an unchanged view of the struct.
   */
  private enterRegion(
    layout: readonly LayoutItem[] | undefined,
    value: unknown,
    anchored = false
  ): () => void {
    const region = new Region();
    region.layout = layout;
    region.escalate = anchored;
    const saved = {
      region: this.region,
      b: this.b,
      index: this.index,
      count: this.count,
      base: this.originBase,
      window: this.window
    };
    this.window = undefined;
    this.index = -1;
    this.count = -1;
    const sticky = this.region.sticky;
    if (sticky) {
      const o = value !== undefined ? this.regionOrigin?.(value) : undefined;
      region.sticky = o
        ? { grow: sticky.grow, origRootSize: o.inline, origSize: o.size }
        : { grow: sticky.grow, origRootSize: undefined };
      if (o) this.originBase = o.base;
    }
    // A nested base written inline lands where the enclosing block is now (`from: file` origins).
    if (anchored) region.anchor = { block: this.b, at: this.b.size };
    this.region = region;
    this.b = region.root;
    return () => {
      this.region = saved.region;
      this.b = saved.b;
      this.index = saved.index;
      this.count = saved.count;
      this.originBase = saved.base;
      this.window = saved.window;
    };
  }

  /**
   * Appends a finished nested base region's bytes here and escalates its unresolved `@ref` targets
   * and dependent fixups to this region.
   */
  private appendRegion(nested: Region, out: Uint8Array): void {
    const block = this.b;
    const at = block.size;
    this.raw(out);
    for (const u of nested.unresolvedRefs) {
      const inner = u.base ? u.base.block.pos + u.base.at : 0;
      u.target.escalate = this.region.escalate;
      this.region.refResolves.push({
        ...u,
        base: { block, at: at + inner }
      });
    }
    for (const f of nested.unresolvedFixups) {
      this.region.fixups.push({
        ...f,
        block,
        at: at + f.block.pos + f.at,
        phase: f.phase < 2 ? 1 : f.phase
      });
    }
  }
}

function callExternWrite(
  host: { write(value: unknown, ...args: unknown[]): unknown },
  value: unknown,
  args: unknown[],
  fixedSize: number
): Uint8Array {
  let out: unknown;
  try {
    out = host.write(value, ...args);
  } catch (e) {
    wrapHostError(e, "CODEC", "extern type write() failed");
  }
  if (!(out instanceof Uint8Array)) fail("INPUT", "extern type write() must return a Uint8Array");
  if (fixedSize >= 0 && out.length !== fixedSize) {
    fail("DERIVE", `extern type wrote ${out.length} bytes, its fixed size is ${fixedSize}`);
  }
  return out;
}

/** Sets a finished region's layout structure and finishes it. */
export function finishRegion(region: Region, l: WriteEntry): Uint8Array {
  if (l instanceof LStruct) region.lroot = l;
  else if (l) {
    const s = new LStruct();
    s.set("$", l);
    region.lroot = s;
  }
  return region.finish();
}

function checkAlignment(to: number): void {
  if (!Number.isSafeInteger(to) || to <= 0) fail("RANGE", `invalid alignment ${to}`);
}

/** Euclidean remainder: `a mod m` in `[0, m)`. */
export function modulo(a: number, m: number): number {
  return ((a % m) + m) % m;
}

/**
 * The known part of block `b`'s start within its region. A block whose position a later layout
 * decides gets `to` added to its alignment requirement (so its start contributes a multiple of
 * `to`) and counts as 0.
 */
function blockStart(b: Block, to: number): number {
  if (b === b.region.root) return 0;
  if (b.fixedAt !== undefined) return b.fixedAt;
  b.align = lcm(b.align, to);
  return 0;
}

/** Like `blockStart`, but counted from the start of the byte space (`from: file`). */
export function fileStart(b: Block, to: number): number {
  const anchor = b.region.anchor;
  return blockStart(b, to) + (anchor ? fileStart(anchor.block, to) + anchor.at : 0);
}

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

export function lcm(a: number, b: number): number {
  return (a / gcd(a, b)) * b;
}
