package org.yafflelang.runtime;

import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.function.Function;
import java.util.function.Predicate;

/**
 * Derived arrays: {@code indicesWhere}, {@code isSorted}, {@code flatten}, {@code findIndex}, {@code
 * contains}, {@code sliceBytes}, {@code sliceArr}, {@code concat}, key ordering, and conversions of
 * computed lists to a field's element type.
 */
public final class Lists {
  /** {@code len(x)} of a nullable array (a list or bytes): a null pointer's array counts as empty. */
  public static int sizeOrZero(Object a) {
    if (a == null) return 0;
    if (a instanceof byte[] b) return b.length;
    if (a instanceof List<?> l) return l.size();
    throw new YaffleException(ErrorCode.INPUT, "expected an array, got " + Json.describe(a));
  }

  private Lists() {}

  /** Indices of the elements satisfying {@code p}, in order. */
  public static <T> List<Long> indicesWhere(List<T> a, Predicate<? super T> p) {
    List<Long> out = new ArrayList<>();
    for (int i = 0; i < a.size(); i++) if (p.test(a.get(i))) out.add((long) i);
    return out;
  }

  /** True if every consecutive pair satisfies {@code key(a[i]) <= key(a[i + 1])}. */
  public static <T> boolean isSorted(List<T> a, Function<? super T, Object> key) {
    if (a.size() < 2) return true;
    Object prev = key.apply(a.get(0));
    for (int i = 1; i < a.size(); i++) {
      Object cur = key.apply(a.get(i));
      if (compareKeys(prev, cur) > 0) return false;
      prev = cur;
    }
    return true;
  }

  /** Flattens an array of arrays by one level. */
  public static <T> List<T> flatten(List<? extends List<? extends T>> a) {
    List<T> out = new ArrayList<>();
    for (List<? extends T> sub : a) {
      if (sub != null) out.addAll(sub);
    }
    return out;
  }

  /** Flattens an array of byte arrays into a single {@code byte[]}. */
  public static byte[] flattenBytes(List<byte[]> a) {
    int total = 0;
    for (byte[] b : a) if (b != null) total += b.length;
    byte[] out = new byte[total];
    int off = 0;
    for (byte[] b : a) {
      if (b != null) {
        System.arraycopy(b, 0, out, off, b.length);
        off += b.length;
      }
    }
    return out;
  }

  /** First index where {@code p} holds, or {@code -1} if none. */
  public static <T> int findIndex(List<T> a, Predicate<? super T> p) {
    for (int i = 0; i < a.size(); i++) if (p.test(a.get(i))) return i;
    return -1;
  }

  /** True if any element equals {@code v}. */
  public static boolean contains(List<?> a, Object v) {
    for (Object x : a) if (Rt.equals(x, v)) return true;
    return false;
  }

  /** True if any unsigned byte equals {@code v}. */
  public static boolean contains(byte[] a, Object v) {
    for (byte b : a) if (Rt.equals(b & 0xff, v)) return true;
    return false;
  }

  /** Slice of a byte array ({@code RANGE} if bounds are invalid). */
  public static byte[] sliceBytes(byte[] b, long start) {
    if (b == null) throw new YaffleException(ErrorCode.INPUT, "expected bytes, got null");
    return sliceBytes(b, start, b.length);
  }

  /** Slice {@code b[start..end)} of a byte array ({@code RANGE} if bounds are invalid). */
  public static byte[] sliceBytes(byte[] b, long start, long end) {
    if (b == null) throw new YaffleException(ErrorCode.INPUT, "expected bytes, got null");
    if (start < 0 || start > end || end > b.length) {
      throw Ints.range("slice [" + start + ", " + end + ") out of bounds for " + b.length + " bytes");
    }
    return Arrays.copyOfRange(b, (int) start, (int) end);
  }

