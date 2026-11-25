/** Cases for conformance/cases/params. */
import { area, parse, perr, ser, serr, type Case } from "../lib.ts";

const cases: Case[] = [];
const add = (...c: Case[]) => cases.push(...c);

add(
  parse("positional and named arguments", "Uses", "aabb ccddee", {
    a: { data: "aabb" },
    b: { data: "ccddee" }
  }),
  ser("arguments on write", "Uses", { a: { data: "0102" }, b: { data: "030405" } }, "0102 030405"),
  serr(
    "argument-sized array with the wrong length",
    "Uses",
    { a: { data: "01" }, b: { data: "030405" } },
    "DERIVE",
    ["a", "data"]
  ),
  perr("argument-sized array eof", "Uses", "aabb cc", "EOF", ["b", "data"]),
  parse("struct-typed parameter", "WithHeader", "02 00 aabb", {
    h: { size: 2, kind: 0 },
    body: { x: "aabb" }
  }),
  parse("struct-typed parameter in a condition", "WithHeader", "01 01 aa 0300", {
    h: { size: 1, kind: 1 },
    body: { x: "aa", extra: 3 }
  }),
  ser(
    "struct-typed parameter on write",
    "WithHeader",
    { h: { size: 1, kind: 0 }, body: { x: "ff" } },
    "01 00 ff"
  ),
  serr(
    "struct-typed parameter disagrees with the array",
    "WithHeader",
    { h: { size: 3, kind: 0 }, body: { x: "ff" } },
    "DERIVE",
    ["body", "x"]
  ),
  parse("root parameter", "RootParam", "010203", { data: "010203" }, { args: { n: 3 } }),
  parse("root parameter zero", "RootParam", "", { data: "" }, { args: { n: 0 } }),
  ser("root parameter on write", "RootParam", { data: "0a0b" }, "0a0b", { args: { n: 2 } }),
  serr("root parameter disagrees on write", "RootParam", { data: "0a0b" }, "DERIVE", ["data"], {
    args: { n: 3 }
  })
);

add(
  parse("bound value read deep inside", "Bound", "02 07 09", {
    version: 2,
    m: { leaf: { extra: 7, v: 9 } }
  }),
  parse("bound value condition false", "Bound", "01 09", { version: 1, m: { leaf: { v: 9 } } }),
  ser("bound value on write", "Bound", { version: 3, m: { leaf: { extra: 1, v: 2 } } }, "03 01 02"),
  parse("nearest binding wins", "Shadow", "01 02 07 08 09", {
    version: 1,
    i: { version: 2, l: { extra: 7, v: 8 } },
    outer: { v: 9 }
  }),
  parse("nearest binding wins the other way", "Shadow", "02 01 08 07 09", {
    version: 2,
    i: { version: 1, l: { v: 8 } },
    outer: { extra: 7, v: 9 }
  }),
  parse(
    "bound root parameter",
    "RootBound",
    "07 08",
    { l: { extra: 7, v: 8 } },
    { args: { version: 2 } }
  ),
  parse("bound root parameter false", "RootBound", "08", { l: { v: 8 } }, { args: { version: 1 } }),
  ser("bound root parameter on write", "RootBound", { l: { extra: 1, v: 2 } }, "01 02", {
    args: { version: 5 }
  })
);

add(
  parse("lexical outer field", "Lexical", "02 03 aabb ccdd eeff", {
    n: 2,
    count: 3,
    items: [{ vals: "aabb" }, { vals: "ccdd" }, { vals: "eeff" }]
  }),
  ser(
    "lexical outer field on write",
    "Lexical",
    { n: 1, items: [{ vals: "01" }, { vals: "02" }] },
    "01 02 01 02"
  ),
  serr("lexical outer field disagrees", "Lexical", { n: 2, items: [{ vals: "01" }] }, "DERIVE", [
    "items",
    0,
    "vals"
  ]),
  parse("offset and end", "Offsets", "05 aa bbcc 07", { a: 5, b: "aa", rest: "bbcc", last: 7 }),
  parse("offset and end with nothing in between", "Offsets", "05 aa 07", {
    a: 5,
    b: "aa",
    rest: "",
    last: 7
  }),
  perr("end minus offset negative", "Offsets", "05 aa", "RANGE", ["rest"]),
  ser("offset-sized array on write", "OffsetSized", { a: 1, b: "ff", c: 2 }, "01 ff 02"),
  serr("offset-sized array disagrees", "OffsetSized", { a: 1, b: "ffff", c: 2 }, "DERIVE", ["b"]),
  parse("offset-sized array parse", "OffsetSized", "01 ff 02", { a: 1, b: "ff", c: 2 }),
  parse("index", "Indexed", "00 01 00 02 0000", {
    cells: [
      { idx: 0, pad: "" },
      { idx: 1, pad: "00" },
      { idx: 2, pad: "0000" }
    ]
  }),
  perr("index check fails", "Indexed", "00 02 00 02 0000", "CHECK", ["cells", 1, "idx"]),
  ser(
    "index on write",
    "Indexed",
    {
      cells: [
        { idx: 0, pad: "" },
        { idx: 1, pad: "ff" },
        { idx: 2, pad: "eeee" }
      ]
    },
    "00 01 ff 02 eeee"
  ),
  serr(
    "index-sized array disagrees",
    "Indexed",
    {
      cells: [
        { idx: 0, pad: "00" },
        { idx: 1, pad: "ff" },
        { idx: 2, pad: "eeee" }
      ]
    },
    "DERIVE",
    ["cells", 0, "pad"]
  ),
  parse("offset inside a base counts from the base", "OffsetInBase", "09 01 ee", {
    pre: 9,
    b: { a: 1, skip: "ee" }
  }),
  ser(
    "offset inside a base on write",
    "OffsetInBase",
    { pre: 9, b: { a: 1, skip: "ee" } },
    "09 01 ee"
  )
);

