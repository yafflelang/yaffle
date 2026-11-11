/**
 * C++ backend: a field name declared again in exclusive branches with other types (docs/IR.md
 * §2.2), beyond the conformance area same-names: a switch on a parameter (the taken branch isn't
 * decidable from the value, so from_json fills every member the value converts to), bit fields
 * and nested branches. Runs through the C++ conformance adapter in parse and view mode.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { adapter, type Case } from "../../../src/backends/cpp/conformance.ts";
import { cacheDir } from "../../../src/backends/cpp/toolchain.ts";
import { program as compileOk, toolchain } from "./harness.ts";

const d = toolchain ? describe : describe.skip;

const SCHEMA = `
struct Str { u8 n  char s[n] }
// A switch on a parameter: the taken branch isn't decidable from the value.
struct Rec(u8 kind) {
  switch (kind) {
    case 1:  u8  value
    case 2:  Str value
    default: u16 value
  }
}
export struct ByParam {
  u8 k
  Rec(k) rec
}
// Bit fields declared again with another type; nested branches.
export struct Nested {
  u8 t
  u8 f
  switch (t) {
    case 1:
      if (f != 0) { bits u8 { bool flag : 1  u8 : 7 } } else { bits u8 { u8 flag : 4  u8 : 4 } }
    default: {
      if (f != 0) { u16 x } else { Str x }
    }
  }
  u8 end
}
`;

const CASES: (Case & { bytes: string })[] = [
  { name: "param u8", root: "ByParam", bytes: "01 07", json: { k: 1, rec: { value: 7 } } },
  {
    name: "param Str",
    root: "ByParam",
    bytes: "02 02 6162",
    json: { k: 2, rec: { value: { n: 2, s: "ab" } } }
  },
  { name: "param u16", root: "ByParam", bytes: "05 3412", json: { k: 5, rec: { value: 4660 } } },
  {
    name: "param Str on write",
    root: "ByParam",
    input: { k: 2, rec: { value: { s: "xyz" } } },
    bytes: "02 03 78797a"
  },
  {
    name: "param u8 on write",
    root: "ByParam",
    input: { k: 1, rec: { value: 9 } },
    bytes: "01 09"
  },
  {
    name: "bool bit",
    root: "Nested",
    bytes: "01 01 01 09",
    json: { t: 1, f: 1, flag: true, end: 9 }
  },
  { name: "int bit", root: "Nested", bytes: "01 00 05 09", json: { t: 1, f: 0, flag: 5, end: 9 } },
  {
    name: "int bit on write",
    root: "Nested",
    input: { t: 1, f: 0, flag: 5, end: 9 },
    bytes: "01 00 05 09"
  },
  {
    name: "bool bit on write",
    root: "Nested",
    input: { t: 1, f: 1, flag: true, end: 9 },
    bytes: "01 01 01 09"
  },
  {
    name: "nested u16",
    root: "Nested",
    bytes: "02 01 3412 09",
    json: { t: 2, f: 1, x: 4660, end: 9 }
  },
  {
    name: "nested Str",
    root: "Nested",
    bytes: "02 00 01 61 09",
    json: { t: 2, f: 0, x: { n: 1, s: "a" }, end: 9 }
  },
  {
    name: "nested Str on write",
    root: "Nested",
    input: { t: 2, f: 0, x: { s: "ab" }, end: 9 },
    bytes: "02 00 02 6162 09"
  }
];

d("cpp: same names in exclusive branches", () => {
  it("keeps the declarations apart", async () => {
    const program = compileOk(SCHEMA);
    for (const mode of ["parse", "view"] as const) {
      const workDir = join(cacheDir(), "tests", `same-names-${mode}`);
      mkdirSync(workDir, { recursive: true });
      const cases: Case[] = (mode === "view" ? CASES.filter(c => !c.input) : CASES).map(c => ({
        ...c,
        bytes: c.bytes.replace(/\s/g, "")
      }));
      const results = await adapter.run({
        caseDir: workDir,
        program,
        cases,
        workDir,
        externs: {},
        mode
      });
      for (const r of results) {
        const c = CASES.find(x => x.name === r.name)!;
        const where = `${c.name} (${mode})`;
        expect(r.message, where).toBeUndefined();
        expect(r.ok, where).toBe(true);
        if (c.json) expect(r.json, where).toEqual(c.json);
        expect(r.bytes, where).toBe(c.bytes.replace(/\s/g, ""));
      }
    }
  }, 300_000);
});
