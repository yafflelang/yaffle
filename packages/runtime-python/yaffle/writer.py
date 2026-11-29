"""The relocation-style writer (docs/IR.md §3.2).

1. Generated writers encode bottom-up into **blocks**: inline bytes plus **fixups** (a position
   and a callable computing the value once sizes and positions are final).
2. Pointer and ``at`` targets become **placeables**, each with its own block. Generated code also
   records the structure (:class:`LStruct` / :class:`LArray`) the layout engine matches ``layout``
   paths against.
3. When a base **region** (the root, a ``@base`` struct, a codec's decoded side) is complete, the
   layout engine assigns every block a position, the blocks are assembled, and the fixups run.
"""

from __future__ import annotations

import builtins
import dataclasses
from math import lcm
from typing import Any, Awaitable, Callable, Sequence

from .errors import PathSegment, YaffleError, clean_path, describe, fail, seal_path
from .prim import PRIMS, STRUCTS, check_dyn_int, check_prim, pack_dyn_int, pack_prim
from .reader import Fill, fill_byte
from .strings import encode_string, find_unit

__all__ = ["LArray", "LStruct", "Placeable", "RefTarget", "Region", "Writer"]

# ── structure for layout ───────────────────────────────────────────────────────


class LStruct:
    """The placeables reachable from one struct instance, by field (declaration order), and the
    struct's layout items."""

    __slots__ = ("layout", "fields")

    def __init__(self, layout: Sequence[Any] | None = None) -> None:
        self.layout = layout
        self.fields: dict[str, Any] = {}

    def set(self, name: str, e: Any) -> None:
        if e is not None:
            self.fields[name] = e


class LArray:
    __slots__ = ("items",)

    def __init__(self) -> None:
        self.items: list[Any] = []

    def push(self, e: Any) -> None:
        self.items.append(e)


class Placeable:
    """A pointer or ``at`` target: its block plus the structure of its content."""

    __slots__ = (
        "block",
        "content",
        "constraint",
        "fixed",
        "min",
        "trailer",
        "orig",
        "orig_size",
        "name",
        "extent",
    )

    def __init__(
        self,
        block: Block,
        name: str,
        constraint: tuple[int, int] | None = None,
        fixed: int | None = None,
        trailer: int | None = None,
    ) -> None:
        self.block = block
        self.name = name
        self.content: Any = None
        self.constraint = constraint
        self.fixed = fixed
        #: Laid out no lower than this base-relative offset (``at base + start``).
        self.min: int | None = None
        #: Trailer placement (``at $end - K``): bytes before the finished region's end.
        self.trailer = trailer
        #: View commits: the original position and size, for sticky layout.
        self.orig: int | None = None
        self.orig_size: int | None = None
        #: The extent of the field that placed it first (its recorded layer sizes).
        self.extent: Extent | None = None
        # A fixed placement's position is known before its content is written: inner alignment
        # is computed from it instead of constraining the block's start.
        if fixed is not None:
            block.fixed_at = fixed

    @property
    def placed(self) -> bool:
        return self.block.pos >= 0

    @property
    def pos(self) -> int:
        return self.block.pos


# ── blocks ─────────────────────────────────────────────────────────────────────


class Block:
    __slots__ = ("data", "align", "fixed_at", "pos", "kept", "region", "prov")

    def __init__(self, region: Region) -> None:
        self.data = bytearray()
        #: Required start alignment (from `align` layers inside, relative to the block start).
        self.align = 1
        #: The base-relative start when known before layout (fixed placements).
        self.fixed_at: int | None = None
        #: Base-relative position, assigned by layout (-1 until then). The region root is at 0.
        self.pos = -1
        #: An empty target kept at its original offset by a view commit (may lie past the end).
        self.kept = False
        self.region = region
        #: View commits: parts copied unchanged from a source, (at, length, (space, offset)).
        self.prov: list[tuple[int, int, tuple[Any, int]]] | None = None

    def fill(self, n: int, fill: Fill) -> None:
        if isinstance(fill, int):
            self.data += bytes((fill & 0xFF,)) * n
        else:
            self.data += bytes(fill_byte(fill, i) for i in range(n))


class AnchorBlock(Block):
    """The (empty) block of an inline struct value a pointer or ``at`` field refers to: its
    position is where the value was written, and layout never moves it."""

    __slots__ = ("anchor",)

    def __init__(self, region: Region, anchor: Mark) -> None:
        super().__init__(region)
        self.anchor = anchor

    @property  # type: ignore[override, unused-ignore]
    def pos(self) -> int:
        b = self.anchor.block
        return -1 if b.pos < 0 else b.pos + self.anchor.at

    @pos.setter
    def pos(self, _value: int) -> None:
        pass


class Fixup:
    """A value computed once the region is laid out. Phase 0 runs first (sizes, positions,
    owned offsets), then ``@ref`` targets are resolved, phase 1 computes ``@ref`` offsets,
    and phase 2+ computes content/self-zeroing values (ascending phase, innermost first)."""

    __slots__ = ("block", "at", "phase", "depth", "path", "run", "width")

    def __init__(
        self,
        block: Block,
        at: int,
        phase: int,
        depth: int,
        path: list[PathSegment],
        run: Callable[[bytearray, int], None],
        width: int = 0,
    ) -> None:
        self.block = block
        self.at = at
        #: Bytes reserved at ``at`` that ``run`` fills in (0 for a deferred check).
        self.width = width
        self.phase = phase
        self.depth = depth
        self.path = path
        self.run = run


class UnresolvedRefError(Exception):
    """Raised internally when a ``@ref`` target must escalate to an enclosing ``@base`` region."""