  /** Slice of a list ({@code RANGE} if bounds are invalid). */
  public static <T> List<T> sliceArr(List<T> a, long start) {
    if (a == null) throw new YaffleException(ErrorCode.INPUT, "expected an array, got null");
    return sliceArr(a, start, a.size());
  }

  /** Slice {@code a[start..end)} of a list ({@code RANGE} if bounds are invalid). */
  public static <T> List<T> sliceArr(List<T> a, long start, long end) {
    if (a == null) throw new YaffleException(ErrorCode.INPUT, "expected an array, got null");
    if (start < 0 || start > end || end > a.size()) {
      throw Ints.range(
          "slice [" + start + ", " + end + ") out of bounds for length " + a.size());
    }
    return new ArrayList<>(a.subList((int) start, (int) end));
  }

  /** Arrays joined in order. */
  public static List<Object> concat(List<?>... ls) {
    List<Object> out = new ArrayList<>();
    for (List<?> l : ls) out.addAll(l);
    return out;
  }

  /** Orders sort keys: numbers by value, strings by code points, bytes unsigned lexicographically. */
  public static int compareKeys(Object a, Object b) {
    if (a == b) return 0;
    if (a == null) return -1;
    if (b == null) return 1;
    if (a instanceof YEnum x) a = x.value();
    if (b instanceof YEnum y) b = y.value();
    if (a instanceof Number x && b instanceof Number y) {
      if (x instanceof Double || x instanceof Float || y instanceof Double || y instanceof Float) {
        return Double.compare(x.doubleValue(), y.doubleValue());
      }
      return big(x).compareTo(big(y));
    }
    if (a instanceof String x && b instanceof String y) return compareCodePoints(x, y);
    if (a instanceof byte[] x && b instanceof byte[] y) return Arrays.compareUnsigned(x, y);
    if (a instanceof Boolean x && b instanceof Boolean y) return Boolean.compare(x, y);
    throw new YaffleException(
        ErrorCode.INPUT, "sort keys are not comparable: " + Json.describe(a) + ", " + Json.describe(b));
  }

  private static BigInteger big(Number n) {
    if (n instanceof BigInteger b) return b;
    return BigInteger.valueOf(n.longValue());
  }

  private static int compareCodePoints(String x, String y) {
    int i = 0;
    int j = 0;
    while (i < x.length() && j < y.length()) {
      int a = x.codePointAt(i);
      int b = y.codePointAt(j);
      if (a != b) return Integer.compare(a, b);
      i += Character.charCount(a);
      j += Character.charCount(b);
    }
    return Integer.compare(x.length() - i, y.length() - j);
  }

  /** A {@code u8} array's bytes as a list of their unsigned values. */
  public static List<Integer> of(byte[] b) {
    List<Integer> out = new ArrayList<>(b.length);
    for (byte x : b) out.add(x & 0xff);
    return out;
  }

  /** A computed integer list as {@code u8} array bytes (range checked). */
  public static byte[] bytes(List<?> l) {
    byte[] out = new byte[l.size()];
    for (int i = 0; i < out.length; i++) out[i] = (byte) Ints.check(Ints.bigOf(l.get(i)), Prim.U8);
    return out;
  }

  /** A computed integer list as {@code int} elements of {@code p} (range checked). */
  public static List<Integer> ints(List<?> l, Prim p) {
    List<Integer> out = new ArrayList<>(l.size());
    for (Object o : l) out.add((int) Ints.check(Ints.bigOf(o), p));
    return out;
  }

  /** A computed integer list as {@code long} elements of {@code p} (u64: bit patterns; checked). */
  public static List<Long> longs(List<?> l, Prim p) {
    List<Long> out = new ArrayList<>(l.size());
    for (Object o : l) out.add(Ints.check(Ints.bigOf(o), p));
    return out;
  }

  /** A computed integer list as {@link BigInteger} elements. */
  public static List<BigInteger> bigs(List<?> l) {
    List<BigInteger> out = new ArrayList<>(l.size());
    for (Object o : l) out.add(Ints.bigOf(o));
    return out;
  }
}
