/**
 * Derived arrays: the built-ins `map`, `filter`, `indicesWhere`, `isSorted`, `flatten`,
 * `findIndex`, `contains`, `sliceArr`, `sliceBytes`, and `concat` used in expressions and checks.
 */
import { fail } from "./errors.ts";
import { describe } from "./prim.ts";
import { equals } from "./int.ts";

function items<T>(a: ArrayLike<T> | null | undefined): ArrayLike<T> {
  if (a === null || a === undefined || typeof (a as { length?: unknown }).length !== "number") {
    return fail("INPUT", `expected an array, got ${describe(a)}`);
  }
  return a;
}

/** `map(arr, x => expr)`. */
export function mapArr<T, U>(arr: ArrayLike<T>, f: (x: T) => U): U[] {
  const a = items(arr);
  const out: U[] = [];
  for (let i = 0; i < a.length; i++) out.push(f(a[i]!));
  return out;
}

/** `filter(arr, x => bool)`. */
export function filterArr<T>(arr: ArrayLike<T>, f: (x: T) => boolean): T[] {
  const a = items(arr);
  const out: T[] = [];
  for (let i = 0; i < a.length; i++) if (f(a[i]!)) out.push(a[i]!);
  return out;
}

/** `indicesWhere(arr, x => bool)`: the indices of the matching elements (bigints for 64-bit). */
export function indicesWhere<T>(arr: ArrayLike<T>, f: (x: T) => boolean): number[];
export function indicesWhere<T>(arr: ArrayLike<T>, f: (x: T) => boolean, big: true): bigint[];
export function indicesWhere<T>(
  arr: ArrayLike<T>,
  f: (x: T) => boolean,
  big = false
): (number | bigint)[] {
  const a = items(arr);
  const out: (number | bigint)[] = [];
  for (let i = 0; i < a.length; i++) if (f(a[i]!)) out.push(big ? BigInt(i) : i);
  return out;
}

/** Order of sort keys: numbers (and bigints) numerically, strings by code point, bytes lexicographically. */
export function compareKeys(a: unknown, b: unknown): number {
  if (
    (typeof a === "number" || typeof a === "bigint") &&
    (typeof b === "number" || typeof b === "bigint")
  ) {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "string" && typeof b === "string") {
    // Code points, not UTF-16 code units (astral characters sort after U+FFFF).
    const ia = a[Symbol.iterator]();
    const ib = b[Symbol.iterator]();
    for (;;) {
      const x = ia.next();
      const y = ib.next();
      if (x.done || y.done) return x.done && y.done ? 0 : x.done ? -1 : 1;
      const cx = x.value.codePointAt(0)!;
      const cy = y.value.codePointAt(0)!;
      if (cx !== cy) return cx < cy ? -1 : 1;
    }
  }
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
    return a.length - b.length;
  }
  return fail("INPUT", `cannot compare sort keys ${describe(a)} and ${describe(b)}`);
}

/** `isSorted(arr, x => key)`: true if every consecutive pair satisfies key(a[i]) <= key(a[i+1]). */
export function isSorted<T>(arr: ArrayLike<T>, key: (x: T) => unknown): boolean {
  const a = items(arr);
  if (a.length < 2) return true;
  let prev = key(a[0]!);
  for (let i = 1; i < a.length; i++) {
    const cur = key(a[i]!);
    if (compareKeys(prev, cur) > 0) return false;
    prev = cur;
  }
  return true;
}

/** `flatten(arr)`: flattens an array of arrays by one level. */
export function flatten<T>(arr: ArrayLike<ArrayLike<T>>): T[] {
  const a = items(arr);
  const out: T[] = [];
  for (let i = 0; i < a.length; i++) {
    const sub = items(a[i]);
    for (let j = 0; j < sub.length; j++) out.push(sub[j]!);
  }
  return out;
}

/** `flatten(arr)` on `array<bytes>`: concatenates byte chunks into one `Uint8Array`. */
export function flattenBytes(arr: ArrayLike<Uint8Array>): Uint8Array {
  const a = items(arr);
  let total = 0;
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < a.length; i++) {
    const b = toBytes(a[i]);
    chunks.push(b);
    total += b.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of chunks) {
    out.set(b, off);
    off += b.length;
  }
  return out;
}

/** `findIndex(arr, x => pred)`: first index where pred holds, or -1 if none. */
export function findIndex<T>(arr: ArrayLike<T>, pred: (x: T) => boolean): number {
  const a = items(arr);
  for (let i = 0; i < a.length; i++) if (pred(a[i]!)) return i;
  return -1;
}

/** `contains(arr, value)`: true if any element equals `value`. */
export function contains<T>(arr: ArrayLike<T>, value: unknown): boolean {
  const a = items(arr);
  for (let i = 0; i < a.length; i++) if (equals(a[i], value)) return true;
  return false;
}

/** `bytes[start..end]`: slice of a `Uint8Array` (`RANGE` if bounds are invalid). */
export function sliceBytes(b: unknown, start: number, end?: number): Uint8Array {
  if (!(b instanceof Uint8Array)) fail("INPUT", `expected Uint8Array, got ${describe(b)}`);
  const e = end ?? b.length;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(e) ||
    start < 0 ||
    start > e ||
    e > b.length
  ) {
    fail("RANGE", `slice [${start}, ${e}) out of bounds for ${b.length} bytes`);
  }
  return b.subarray(start, e);
}

/** `arr[start..end]`: slice of an array (`RANGE` if bounds are invalid). */
export function sliceArr<T>(arr: ArrayLike<T>, start: number, end?: number): T[] {
  const a = items(arr);
  const e = end ?? a.length;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(e) ||
    start < 0 ||
    start > e ||
    e > a.length
  ) {
    fail("RANGE", `slice [${start}, ${e}) out of bounds for length ${a.length}`);
  }
  const out: T[] = [];
  for (let i = start; i < e; i++) out.push(a[i]!);
  return out;
}

/** `concat(a, b, …)`. */
export function concat<T>(...arrs: ArrayLike<T>[]): T[] {
  const out: T[] = [];
  for (const arr of arrs) {
    const a = items(arr);
    for (let i = 0; i < a.length; i++) out.push(a[i]!);
  }
  return out;
}

/** A derived array of byte values written to a `u8[]` field. */
export function toBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  const a = items(v as ArrayLike<unknown>);
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const n = typeof x === "bigint" ? Number(x) : x;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 255) {
      fail("RANGE", `${describe(x)} is not a byte (element ${i})`);
    }
    out[i] = n;
  }
  return out;
}
