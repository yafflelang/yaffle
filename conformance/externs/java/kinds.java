package org.yafflelang.conformance.externs;

import org.yafflelang.runtime.ExternType;
import yaffle.gen.Kind;
import yaffle.gen.Open;

/**
 * Enum values across the extern boundary (docs/IR.md §5); see ../ts/kinds.ts. Uses the generated
 * enums of the conformance package.
 */
public final class Kinds {
  private static final Kind[] ORDER = {Kind.Sys, Kind.Vram, Kind.Other};

  private Kinds() {}

  static int index(Kind k) {
    for (int i = 0; i < ORDER.length; i++) if (ORDER[i] == k) return i;
    throw new IllegalArgumentException("expected a Kind member, got " + k);
  }

  public static Kind shade(Kind k, int by) {
    return ORDER[(index(k) + by) % ORDER.length];
  }

  public static Open openOf(int v) {
    return Open.of(v);
  }

  /** Read returns the byte's member; an unknown value has none (an error). */
  public static final ExternType<Kind> KIND_BYTE =
      new ExternType<>() {
        @Override
        public int size(byte[] bytes, Object... args) {
          return 1;
        }

        @Override
        public Kind read(byte[] bytes, Object... args) {
          Kind k = Kind.fromValue(bytes[0] & 0xff);
          if (k == null) throw new IllegalArgumentException("not a Kind: " + (bytes[0] & 0xff));
          return k;
        }

        @Override
        public byte[] write(Kind value, Object... args) {
          index(value);
          return new byte[] {(byte) value.value()};
        }
      };
}
