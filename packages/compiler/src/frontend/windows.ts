/**
 * `@size` windows whose content reads to the window's end (`u8 d[] @size(n)`, or a struct ending
 * in such a field): written shorter than the window, the padding would read back as content, so
 * the writer must not pad them (IR.md §3.5). Marks their size layers `fills`.
 */
import type { IrLayer, IrMember, IrProgram, IrStruct, IrType } from "../ir/index.ts";
import { visitStruct } from "../ir/walk.ts";

export function markFillingWindows(program: IrProgram): void {
  const byId = new Map(program.structs.map(s => [s.id, s]));
  const memo = new Map<string, boolean>();

  /** True if reading `t` takes every byte up to the end of its region. */
  const fills = (t: IrType): boolean => {
    switch (t.kind) {
      case "bytes":
        return t.length.kind === "rest";
      case "array":
        return t.length.kind === "rest" && !t.elementPlacement;
      case "transform":
        return fills(t.inner);
      case "layered":
        return layersFill(t.layers, t.layers.length, t.inner);
      case "struct": {
        const s = byId.get(t.struct);
        return s !== undefined && structFills(s);
      }
      // strings stop at a NUL (padding reads back as the same text); unions, codecs and externs
      // decide for themselves
      default:
        return false;
    }
  };

  /** The content inside `layers[0..k)` around `inner` fills its region. */
  const layersFill = (layers: readonly IrLayer[], k: number, inner: IrType): boolean => {
    for (let i = 0; i < k; i++) {
      const kind = layers[i]!.kind;
      // an inner window or a codec bounds the content itself; padding after it is separate
      if (kind === "size" || kind === "via" || kind === "padUntil" || kind === "padAfter")
        return false;
    }
    return fills(inner);
  };

  const structFills = (s: IrStruct): boolean => {
    const hit = memo.get(s.id);
    if (hit !== undefined) return hit;
    memo.set(s.id, false); // recursion: not known to fill
    const r = layersFillMembers(s.layers, s.layers.length, s.members);
    memo.set(s.id, r);
    return r;
  };

  const layersFillMembers = (
    layers: readonly IrLayer[],
    k: number,
    members: readonly IrMember[]
  ): boolean => {
    for (let i = 0; i < k; i++) {
      const kind = layers[i]!.kind;
      if (kind === "size" || kind === "via" || kind === "padUntil" || kind === "padAfter")
        return false;
    }
    return membersFill(members);
  };

  /** The last member with inline bytes fills the region (conditional parts: not known). */
  const membersFill = (members: readonly IrMember[]): boolean => {
    for (let i = members.length - 1; i >= 0; i--) {
      const m = members[i]!;
      if (m.kind === "field") {
        if (m.placement || m.from || m.virtual) continue;
        return fills(m.type);
      }
      if (m.kind === "block" && !m.condition)
        return layersFillMembers(m.layers, m.layers.length, m.members);
      return false;
    }
    return false;
  };

  const mark = (layers: IrLayer[], content: (k: number) => boolean): void => {
    layers.forEach((l, k) => {
      if (l.kind === "size" && content(k)) l.fills = true;
    });
  };

  for (const s of program.structs) {
    mark(s.layers, k => layersFillMembers(s.layers, k, s.members));
    visitStruct(s, {
      type: t => {
        if (t.kind === "layered") mark(t.layers, k => layersFill(t.layers, k, t.inner));
      },
      member: m => {
        if (m.kind === "block") mark(m.layers, k => layersFillMembers(m.layers, k, m.members));
      }
    });
  }
}
