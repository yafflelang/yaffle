/** tsc --strict on the generated code of every conformance schema (with its TS externs). */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { IrProgram } from "yaffle/ir";
import { compile } from "../../../src/index.ts";
import { REPO, typecheckPrograms, type GenOptions } from "./harness.ts";

describe("TS backend: the conformance corpus", () => {
  it("the generated code of every conformance schema type-checks", () => {
    const cases = join(REPO, "conformance/cases");
    const programs: { name: string; program: IrProgram; opts: GenOptions }[] = [];
    for (const area of readdirSync(cases).sort()) {
      const schema = join(cases, area, "schema.yfl");
      if (!existsSync(schema)) continue;
      const r = compile([schema]);
      if (!r.program) throw new Error(`${area} does not compile`);
      const config = join(cases, area, "yaffle.json");
      const externs: Record<string, string> = {};
      if (existsSync(config)) {
        const project = JSON.parse(readFileSync(config, "utf8")) as {
          targets?: { ts?: { externs?: Record<string, string> } };
        };
        for (const [name, path] of Object.entries(project.targets?.ts?.externs ?? {}))
          externs[name] = resolve(dirname(config), path);
      }
      programs.push({ name: `corpus-${area}`, program: r.program, opts: { externs } });
    }
    expect(programs.length).toBeGreaterThan(20);
    expect(typecheckPrograms(programs)).toBe("");
  }, 300_000);
});
