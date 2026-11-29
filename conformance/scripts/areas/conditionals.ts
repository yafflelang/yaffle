/** Cases for conformance/cases/conditionals. */
import { area, parse, perr, ser, serr, w, type Case } from "../lib.ts";

const cases: Case[] = [];
const add = (...c: Case[]) => cases.push(...c);

add(
  parse("if taken", "IfElse", "03 01000000 09", { version: 3, extra: 1, tail: 9 }),
  parse("else taken", "IfElse", "02 0500 09", { version: 2, legacy: 5, tail: 9 }),
  ser("if branch on write", "IfElse", { version: 4, extra: 7, tail: 1 }, "04 07000000 01"),
  ser(
    "fields of the untaken branch are ignored",
    "IfElse",
    { version: 1, legacy: 2, extra: 99, tail: 1 },
    "01 0200 01"
  ),
  serr("missing field of the taken branch", "IfElse", { version: 4, tail: 1 }, "INPUT", ["extra"]),
  perr("eof inside a branch", "IfElse", "03 0100", "EOF", ["extra"]),
  parse("if without else not taken", "IfOnly", "00 07", { flag: 0, end: 7 }),
  parse("if without else taken", "IfOnly", "01 3412 07", { flag: 1, opt: 0x1234, end: 7 }),
  ser("if without else omitted on write", "IfOnly", { flag: 0, end: 7 }, "00 07"),
  ser("if without else on write", "IfOnly", { flag: 2, opt: 1, end: 7 }, "02 0100 07"),
  parse("bool condition taken", "BoolCond", "01 05000000 06", { hasX: true, x: 5, y: 6 }),
  parse("bool condition not taken", "BoolCond", "00", { hasX: false }),
  parse("nested if: inner if", "NestedIf", "01 01 07", { a: 1, b: 1, c: 7 }),
  parse("nested if: inner else", "NestedIf", "01 00 0200", { a: 1, b: 0, d: 2 }),
  parse("nested if: outer else", "NestedIf", "00 04000000", { a: 0, e: 4 }),
  ser("nested if on write", "NestedIf", { a: 5, b: 0, d: 3 }, "05 00 0300"),
  parse("condition on a count", "CondCount", "02 aabb", { n: 2, items: "aabb" }),
  parse("condition on a count, not taken", "CondCount", "00", { n: 0 }),
  ser(
    "a count used in a condition stays an input",
    "CondCount",
    { n: 2, items: "aabb" },
    "02 aabb"
  ),
  serr("a count used in a condition is checked", "CondCount", { n: 2, items: "aa" }, "DERIVE")
);

add(
  parse("switch on a string", "SwitchStr", w().text("ARCV").u32(5).u8(0xff), {
    tag: "ARCV",
    n: 5,
    after: 255
  }),
  parse("switch second case", "SwitchStr", w().text("CHNK").u16(7).u8(0xff), {
    tag: "CHNK",
    m: 7,
    after: 255
  }),
  parse("switch default", "SwitchStr", w().text("XXXX").raw("0102").u8(0xff), {
    tag: "XXXX",
    body: "0102",
    after: 255
  }),
  ser(
    "switch on write",
    "SwitchStr",
    { tag: "CHNK", m: 1, after: 0 },
    w().text("CHNK").u16(1).u8(0)
  ),
  ser(
    "switch default on write",
    "SwitchStr",
    { tag: "ABCD", body: "ffee", after: 0 },
    w().text("ABCD").raw("ffee").u8(0)
  ),
  parse("switch on an integer", "SwitchInt", "01 aa", { kind: 1, a: 0xaa }),
  parse("switch case with two values (first)", "SwitchInt", "02 3412", { kind: 2, b: 0x1234 }),
  parse("switch case with two values (second)", "SwitchInt", "03 3412", { kind: 3, b: 0x1234 }),
  parse("switch case with a block", "SwitchInt", "04 0102", { kind: 4, c: 1, d: 2 }),
  parse("switch integer default", "SwitchInt", "09 04030201", { kind: 9, z: 0x01020304 }),
  ser("switch block case on write", "SwitchInt", { kind: 4, c: 9, d: 8 }, "04 0908"),
  parse("switch without default, matched", "SwitchNoDefault", "02 0100", { k: 2, b: 1 }),
  perr("switch without a match", "SwitchNoDefault", "03", "CHECK"),
  serr("switch without a match on write", "SwitchNoDefault", { k: 3 }, "CHECK")
);