class RefTarget(Placeable):
    """Pseudo-placeable representing a ``@ref`` pointer resolved after layout and block assembly."""

    __slots__ = ("resolved", "resolved_pos", "resolved_size", "escalate")

    def __init__(self, region: Region, name: str, escalate: bool) -> None:
        super().__init__(Block(region), name)
        self.resolved = False
        self.resolved_pos = 0
        self.resolved_size = 0
        self.escalate = escalate

    @property
    def placed(self) -> bool:
        return self.resolved

    @property
    def pos(self) -> int:
        if self.resolved:
            return self.resolved_pos
        if self.escalate:
            raise UnresolvedRefError()
        fail("REF", f"target {self.name} was not resolved")


class SizeWindow:
    """An open ``@size(n)`` window: ``$end`` inside it is its end. ``size`` is set when it closes."""

    __slots__ = ("block", "at", "size", "outer")

    def __init__(self, block: Block, at: int, outer: SizeWindow | None) -> None:
        self.block = block
        self.at = at
        self.size: int | None = None
        self.outer = outer


class Mark:
    """A position inside a block (absolute = block.pos + at once laid out)."""

    __slots__ = ("block", "at")

    def __init__(self, block: Block, at: int) -> None:
        self.block = block
        self.at = at


class Extent:
    """Start and end of a field's encoding, for sizeof/offsetof/bytesof/encodedSize."""

    __slots__ = ("block", "start", "end", "stages", "placeable", "empty_is_null", "plain", "pre_encoded")

    def __init__(self, block: Block, start: int) -> None:
        self.block = block
        self.start = start
        self.end = -1
        #: Byte length after each layer stage (`encodedSize(field, k)`).
        self.stages: dict[int, int] = {}
        #: Placed fields: the placeable that holds the field.
        self.placeable: Placeable | None = None
        #: An empty placed array whose offset is written as 0 (`@nullable(empty)`).
        self.empty_is_null = False
        #: The plain encoding (before any codec), if a `via` layer recorded it.
        self.plain: builtins.bytes | None = None
        #: Pre-encoded bytes before emission (for variable-width `@size` lengths).
        self.pre_encoded: builtins.bytes | None = None

    @property
    def size(self) -> int:
        if self.pre_encoded is not None:
            return len(self.pre_encoded)
        if isinstance(self.placeable, RefTarget):
            return self.placeable.resolved_size
        if self.placeable is not None:
            return len(self.placeable.block.data)
        if self.end < 0:
            return len(self.block.data) - self.start
        return self.end - self.start

    @property
    def pos(self) -> int:
        """Base-relative position (valid after layout)."""
        p = self.placeable
        if p is not None:
            empty = p.resolved_size == 0 if isinstance(p, RefTarget) else not p.block.data
            if self.empty_is_null and empty:
                return 0
            return p.pos
        if self.block.pos < 0:
            fail("DERIVE", "position used before layout")
        return self.block.pos + self.start

    def stage(self, k: int) -> int:
        """Encoded size after ``k`` layer stages (0 = plain encoding)."""
        v = self.stages.get(k)
        if v is None:
            n = max(self.stages) + 1 if self.stages else 0
            if k >= n and (self.end >= 0 or self.pre_encoded is not None):
                return self.size
            fail("DERIVE", f"encoded size at layer {k} is not available yet")
        return v

    def bytes(self) -> builtins.bytes:
        """The field's bytes in the finished region (content fixups only)."""
        if self.pre_encoded is not None:
            return self.pre_encoded
        b = self.placeable.block if self.placeable is not None else self.block
        out = b.region.output
        if out is None:
            # An inline field already written: its bytes are final unless a value in them is still
            # to be filled in (`B(f(bytesof(hdr))) b`: an argument reading an earlier field).
            if self.placeable is None and self.end >= 0 and not b.region.pending(b, self.start, self.end):
                return bytes(b.data[self.start : self.end])
            fail("DERIVE", "bytes of a field used before its region was assembled")
        pos = self.pos
        return bytes(out[pos : pos + self.size])

    def plain_bytes(self) -> builtins.bytes:
        if self.plain is not None:
            return self.plain
        a = self.bytes()
        s0 = self.stages.get(0)
        return a[:s0] if s0 is not None else a


class RegionExtent(Extent):
    """``this`` of a base struct: its whole region (size known once the region is finished)."""

    __slots__ = ("region",)

    def __init__(self, region: Region) -> None:
        super().__init__(region.root, 0)
        self.region = region

    @property
    def size(self) -> int:
        out = self.region.output
        return len(out) if out is not None else len(self.region.root.data)


# ── regions ────────────────────────────────────────────────────────────────────


class RefSite:
    """An encoded value a `@ref` pointer may point at."""

    __slots__ = ("key", "block", "start", "end", "value")

    def __init__(self, key: str, block: Block, start: int, end: int, value: Any) -> None:
        self.key = key
        self.block = block
        self.start = start
        self.end = end
        self.value = value


@dataclasses.dataclass(slots=True)
class RefResolve:
    """A ``@ref`` placement target waiting for resolution after layout."""

    target: RefTarget
    key: str
    path: list[PathSegment]
    #: Object targets: matched by identity first.
    value: Any
    #: Lazily computed encoding (objects), or the encoding itself (primitives).
    encode: Callable[[], Any] | None
    encoding: Any
    #: Start of the target's own base (None: this region's start).
    base: Mark | None


def _shareable(v: Any) -> bool:
    """Values that are objects with identity (structs, arrays, byte arrays a pointer targets):
    shared by reference on write. Bytes of length 0 and 1 are shared singletons in CPython, so they
    are values."""
    if isinstance(v, (bytes, bytearray)):
        return len(v) > 1
    return not (v is None or isinstance(v, (bool, int, float, str, memoryview)))


