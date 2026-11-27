/**
 * Enum values across the extern boundary (docs/IR.md §5), over the conformance enums
 * `Kind : u16 { Sys = 0, Vram = 1, Other = 0x10 }` and `Open : u8 @open { A = 1, B = 2 }`.
 * Arguments arrive as member names; results may be member names or storage integers (the
 * runtime converts integers).
 *
 * - `extern fn shade(Kind k, u8 by) -> Kind`: the member `by` places after `k` (cyclically), as
 *   a member name when `by` is even and as its value when it is odd.
 * - `extern fn openOf(u8 v) -> Open`: `v` as an integer (unknown values pass through).
 * - `extern type KindByte : Kind @size(1)`: a member's value in one byte; `read` returns the
 *   byte as an integer (an unknown value is the runtime's CODEC error), `write` takes a member.
 */
const KIND: [string, number][] = [
  ["Sys", 0],
  ["Vram", 1],
  ["Other", 0x10]
];

function member(k: unknown): number {
  const i = KIND.findIndex(([n]) => n === k);
  if (i < 0) throw new Error(`expected a Kind member name, got ${String(k)}`);
  return i;
}

export function shade(k: unknown, by: number): string | number {
  const [name, value] = KIND[(member(k) + by) % KIND.length]!;
  return by % 2 === 0 ? name : value;
}

export function openOf(v: number): number {
  return v;
}

export const KindByte = {
  size(): number {
    return 1;
  },
  read(bytes: Uint8Array): number {
    return bytes[0]!;
  },
  write(value: unknown): Uint8Array {
    return Uint8Array.of(KIND[member(value)]![1]);
  }
};