const A = (v: number) => ({ type: "A", value: { tag: 1, v } });
const B = (wv: number) => ({ type: "B", value: { tag: 2, w: wv } });
add(
  parse("union first variant", "U", "01 05 ff", { x: A(5), after: 255 }),
  parse("union second variant", "U", "02 0100 ff", { x: B(1), after: 255 }),
  perr("union no variant matches", "U", "03 0000 ff", "UNION", ["x"]),
  ser("union write", "U", { x: { type: "B", value: { w: 2 } }, after: 1 }, "02 0200 01"),
  ser(
    "union write first variant",
    "U",
    { x: { type: "A", value: { v: 9 } }, after: 1 },
    "01 09 01"
  ),
  serr("union write unknown variant", "U", { x: { type: "Z", value: {} }, after: 1 }, "INPUT", [
    "x"
  ]),
  parse("union fallback variant", "UF", "05 07", { x: { type: "C", value: { tag: 5, x: 7 } } }),
  parse("union fallback picks the first match", "UF", "01 05", { x: A(5) }),
  parse("union order decides", "UFirst", "01 05", { x: { type: "C", value: { tag: 1, x: 5 } } }),
  parse("array of unions", "UList", "02 0105 020100", { n: 2, items: [A(5), B(1)] }),
  ser(
    "array of unions on write",
    "UList",
    { items: [{ type: "B", value: { w: 3 } }] },
    "01 020300"
  ),
  parse("union variant failing with EOF falls through", "ULS", "09 2a", {
    x: { type: "Short", value: { tag: 9, small: 42 } }
  }),
  parse("union variant that fits wins", "ULS", "09 01000000", {
    x: { type: "Long", value: { tag: 9, big: 1 } }
  })
);

add(
  parse("switch on an enum", "SwitchEnum", "01 0500", { s: "Circle", radius: 5 }),
  parse("switch on an enum, block case", "SwitchEnum", "02 0300 0400", { s: "Square", w: 3, h: 4 }),
  perr("switch on an enum with an unknown value", "SwitchEnum", "03 0000", "CHECK", ["s"]),
  ser("switch on an enum on write", "SwitchEnum", { s: "Square", w: 1, h: 2 }, "02 0100 0200"),
  parse("condition on a nested field, taken", "NestedCond", "01 05000000", {
    f: { bits: 1 },
    extra: 5
  }),
  parse("condition on a nested field, not taken", "NestedCond", "02", { f: { bits: 2 } })
);

add(
  parse("length used per branch", "LengthPerBranch", "02 02 0100 0200", {
    k: 2,
    size: 2,
    b: [1, 2]
  }),
  // left out, the length is the measure of the branch taken; given, it is used exactly
  ser("length derived in the first branch", "LengthPerBranch", { k: 1, a: "aabb" }, "01 02 aabb"),
  ser("length derived in the second branch", "LengthPerBranch", { k: 2, b: [3] }, "02 01 0300"),
  serr(
    "length given that disagrees with its branch",
    "LengthPerBranch",
    { k: 1, size: 9, a: "aabb" },
    "DERIVE",
    ["a"]
  ),
  ser(
    "length kept where no branch uses it",
    "LengthPerBranch",
    { k: 3, size: 9, c: "cccc" },
    "03 09 cccc"
  )
);

// L3: `$offset` on write inside a fixed placement counts from the placement's offset
add(
  parse("`$offset` in a fixed target: false", "OffsetInFixedTarget", "04 02 aabb", {
    h: { end: 4, o: 2 },
    m: { x: 0xaa, s: { a: 0xbb } }
  }),
  parse("`$offset` in a fixed target: true", "OffsetInFixedTarget", "05 02 aabb cc", {
    h: { end: 5, o: 2 },
    m: { x: 0xaa, s: { a: 0xbb, next: 0xcc } }
  })
);

// N3: a length derived across two blocks under the same guard
add(
  parse("length in a block under the same guard", "SameGuard", "01 02 ff aabb", {
    v: 1,
    n: 2,
    pad: 255,
    d: "aabb"
  }),
  ser(
    "length derived under the same guard",
    "SameGuard",
    { v: 1, pad: 255, d: "aa" },
    "01 01 ff aa"
  ),
  ser("blocks under the same guard not taken", "SameGuard", { v: 0, pad: 255 }, "00 ff"),
  ser(
    "offset under the same guard stays an input",
    "SameGuardOffset",
    { v: 1, o: 3, d: "aabb" },
    "01 03 00 aabb"
  ),
  parse("length in the else of the same guard", "SameGuardElse", "00 02 ff aabb", {
    v: 0,
    n: 2,
    pad: 255,
    d: "aabb"
  }),
  ser(
    "length derived in the else of the same guard",
    "SameGuardElse",
    { v: 0, pad: 255, d: "aabbcc" },
    "00 03 ff aabbcc"
  )
);

// B12: a guard that implies the branch's condition
add(
  parse("field under an implied guard", "ImpliedGuard", "03 05 05 00", {
    version: 3,
    x: 5,
    y: 5,
    z: 0
  }),
  parse("field under an implied guard, not taken", "ImpliedGuard", "02 07 00", {
    version: 2,
    x: 7,
    z: 0
  }),
  ser("field under an implied guard on write", "ImpliedGuard", { version: 7, x: 9 }, "07 09 09 09")
);

