/**
 * The relocation-style writer, used directly: blocks, pointer fixups, identity, `@ref`
 * resolution (also through enclosing bases), alignment, fixed placements, stream splitting and
 * codec reuse.
 */
import { describe, expect, it } from "vitest";
import * as rt from "../src/index.ts";
import { err } from "./helpers.ts";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("pointers and targets", () => {
  it("places targets after the root in creation order and fixes up offsets", () => {
    const out = rt.serializeWith(undefined, w => {
      w.u8(1);
      const a = w.place(
        "a",
        {},
        () => {
          w.bytes(new Uint8Array([0xaa, 0xaa]));
          return null;
        },
        undefined,
        undefined,
        "A"
      );
      w.deferPrim("u8", true, () => a.pos, 0, "a");
      const b = w.place(
        "b",
        {},
        () => {
          w.u8(0xbb);
          return null;
        },
        undefined,
        undefined,
        "B"
      );
      w.deferPrim("u16", true, () => b.pos, 0, "b");
    });
    expect(hex(out)).toBe("01" + "04" + "0600" + "aaaa" + "bb");
  });

  it("shares one placeable per (object, type key)", () => {
    const shared = { v: 1 };
    const out = rt.serializeWith(undefined, w => {
      for (let i = 0; i < 2; i++) {
        const p = w.place(
          "s",
          shared,
          () => {
            w.u8(9);
            return null;
          },
          undefined,
          undefined,
          "S"
        );
        w.deferPrim("u8", true, () => p.pos, 0, "s");
      }
      // another type key at the same object is a separate target
      const q = w.place(
        "t",
        shared,
        () => {
          w.u8(8);
          return null;
        },
        undefined,
        undefined,
        "T"
      );
      w.deferPrim("u8", true, () => q.pos, 0, "t");
    });
    expect(hex(out)).toBe("030304" + "09" + "08");
  });

  it("relative pointers count from the pointer; origins shift the stored value", () => {
    const out = rt.serializeWith(undefined, w => {
      w.u8(0);
      const t = w.place("t", {}, () => {
        w.u8(5);
        return null;
      });
      w.deferPrim("u8", true, () => t.pos - 1, 0, "tRel");
      w.deferPrim("u8", true, () => t.pos - 2, 0, "tOrig");
    });
    // t at 3: relative from 1 → 2; absolute 3 minus origin 2 → 1
    expect(hex(out)).toBe("00" + "02" + "01" + "05");
  });

  it("deferCheck handles nullable offset collisions and deferPrim enforces range", () => {
    const e = err(() =>
      rt.serializeWith(undefined, w => {
        w.u8(0);
        const t = w.place("t", {}, () => {
          w.u8(1);
          return null;
        });
        w.deferCheck(() => {
          if (t.pos === 1) rt.fail("DERIVE", "offset collides with null sentinel");
        });
      })
    );
    expect(e.code).toBe("DERIVE");
    const r = err(() =>
      rt.serializeWith(undefined, w => {
        const t = w.place("t", {}, () => {
          w.u8(1);
          return null;
        });
        w.deferPrim("u8", true, () => t.pos - 10, 0, "t");
      })
    );
    expect(r.code).toBe("RANGE");
  });

  it("supports dynInt, deferDynInt, sizeWindow fill, trailers, and zeroRanges", () => {
    const out = rt.serializeWith(undefined, w => {
      const s = w.offset;
      const win = w.openWindow();
      w.u8(1);
      w.deferDynInt(2, false, true, () => 0x0504n, 0, "len");
      w.sizeWindow(s, 4, win, false, 0xaa);
      w.place(
        "trailer",
        {},
        () => {
          w.prim("u16", 0xcafe, true);
          return null;
        },
        { trailer: 2 }
      );
    });
    // sizeWindow [0..4): 01 | 04 05 | aa; trailer at $end-2: fe ca
    expect(hex(out)).toBe("010405aa" + "feca");
    expect(hex(rt.zeroRanges(new Uint8Array([1, 2, 3, 4]), [[1, 3]]))).toBe("01000004");
  });
});

