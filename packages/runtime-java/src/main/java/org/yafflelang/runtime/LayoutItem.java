package org.yafflelang.runtime;

/**
 * One item of a struct's {@code layout { … }}: a path ({@code null} for {@code this}; field names
 * with {@code "*"} for {@code [*]}) and the layers applied to everything it places.
 *
 * @param path field names and {@code "*"}, or null for {@code this}
 * @param layers item layers ({@code align}, {@code padBefore}, {@code padAfter}, {@code alignEnd})
 */
public record LayoutItem(String[] path, Layer... layers) {
  public enum Kind {
    ALIGN,
    PAD_BEFORE,
    PAD_AFTER,
    ALIGN_END
  }

  /**
   * A layer of a layout item.
   *
   * @param kind which layer
   * @param n its argument
   * @param file {@code align(from: file)}: the origin is the start of the byte space
   */
  public record Layer(Kind kind, long n, boolean file) {
    public Layer(Kind kind, long n) {
      this(kind, n, false);
    }

    /** True for an alignment with a {@code from: file} origin (a residue rather than a plain alignment). */
    public boolean residue() {
      return kind == Kind.ALIGN && file;
    }
  }

  /**
   * Passed as a region's layout when the writer of the region's root struct computes the items
   * (layers that read fields); the region then takes that struct's items.
   */
  public static final LayoutItem[] OWN = new LayoutItem[0];

  public boolean isThis() {
    return path == null;
  }

  public static LayoutItem of(String[] path, Layer... layers) {
    return new LayoutItem(path, layers);
  }

  /** {@code @align(n)}; an alignment below 1, constant or computed, is a RANGE error. */
  public static Layer align(long n) {
    return new Layer(Kind.ALIGN, alignment(n));
  }

  /** {@code @align(n, from: file)} on a layout item. */
  public static Layer alignAt(long n, boolean file) {
    return new Layer(Kind.ALIGN, alignment(n), file);
  }

  public static Layer padBefore(long n) {
    return new Layer(Kind.PAD_BEFORE, count(n));
  }

  public static Layer padAfter(long n) {
    return new Layer(Kind.PAD_AFTER, count(n));
  }

  public static Layer alignEnd(long n) {
    return new Layer(Kind.ALIGN_END, alignment(n));
  }

  private static long alignment(long n) {
    if (n < 1) throw Ints.range("invalid alignment " + n);
    return n;
  }

  private static long count(long n) {
    if (n < 0) throw Ints.range("invalid padding " + n);
    return n;
  }
}
