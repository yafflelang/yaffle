/**
 * Python backend: a field name declared again in exclusive branches (docs/IR.md §2.2). Each
 * declaration keeps its own type, formula and derivation; the JSON key goes where the taken
 * branch declares it. Complements the conformance area `same-names` with if/else branches of
 * different types, nested branches, bitfields and reads from outside the branches.
 */
import { describe, expect, it } from "vitest";
import { HAVE_PYTHON, PRELUDE, generate, program, py } from "./harness.ts";

const d = describe.skipIf(!HAVE_PYTHON);

export const SAME_NAMES = `
struct Str { u8 n  char s[n] }

export struct IfElseTypes {
  u8 a
  if (a != 0) { u8 b  u8 x[b] } else { u16 b  Str s  u16 y[b] }
}

export struct IfElseInputs {
  u8 a
  if (a != 0) { u8 v } else { Str v }
  u8 after
}

// Read after the branches, and from another struct: the declaration taken.
export struct After {
  u8 t
  switch (t) {
    case 1:  { u8 n  u8 x }
    default: u8 n
  }
  u8 tail[n]
}

export struct Nested {
  u8 t
  switch (t) {
    case 1: {
      u8 k
      if (k != 0) { u8 n  u8 d[n] } else { u16 n  u16 e[n] }
    }
    default: { u8 n  u8 f[n] }
  }
}

export struct Bits {
  u8 t
  switch (t) {
    case 1:  { bits u8 { u8 n : 4  u8 hi : 4 }  u8 x[n] }
    default: { bits u8 { u8 lo : 2  u8 n : 6 }  u16 y[n] }
  }
}

// One declaration in a switch inside the then branch, one in the else branch.
export struct Mixed {
  u8 a
  if (a != 0) {
    u8 t
    switch (t) {
      case 1:  { u8 n  u8 x[n] }
      default: u16 m
    }
  } else { u8 n  u16 y[n] }
}

export struct Outer {
  After w
  u8 more[w.n]
}
`;

/** Parse → JSON, JSON → bytes, and the input JSON → bytes for each case. */
const CASES: { root: string; hex: string; json: unknown; input?: unknown }[] = [
  {
    root: "IfElseTypes",
    hex: "01 02 aabb",
    json: { a: 1, b: 2, x: "aabb" },
    input: { a: 1, x: "aabb" }
  },
  {
    root: "IfElseTypes",
    hex: "00 0200 01 7a 0100 0200",
    json: { a: 0, b: 2, s: { n: 1, s: "z" }, y: [1, 2] },
    input: { a: 0, s: { s: "z" }, y: [1, 2] }
  },
  { root: "IfElseInputs", hex: "01 05 09", json: { a: 1, v: 5, after: 9 } },
  {
    root: "IfElseInputs",
    hex: "00 01 7a 09",
    json: { a: 0, v: { n: 1, s: "z" }, after: 9 },
    input: { a: 0, v: { s: "z" }, after: 9 }
  },
  {
    root: "After",
    hex: "01 02 07 aabb",
    json: { t: 1, n: 2, x: 7, tail: "aabb" },
    input: { t: 1, x: 7, tail: "aabb" }
  },
  { root: "After", hex: "02 01 cc", json: { t: 2, n: 1, tail: "cc" }, input: { t: 2, tail: "cc" } },
  {
    root: "Nested",
    hex: "01 01 02 aabb",
    json: { t: 1, k: 1, n: 2, d: "aabb" },
    input: { t: 1, k: 1, d: "aabb" }
  },
  {
    root: "Nested",
    hex: "01 00 0100 0500",
    json: { t: 1, k: 0, n: 1, e: [5] },
    input: { t: 1, k: 0, e: [5] }
  },
  { root: "Nested", hex: "07 01 cc", json: { t: 7, n: 1, f: "cc" }, input: { t: 7, f: "cc" } },
  {
    root: "Bits",
    hex: "01 32 aabb",
    json: { t: 1, n: 2, hi: 3, x: "aabb" },
    input: { t: 1, hi: 3, x: "aabb" }
  },
  {
    root: "Bits",
    hex: "02 09 0100 0200",
    json: { t: 2, lo: 1, n: 2, y: [1, 2] },
    input: { t: 2, lo: 1, y: [1, 2] }
  },
  {
    root: "Mixed",
    hex: "01 01 02 aabb",
    json: { a: 1, t: 1, n: 2, x: "aabb" },
    input: { a: 1, t: 1, x: "aabb" }
  },
  { root: "Mixed", hex: "00 01 0500", json: { a: 0, n: 1, y: [5] }, input: { a: 0, y: [5] } },
  {
    root: "Outer",
    hex: "02 01 cc dd",
    json: { w: { t: 2, n: 1, tail: "cc" }, more: "dd" }
  }
];

d("Python backend: same-named fields of exclusive branches", () => {
  it("reads, writes and converts each declaration by its branch", async () => {
    const gen = generate("same_names", program(SAME_NAMES));
    const cases = CASES.map(c => ({ ...c, hex: c.hex.replace(/\s+/g, "") }));
    const out = await py(
      gen,
      `${PRELUDE}
from ${gen.pkg} import schema
cases = json.loads(${JSON.stringify(JSON.stringify(cases))})
out = []
for c in cases:
    cls = getattr(schema, c["root"])
    data = bytes.fromhex(c["hex"])
    v = cls.parse(data)
    r = {"json": v.to_json(), "back": v.serialize().hex(), "view": cls.to_json(cls.view(data)), "commit": bytes(cls.view(data)._commit()).hex()}
    if "input" in c:
        r["input"] = cls.from_json(c["input"]).serialize().hex()
    out.append(r)
print(json.dumps(out))
`
    );
    expect(out).toEqual(
      cases.map(c => ({
        json: c.json,
        back: c.hex,
        view: c.json,
        commit: c.hex,
        ...(c.input ? { input: c.hex } : {})
      }))
    );
  });
});