describe("@ref pointers", () => {
  it("resolve to the first placed equal encoding", () => {
    const out = rt.serializeWith(undefined, w => {
      const t = w.refTarget("str", "ab", "name", () => enc("ab\0"));
      w.deferPrim("u8", true, () => t.pos, 1, "name");
      for (const s of ["xy", "ab", "ab"]) {
        const start = w.b.size;
        w.bytes(enc(s + "\0"));
        w.refSite("str", start);
      }
    });
    expect(out[0]).toBe(4);
  });

  it("objects resolve by identity before encoding", () => {
    const a = { n: 1 };
    const b = { n: 1 };
    const out = rt.serializeWith(undefined, w => {
      const t = w.refTarget("S", b, "b", () => new Uint8Array([1]));
      w.deferPrim("u8", true, () => t.pos, 1, "b");
      for (const o of [a, b]) {
        const start = w.b.size;
        w.u8(o.n);
        w.refSite("S", start, o);
      }
    });
    expect(out[0]).toBe(2);
  });

  it("search the enclosing bases; the offset stays relative to the pointer's own base", () => {
    const out = rt.serializeWith(undefined, w => {
      w.u8(0);
      const start = w.b.size;
      w.bytes(enc("ab\0"));
      w.refSite("str", start);
      w.base(
        undefined,
        () => {
          w.u8(7);
          w.base(
            undefined,
            () => {
              const t = w.refTarget("str", "ab", "name", () => enc("ab\0"));
              w.deferPrim("i8", true, () => t.pos, 1, "name");
            },
            {}
          );
        },
        {}
      );
    });
    // "ab" at 1; the inner base starts at 5 → 1 - 5 = -4
    expect(hex(out)).toBe("00" + "616200" + "07" + "fc");
  });

  it("report REF with the full path exactly once", () => {
    const e = err(() =>
      rt.serializeWith(undefined, w => {
        w.enter(() => ["outer"]);
        try {
          w.base(undefined, () => {
            w.enter(() => ["name"]);
            try {
              const t = w.refTarget("str", "zz", "name", () => enc("zz\0"));
              w.deferPrim("u8", true, () => t.pos, 1, "name");
            } finally {
              w.leave();
            }
          });
        } catch (x) {
          rt.rethrowAt(x, "outer");
        } finally {
          w.leave();
        }
      })
    );
    expect(e.code).toBe("REF");
    expect(e.path).toEqual(["outer", "name"]);
  });
});

describe("alignment and placement", () => {
  it("a region's alignEnd pads after its targets", () => {
    const out = rt.serializeWith(undefined, w => {
      w.region.alignEnd = 8;
      w.u8(1);
      const t = w.place("t", {}, () => {
        w.u8(2);
        return null;
      });
      w.deferPrim("u8", true, () => t.pos, 0, "t");
    });
    expect(hex(out)).toBe("010202" + "0000000000");
  });

  it("a target with inner alignment starts aligned", () => {
    const out = rt.serializeWith(undefined, w => {
      w.u8(1);
      const t = w.place("t", {}, () => {
        w.u8(2);
        w.align(4, 0);
        w.u8(3);
        return null;
      });
      w.deferPrim("u8", true, () => t.pos, 0, "t");
    });
    expect(hex(out)).toBe("0104" + "0000" + "02000000" + "03");
  });

  it("inner alignment of a fixed placement counts from its known position", () => {
    const out = rt.serializeWith(undefined, w => {
      w.u8(0);
      w.place(
        "f",
        undefined,
        () => {
          w.u8(1);
          w.align(4, 0);
          w.u8(2);
          return null;
        },
        { fixed: 3 }
      );
    });
    expect(hex(out)).toBe("000000" + "01" + "02");
  });

  it("overlapping fixed placements are OVERLAP", () => {
    const e = err(() =>
      rt.serializeWith(undefined, w => {
        w.u8(0);
        w.place(
          "a",
          undefined,
          () => {
            w.bytes(new Uint8Array(4));
            return null;
          },
          { fixed: 2 }
        );
        w.place(
          "b",
          undefined,
          () => {
            w.bytes(new Uint8Array(4));
            return null;
          },
          { fixed: 4 }
        );
      })
    );
    expect(e.code).toBe("OVERLAP");
  });

  it("constraints pick the next position with the right remainder", () => {
    const out = rt.serializeWith(undefined, w => {
      w.u8(9);
      const t = w.place(
        "t",
        {},
        () => {
          w.u8(7);
          return null;
        },
        { constraint: { modulus: 4, remainder: 3 } }
      );
      w.deferPrim("u8", true, () => t.pos, 0, "t");
    });
    expect(out[1]).toBe(3);
    expect(out[3]).toBe(7);
  });

  it("a root struct's own layout (set per instance) wins over the region's", () => {
    const write = (to: number) =>
      rt.serializeWith([{ path: ["t"], layers: [{ kind: "align", to: 2 }] }], w => {
        const l = new rt.LStruct();
        w.u8(1);
        const t = w.place("t", {}, () => {
          w.u8(7);
          return null;
        });
        w.deferPrim("u8", true, () => t.pos, 0, "t");
        l.set("t", t);
        l.layout = [{ path: ["t"], layers: [{ kind: "align", to }] }];
        return l;
      });
    expect(hex(write(8))).toBe("0108" + "000000000000" + "07");
    expect(hex(write(1))).toBe("0102" + "07");
    expect(err(() => write(0)).code).toBe("RANGE");
  });

  it("computed layout alignments and padding counts are checked", () => {
    expect(rt.layoutAlign(4)).toBe(4);
    expect(rt.layoutAlign(16n)).toBe(16);
    expect(err(() => rt.layoutAlign(0)).code).toBe("RANGE");
    expect(err(() => rt.layoutAlign(-8n)).code).toBe("RANGE");
    expect(err(() => rt.layoutAlign(1n << 60n)).code).toBe("RANGE");
    expect(rt.len(0, "padding")).toBe(0);
    expect(err(() => rt.len(-1, "padding")).code).toBe("RANGE");
  });
});

