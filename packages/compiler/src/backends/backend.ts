import type { IrProgram, IrType } from "../ir/index.ts";
import { visitType } from "../ir/walk.ts";

export interface GeneratedFile {
  /** Path relative to the output directory, forward slashes. */
  path: string;
  contents: string;
}

export interface BackendOptions {
  /**
   * Extern implementations: extern name → module/path for this target (yaffle.json
   * `targets.<lang>.externs`), already resolved relative to the output directory where needed.
   */
  externs: Record<string, string>;
  /** Inline the runtime into the output instead of importing it (no dependencies). */
  inlineRuntime?: boolean;
  /** Target-specific options from yaffle.json `targets.<lang>`. */
  targetOptions?: Record<string, unknown>;
}

export interface Backend {
  /** Target name used in yaffle.json and `--target`, e.g. "ts", "rust". */
  name: string;
  generate(program: IrProgram, options: BackendOptions): GeneratedFile[];
}

/** What the code calling a generalized `sizeof`/`bytesof`/`encode` gives the encoder. */
export interface EncoderScope {
  /** `$index` and `$count` there (`blocks[$index].key` in a codec argument). */
  index: string;
  count: string;
  /** The target names of the lambda parameters the type uses (`map(bs, b => sizeof(b.data))`). */
  lambdas: Map<string, string>;
}

/** The encoder scope of a call compiled in `ctx`, for a value of type `t`. */
export function encoderScope(
  t: IrType,
  ctx: { builtin(name: "index" | "count"): string; lambda(name: string): string }
): EncoderScope {
  const lambdas = new Map<string, string>();
  visitType(t, {
    expr: x => {
      if (x.kind === "lambdaParam") lambdas.set(x.name, ctx.lambda(x.name));
    }
  });
  return { index: ctx.builtin("index"), count: ctx.builtin("count"), lambdas };
}
