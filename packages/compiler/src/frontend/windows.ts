/**
 * `@size` windows whose content reads to the window's end (`u8 d[] @size(n)`, or a struct ending
 * in such a field): written shorter than the window, the padding would read back as content, so
 * the writer must not pad them (IR.md §3.5). Marks their size layers `fills`.
 */
import type {
  IrExpr,
  IrLayer,
  IrMember,
  IrProgram,
  IrStringType,
  IrStruct,
  IrType
} from "../ir/index.ts";
import { flatFields, visitStruct, walkExpr } from "../ir/walk.ts";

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
      if (kind === "size" || kind === "via" || kind === "padAfter") return false;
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
      if (kind === "size" || kind === "via" || kind === "padAfter") return false;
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

/**
 * A rest string at the end of a field's `@size` window whose size is derived from the window's
 * content (`u8 n  P p @size(n)` with `P { char text[] }`, also through a codec: `char s[]
 * @via(c) @size(n)`): like a counted string whose length is derived from it, it keeps every unit
 * (NULs included), so the window is rebuilt byte-exact.
 * Marks such strings `exact`.
 */
export function markExactWindowStrings(program: IrProgram): void {
  const byId = new Map(program.structs.map(s => [s.id, s]));
  const seen = new Set<string>();
  // with the structs on the way to it (`chain`): a string is marked only if every use of them is
  // such a window
  type Found = { str: IrStringType; chain: string[] };

  /**
   * The rest strings that end the content of `t` (through struct last members, and every variant
   * of a union, which reads to the window's end as its variant struct does).
   */
  const restStringsAtEnd = (t: IrType, chain: string[]): Found[] => {
    switch (t.kind) {
      case "string":
        return t.length.kind === "rest" ? [{ str: t, chain }] : [];
      case "transform":
        return restStringsAtEnd(t.inner, chain);
      case "layered":
        return t.layers.some(boundsContent) ? [] : restStringsAtEnd(t.inner, chain);
      case "union":
        return t.variants.flatMap(v => restStringsAtEnd(v.type, chain));
      case "struct": {
        const s = byId.get(t.struct);
        if (!s || seen.has(s.id) || s.layers.some(boundsContent)) return [];
        seen.add(s.id);
        try {
          return lastMember(s.members, [...chain, s.id]);
        } finally {
          seen.delete(s.id);
        }
      }
      default:
        return [];
    }
  };
  const lastMember = (members: readonly IrMember[], chain: string[]): Found[] => {
    for (let i = members.length - 1; i >= 0; i--) {
      const m = members[i]!;
      if (m.kind === "field") {
        if (m.placement || m.from || m.virtual) continue;
        return restStringsAtEnd(m.type, chain);
      }
      if (m.kind === "block" && !m.condition && !m.layers.some(boundsContent))
        return lastMember(m.members, chain);
      return [];
    }
    return [];
  };

  const uses = new Map<string, number>();
  for (const s of program.structs)
    visitStruct(s, {
      type: t => {
        if (t.kind === "struct") uses.set(t.struct, (uses.get(t.struct) ?? 0) + 1);
      }
    });
  const found: Found[] = [];
  const reached = new Map<string, number>();
  for (const s of program.structs) {
    for (const f of flatFields(s.members)) {
      if (f.kind !== "field" || f.type.kind !== "layered") continue;
      const layers = f.type.layers;
      layers.forEach((l, i) => {
        if (l.kind !== "size" || !derivedFrom(s, l.size, f.name, i)) return;
        // only the content inside this window: no inner window in between (a codec's output
        // is the string's whole region, decoded from the whole window)
        if (layers.slice(0, i).some(l => l.kind === "size" || l.kind === "padAfter")) return;
        const inner = (f.type as Extract<IrType, { kind: "layered" }>).inner;
        for (const x of restStringsAtEnd(inner, [])) {
          found.push(x);
          for (const id of x.chain) reached.set(id, (reached.get(id) ?? 0) + 1);
        }
      });
    }
  }
  for (const { str, chain: ids } of found)
    if (ids.every(id => reached.get(id) === uses.get(id))) str.exact = true;
}

/** A layer that bounds its content by itself (the content doesn't read to the outer end). */
function boundsContent(l: IrLayer): boolean {
  return l.kind === "size" || l.kind === "via" || l.kind === "padAfter";
}

/** Whether `size` reads a field of `s` derived from `encodedSize(field, layer)`. */
function derivedFrom(s: IrStruct, size: IrExpr, field: string, layer: number): boolean {
  let hit = false;
  walkExpr(size, e => {
    if (hit || e.kind !== "field") return;
    for (const d of flatFields(s.members)) {
      if (d.name !== e.name || !d.derive || d.input === "required") continue;
      walkExpr(d.derive, x => {
        if (
          x.kind === "call" &&
          x.callee.kind === "builtin" &&
          x.callee.name === "encodedSize" &&
          x.args[0]?.kind === "field" &&
          x.args[0].name === field &&
          x.args[1]?.kind === "literal" &&
          x.args[1].value.kind === "int" &&
          Number(x.args[1].value.value) === layer
        )
          hit = true;
      });
    }
  });
  return hit;
}