describe("streams and codecs", () => {
  it("splitStream: the elements' sizes win, else each piece fits its block", () => {
    const data = Uint8Array.from({ length: 10 }, (_, i) => i);
    const bySize = rt.splitStream([{ n: 4 }, { n: 6 }], "d", data, "n", undefined);
    expect(bySize.map(e => (e.d as Uint8Array).length)).toEqual([4, 6]);
    const fit = rt.splitStream(undefined, "d", data, "n", {
      offset: k => k * 5,
      size: e => 1 + (e as { d: Uint8Array }).d.length
    });
    expect(fit.map(e => (e.d as Uint8Array).length)).toEqual([4, 4, 2]);
    // a field overflowing its range does not fit either
    const ranged = rt.splitStream(undefined, "d", data, "n", {
      offset: k => k * 100,
      size: e => {
        const n = (e as { d: Uint8Array }).d.length;
        if (n > 3) rt.fail("RANGE", "too long");
        return n;
      }
    });
    expect(ranged.map(e => (e.d as Uint8Array).length)).toEqual([3, 3, 3, 1]);
    expect(err(() => rt.splitStream(undefined, "d", data, undefined, undefined)).code).toBe(
      "INPUT"
    );
  });

  it("splitStream keeps the original piece objects when unchanged (codec reuse)", () => {
    const a = new Uint8Array([1, 2]);
    const owner = { n: 2 };
    rt.setHidden(owner, "d", a);
    const out = rt.splitStream([owner], "d", new Uint8Array([1, 2]), "n", undefined);
    expect(out[0]!.d).toBe(a);
  });

  it("reuseCodec returns the original encoding only for unchanged content", () => {
    const v = new Uint8Array([1, 2, 3]);
    rt.rememberCodec(v, "S.f#1", new Uint8Array([0xee]), new Uint8Array([1, 2, 3]));
    expect(rt.reuseCodec(v, "S.f#1", new Uint8Array([1, 2, 3]))).toEqual(new Uint8Array([0xee]));
    expect(rt.reuseCodec(v, "S.f#1", new Uint8Array([1, 2, 4]))).toBeUndefined();
    expect(rt.reuseCodec(v, "S.f#2", new Uint8Array([1, 2, 3]))).toBeUndefined();
  });

  it("isEmpty covers arrays, bytes, strings and null", () => {
    expect(rt.isEmpty([])).toBe(true);
    expect(rt.isEmpty(new Uint8Array(0))).toBe(true);
    expect(rt.isEmpty("")).toBe(true);
    expect(rt.isEmpty(null)).toBe(true);
    expect(rt.isEmpty([1])).toBe(false);
    expect(rt.isEmpty("a")).toBe(false);
  });
});