add(
  parse("bound value read by every element", "BoundArray", "02 aabb ccdd", {
    k: 2,
    es: [{ data: "aabb" }, { data: "ccdd" }]
  }),
  ser(
    "bound value read by every element on write",
    "BoundArray",
    { k: 1, es: [{ data: "01" }, { data: "02" }] },
    "01 01 02"
  ),
  serr(
    "bound value disagrees with an element",
    "BoundArray",
    { k: 2, es: [{ data: "aa" }, { data: "ccdd" }] },
    "DERIVE"
  )
);

add(
  parse("condition on $end, taken", "EndCond", "0401 0200", { tag: 0x104, extra: 2 }),
  parse("condition on $end, not taken", "EndCond", "0401", { tag: 0x104 }),
  ser("condition on $end on write", "EndCond", { tag: 1, extra: 2 }, "0100 0200"),
  parse("condition on $end in a window", "EndCondFixed", "0100 0200", { e: { tag: 1, extra: 2 } }),
  serr(
    "condition on $end disagrees with the fields given",
    "EndCondFixed",
    { e: { tag: 1 } },
    "DERIVE"
  ),
  parse("$end inside a @size window", "EndInWindow", "04 01 aabb 00 77", {
    n: 4,
    p: { pad: 1, data: "aabb", padding: "00" },
    after: 0x77
  }),
  ser(
    "$end inside a @size window on write",
    "EndInWindow",
    { p: { pad: 2, data: "cc", padding: "0000" }, after: 1 },
    "04 02 cc 0000 01"
  ),
  parse("$end inside @size windows of array elements", "EndInArray", "03 01 aa 00 02 00 bb ff", {
    items: [
      { n: 3, p: { pad: 1, data: "aa", padding: "00" } },
      { n: 2, p: { pad: 0, data: "bb", padding: "" } }
    ],
    after: 255
  })
);

add(
  parse("argument used in a switch", "ArgInSwitch", "02 02 aabb", {
    k: 2,
    n: 2,
    img: { b: [{ v: 0xaa }, { v: 0xbb }] }
  }),
  ser(
    "argument used in a switch on write",
    "ArgInSwitch",
    { k: 1, n: 1, img: { a: [{ v: 1 }] } },
    "01 01 01"
  )
);

add(
  parse("argument used as an offset", "ArgAt", "01 aabb", { o: 1, b: { d: "aabb" } }),
  ser("argument used as an offset on write", "ArgAt", { o: 1, b: { d: "ccdd" } }, "01 ccdd"),
  parse("argument derived through a from field", "ArgFrom", "02 aabb", { n: 2, b: { d: "aabb" } }),
  ser("argument derived through a from field on write", "ArgFrom", { b: { d: "ccdd" } }, "02 ccdd")
);

add(
  parse("argument used per branch", "ArgPerBranch", "02 02 aabb", {
    kind: 2,
    n: 2,
    p: { sized: "aabb" }
  }),
  ser(
    "argument derived in the branch taken",
    "ArgPerBranch",
    { kind: 1, n: 9, p: { data: "aabb" } },
    "01 02 aabb"
  ),
  ser(
    "argument derived in another branch",
    "ArgPerBranch",
    { kind: 2, n: 9, p: { sized: "aa" } },
    "02 01 aa"
  ),
  ser(
    "argument kept where no branch uses it",
    "ArgPerBranch",
    { kind: 3, n: 7, p: { other: "cccc" } },
    "03 07 cccc"
  )
);

// K1: an argument used as an `@size` inside the struct is derived from the content
add(
  parse("argument used as a size", "ArgSize", "02 aabb", { n: 2, b: { d: "aabb" } }),
  ser("argument derived from a size", "ArgSize", { b: { d: "aabbcc" } }, "03 aabbcc")
);

// E3: a field read by a nested struct, and an argument of a struct declared later
add(
  parse("field read by a nested struct", "LexicalArg", "02 aabb", { n: 2, i: { d: "aabb" } }),
  ser("field derived through a nested struct", "LexicalArg", { i: { d: "aabbcc" } }, "03 aabbcc"),
  parse("argument of a struct declared later", "ArgForward", "02 aabb", { n: 2, b: { d: "aabb" } }),
  ser(
    "argument derived through a struct declared later",
    "ArgForward",
    { b: { d: "aabbcc" } },
    "03 aabbcc"
  )
);

add(
  parse("bound value read while its struct is lowered", "BoundHolder", "0001 02 aabb cc dd", {
    h: { k: 0, size: 1 },
    n: 2,
    l: { d: "aabb", e: "cc" },
    f: { v: "dd" }
  }),
  ser(
    "bound value read while its struct is lowered, on write",
    "BoundHolder",
    { h: { k: 0, size: 1 }, l: { d: "aabbcc", e: "11" }, f: { v: "22" } },
    "0001 03 aabbcc 11 22"
  )
);

export default area(
  "params",
  "Positional/named/struct parameters, root parameters, lexical nesting, $bound values and shadowing, $offset/$end/$index.",
  cases
);
