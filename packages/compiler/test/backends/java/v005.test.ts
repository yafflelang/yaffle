/**
 * Yaffle 0.0.5 in the Java target: pointers as placements over hidden `_ptr_` slots (tables of
 * nullable pointers to structs and to primitives, error paths, views of pointer tables),
 * dynamic-width integers (canonical JSON: decimal strings) and `$count`.
 */
import { describeJava } from "./harness.ts";

const schema = `
struct Pt { u8 x  u8 y }
export struct Tab {
  u8   n
  Pt  *pts[n]  : u8 @nullable
  u32 *vals[n] : u8 @nullable
}

export struct Pts { u8 n  Pt *pts[n] : u8 @nullable }

struct Pair { u16 a  u16 b }
export struct Near { Pair *p : u8 }
export struct Far { u8 pad[255]  Pair *p : u8 }

export struct Grid {
  u8           n
  uint($count) cells[n]
  u8           w
  int(w)       s
}
`;

const J = "org.yafflelang.runtime.Json";
const json = (s: string): string => `${J}.parse(${JSON.stringify(s)})`;

const tests: Record<string, string> = {
  "tables of nullable pointers to structs and to primitives": `
    byte[] b = Tab.serialize(Tab.fromJson(${json('{"pts":[{"x":1,"y":2},null],"vals":[null,7]}')}));
    // n, the slots of pts and vals (0 is null), then the targets in declaration order
    eq("02" + "0500" + "0007" + "0102" + "07000000", hex(b));
    Tab t = Tab.parse(b);
    eq(2, t.n);
    eq(1, t.pts.get(0).x);
    check(t.pts.get(1) == null, "pts[1]");
    check(t.vals.get(0) == null, "vals[0]");
    eq(7L, t.vals.get(1));
    json(${JSON.stringify('{"n":2,"pts":[{"x":1,"y":2},null],"vals":[null,7]}')}, Tab.toJson(t));
    eq(hex(b), hex(Tab.serialize(t)));
  `,
  "a pointer's slot is reported under the pointer's name": `
    // no room for the slot
    path("[\\"p\\"]", fails("EOF", () -> Near.parse(new byte[0])));
    // no room for the target
    path("[\\"p\\",\\"a\\"]", fails("EOF", () -> Near.parse(hex("0100"))));
    // the target lands at 256: its offset doesn't fit the slot
    Far f = new Far();
    f.pad = new byte[255];
    Pair pr = new Pair();
    pr.a = 1;
    pr.b = 2;
    f.p = pr;
    path("[\\"p\\"]", fails("RANGE", () -> Far.serialize(f)));
    // a missing target
    path("[\\"p\\"]", fails("INPUT", () -> Near.serialize(new Near())));
  `,
  "views of the targets of a pointer table": `
    Pts.View v = Pts.view(hex("0304000601020304"));
    eq(3, v.getN());
    eq(3, v.getPts().size());
    eq(1, v.getPts().get(0).getX());
    check(v.getPts().get(1) == null, "pts[1]");
    eq(4, v.getPts().get(2).getY());
    v.getPts().get(2).setY(9);
    byte[] c = v.commit();
    eq("0304000601020309", hex(c));
    Pts whole = (Pts) org.yafflelang.runtime.ViewRead.materialize(Pts.view(c));
    check(whole.pts.get(1) == null, "materialized pts[1]");
    eq(9, whole.pts.get(2).y);
  `,
  "uint(n) and int(n), n from a field or $count": `
    byte[] b = Grid.serialize(Grid.fromJson(${json('{"cells":["258","3"],"w":3,"s":"-2"}')}));
    eq("02" + "0201" + "0300" + "03" + "feffff", hex(b));
    Grid g = Grid.parse(b);
    eq(258L, g.cells.get(0).longValue());
    eq(3L, g.cells.get(1).longValue());
    eq(-2L, g.s.longValue());
    // a value too wide for its width
    path("[\\"cells\\",0]", fails("RANGE", () -> Grid.serialize(Grid.fromJson(${json('{"cells":["65536","0"],"w":1,"s":"0"}')}))));
    path("[\\"s\\"]", fails("RANGE", () -> Grid.serialize(Grid.fromJson(${json('{"cells":[],"w":1,"s":"200"}')}))));
  `
};

describeJava("java 0.0.5 features", "v005", { "doc.yfl": schema }, tests);
