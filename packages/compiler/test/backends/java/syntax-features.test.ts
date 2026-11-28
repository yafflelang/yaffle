/**
 * Layout paths through array elements, alignment origins, virtual fields, strict padding,
 * derived arrays, streams and pointers (null elements, empty arrays, `@ref` with a later origin)
 * through the frontend syntax: serialized, parsed, viewed and committed.
 */
import { describeJava } from "./harness.ts";

const schema = `
struct M { u8 x }
struct R {
  M  *model : u64 @nullable
  u16 flags
}
struct Piece { u8 n }
struct Volume {
  u8     nPieces
  Piece *pieces[nPieces] : u64
}
struct Hdr { u16 a  u16 b }
export struct S {
  u8  s
  u8  r
  R   records[r]
  u8  index[s] = indicesWhere(records, rec => rec.model != null)
  u8  sizeHigh
  u32 sizeLow
  virtual u40 size = (sizeHigh << 32) | sizeLow
  u8  a @align(4)
  u8  b @align(16, from: file) @size(0x20, strict)
  u8  raw[4] @hidden
  Hdr hdr from raw
  u8  nv
  Volume vols[nv]
  layout {
    vols[*].pieces[*]
  }
}

struct Key { u8 len  char name[len] }
export struct Sorted {
  u8  n
  Key keys[n] where isSorted(it, k => k.name)
  u8  m
  u8  doubled[m] = map(filter(keys, k => k.name != "a"), k => k.name.length * 2)
  bool hasA = contains(map(keys, k => k.name), "a")
  i8  atBc = findIndex(keys, k => k.name == "bc")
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

const input = `{"records":[{"model":{"x":1},"flags":2},{"model":null,"flags":3}],"size":4294967298,"a":7,"b":8,"hdr":{"a":1,"b":2},"vols":[{"pieces":[{"n":5},{"n":6}]},{"pieces":[{"n":9}]}]}`;

const J = "org.yafflelang.runtime.Json";
const json = (s: string): string => `${J}.parse(${JSON.stringify(s)})`;

const tests: Record<string, string> = {
  "every feature round trips": `
    S v = S.fromJson(${J}.parse(${JSON.stringify(input)}));
    byte[] b = S.serialize(v);
    S p = S.parse(b);
    eq(hex(new byte[] {0}), hex(p.index));
    eq(1, p.sizeHigh);
    eq(2L, p.sizeLow);
    eq(4294967298L, p.size);
    eq(1, p.hdr.a);
    eq(2, p.hdr.b);
    eq(9, p.vols.get(1).pieces.get(0).n);
    eq(hex(b), hex(S.serialize(S.fromJson(S.toJson(p)))));
    S.View w = S.view(b);
    eq(${J}.write(S.toJson(p)), ${J}.write(S.toJson((S) org.yafflelang.runtime.ViewRead.materialize(w))));
    eq(hex(b), hex(w.commit()));
  `,
  "layout paths put every volume's pieces after the other targets": `
    byte[] b = S.serialize(S.fromJson(${J}.parse(${JSON.stringify(input)})));
    S p = S.parse(b);
    // targets: model, then the pieces of every volume
    check(p.vols.get(0).pieces.get(1) != null, "pieces");
    eq(hex(b), hex(S.serialize(p)));
  `,
  "derived arrays and rules": `
    byte[] b = Sorted.serialize(Sorted.fromJson(${json('{"keys":[{"name":"a"},{"name":"bc"},{"name":"de"}]}')}));
    Sorted p = Sorted.parse(b);
    eq("0404", hex(p.doubled));
    check(p.hasA, "hasA");
    eq(1, p.atBc);
    fails("CHECK", () -> Sorted.serialize(Sorted.fromJson(${json('{"keys":[{"name":"b"},{"name":"a"}]}')})));
  `,
  "pointers: null elements and error paths": `
    Opt o = Opt.fromJson(${json('{"items":[{"v":1},null,{"v":2}],"one":null}')});
    byte[] b = Opt.serialize(o);
    // n, the three slots (the null one 0), \`one\` null, then the two leaves
    eq("03050006000102", hex(b));
    json(${JSON.stringify('{"n":3,"items":[{"v":1},null,{"v":2}],"one":null}')}, Opt.toJson(Opt.parse(b)));
    eq(hex(b), hex(Opt.serialize(Opt.parse(b))));
    // the slot \`_ptr_one\` is reported as \`one\`
    path("[\\"one\\"]", fails("EOF", () -> Opt.parse(hex("01030905"))));
    Opt.View v = Opt.view(b);
    check(v.getOne() == null, "one");
    check(v.getItems().get(1) == null, "items[1]");
    eq(2, v.getItems().get(2).getV());
  `,
  "pointers: an empty array is stored as null and read back as empty": `
    eq("000009", hex(Empty.serialize(Empty.fromJson(${json('{"vals":[],"tail":9}')}))));
    byte[] b = Empty.serialize(Empty.fromJson(${json('{"vals":[1,2],"tail":9}')}));
    eq("02030901000200", hex(b));
    json(${JSON.stringify('{"n":0,"vals":[],"tail":9}')}, Empty.toJson(Empty.parse(hex("000009"))));
    eq(hex(b), hex(Empty.serialize(Empty.parse(b))));
  `,
  "pointers: @ref with a later origin": `
    byte[] b = Named.serialize(Named.fromJson(${json('{"name":"b","pad":7,"values":["a","b"]}')}));
    // \`name\` is the second value, 2 past the origin (the values' start)
    eq("020761006200", hex(b));
    json(${JSON.stringify('{"name":"b","pad":7,"values":["a","b"]}')}, Named.toJson(Named.parse(b)));
    eq(hex(b), hex(Named.serialize(Named.parse(b))));
    path("[\\"name\\"]", fails("REF", () -> Named.serialize(Named.fromJson(${json('{"name":"c","pad":7,"values":["a","b"]}')}))));
  `
};

describeJava("java features through the syntax", "syntax-features", { "doc.yfl": schema }, tests);
