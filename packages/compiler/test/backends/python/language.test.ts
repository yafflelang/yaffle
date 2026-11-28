/**
 * Language features in the Python target: layout paths through array elements (docs/IR.md §4.3),
 * alignment from the file start and strict padding (§2.4), virtual fields (§2.2, §3.1), derived
 * arrays and composite keys (§6), pointers lowered to placements (null elements, empty arrays,
 * `@ref` with a later origin; §3.4). Expected bytes are worked out by hand from the IR semantics.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { HAVE_PYTHON, PRELUDE, generate, program, py, type Generated } from "./harness.ts";

const SCHEMA = `
struct Pt { u8 x }
struct Vol {
  u8 n
  u8 m
  Pt *pieces[n] : u8
  Pt *points[m] : u8
}
export struct Groups {
  u8 count
  Vol vols[count]
  layout {
    vols[*].points[*]
    vols[*].pieces[*]
  }
}

struct Inner @base {
  u8 a
  u8 b @align(4, from: file)
  u8 c @align(4)
}
export struct FileAlign {
  u8    x
  Inner inner
}
export struct TargetAlign {
  u8     x
  Inner *p : u8
}
export struct StrictPad {
  u8 a @padAfter(3, strict)
  u8 b @padAfter(3)
}

export struct Virt {
  u8  sizeHigh
  u32 sizeLow
  virtual u40 size = (sizeHigh << 32) | sizeLow
}

struct Key { char name[4]  u8 v }
export struct Sorted {
  u8  n
  Key keys[n] where isSorted(it, k => k.name)
}
struct Rec { u8 kind  u8 *model : u8 @nullable }
export struct Indexed {
  u8  n
  Rec records[n]
  u8  m
  u8  index[m] = indicesWhere(records, r => r.model != null)
}
export struct Uniq {
  u8 n
  u8 xs[n]
  u8 m
  u8 ys[m] = filter(xs, x => x < 3)
  u8 k
  u8 zs[k] = concat(filter(xs, x => x > 1), ys)
  u8 j
  u16 ws[j] = map(ys, y => y * 100)
  bool has3 = contains(xs, 3)
  i8 at2 = findIndex(xs, x => x == 2)
}

struct Leaf { u8 v }
export struct Opt {
  u8 n
  Leaf *items[n] : u8 @nullable
  Leaf *one : u8 @nullable
}
export struct Empty {
  u8 n
  u16[n] *vals : u8 @nullable(empty)
  u8 tail
}
export struct Named {
  str *name : u8 @ref @origin(offsetof(values))
  u8  pad
  str values[2]
}
`;

let gen: Generated;

async function run(body: string): Promise<unknown> {
  return py(
    gen,
    `${PRELUDE}
from ${gen.pkg}.schema import *
def rt_ok(cls, data, **kw):
    v = cls.parse(data, **kw)
    return v.serialize(**kw) == data and cls.from_json(v.to_json()).serialize(**kw) == data
${body}
`
  );
}

describe.skipIf(!HAVE_PYTHON)("Python language features", () => {
  beforeAll(() => {
    gen = generate("language", program(SCHEMA));
  });

  it("layout paths through array elements place every element's items in order", async () => {
    const out = await run(`
g = Groups(vols=[Vol(pieces=[Pt(x=1), Pt(x=2)], points=[Pt(x=3)]),
                 Vol(pieces=[Pt(x=4)], points=[Pt(x=5), Pt(x=6)])])
data = g.serialize()
print(json.dumps({"hex": data.hex(), "rt": rt_ok(Groups, data)}))
`);
    // Targets from 0x0b: every point (3; 5, 6), then every piece (1, 2; 4).
    expect(out).toEqual({ hex: "02" + "02010e0f0b" + "0102100c0d" + "030506010204", rt: true });
  });

  it("alignment from the file start", async () => {
    const out = await run(`
fa = FileAlign(x=1, inner=Inner(a=2, b=3, c=4)).serialize()
ta = TargetAlign(x=1, p=Inner(a=2, b=3, c=4)).serialize()
tp = TargetAlign.parse(ta)
print(json.dumps({"fa": fa.hex(), "fa_rt": rt_ok(FileAlign, fa), "fa_view": FileAlign.to_json(FileAlign.view(fa)),
  "ta_rt": rt_ok(TargetAlign, ta), "ta_p": tp.p is not None and [tp.p.a, tp.p.b, tp.p.c]}))
`);
    expect(out).toEqual({
      // Inner is a base at 1: b aligns to file offset 4, c to base offset 4 (file 5).
      fa: "010200000304",
      fa_rt: true,
      fa_view: { x: 1, inner: { a: 2, b: 3, c: 4 } },
      ta_rt: true,
      ta_p: [2, 3, 4]
    });
  });

  it("strict padding is checked outside strict mode", async () => {
    const out = await run(`
ok = StrictPad(a=1, b=2).serialize()
bad_a = bytearray(ok); bad_a[1] = 9
bad_b = bytearray(ok); bad_b[5] = 9
print(json.dumps({"ok": ok.hex(), "a": err(lambda: StrictPad.parse(bytes(bad_a))),
  "b": StrictPad.parse(bytes(bad_b)).to_json(),
  "view": err(lambda: StrictPad.to_json(StrictPad.view(bytes(bad_a))))}))
`);
    expect(out).toEqual({
      ok: "0100000002000000",
      a: { code: "CHECK", path: ["a"] },
      b: { a: 1, b: 2 },
      view: { code: "CHECK", path: ["a"] }
    });
  });

  it("virtual fields are evaluated on read and derive their parts on write", async () => {
    const out = await run(`
data = Virt(size=0x1234567890).serialize()
p = Virt.parse(data)
v = Virt.view(data)
v.size = 0x0100000005
edited = Virt.parse(v._commit())
print(json.dumps({"hex": data.hex(), "json": p.to_json(), "rt": rt_ok(Virt, data),
  "big": err(lambda: Virt(size=1 << 41).serialize()),
  "neg": err(lambda: Virt(size=-1).serialize()),
  "edited": [edited.sizeHigh, edited.sizeLow, edited.size],
  "derived": err(lambda: setattr(Virt.view(data), "sizeLow", 1))}))
`);
    expect(out).toEqual({
      hex: "1290785634",
      json: { sizeHigh: 0x12, sizeLow: 0x34567890, size: 0x1234567890 },
      rt: true,
      big: { code: "RANGE", path: ["size"] },
      neg: { code: "RANGE", path: ["size"] },
      edited: [1, 5, 0x0100000005],
      derived: { code: "INPUT", path: ["sizeLow"] }
    });
  });

  it("isSorted checks over struct keys", async () => {
    const out = await run(`
good = Sorted(keys=[Key(name="abc", v=1), Key(name="abd", v=0), Key(name="b", v=2)]).serialize()
bad = Sorted(keys=[Key(name="b", v=2), Key(name="abc", v=1)])
swapped = bytearray(good); swapped[1:6], swapped[6:11] = good[6:11], good[1:6]
print(json.dumps({"good": rt_ok(Sorted, good), "write": err(lambda: bad.serialize()),
  "read": err(lambda: Sorted.parse(bytes(swapped))),
  "view": err(lambda: Sorted.to_json(Sorted.view(bytes(swapped))))}))
`);
    expect(out).toEqual({
      good: true,
      write: { code: "CHECK", path: ["keys"] },
      read: { code: "CHECK", path: ["keys"] },
      view: { code: "CHECK", path: ["keys"] }
    });
  });

  it("derived arrays (indicesWhere over nullable pointers, filter, concat, map)", async () => {
    const out = await run(`
d = Indexed(records=[Rec(kind=1, model=None), Rec(kind=2, model=7), Rec(kind=3, model=9)]).serialize()
u = Uniq(xs=bytes([3, 1, 3, 2, 1])).serialize()
up = Uniq.parse(u)
print(json.dumps({"index": Indexed.parse(d).to_json()["index"], "d_rt": rt_ok(Indexed, d),
  "u": up.to_json(), "u_rt": rt_ok(Uniq, u)}))
`);
    expect(out).toEqual({
      index: "0102",
      d_rt: true,
      u: {
        n: 5,
        xs: "0301030201",
        m: 3,
        ys: "010201",
        k: 6,
        zs: "030302010201",
        j: 3,
        ws: [100, 200, 100],
        has3: true,
        at2: 3
      },
      u_rt: true
    });
  });

  it("pointers: null elements and error paths, empty arrays, @ref with a later origin", async () => {
    const out = await run(`
o = Opt(items=[Leaf(v=1), None, Leaf(v=2)], one=None).serialize()
ov = Opt.view(o)
e0 = Empty(vals=[], tail=9).serialize()
e2 = Empty(vals=[1, 2], tail=9).serialize()
n = Named(name="b", pad=7, values=["a", "b"]).serialize()
print(json.dumps({"o": o.hex(), "o_json": Opt.parse(o).to_json(), "o_rt": rt_ok(Opt, o),
  "o_err": err(lambda: Opt.parse(bytes.fromhex("01030905"))),
  "o_view": [ov.one is None, ov.items[1] is None, ov.items[2].v],
  "e0": e0.hex(), "e2": e2.hex(), "e0_json": Empty.parse(e0).to_json(), "e2_rt": rt_ok(Empty, e2),
  "n": n.hex(), "n_json": Named.parse(n).to_json(), "n_rt": rt_ok(Named, n),
  "n_err": err(lambda: Named(name="c", pad=7, values=["a", "b"]).serialize())}))
`);
    expect(out).toEqual({
      // n, the three slots (the null one 0), `one` null, then the two leaves
      o: "03050006000102",
      o_json: { n: 3, items: [{ v: 1 }, null, { v: 2 }], one: null },
      o_rt: true,
      // the slot `_ptr_one` is reported as `one`
      o_err: { code: "EOF", path: ["one"] },
      o_view: [true, true, 2],
      // an empty array is stored as null and read back as empty
      e0: "000009",
      e2: "02030901000200",
      e0_json: { n: 0, vals: [], tail: 9 },
      e2_rt: true,
      // `name` is the second value, 2 past the origin (the values' start)
      n: "020761006200",
      n_json: { name: "b", pad: 7, values: ["a", "b"] },
      n_rt: true,
      n_err: { code: "REF", path: ["name"] }
    });
  });
});
