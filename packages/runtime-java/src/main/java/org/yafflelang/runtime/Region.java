package org.yafflelang.runtime;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

/** A base region: the base's own block at offset 0, plus everything placed in it. */
public final class Region {
  /** A value written in this region that a {@code @ref} pointer may point at. */
  record RefSite(String key, Block block, int start, int end, Object value) {}

  /** Placed target range for {@code @ref} resolution. */
  private record SiteSpan(int abs, int len) {}

  /**
   * A {@code @ref} target waiting for resolution against {@link #refSites}, relative to its base
   * at {@code baseAt} of {@code baseBlock} (null: this region's start). Object targets match by
   * identity first ({@code value}), then by encoding ({@code encode}, computed lazily; scalars
   * carry their {@code encoding}).
   */
  record RefResolve(
      RefTarget target,
      String key,
      List<Object> path,
      Object value,
      Supplier<byte[]> encode,
      byte[] encoding,
      Block baseBlock,
      int baseAt) {}

  final Block root;
  final List<Block> blocks = new ArrayList<>();
  final List<Placeable> placeables = new ArrayList<>();
  final List<Fixup> fixups = new ArrayList<>();
  final IdentityHashMap<Object, Map<String, Placeable>> identity = new IdentityHashMap<>();
  final List<RefSite> refSites = new ArrayList<>();
  final List<RefResolve> refResolves = new ArrayList<>();
  /** Unresolved {@code @ref} targets and fixups handed up from a nested {@code @base}. */
  final List<RefResolve> unresolvedRefs = new ArrayList<>();
  final List<Fixup> unresolvedFixups = new ArrayList<>();
  LStruct lroot;
  LayoutItem[] layout;
  /** Minimum total region size (set by trailer layout). */
  long minSize;
  /** The region's total size is padded to a multiple of this (a base's {@code @alignEnd}). */
  long alignEnd = 1;
  /**
   * A base's {@code @alignEnd} with {@code from: file}: {to, file ? 1 : 0}; the total size is
   * padded until {@code (start + size) % to == 0}.
   */
  final List<long[]> alignEnds = new ArrayList<>();

  /** A base's {@code @alignEnd} with a fill other than 0. */
  record AlignEndFill(long to, boolean file, Fill fill) {}

  /** The {@code @alignEnd} layers with a fill other than 0, innermost first. */
  final List<AlignEndFill> alignEndFills = new ArrayList<>();
  /** A nested {@code @base} region: unresolved {@code @ref}s are handed to the enclosing base. */
  boolean escalate;
  /**
   * Where this region's bytes go when it is a nested {@code @base} written inline: {@code
   * anchorAt} bytes into {@code anchorBlock} of the enclosing region. Null for a region that
   * starts its own byte space (the root, a codec's decoded side, a stream, a temporary encoding).
   */
  Block anchorBlock;
  int anchorAt;
  /** Commit mode (views): keep unchanged placeables where they were. */
  Layout.StickyPolicy sticky;
  /** After finish: the assembled bytes. */
  byte[] output;
  /** After finish: parts copied unchanged from a view's source ({at, length} and where from). */
  final List<int[]> provenanceRanges = new ArrayList<>();
  final List<Block.Provenance> provenance = new ArrayList<>();

  public Region() {
    root = new Block(this);
    root.pos = 0;
    blocks.add(root);
  }

  Block newBlock() {
    Block b = new Block(this);
    blocks.add(b);
    return b;
  }

  /** True if a value in {@code [start, end)} of {@code block} is to be filled in after layout. */
  boolean pending(Block block, int start, int end) {
    for (Fixup f : fixups)
      if (f.block() == block && f.at() < end && f.at() + f.width() > start) return true;
    return false;
  }

  /**
   * The known part of block {@code b}'s start in its byte space ({@code @align(from: file)}).
   * Blocks whose position a later layout decides get {@code to} added to their alignment
   * requirement (their start then contributes a multiple of {@code to}) and count as 0.
   */
  static long fileStart(Block b, long to) {
    Region r = b.region;
    long start;
    if (b == r.root) start = 0;
    else if (b.fixedAt != null) start = b.fixedAt;
    else {
      b.align = Layout.lcm(b.align, to);
      start = 0;
    }
    if (r.anchorBlock != null) start += fileStart(r.anchorBlock, to) + r.anchorAt;
    return start;
  }

  /** Lays out, assembles and runs the fixups. Returns the region's bytes. */
  public byte[] finish() {
    Layout.layoutRegion(this);
    long pos = unpaddedSize();
    long size = alignEndSize(this, pos);
    if (size > Integer.MAX_VALUE - 8) {
      throw new YaffleException(ErrorCode.RANGE, "output of " + size + " bytes is too large");
    }
    byte[] out = new byte[(int) size];
    // the fills of the @alignEnd layers, innermost first, each from where the previous one ended
    for (AlignEndFill a : alignEndFills) {
      long start = a.file() ? fileStart(root, a.to()) : 0;
      long next = Math.min(size, pos + Math.floorMod(-(start + pos), a.to()));
      for (int i = 0; pos + i < next; i++) out[(int) pos + i] = a.fill().byteAt(i);
      pos = next;
    }
    for (Block b : blocks) {
      if (b.pos < 0) continue;
      for (Block.Part p : b.allParts()) {
        System.arraycopy(p.data(), 0, out, b.pos + p.at(), p.len());
        if (p.prov() != null) {
          provenanceRanges.add(new int[] {b.pos + p.at(), p.len()});
          provenance.add(p.prov());
        }
      }
    }
    output = out;
    for (Fixup f : fixups) if (f.phase() == 0) run(f, out, false);
    resolveRefs(out);
    for (Fixup f : fixups) if (f.phase() == 1) run(f, out, escalate);
    // Content-dependent values and self-zeroing fixups: innermost struct first (an outer one may
    // cover its bytes), then ascending phase.
    List<Fixup> late = new ArrayList<>();
    for (Fixup f : fixups) if (f.phase() >= 2) late.add(f);
    late.sort(
        Comparator.<Fixup>comparingInt(f -> -f.depth()).thenComparingInt(Fixup::phase));
    for (Fixup f : late) run(f, out, escalate);
    return out;
  }

