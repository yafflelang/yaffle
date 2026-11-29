/** Cases for conformance/cases/same-names. */
import { area, parse, ser, type Case } from "../lib.ts";

const cases: Case[] = [];
const add = (...c: Case[]) => cases.push(...c);

add(
  parse("first declaration", "SameName", "01 05 09", { t: 1, value: 5, after: 9 }),
  parse("struct-typed declaration", "SameName", "02 02 6162 09", {
    t: 2,
    value: { n: 2, s: "ab" },
    after: 9
  }),
  parse("default declaration", "SameName", "03 3412 09", {
    t: 3,
    value: 0x1234,
    after: 9
  }),
  ser("on write", "SameName", { t: 2, value: { s: "xyz" }, after: 1 }, "02 03 78797a 01"),
  ser("each branch its own formula (then)", "SameFormula", { a: 1 }, "01 01"),
  ser("each branch its own formula (else)", "SameFormula", { a: 0 }, "00 02"),
  parse("else formula on read", "SameFormula", "00 02", { a: 0, b: 2 }),
  parse("per-branch types", "SameDerived", "02 0200 0100 0200", {
    t: 2,
    n: 2,
    y: [1, 2]
  }),
  ser("derived in the first branch", "SameDerived", { t: 1, x: "aabb" }, "01 02 aabb"),
  ser(
    "derived in the second branch",
    "SameDerived",
    { t: 2, y: [1, 2, 3] },
    "02 0300 0100 0200 0300"
  ),
  ser("derived in the default branch", "SameDerived", { t: 7, data: "cc", tail: 1 }, "07 01 cc 01"),
  parse("key order of the first branch", "SameOrder", "01 0100 0200", {
    k: 1,
    data: [1, 2]
  }),
  parse("key order of a later branch", "SameOrder", "02 01 0300", {
    k: 2,
    n: 1,
    data: [3]
  }),
  parse("formula in one branch", "SameSize", "01 01 07", { k: 1, n: 1, a: { v: 7 } }),
  parse("size derived in another branch", "SameSize", "02 01 07", {
    k: 2,
    n: 1,
    b: { v: 7 }
  }),
  ser("formula on write", "SameSize", { k: 1, a: { v: 7 } }, "01 01 07"),
  ser("size derived on write", "SameSize", { k: 2, b: { v: 7 } }, "02 01 07")
);

add(
  parse("read after the switch", "SameAfter", "01 02 aa 0102", {
    t: 1,
    n: 2,
    x: 0xaa,
    tail: "0102"
  }),
  ser(
    "derived from a use after the switch",
    "SameAfter",
    { t: 1, x: 1, tail: "ab" },
    "01 01 01 ab"
  ),
  ser(
    "derived from a use after the switch (default)",
    "SameAfter",
    { t: 2, tail: "abcd" },
    "02 02 abcd"
  )
);

add(
  parse("a type declared again in a later branch", "SameTypeAgain", "03 05 3412", {
    t: 3,
    extra: 5,
    idx: 0x1234
  }),
  parse("the first of two branches of one type", "SameTypeAgain", "02 3412", {
    t: 2,
    idx: 0x1234
  }),
  ser(
    "a type declared again, on write",
    "SameTypeAgain",
    { t: 3, extra: 5, idx: 0x1234 },
    "03 05 3412"
  )
);

// declared in the branches of an `if` on a parameter (the values don't tell the branch)
add(
  parse("struct on a parameter, second branch", "SameOnParam", "00 0300", {
    wide: 0,
    h: { x: { v: 3 } }
  }),
  parse("struct on a parameter, first branch", "SameOnParam", "01 0300000000000000", {
    wide: 1,
    h: { x: { v: "3" } }
  }),
  ser("struct on a parameter, on write", "SameOnParam", { wide: 0, h: { x: { v: 7 } } }, "00 0700"),
  parse("struct arrays on a parameter, second branch", "SameArraysOnParam", "00 0300 aa", {
    wide: 0,
    h: { archs: [{ offset: 3, d: "aa" }] }
  }),
  parse(
    "struct arrays on a parameter, first branch",
    "SameArraysOnParam",
    "01 0900000000000000 aa",
    { wide: 1, h: { archs: [{ offset: "9", d: "aa" }] } }
  ),
  parse("integers on a parameter, second branch", "SameIntOnParam", "00 0300", {
    wide: 0,
    h: { v: 3 }
  }),
  parse("integers on a parameter, first branch", "SameIntOnParam", "01 0300000000000000", {
    wide: 1,
    h: { v: "3" }
  })
);

export default area(
  "same-names",
  "A field name declared again in exclusive branches: one key where the taken branch declares it, each declaration with its own type, formula and derivation.",
  cases
);
