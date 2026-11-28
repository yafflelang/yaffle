package org.yafflelang.runtime;

/** A pointer or {@code at} target: its block plus the structure of its content. */
public sealed class Placeable implements LEntry permits RefTarget {
  final Block block;
  LEntry content;
  /** {@code at} constraint from a derived linear offset: position ≡ remainder (mod modulus); modulus 0: none. */
  long modulus;
  long remainder;
  /** Fixed placement offset, or null. */
  Long fixed;
  /** Smallest base-relative position the layout may pick, or null. */
  Long min;
  /** Trailer placement ({@code at $end - K}): bytes before the finished region's end, or null. */
  Long trailer;
  /** Commit mode: original position and size (from a view), or -1. */
  int orig = -1;
  int origSize = -1;
  /** The field it belongs to (errors). */
  final String name;
  /** The extent of the field that placed it first (its recorded layer sizes). */
  Extent extent;

  Placeable(Block block, String name, PlaceOptions opts) {
    this.block = block;
    this.name = name;
    if (opts == null) return;
    this.modulus = opts.modulus();
    this.remainder = opts.remainder();
    this.fixed = opts.fixed();
    this.min = opts.min();
    this.trailer = opts.trailer();
    if (fixed != null) {
      if (fixed < 0 || fixed > Integer.MAX_VALUE) {
        throw new YaffleException(ErrorCode.RANGE, "invalid fixed offset " + fixed + " for " + name);
      }
      block.fixedAt = (int) (long) fixed;
    }
  }

  /**
   * An inline struct value a pointer or {@code at} field refers to: it sits where it was written,
   * and layout never moves it. Null for an ordinary target.
   */
  Writer.Mark anchor;

  boolean placed() {
    return anchor != null || block.pos >= 0;
  }

  int size() {
    return block.size;
  }

  /** Base-relative position (after layout), -1 before. */
  long pos() {
    if (anchor != null) return anchor.block().pos < 0 ? -1 : anchor.pos();
    return block.pos;
  }

  /**
   * Placement options.
   *
   * @param modulus {@code at} constraint modulus (0: none)
   * @param remainder {@code at} constraint remainder
   * @param fixed fixed base-relative offset, or null
   * @param min smallest base-relative offset when laid out ({@code at base + start}), or null
   * @param trailer bytes before the finished region's end ({@code at $end - K}), or null
   */
  public record PlaceOptions(long modulus, long remainder, Long fixed, Long min, Long trailer) {
    public PlaceOptions(long modulus, long remainder, Long fixed) {
      this(modulus, remainder, fixed, null, null);
    }

    public PlaceOptions(long modulus, long remainder, Long fixed, Long min) {
      this(modulus, remainder, fixed, min, null);
    }

    public static PlaceOptions fixedAt(long offset) {
      return new PlaceOptions(0, 0, offset, null, null);
    }

    public static PlaceOptions constraint(long modulus, long remainder) {
      return new PlaceOptions(modulus, remainder, null, null, null);
    }

    public static PlaceOptions trailerAt(long trailer) {
      return new PlaceOptions(0, 0, null, null, trailer);
    }
  }
}