class Region:
    """A base region: the base's own block at offset 0, plus everything placed in it."""

    def __init__(self, layout: Sequence[Any] | None = None) -> None:
        self.root = Block(self)
        self.root.pos = 0
        self.blocks: list[Block] = [self.root]
        self.placeables: list[Placeable] = []
        self.fixups: list[Fixup] = []
        #: id(value) -> (value, {type key: placeable})
        self.identity: dict[int, tuple[Any, dict[Any, Placeable]]] = {}
        self.ref_sites: list[RefSite] = []
        self.ref_resolves: list[RefResolve] = []
        self.lroot: LStruct | None = None
        self.layout = layout
        #: Minimum total region size (set by trailer layout).
        self.min_size = 0
        #: The region's total size is padded to a multiple of this (a base's `@alignEnd`).
        self.align_end = 1
        #: A nested `@base` region: unresolved `@ref`s and dependent fixups escalate.
        self.escalate = False
        self.unresolved_refs: list[RefResolve] = []
        self.unresolved_fixups: list[Fixup] = []
        #: View commits: keep unchanged placeables where they were (layout.StickyPolicy).
        self.sticky: Any = None
        #: Position of the region's start in its byte space (``@align(…, from: file)``), and
        #: whether it is exact. When it isn't (a nested base inside a target whose position comes
        #: from layout), alignments from the file start used inside (``file_align``) constrain
        #: the block that holds the region instead.
        self.file_origin = 0
        self.file_exact = True
        self.file_align = 1
        #: ``@alignEnd`` of the whole region from the file start.
        self.end_aligns: list[tuple[int, builtins.bool]] = []
        #: The ``@alignEnd`` layers with a fill other than 0, innermost first.
        self.end_fills: list[tuple[int, builtins.bool, Fill]] = []
        #: After finish: the assembled bytes and part provenance (view commits).
        self.output: bytearray | None = None
        self.provenance: list[tuple[int, int, tuple[Any, int]]] = []

    def attach_root(self, entry: Any) -> None:
        """Sets the structure of a root or base region (the entry its struct's writer returned).
        Without a layout of its own, the region takes its root struct's: a layout whose
        arguments read fields is only known once the struct is written."""
        if isinstance(entry, LStruct):
            self.lroot = entry
            if self.layout is None:
                self.layout = entry.layout

    def end_align(self, to: int, file: builtins.bool = False, fill: Fill = 0) -> None:
        """A base's ``@alignEnd``: the region's end is padded (optionally from the file start)
        with ``fill``."""
        if isinstance(to, bool) or not isinstance(to, int) or to <= 0:
            fail("RANGE", f"invalid alignment {to}")
        if fill != 0:
            self.end_fills.append((to, file, fill))
        if not file:
            self.align_end = lcm(self.align_end, to)
            return
        if not self.file_exact:
            self.file_align = lcm(self.file_align, to)
        self.end_aligns.append((to, file))

    def new_block(self) -> Block:
        b = Block(self)
        self.blocks.append(b)
        return b

    def pending(self, block: Block, start: int, end: int) -> bool:
        """True if a value in ``[start, end)`` of ``block`` is still to be filled in after layout."""
        return any(f.block is block and f.at < end and f.at + f.width > start for f in self.fixups)

    def align_end_size(self, size: int) -> int:
        """Rounds ``size`` up to satisfy the region's ``@alignEnd`` rules."""
        if self.align_end > 1:
            size = -(-size // self.align_end) * self.align_end
        for _ in range(64):
            grown = size
            for n, file in self.end_aligns:
                origin = self.file_origin if file else 0
                grown += (n - (origin + grown) % n) % n
            if self.align_end > 1 and grown % self.align_end:
                grown = -(-grown // self.align_end) * self.align_end
            if grown == size:
                break
            size = grown
        return size

    def _unpadded_size(self) -> int:
        """The laid-out region's size, before end alignment."""
        return max(
            [
                self.min_size,
                *(
                    b.pos + len(b.data)
                    for b in self.blocks
                    if b.pos >= 0 and (len(b.data) > 0 or not b.kept)
                ),
            ],
            default=self.min_size,
        )

    def _fill_end(self, out: bytearray, end: int) -> None:
        """Writes the fills of the ``@alignEnd`` layers into the padding after ``end`` (innermost
        first, each from where the previous one ended; the fill index counts from its start)."""
        pos = end
        for n, file, fill in self.end_fills:
            origin = self.file_origin if file else 0
            nxt = min(len(out), pos + (n - (origin + pos) % n) % n)
            out[pos:nxt] = bytes(fill_byte(fill, i) for i in range(nxt - pos))
            pos = nxt

    def finish(self) -> bytearray:
        """Lays out, assembles and runs the fixups. Returns the region's bytes."""
        from .layout import layout_region

        layout_region(self)
        unpadded = self._unpadded_size()
        out = bytearray(self.align_end_size(unpadded))
        self._fill_end(out, unpadded)
        for b in self.blocks:
            if b.pos < 0:
                continue
            out[b.pos : b.pos + len(b.data)] = b.data
            for at, ln, prov in b.prov or ():
                self.provenance.append((b.pos + at, ln, prov))
        self.output = out

        def run(f: Fixup, allow_escalate: bool = False) -> None:
            try:
                f.run(out, f.block.pos + f.at)
            except UnresolvedRefError:
                if allow_escalate:
                    self.unresolved_fixups.append(f)
                    return
                raise
            except YaffleError as e:
                seal_path(e, f.path)
                raise

        for f in self.fixups:
            if f.phase == 0:
                run(f)
        self._resolve_refs(out)
        for f in self.fixups:
            if f.phase == 1:
                run(f, self.escalate)
        # content formulas: innermost struct first (an outer one may cover its bytes), then by phase
        for f in sorted((f for f in self.fixups if f.phase >= 2), key=lambda f: (-f.depth, f.phase)):
            run(f, self.escalate)
        return out

    def _resolve_refs(self, out: bytearray) -> None:
        """Points each ``@ref`` target at the same object if it is placed here, else at the first
        placed value with the same encoding (or escalates to the enclosing base)."""
        if not self.ref_resolves:
            return
        by_identity: dict[int, dict[str, tuple[int, int]]] = {}
        for s in self.ref_sites:
            if s.block.pos < 0 or s.value is None:
                continue
            a = s.block.pos + s.start
            ln = s.end - s.start
            m = by_identity.setdefault(id(s.value), {})
            if s.key not in m or a < m[s.key][0]:
                m[s.key] = (a, ln)
        by_encoding: dict[tuple[str, bytes], tuple[int, int]] | None = None

        def encoding_index() -> dict[tuple[str, bytes], tuple[int, int]]:
            nonlocal by_encoding
            if by_encoding is None:
                by_encoding = {}
                for s in self.ref_sites:
                    if s.block.pos < 0:
                        continue
                    a = s.block.pos + s.start
                    ln = s.end - s.start
                    k = (s.key, bytes(out[a : s.block.pos + s.end]))
                    if k not in by_encoding or a < by_encoding[k][0]:
                        by_encoding[k] = (a, ln)
            return by_encoding

        for u in self.ref_resolves:
            try:
                hit: tuple[int, int] | None = None
                if u.value is not None:
                    hit = by_identity.get(id(u.value), {}).get(u.key)
                if hit is None:
                    enc = u.encoding if u.encoding is not None or u.encode is None else u.encode()
                    hit = encoding_index().get((u.key, bytes(enc)))
                if hit is None:
                    if self.escalate:
                        self.unresolved_refs.append(u)
                        continue
                    raise YaffleError("REF", "no equal value is placed in this base for a @ref pointer")
                base = u.base.block.pos + u.base.at if u.base is not None else 0
                u.target.resolved = True
                u.target.resolved_pos = hit[0] - base
                u.target.resolved_size = hit[1]
            except YaffleError as e:
                seal_path(e, u.path)
                raise


def write_offset(out: bytearray, at: int, kind: str, le: bool, value: int, null_value: int | None) -> None:
    if null_value is not None and value == null_value:
        fail("DERIVE", f"pointer offset {value} equals the null value")
    info = PRIMS[kind]
    if not info.signed and value < 0:
        fail("RANGE", f"negative offset {value} for {kind}")
    out[at : at + info.size] = pack_prim(kind, check_prim(value, kind, "pointer"), le)


_P16 = (STRUCTS[("u16", False)].pack, STRUCTS[("u16", True)].pack)
_P32 = (STRUCTS[("u32", False)].pack, STRUCTS[("u32", True)].pack)
_P64 = (STRUCTS[("u64", False)].pack, STRUCTS[("u64", True)].pack)
_BYTES_LIKE = (bytes, bytearray, memoryview)


# ── the writer used by generated code ─────────────────────────────────────────


class Writer:
    """Encodes values into blocks of the current region. Generated writers call its methods."""

    def __init__(self, region: Region) -> None:
        #: Current block (inline bytes go here).
        self.b: Block = region.root
        #: Current base region.
        self.region: Region = region
        self.root_region: Region = region
        #: Struct nesting depth (orders content fixups).
        self.depth = 0
        self.index = -1
        self.count = -1
        #: The innermost open ``@size`` window of the current region.
        self.window: SizeWindow | None = None
        #: The path frames of the structs being written (fixups snapshot them for errors).
        self.frames: list[Sequence[PathSegment]] = []
        # View commits (commit.py): where values were in the original, for sticky layout and
        # provenance. Positions are relative to ``origin_base`` (the current base's original).
        self.origin: Callable[[Any], tuple[int, int] | None] | None = None
        self.slot_origin: Callable[[Any, builtins.str], tuple[int, int] | None] | None = None
        self.region_origin: Callable[[Any], tuple[int, int, int] | None] | None = None
        self.provenance: Callable[[Any], tuple[Any, int] | None] | None = None
        self.origin_base = 0
        # Fields rebuilt by ``from`` streams, per value (by identity; the value is kept alive).
        self._records: dict[int, tuple[Any, dict[builtins.str, Any]]] = {}

    def enter(self, frame: Sequence[PathSegment]) -> None:
        """Enters a struct writer; ``frame`` holds its current field and indices."""
        self.frames.append(frame)
        self.depth += 1

    def leave(self) -> None:
        self.frames.pop()
        self.depth -= 1

    def path(self) -> list[PathSegment]:
        """The current path from the root (snapshot)."""
        return [s for frame in self.frames for s in clean_path(frame)]

    @property
    def offset(self) -> int:
        """Offset of the next byte within the current block."""
        return len(self.b.data)

    @property
    def position(self) -> int:
        """``$offset`` on write: the base-relative position (exact in a region's own block and in a
        fixed placement, whose start is known before layout)."""
        b = self.b
        if b.pos < 0 and b.fixed_at is None:
            # a target the layout places: its start isn't known while it is encoded (M2)
            fail("DERIVE", "$offset depends on the layout and is not known while encoding")
        start = b.pos if b.pos >= 0 else b.fixed_at
        assert start is not None
        return start + len(b.data)

    def mark(self) -> Mark:
        return Mark(self.b, len(self.b.data))

    def extent(self) -> Extent:
        return Extent(self.b, len(self.b.data))

    def region_extent(self) -> Extent:
        return RegionExtent(self.region)

    def close(self, e: Extent) -> None:
        e.end = len(self.b.data)

    def set_pre_encoded(self, e: Extent, data: Any) -> None:
        """Records pre-encoded bytes for a variable-width ``@size`` field before emission."""
        e.pre_encoded = bytes(data) if not isinstance(data, builtins.bytes) else data

    def rebind_extent(self, e: Extent, start: int, end: int | None = None) -> None:
        """Rebinds an extent after pre-encoded bytes are emitted into the current block."""
        e.block = self.b
        e.start = start
        e.end = len(self.b.data) if end is None else end
        e.pre_encoded = None

    def anchor_extent(self, e: Extent) -> None:
        """Starts a pending extent where the placed content is written now (the placeable's
        block), so a size layer inside that measures the field sees the bytes written so far."""
        e.block = self.b
        e.start = len(self.b.data)

    def bind_extent(self, e: Extent, p: Placeable, empty_is_null: builtins.bool = False) -> None:
        """Binds the extent of a placed field (created before its content) to its placeable."""
        # A shared target (written once) keeps the layer sizes recorded when it was written.
        if p.extent is not None and p.extent is not e and not e.stages:
            e.stages = p.extent.stages
        if p.extent is None:
            p.extent = e
        e.placeable = p
        e.block = p.block
        e.start = 0
        e.end = len(p.block.data)
        e.empty_is_null = empty_is_null

    # ── primitives (validated) ──────────────────────────────────────────────

    def prim(self, kind: builtins.str, v: Any, le: builtins.bool) -> None:
        info = PRIMS[kind]
        if info.float or type(v) is not int or v < info.lo or v > info.hi:
            v = check_prim(v, kind)
        self.b.data += pack_prim(kind, v, le)

    # u8, u16, u32 and u64 are the common cases: validated and packed without lookups.

    def u8(self, v: Any) -> None:
        if type(v) is not int or v < 0 or v > 255:
            v = check_prim(v, "u8")
        self.b.data.append(v)

    def u16(self, v: Any, le: builtins.bool) -> None:
        if type(v) is not int or v < 0 or v > 0xFFFF:
            v = check_prim(v, "u16")
        self.b.data += _P16[le](v)

    def u32(self, v: Any, le: builtins.bool) -> None:
        if type(v) is not int or v < 0 or v > 0xFFFFFFFF:
            v = check_prim(v, "u32")
        self.b.data += _P32[le](v)

    def u64(self, v: Any, le: builtins.bool) -> None:
        if type(v) is not int or v < 0 or v > 0xFFFFFFFFFFFFFFFF:
            v = check_prim(v, "u64")
        self.b.data += _P64[le](v)

    def dyn_int(
        self, width: int, signed: builtins.bool, v: Any, le: builtins.bool, what: builtins.str = "integer"
    ) -> None:
        val = check_dyn_int(v, width, signed, what)
        self.b.data += pack_dyn_int(width, signed, val, le)

    def bool(self, v: Any) -> None:
        if not isinstance(v, bool):
            fail("INPUT", f"expected a boolean, got {describe(v)}")
        self.b.data.append(1 if v else 0)

    # ── bytes and strings ───────────────────────────────────────────────────

    def bytes(self, v: Any) -> None:
        if not isinstance(v, _BYTES_LIKE):
            fail("INPUT", f"expected bytes, got {describe(v)}")
        self.raw(v)

    def bytes_n(self, v: Any, n: int) -> None:
        """``u8 x[n]``: exactly ``n`` bytes (other lengths would read back differently)."""
        if not isinstance(v, _BYTES_LIKE):
            fail("INPUT", f"expected bytes, got {describe(v)}")
        if len(v) != n:
            fail("DERIVE", f"{len(v)} bytes given, the length expression says {n}")
        self.raw(v)

    def raw(self, v: Any) -> None:
        """Bytes known to be valid. View commits note where unchanged source bytes go."""
        if self.provenance is not None and self.region is self.root_region:
            prov = self.provenance(v)
            if prov is not None:
                b = self.b
                if b.prov is None:
                    b.prov = []
                b.prov.append((len(b.data), len(v), prov))
        self.b.data += v

    def bytes_until(self, v: Any, term: int) -> None:
        """Bytes followed by a terminator byte (which must not occur inside)."""
        if not isinstance(v, _BYTES_LIKE):
            fail("INPUT", f"expected bytes, got {describe(v)}")
        t = term & 0xFF
        if t in bytes(v):
            fail("INPUT", f"the bytes contain the terminator 0x{t:x}")
        self.b.data += v
        self.b.data.append(t)

    def str(
        self,
        v: Any,
        unit: int,
        enc: builtins.str,
        le: builtins.bool,
        mode: builtins.str,
        n: int = 0,
        exact: builtins.bool = False,
        term: int = 0,
    ) -> None:
        """Text: ``count`` pads with NUL units up to ``n``, ``until`` appends ``term`` unit. An
        ``exact`` counted string (or non-zero ``term``) may contain NULs."""
        allow_nul = exact or (mode == "until" and term != 0)
        data = encode_string(v, enc, le, allow_nul)
        if mode == "count":
            if len(data) > n * unit:
                fail("INPUT", f"string of {len(data) // unit} units exceeds the length {n}")
            self.b.data += data + bytes(n * unit - len(data))
        elif mode == "until":
            if (
                isinstance(term, bool)
                or not isinstance(term, int)
                or term < 0
                or term >= (1 << (unit * 8))
            ):
                fail("RANGE", f"invalid string terminator {term}")
            if find_unit(data, 0, len(data) // unit, unit, term, le) >= 0:
                fail("INPUT", f"string contains the terminator code unit 0x{term:x}")
            self.b.data += data + term.to_bytes(unit, "little" if le else "big")
        else:
            self.b.data += data

    def extern(self, host: Any, value: Any, args: Sequence[Any], fixed_size: int) -> None:
        """Writes an extern type through its host ``write``."""
        self.b.data += _call_extern_write(host, value, args, fixed_size)

    # ── padding ─────────────────────────────────────────────────────────────

    def pad(self, n: int, fill: Fill) -> None:
        if isinstance(n, bool) or not isinstance(n, int) or n < 0:
            fail("RANGE", f"invalid padding length {n}")
        self.b.fill(n, fill)

    def _known_start(self) -> int | None:
        """The current block's base-relative start if it is known before layout."""
        b = self.b
        return 0 if b is self.region.root else b.fixed_at

    def align(self, to: int, fill: Fill, file: builtins.bool = False) -> None:
        """Pads until ``(position - origin) % to == 0``, where the origin is the base, or with
        ``file`` the start of the byte space. In a block whose start comes from layout, the block's
        start is aligned instead."""
        if isinstance(to, bool) or not isinstance(to, int) or to <= 0:
            fail("RANGE", f"invalid alignment {to}")
        b = self.b
        region = self.region
        known = self._known_start()
        if known is None:
            b.align = lcm(b.align, to)
            known = 0
        origin = 0
        if file:
            origin = region.file_origin
            if not region.file_exact:
                region.file_align = lcm(region.file_align, to)
        rel = origin + known + len(b.data)
        b.fill((to - rel % to) % to, fill)

    def _file_position(self) -> tuple[int, builtins.bool]:
        """The next byte's position in the byte space, and whether it is exact (a block whose
        start comes from layout is assumed to start at a multiple of the alignments it needs)."""
        region = self.region
        known = self._known_start()
        if known is None:
            return region.file_origin + len(self.b.data), False
        return region.file_origin + known + len(self.b.data), region.file_exact

    def open_window(self) -> SizeWindow:
        """Opens a ``size(n)`` window at the current offset (``$end`` inside it is its end)."""
        self.window = SizeWindow(self.b, len(self.b.data), self.window)
        return self.window

    def end_at(self) -> Callable[[], int]:
        """``$end`` on write, as a function evaluated after layout: the end of the innermost
        ``@size`` window open now, else of the current region (both base-relative)."""
        win = self.window
        region = self.region

        def end() -> int:
            if win is not None and win.size is not None:
                return max(win.block.pos, 0) + win.at + win.size
            return len(region.output) if region.output is not None else len(region.root.data)

        return end

    def size_window(
        self,
        start: int,
        n: int,
        win: SizeWindow | None = None,
        fills: builtins.bool = False,
        fill: Fill = 0,
    ) -> None:
        """Closes a ``size(n)`` window opened at ``start`` (and ``win``, if it was opened with
        ``open_window``): longer is DERIVE, shorter is padded with ``fill``, unless the content
        ``fills`` the window (reads to its end), then shorter is DERIVE too."""
        if win is not None:
            win.size = n
            self.window = win.outer
        if isinstance(n, bool) or not isinstance(n, int) or n < 0:
            fail("RANGE", f"invalid size {n}")
        used = len(self.b.data) - start
        if used > n:
            fail("DERIVE", f"content of {used} bytes does not fit size {n}")
        if fills and used < n:
            fail("DERIVE", f"content of {used} bytes reads to the end of its window: shorter than size {n}")
        self.b.fill(n - used, fill)

    # ── fixups ──────────────────────────────────────────────────────────────

    def _fixup(self, size: int, phase: int, run: Callable[[bytearray, int], None]) -> None:
        """Reserves ``size`` bytes whose content ``run(out, at)`` writes after layout."""
        block = self.b
        at = len(block.data)
        block.data += bytes(size)
        self.region.fixups.append(Fixup(block, at, phase, self.depth, self.path(), run, size))

    def defer_prim(self, kind: builtins.str, le: builtins.bool, compute: Callable[[], Any], phase: int = 0) -> None:
        """A primitive whose value is computed after layout."""
        size = PRIMS[kind].size

        def run(out: bytearray, a: int) -> None:
            out[a : a + size] = pack_prim(kind, check_prim(compute(), kind), le)

        self._fixup(size, phase, run)

    def defer_dyn_int(
        self,
        width: int,
        signed: builtins.bool,
        le: builtins.bool,
        compute: Callable[[], Any],
        phase: int = 0,
        what: builtins.str = "integer",
    ) -> None:
        """A dynamic-width integer whose value is computed after layout."""
        if isinstance(width, bool) or not isinstance(width, int) or width < 0 or width > 8:
            fail("RANGE", f"dynamic integer width {width} must be in 0..8")

        def run(out: bytearray, a: int) -> None:
            out[a : a + width] = pack_dyn_int(
                width, signed, check_dyn_int(compute(), width, signed, what), le
            )

        self._fixup(width, phase, run)

    def defer_extern(
        self,
        host: Any,
        args: Sequence[Any],
        fixed_size: int,
        compute: Callable[[], Any],
        phase: int = 0,
    ) -> None:
        """A fixed-size extern value whose value is computed after layout."""
        if isinstance(fixed_size, bool) or not isinstance(fixed_size, int) or fixed_size < 0:
            fail("DERIVE", "deferred extern type requires a fixed size")

        def run(out: bytearray, a: int) -> None:
            out[a : a + fixed_size] = _call_extern_write(host, compute(), args, fixed_size)

        self._fixup(fixed_size, phase, run)

    def defer_bytes(self, n: int, compute: Callable[[], Any], phase: int = 0) -> None:
        """``n`` bytes whose content is computed after layout."""

        def run(out: bytearray, a: int) -> None:
            v = compute()
            if len(v) != n:
                fail("DERIVE", f"derived bytes have length {len(v)}, expected {n}")
            out[a : a + n] = v

        self._fixup(n, phase, run)

    def defer_check(self, check: Callable[[], Any], phase: int = 0) -> None:
        """A check evaluated after layout (e.g. read-side placement offsets must match)."""
        self._fixup(0, phase, lambda out, a: check())

    def defer_check_late(self, check: Callable[[], Any]) -> None:
        """A check evaluated once the whole output is laid out (a check inside a codec's region
        that reads sizes of the layers around the codec)."""
        root = self.root_region
        root.fixups.append(Fixup(root.root, 0, 2, self.depth, self.path(), lambda out, a: check()))

    # ── targets ─────────────────────────────────────────────────────────────

    def _placeable(
        self, value: Any, key: Any, name: builtins.str, constraint: tuple[int, int] | None, fixed: int | None
    ) -> tuple[Placeable, builtins.bool]:
        """The placeable of a pointer target and whether it is new: identical objects with the
        same type key share one."""
        if not _shareable(value):
            return Placeable(self.region.new_block(), name, constraint, fixed), True
        entry = self.region.identity.setdefault(id(value), (value, {}))
        hit = entry[1].get(key)
        if hit is not None:
            return hit, False
        p = entry[1][key] = Placeable(self.region.new_block(), name, constraint, fixed)
        return p, True

    def _shared_place(
        self,
        value: Any,
        key: Any,
        name: builtins.str,
        constraint: tuple[int, int] | None,
        fixed: int | None,
        trailer: int | None = None,
    ) -> tuple[Placeable, builtins.bool]:
        """An ``at`` field's placeable: the target already placed for the same object under the
        same type key (unless fixed elsewhere), or a new one (registered for later sharing).
        Returns the placeable and whether it is new."""
        entry = None
        if key is not None and _shareable(value):
            entry = self.region.identity.setdefault(id(value), (value, {}))
            hit = entry[1].get(key)
            if hit is not None:
                if isinstance(hit.block, AnchorBlock):
                    if trailer is None:
                        if fixed is not None:
                            h, at = hit, fixed

                            def check() -> None:
                                if h.block.pos != at:
                                    fail("OVERLAP", f"{h.name} is at 0x{h.block.pos:x}, not at 0x{at:x}")

                            self.defer_check(check)
                        return hit, False
                    entry = None
                elif hit.fixed == fixed and hit.trailer == trailer:
                    return hit, False
                else:
                    entry = None
        p = Placeable(self.region.new_block(), name, constraint, fixed, trailer)
        if entry is not None:
            entry[1][key] = p
        return p, True

    def record(self, owner: Any, name: builtins.str, value: Any) -> None:
        """Remembers what was written for ``owner``'s field ``name``, rebuilt by a ``from`` stream."""
        if owner is None:
            return
        entry = self._records.setdefault(id(owner), (owner, {}))
        entry[1][name] = value

    def written(self, owner: Any, name: builtins.str, attr: builtins.str) -> Any:
        """The value written for ``owner``'s field ``name`` that a ``from`` stream rebuilt (a
        formula of another struct reads it once written); the value's own attribute ``attr``
        when it wasn't written."""
        entry = self._records.get(id(owner))
        if entry is not None and entry[0] is owner and name in entry[1]:
            return entry[1][name]
        v = getattr(owner, attr, None)
        if v is None:
            fail("DERIVE", f"'{name}' is rebuilt when its struct is written, and isn't written")
        return v

    def anchor(self, value: Any, key: Any, name: builtins.str) -> None:
        """Records an inline struct value written here, so pointers and ``at`` fields whose value
        is the same object point at it instead of writing a copy (and a struct that is its own
        target doesn't recurse)."""
        if not _shareable(value):
            return
        entry = self.region.identity.setdefault(id(value), (value, {}))
        if key not in entry[1]:
            entry[1][key] = Placeable(AnchorBlock(self.region, self.mark()), name)

    def _begin_fill(self, p: Placeable, value: Any, owner: Any) -> tuple[Block, int, int]:
        """Switches to a new placeable's block; returns the block, index and count to restore."""
        self._note_origin(p, value, owner)
        self.region.placeables.append(p)
        saved = (self.b, self.index, self.count)
        self.b = p.block
        self.index = -1
        self.count = -1
        return saved

    def _note_origin(self, p: Placeable, value: Any, owner: Any) -> None:
        """View commits: where the target was in the original (sticky layout keeps it there)."""
        sticky = self.region.sticky
        if self.origin is None or sticky is None or sticky.orig_root_size is None:
            return
        o = self.origin(value)
        if o is None and owner is not None and self.slot_origin is not None:
            o = self.slot_origin(owner, p.name)
        if o is not None and o[0] >= self.origin_base:
            p.orig = o[0] - self.origin_base
            p.orig_size = o[1]

    def target(
        self,
        value: Any,
        key: Any,
        name: builtins.str,
        write: Callable[[], Any],
        constraint: tuple[int, int] | None = None,
        fixed: int | None = None,
        owner: Any = None,
    ) -> Placeable:
        """Places a pointer target."""
        p, new = self._placeable(value, key, name, constraint, fixed)
        if new:
            saved = self._begin_fill(p, value, owner)
            try:
                p.content = write()
            finally:
                self.b, self.index, self.count = saved
        return p

    async def target_async(
        self,
        value: Any,
        key: Any,
        name: builtins.str,
        write: Callable[[], Awaitable[Any]],
        constraint: tuple[int, int] | None = None,
        fixed: int | None = None,
        owner: Any = None,
    ) -> Placeable:
        p, new = self._placeable(value, key, name, constraint, fixed)
        if new:
            saved = self._begin_fill(p, value, owner)
            try:
                p.content = await write()
            finally:
                self.b, self.index, self.count = saved
        return p

    def place(
        self,
        name: builtins.str,
        value: Any,
        write: Callable[[], Any],
        constraint: tuple[int, int] | None = None,
        fixed: int | None = None,
        owner: Any = None,
        key: Any = None,
        min_offset: int | None = None,
        trailer: int | None = None,
    ) -> Placeable:
        """Places an ``at`` field's value. With a type ``key``, an object value already placed
        under that key (by an ``at`` field or a pointer) is the same target, written once, unless
        the two are fixed at different offsets."""
        p, new = self._shared_place(value, key, name, constraint, fixed, trailer)
        if not new:
            return p
        p.min = min_offset
        saved = self._begin_fill(p, value, owner)
        try:
            p.content = write()
        finally:
            self.b, self.index, self.count = saved
        return p

    async def place_async(
        self,
        name: builtins.str,
        value: Any,
        write: Callable[[], Awaitable[Any]],
        constraint: tuple[int, int] | None = None,
        fixed: int | None = None,
        owner: Any = None,
        key: Any = None,
        min_offset: int | None = None,
        trailer: int | None = None,
    ) -> Placeable:
        p, new = self._shared_place(value, key, name, constraint, fixed, trailer)
        if not new:
            return p
        p.min = min_offset
        saved = self._begin_fill(p, value, owner)
        try:
            p.content = await write()
        finally:
            self.b, self.index, self.count = saved
        return p

    def ref_target(
        self,
        key: builtins.str,
        value: Any,
        name: builtins.str,
        encode: Callable[[], Any],
    ) -> RefTarget:
        """Creates a ``@ref`` placement target resolved after layout to the first placed value in
        this base (or an enclosing base) matching identity or encoded bytes."""
        t = RefTarget(self.region, name, self.region.escalate)
        is_obj = _shareable(value)
        self.region.ref_resolves.append(
            RefResolve(
                target=t,
                key=key,
                path=self.path(),
                value=value if is_obj else None,
                encode=encode if is_obj else None,
                encoding=None if is_obj else encode(),
                base=None,
            )
        )
        return t

    def ref_site(self, key: builtins.str, start: int, value: Any = None) -> None:
        """Registers an encoded value as a possible ``@ref`` target."""
        self.region.ref_sites.append(
            RefSite(key, self.b, start, len(self.b.data), value if _shareable(value) else None)
        )

    # ── regions ─────────────────────────────────────────────────────────────

    def _enter_region(
        self, layout: Sequence[Any] | None, value: Any, file_at: tuple[int, builtins.bool] | None = None
    ) -> Callable[[], None]:
        """Makes a nested region current; returns the function that leaves it."""
        from .layout import StickyPolicy

        region = Region(layout)
        if file_at is not None:
            region.file_origin, region.file_exact = file_at
        outer_sticky = self.region.sticky
        save_base = self.origin_base
        if outer_sticky is not None:
            # View commits: a nested base keeps its own original layout where it can.
            o = self.region_origin(value) if value is not None and self.region_origin is not None else None
            if o is not None:
                region.sticky = StickyPolicy(outer_sticky.grow, o[1], o[2])
                self.origin_base = o[0]
            else:
                region.sticky = StickyPolicy(outer_sticky.grow, None)
        save_b, save_r, save_index, save_count, save_window = (
            self.b,
            self.region,
            self.index,
            self.count,
            self.window,
        )
        self.region = region
        self.b = region.root
        self.index = -1
        self.count = -1
        self.window = None

        def leave() -> None:
            self.region = save_r
            self.b = save_b
            self.index = save_index
            self.count = save_count
            self.window = save_window
            self.origin_base = save_base

        return leave

    def sub_region(self, layout: Sequence[Any] | None, write: Callable[[], Any]) -> bytearray:
        """Encodes a nested region (a codec's decoded side, a standalone encoding)."""
        leave = self._enter_region(layout, None)
        region = self.region
        try:
            _attach(region, write())
            return region.finish()
        finally:
            leave()

    async def sub_region_async(self, layout: Sequence[Any] | None, write: Callable[[], Awaitable[Any]]) -> bytearray:
        leave = self._enter_region(layout, None)
        region = self.region
        try:
            _attach(region, await write())
            return region.finish()
        finally:
            leave()

    def encode_alone(self, write: Callable[[], Any]) -> bytearray:
        """Encodes a value standalone (its plain encoding as a fresh region)."""
        return self.sub_region(None, write)

    def base(self, layout: Sequence[Any] | None, write: Callable[[], Any], value: Any = None) -> None:
        """Writes a ``@base`` struct inline: its region is laid out on its own, then appended."""
        leave = self._enter_region(layout, value, self._file_position())
        region = self.region
        region.escalate = True
        try:
            region.attach_root(write())
            out = region.finish()
        finally:
            leave()
        self._place_base(region, out)

    async def base_async(self, layout: Sequence[Any] | None, write: Callable[[], Awaitable[Any]], value: Any = None) -> None:
        leave = self._enter_region(layout, value, self._file_position())
        region = self.region
        region.escalate = True
        try:
            region.attach_root(await write())
            out = region.finish()
        finally:
            leave()
        self._place_base(region, out)

    def _place_base(self, region: Region, out: bytearray) -> None:
        block = self.b
        at = len(block.data)
        if region.file_align > 1:
            # Alignments from the file start inside assumed this block starts at a multiple of
            # them (its position comes from layout).
            if block is not self.region.root and block.fixed_at is None:
                block.align = lcm(block.align, region.file_align)
            if not self.region.file_exact:
                self.region.file_align = lcm(self.region.file_align, region.file_align)
        self.raw(out)
        # `@ref`s and dependent fixups the nested base could not resolve escalate here.
        for u in region.unresolved_refs:
            inner = u.base.block.pos + u.base.at if u.base is not None else 0
            u.target.escalate = self.region.escalate
            self.region.ref_resolves.append(dataclasses.replace(u, base=Mark(block, at + inner)))
        for f in region.unresolved_fixups:
            self.region.fixups.append(
                Fixup(
                    block,
                    at + f.block.pos + f.at,
                    1 if f.phase < 2 else f.phase,
                    f.depth,
                    f.path,
                    f.run,
                    f.width,
                )
            )


def _call_extern_write(host: Any, value: Any, args: Sequence[Any], fixed_size: int) -> builtins.bytes:
    try:
        out = host.write(value, *args)
    except YaffleError:
        raise
    except Exception as e:
        fail("CODEC", f"extern type write() failed: {e}")
    if not isinstance(out, _BYTES_LIKE):
        fail("INPUT", "extern type write() must return bytes")
    if fixed_size >= 0 and len(out) != fixed_size:
        fail("DERIVE", f"extern type wrote {len(out)} bytes, its fixed size is {fixed_size}")
    return bytes(out) if not isinstance(out, builtins.bytes) else out


def _attach(region: Region, entry: Any) -> None:
    """Sets the structure of a nested region from what its writer returned."""
    if isinstance(entry, LStruct):
        region.lroot = entry
    elif entry is not None:
        s = LStruct()
        s.set("$", entry)
        region.lroot = s
