package org.yafflelang.conformance.externs;

import org.yafflelang.runtime.ExternType;
import org.yafflelang.runtime.YEnum;

/**
 * Enum values across the extern boundary (docs/IR.md §5); see ../ts/kinds.ts. Arguments arrive as
 * the generated enums ({@link YEnum}); results are storage integers, which the runtime converts (so
 * this doesn't depend on the generated package).
 */
public final class Kinds {
  private static final long[] ORDER = {0, 1, 0x10};

  private Kinds() {}

  static int index(Object k) {
    long v = ((YEnum) k).value();
    for (int i = 0; i < ORDER.length; i++) if (ORDER[i] == v) return i;
    throw new IllegalArgumentException("expected a Kind member, got " + k);
  }

  public static Long shade(YEnum k, int by) {
    return ORDER[(index(k) + by) % ORDER.length];
  }

  public static Integer openOf(int v) {
    return v;
  }

  /** Read returns the byte (an unknown value is the runtime's CODEC error). */
  public static final ExternType<Object> KIND_BYTE =
      new ExternType<>() {
        @Override
        public int size(byte[] bytes, Object... args) {
          return 1;
        }

        @Override
        public Object read(byte[] bytes, Object... args) {
          return bytes[0] & 0xff;
        }

        @Override
        public byte[] write(Object value, Object... args) {
          index(value);
          return new byte[] {(byte) ((YEnum) value).value()};
        }
      };
}