  /** The end of the last block (before the region's {@code @alignEnd}s). */
  private long unpaddedSize() {
    long size = minSize;
    // an empty target kept at its stored offset (view commits) doesn't extend the region
    for (Block b : blocks) {
      if (b.pos >= 0 && (b.size > 0 || !b.kept)) size = Math.max(size, (long) b.pos + b.size);
    }
    return size;
  }

  /** Rounds {@code size} up to satisfy the region's {@code @alignEnd} rules. */
  static long alignEndSize(Region region, long size) {
    size = Layout.alignUp(size, region.alignEnd);
    boolean changed = !region.alignEnds.isEmpty();
    for (int guard = 0; changed && guard < 64; guard++) {
      changed = false;
      for (long[] a : region.alignEnds) {
        long start = a[1] != 0 ? fileStart(region.root, a[0]) : 0;
        long pad = Math.floorMod(-(start + size), a[0]);
        if (pad != 0) {
          size += pad;
          changed = true;
        }
      }
      if (region.alignEnd > 1 && size % region.alignEnd != 0) {
        size = Layout.alignUp(size, region.alignEnd);
        changed = true;
      }
    }
    return size;
  }

  private void run(Fixup f, byte[] out, boolean allowEscalate) {
    try {
      f.run().run(out, f.block().pos + f.at());
    } catch (RefTarget.UnresolvedRefException e) {
      if (allowEscalate) {
        unresolvedFixups.add(f);
        return;
      }
      throw new YaffleException(ErrorCode.REF, "unresolved @ref target");
    } catch (YaffleException e) {
      throw sealPath(e, f.path());
    }
  }

  /** Gives an error raised after layout the path of the field that caused it. */
  private static YaffleException sealPath(YaffleException e, List<Object> path) {
    if (!e.isSealed()) e.prefixAll(path).seal();
    return e;
  }

  /** A byte array with value semantics (map keys). */
  private record Content(byte[] b) {
    @Override
    public boolean equals(Object o) {
      return o instanceof Content x && Arrays.equals(b, x.b);
    }

    @Override
    public int hashCode() {
      return Arrays.hashCode(b);
    }

    @Override
    public String toString() {
      return Hex.encode(b);
    }
  }

  /** Key of an encoding for equal-value matching. */
  private record EncKey(String key, Content enc) {}

  /** The first (lowest) position of each placed value: by identity and type key. */
  private Map<Object, Map<String, SiteSpan>> sitesByIdentity() {
    IdentityHashMap<Object, Map<String, SiteSpan>> out = new IdentityHashMap<>();
    for (RefSite s : refSites) {
      if (s.block().pos < 0 || s.value() == null) continue;
      int abs = s.block().pos + s.start();
      int len = s.end() - s.start();
      out.computeIfAbsent(s.value(), k -> new HashMap<>())
          .merge(s.key(), new SiteSpan(abs, len), (a, b) -> a.abs() <= b.abs() ? a : b);
    }
    return out;
  }

  /** The first (lowest) position of each placed encoding. */
  private Map<EncKey, SiteSpan> sitesByEncoding(byte[] out) {
    Map<EncKey, SiteSpan> m = new HashMap<>();
    for (RefSite s : refSites) {
      if (s.block().pos < 0) continue;
      int abs = s.block().pos + s.start();
      int len = s.end() - s.start();
      byte[] enc = Arrays.copyOfRange(out, abs, s.block().pos + s.end());
      m.merge(new EncKey(s.key(), new Content(enc)), new SiteSpan(abs, len), (a, b) -> a.abs() <= b.abs() ? a : b);
    }
    return m;
  }

  private void resolveRefs(byte[] out) {
    if (refResolves.isEmpty()) return;
    Map<Object, Map<String, SiteSpan>> byIdentity = sitesByIdentity();
    Map<EncKey, SiteSpan> byEncoding = null;
    for (RefResolve u : refResolves) {
      try {
        SiteSpan hit = null;
        if (u.value() != null) {
          Map<String, SiteSpan> m = byIdentity.get(u.value());
          if (m != null) hit = m.get(u.key());
        }
        if (hit == null) {
          byte[] enc = u.encoding() != null ? u.encoding() : u.encode().get();
          if (byEncoding == null) byEncoding = sitesByEncoding(out);
          hit = byEncoding.get(new EncKey(u.key(), new Content(enc)));
        }
        if (hit == null) {
          if (escalate) {
            unresolvedRefs.add(u);
            continue;
          }
          throw new YaffleException(
              ErrorCode.REF, "no equal value is placed in this base for a @ref pointer");
        }
        int base = u.baseBlock() != null ? u.baseBlock().pos + u.baseAt() : 0;
        u.target().resolved = true;
        u.target().resolvedPos = hit.abs() - base;
        u.target().resolvedSize = hit.len();
      } catch (YaffleException e) {
        throw sealPath(e, u.path());
      }
    }
  }
}
