package org.yafflelang.runtime;

/**
 * Pseudo-placeable representing a {@code @ref} placement target, resolved after layout and block
 * assembly (including escalation from nested {@code @base} regions).
 */
public final class RefTarget extends Placeable {
  /** Internal control-flow exception when a {@code @ref} target must escalate to an enclosing base. */
  static final class UnresolvedRefException extends RuntimeException {
    private static final long serialVersionUID = 1L;
  }

  boolean resolved;
  int resolvedPos;
  int resolvedSize;
  boolean escalate;

  RefTarget(Region region, String name, boolean escalate) {
    super(new Block(region), name, null);
    this.escalate = escalate;
  }

  @Override
  boolean placed() {
    return resolved;
  }

  @Override
  int size() {
    return resolvedSize;
  }

  @Override
  long pos() {
    if (resolved) return resolvedPos;
    if (escalate) throw new UnresolvedRefException();
    throw new YaffleException(ErrorCode.REF, "target " + name + " was not resolved");
  }
}