// M2: `$offset` inside a target the layout places is a DERIVE error on write (it reads fine)
add(
  parse(
    "`$offset` in a laid-out target reads",
    "OffsetInLaidOutTarget",
    "04 02 aabb",
    {
      end: 4,
      o: 2,
      m: { x: 0xaa, s: { a: 0xbb } }
    },
    { roundtrip: false }
  ),
  serr(
    "`$offset` in a laid-out target on write",
    "OffsetInLaidOutTarget",
    { end: 4, m: { x: 0xaa, s: { a: 0xbb } } },
    "DERIVE"
  )
);

// Decision 3: optional inputs measured only in some branches, or behind an `as`.
add(
  // B5: a length behind `as`
  parse("length behind as", "OptLenAs", "02b0 aabb", { len: 2, d: "aabb" }),
  ser("length behind as derived when left out", "OptLenAs", { d: "aabbcc" }, "03b0 aabbcc"),
  // C6: @size in one branch
  parse("one-branch size", "OptSizeOneBranch", "01 02 aabb", { k: 1, length: 2, d: "aabb" }),
  ser(
    "one-branch size derived when left out",
    "OptSizeOneBranch",
    { k: 1, d: "aabbcc" },
    "01 03 aabbcc"
  ),
  parse("one-branch size given in the other branch", "OptSizeOneBranch", "02 09 07", {
    k: 2,
    length: 9,
    other: 7
  }),
  serr(
    "one-branch size left out where no branch measures it",
    "OptSizeOneBranch",
    { k: 2, other: 7 },
    "INPUT",
    ["length"]
  ),
  // G2: an offset used only inside an `if`: given, the target goes exactly there
  parse("guarded offset", "OptGuardedOffset", "01 03 00 aabb", { k: 1, o: 3, data: "aabb" }),
  ser(
    "guarded offset derived when left out",
    "OptGuardedOffset",
    { k: 1, data: "aabb" },
    "01 02 aabb"
  ),
  parse("guarded offset given, its block absent", "OptGuardedOffset", "00 05", { k: 0, o: 5 }),
  serr("guarded offset left out, its block absent", "OptGuardedOffset", { k: 0 }, "INPUT", ["o"]),
  // N6: a size that is also its block's condition
  parse("size that is its block's condition", "OptSelfGuard", "02 aabb", { n: 2, d: "aabb" }),
  parse("size that is its block's condition, block absent", "OptSelfGuard", "00", { n: 0 }),
  ser("size that is its block's condition derived", "OptSelfGuard", { d: "aabbcc" }, "03 aabbcc"),
  ser("size that is its block's condition, no content", "OptSelfGuard", {}, "00"),
  serr(
    "size that is its block's condition, content that makes it false",
    "OptSelfGuard",
    { d: "" },
    "INPUT",
    ["n"]
  ),
  ser(
    "count that is its block's condition derived",
    "OptSelfGuardCount",
    { items: "0102" },
    "02 0102"
  ),
  ser("count that is its block's condition, no content", "OptSelfGuardCount", {}, "00"),
  parse("offset used in both branches, given", "OptOffsetBothBranches", "01 03 00 aabb", {
    k: 1,
    o: 3,
    a: "aabb"
  }),
  ser(
    "offset used in both branches, derived",
    "OptOffsetBothBranches",
    { k: 2, b: "cc" },
    "02 02 cc"
  )
);

// A length used in nested branches
add(
  parse("length in every case inside an if", "NestedSwitchLen", "01 01 02 aabb", {
    t: 1,
    k: 1,
    n: 2,
    a: "aabb"
  }),
  ser(
    "length in every case inside an if, derived",
    "NestedSwitchLen",
    { t: 1, k: 2, b: "cc" },
    "01 02 01 cc"
  ),
  ser("length in every case inside an untaken if", "NestedSwitchLen", { t: 0, k: 5 }, "00 05"),
  parse("length in a nested branch", "NestedOneBranchLen", "01 02 02 aabb", {
    k: 1,
    j: 2,
    n: 2,
    d: "aabb"
  }),
  ser(
    "length in a nested branch, derived",
    "NestedOneBranchLen",
    { k: 1, j: 2, d: "aabb" },
    "01 02 02 aabb"
  ),
  ser(
    "length in a nested branch, given",
    "NestedOneBranchLen",
    { k: 1, j: 1, n: 7, x: 5 },
    "01 01 07 05"
  ),
  serr(
    "length in a nested branch, left out where unmeasured",
    "NestedOneBranchLen",
    { k: 1, j: 1, x: 5 },
    "INPUT",
    ["n"]
  )
);

// a condition reading an array element through a switch-case field of a nested struct
add(
  parse("condition through a case field's array", "CaseMemberCond", "01 01 05 0a", {
    h: { t: 1, e: { n: 1, cs: [{ m: 5 }] } },
    x: 10
  }),
  parse("condition through a case field's array, false", "CaseMemberCond", "01 01 04", {
    h: { t: 1, e: { n: 1, cs: [{ m: 4 }] } }
  })
);

export default area(
  "conditionals",
  "if/else, if without else, nested ifs, switch (strings, integers, multi-value cases, default), unions.",
  cases
);
