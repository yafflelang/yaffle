"""The read context (docs/IR.md §2.1) used by generated readers.

Position, base, region end, array index and strict flag over a byte buffer, plus primitive,
string, padding, target and union readers. Positions are absolute within the buffer; ``base`` and
``end`` too.
"""

from __future__ import annotations

import builtins
import struct
from typing import Any, Awaitable, Callable, NoReturn, Sequence, TypeVar

from .errors import ErrorCode, YaffleError, host_error
from .prim import PRIMS, read_prim
from .strings import decode_string, find_unit

__all__ = ["Reader"]

T = TypeVar("T")

#: Padding fill: a byte value, or a function of the byte's index within the padding run.
Fill = Any


def fill_byte(fill: Fill, i: int) -> int:
    if isinstance(fill, int):
        return fill & 0xFF
    return int(fill(i)) & 0xFF


def _unpackers(fmt: str) -> tuple[Callable[..., tuple[Any, ...]], Callable[..., tuple[Any, ...]]]:
    """(big-endian, little-endian) ``unpack_from``, indexable by a bool ``le``."""
    return (struct.Struct(">" + fmt).unpack_from, struct.Struct("<" + fmt).unpack_from)


_U16 = _unpackers("H")
_I16 = _unpackers("h")
_U32 = _unpackers("I")
_I32 = _unpackers("i")
_U64 = _unpackers("Q")
_I64 = _unpackers("q")
_F16 = _unpackers("e")
_F32 = _unpackers("f")
_F64 = _unpackers("d")
_I8 = struct.Struct("b").unpack_from


class Reader:
    """Reads one region of bytes. Generated readers call its methods; the primitive readers are
    written out one by one because they are the hot path of every parse."""

    __slots__ = (
        "buf",
        "size",
        "pos",
        "base",
        "end",
        "index",
        "array_count",
        "strict",
        "max_end",
        "into",
        "inline_end",
        "last_target_end",
        "ident",
        "ident_end",
        "in_progress",
        "outer",
        "on_inline",
        "union_inlines",
        "on_target",
        "shared",
        "frozen",
    )

    def __init__(self, buf: Any, strict: builtins.bool = False, outer: int | None = None) -> None:
        if isinstance(buf, memoryview):
            buf = builtins.bytes(buf)
        #: bytes, or a bytearray or mmap for views (slices of those are converted to bytes).
        self.buf: Any = buf
        self.frozen = isinstance(buf, builtins.bytes)
        self.size = len(buf)
        self.pos = 0
        self.base = 0
        self.end = len(buf)
        self.index = -1
        self.array_count = -1
        self.strict = strict
        #: Furthest position read inside the current base (a base struct consumes it all).
        self.max_end = 0
        #: Object a struct reader fills instead of a new one (identity registered first: cycles).
        self.into: Any = None
        #: Set by a base struct's scan: the end of its inline bytes (before its targets).
        self.inline_end = -1
        #: End position of the last target read with ``target()``.
        self.last_target_end = 0
        #: Target identity within this region: (address, type key) -> value, and its end.
        self.ident: dict[Any, Any] = {}
        self.ident_end: dict[Any, int] = {}
        self.in_progress: set[Any] = set()
        #: Offset reported for errors inside a decoded region (the encoded window outside).
        self.outer = outer
        #: Views: called with every inline struct value pointers can target that is read inside a
        #: union value (views read those whole), once the union matched, so a pointer followed
        #: later gets it. ``union_inlines`` collects them while a variant is read.
        self.on_inline: Callable[[Any, int, int, Any], None] | None = None
        self.union_inlines: list[tuple[Any, int, int, Any]] | None = None
        #: Views: called with every target read eagerly (inside union values) and its key, so a
        #: pointer to that address and type read elsewhere gets it.
        self.on_target: Callable[[Any, int, int, Any], None] | None = None
        #: Views: the value another reader of the view read at an address under a type key (a
        #: union value's inline struct, a target, a struct view) and its size, so a ``@ref``
        #: pointer read inside a union value is that value. With ``fill``, only a plain object
        #: a read may fill again.
        self.shared: Callable[[int, Any, builtins.bool], tuple[Any, int] | None] | None = None

    def _derived(self, data: Any, at: int) -> Reader:
        """A reader over a fresh byte space read for this one (a stream, a codec's output)."""
        r = Reader(data, self.strict, self.outer if self.outer is not None else at)
        r.into = self.into
        self.into = None
        return r

    def sub(self, data: Any) -> Reader:
        """A reader for a stream: base 0, end = length."""
        return self._derived(data, self.pos)

    def decoded(self, data: Any, at: int) -> Reader:
        """A reader over a codec's decoded output."""
        return self._derived(data, at)

    def take_into(self, cls: type[T]) -> T:
        """Called first by every generated struct reader: the pre-registered object, or a new one."""
        o = self.into
        if o is None:
            return cls.__new__(cls)
        self.into = None
        v: T = o
        return v

    def peek_bytes(self, start: int, end: int) -> builtins.bytes:
        """Bytes ``[start, end)`` (absolute) without moving ``pos``."""
        if start < 0 or end > self.size or start > end:
            self.fail("EOF", f"range [0x{start:x}, 0x{end:x}) is outside the data", start)
        out = self.buf[start:end]
        return out if self.frozen else builtins.bytes(out)

    # ── errors ──────────────────────────────────────────────────────────────

    def at(self, offset: int) -> int:
        """The offset errors report for ``offset`` (inside a decoded region: the region's)."""
        return self.outer if self.outer is not None else offset

    def fail(self, code: ErrorCode, detail: builtins.str, offset: int | None = None) -> NoReturn:
        raise YaffleError(code, detail, self.at(self.pos if offset is None else offset))

    def check_fail(self, message: builtins.str, offset: int) -> NoReturn:
        self.fail("CHECK", f"check failed: {message}", offset)

    def _eof(self, n: int) -> NoReturn:
        self.fail("EOF", f"need {n} bytes at 0x{self.pos:x}, region ends at 0x{self.end:x}")

    # ── windows ─────────────────────────────────────────────────────────────

    def window(self, n: int) -> int:
        """Narrows the region to ``n`` bytes from ``pos``; returns the previous end."""
        saved = self.end
        if not isinstance(n, int) or n < 0:
            self.fail("RANGE", f"invalid size {n}")
        if self.pos + n > saved:
            self.fail("EOF", f"size {n} at 0x{self.pos:x} exceeds the region end 0x{saved:x}")
        self.end = self.pos + n
        return saved

    def close_window(self, saved: int, strict: builtins.bool, fill: Fill = 0) -> None:
        """Skips the rest of the window (padding; strict: check fill) and restores the outer end."""
        left = self.end - self.pos
        if left > 0:
            self.pad(left, fill, strict)
        self.end = saved

    # ── integers and floats ─────────────────────────────────────────────────

    def u8(self) -> int:
        p = self.pos
        if p >= self.end:
            self._eof(1)
        self.pos = p + 1
        v: int = self.buf[p]
        return v

    def i8(self) -> int:
        p = self.pos
        if p >= self.end:
            self._eof(1)
        self.pos = p + 1
        v: int = _I8(self.buf, p)[0]
        return v

    def u16(self, le: builtins.bool) -> int:
        p = self.pos
        e = p + 2
        if e > self.end:
            self._eof(2)
        self.pos = e
        v: int = _U16[le](self.buf, p)[0]
        return v

    def i16(self, le: builtins.bool) -> int:
        p = self.pos
        e = p + 2
        if e > self.end:
            self._eof(2)
        self.pos = e
        v: int = _I16[le](self.buf, p)[0]
        return v

    def u32(self, le: builtins.bool) -> int:
        p = self.pos
        e = p + 4
        if e > self.end:
            self._eof(4)
        self.pos = e
        v: int = _U32[le](self.buf, p)[0]
        return v

    def i32(self, le: builtins.bool) -> int:
        p = self.pos
        e = p + 4
        if e > self.end:
            self._eof(4)
        self.pos = e
        v: int = _I32[le](self.buf, p)[0]
        return v

    def u64(self, le: builtins.bool) -> int:
        p = self.pos
        e = p + 8
        if e > self.end:
            self._eof(8)
        self.pos = e
        v: int = _U64[le](self.buf, p)[0]
        return v

    def i64(self, le: builtins.bool) -> int:
        p = self.pos
        e = p + 8
        if e > self.end:
            self._eof(8)
        self.pos = e
        v: int = _I64[le](self.buf, p)[0]
        return v

    def f16(self, le: builtins.bool) -> float:
        p = self.pos
        e = p + 2
        if e > self.end:
            self._eof(2)
        self.pos = e
        v: float = _F16[le](self.buf, p)[0]
        return v

    def f32(self, le: builtins.bool) -> float:
        p = self.pos
        e = p + 4
        if e > self.end:
            self._eof(4)
        self.pos = e
        v: float = _F32[le](self.buf, p)[0]
        return v

    def f64(self, le: builtins.bool) -> float:
        p = self.pos
        e = p + 8
        if e > self.end:
            self._eof(8)
        self.pos = e
        v: float = _F64[le](self.buf, p)[0]
        return v

    def u_n(self, size: int, le: builtins.bool) -> int:
        """Unsigned N-byte integer: u24, u40, u48, u56."""
        p = self.pos
        e = p + size
        if e > self.end:
            self._eof(size)
        self.pos = e
        return int.from_bytes(self.buf[p:e], "little" if le else "big")

    def i_n(self, size: int, le: builtins.bool) -> int:
        """Signed N-byte integer: i24, i40, i48, i56."""
        p = self.pos
        e = p + size
        if e > self.end:
            self._eof(size)
        self.pos = e
        return int.from_bytes(self.buf[p:e], "little" if le else "big", signed=True)

    def dyn_int(self, width: int, signed: builtins.bool, le: builtins.bool) -> int:
        """Dynamic-width integer (``0..8`` bytes)."""
        if isinstance(width, builtins.bool) or not isinstance(width, int) or width < 0 or width > 8:
            self.fail("RANGE", f"dynamic integer width {width} must be in 0..8")
        if width == 0:
            return 0
        p = self.pos
        e = p + width
        if e > self.end:
            self._eof(width)
        self.pos = e
        return int.from_bytes(self.buf[p:e], "little" if le else "big", signed=signed)

    def prim(self, kind: builtins.str, le: builtins.bool) -> int | float:
        """Any primitive."""
        size = PRIMS[kind].size
        p = self.pos
        if p + size > self.end:
            self._eof(size)
        self.pos = p + size
        return read_prim(self.buf, p, kind, le)

    def bool(self, strict: builtins.bool) -> builtins.bool:
        at = self.pos
        b = self.u8()
        if strict and b > 1:
            self.fail("CHECK", f"bool byte 0x{b:x} is not 0 or 1", at)
        return b != 0

    def count(self, v: int, unit: int = 1, what: builtins.str = "length") -> int:
        """A count read from the data: negative is RANGE; more than any region holds is EOF."""
        if v < 0:
            self.fail("RANGE", f"{what} {v} is negative")
        if v * max(unit, 1) > (1 << 53):
            self.fail("EOF", f"{what} {v} needs more than the {max(0, self.end - self.pos)} bytes left")
        return int(v)

    # ── bytes and strings ───────────────────────────────────────────────────

    def bytes(self, n: int) -> builtins.bytes:
        p = self.pos
        e = p + n
        if n < 0 or (n > 0 and e > self.end):
            self._eof(n)
        self.pos = e
        out = self.buf[p:e]
        return out if self.frozen else builtins.bytes(out)

    def bytes_until(self, term: int) -> builtins.bytes:
        """Bytes up to a terminator byte (consumed, not part of the value)."""
        i = self.buf.find(builtins.bytes((term & 0xFF,)), self.pos, self.end)
        if i < 0:
            self.fail("EOF", "terminator not found before the region end")
        out = self.buf[self.pos : i]
        self.pos = i + 1
        return out if self.frozen else builtins.bytes(out)

    def bytes_rest(self, reserve_end: int = 0) -> builtins.bytes:
        avail = self.end - self.pos
        if avail < reserve_end:
            self.fail("EOF", f"need {reserve_end} trailing bytes at 0x{self.pos:x}, only {avail} left")
        return self.bytes(avail - reserve_end)

    def str(
        self, n_units: int, unit: int, enc: builtins.str, le: builtins.bool, exact: builtins.bool = False
    ) -> builtins.str:
        """``n_units`` code units; the value stops at the first NUL unit unless ``exact``."""
        n = n_units * unit
        p = self.pos
        if p + n > self.end:
            self._eof(n)
        nul = -1 if exact else find_unit(self.buf, p, n_units, unit)
        s = decode_string(self.buf, p, n_units if nul < 0 else nul, enc, le, self.at(p))
        self.pos = p + n
        return s

    def _find_unit(self, unit: int, term: int = 0, le: builtins.bool = False) -> int:
        """Units before the next ``term`` unit (EOF if there is none in the region)."""
        i = find_unit(self.buf, self.pos, (self.end - self.pos) // unit, unit, term, le)
        if i < 0:
            self.fail("EOF", "terminator not found before the region end")
        return i

    def str_until(
        self, unit: int, enc: builtins.str, le: builtins.bool, term: int = 0
    ) -> builtins.str:
        """Delimited string: units up to code unit ``term`` (default 0 = NUL; consumed)."""
        s = self.str(self._find_unit(unit, term, le), unit, enc, le, term != 0)
        self.pos += unit
        return s

    def str_rest(
        self,
        unit: int,
        enc: builtins.str,
        le: builtins.bool,
        reserve_end: int = 0,
        exact: builtins.bool = False,
    ) -> builtins.str:
        """To the end of the region (leaving ``reserve_end`` bytes untouched)."""
        avail = self.end - self.pos
        if avail < reserve_end:
            self.fail("EOF", f"need {reserve_end} trailing bytes at 0x{self.pos:x}, only {avail} left")
        return self.str((avail - reserve_end) // unit, unit, enc, le, exact)

    # ── padding ─────────────────────────────────────────────────────────────

    def pad(self, n: int, fill: Fill, strict: builtins.bool) -> None:
        """Skips ``n`` padding bytes; in strict mode they must match the fill."""
        if not isinstance(n, int) or n < 0:
            self.fail("RANGE", f"invalid padding length {n}")
        p = self.pos
        if p + n > self.end:
            self._eof(n)
        if strict:
            self._check_fill(p, self.buf[p : p + n], fill, 0)
        self.pos = p + n

    def _check_fill(self, at: int, data: Any, fill: Fill, first: int) -> None:
        """Padding bytes ``data`` at ``at`` (byte ``first`` of their run) must match the fill."""
        for k, byte in enumerate(data):
            want = fill_byte(fill, first + k)
            if byte != want:
                self.fail("CHECK", f"padding byte 0x{byte:x} is not 0x{want:x}", at + k)

    def align(self, to: int, fill: Fill, strict: builtins.bool, file: builtins.bool = False) -> None:
        """Pads until ``(pos - origin) % to == 0``. The origin is the base, or with
        ``file`` the start of the byte space."""
        if not isinstance(to, int) or to <= 0:
            self.fail("RANGE", f"invalid alignment {to}")
        rel = self.pos - (0 if file else self.base)
        self.pad((to - rel % to) % to, fill, strict)

    # ── targets ─────────────────────────────────────────────────────────────
    #
    # A target is read at its address without moving ``pos``. The same address and type key give
    # the same value object within a region. Struct targets register their object before reading
    # it, so cycles resolve to it.

    def _known(self, k: Any, addr: int, ref: builtins.bool = False) -> Any:
        """The value already read at ``k`` (records where it ended)."""
        end = self.ident_end.get(k, addr)
        self.last_target_end = end
        if not ref and end > self.max_end:
            self.max_end = end
        return self.ident[k]

    def _check_addr(self, addr: int) -> None:
        # past the end: an EOF once the target reads a byte there (an empty one may sit anywhere)
        if not isinstance(addr, int) or addr < 0:
            self.fail("EOF", f"target address 0x{addr:x} is outside the data")

    def _target_failed(self, addr: int, saved: tuple[int, int, int, int], e: BaseException) -> None:
        """Past the end of the data, an EOF inside a target is the target's own error."""
        if isinstance(e, YaffleError) and e.code == "EOF" and addr > self.size:
            self.pos = saved[0]
            self.fail("EOF", f"target address 0x{addr:x} is outside the data")

    def target_end(self, addr: int) -> int:
        """The end a target at ``addr`` is read against: a target at or past the ``@size`` windows
        being read (where the writer lays them out) is bounded by the byte space, one inside them
        by the window."""
        return self.size if self.end < self.size and addr >= self.end else self.end

    def _move(self, addr: int) -> tuple[int, int, int, int]:
        """Moves to a target's address; returns the position, index, count and end to restore."""
        saved = (self.pos, self.index, self.array_count, self.end)
        self.end = self.target_end(addr)
        self.pos = addr
        self.index = -1
        self.array_count = -1
        return saved

    def _read_end(self, k: Any, ref: builtins.bool = False) -> None:
        """Records where the target at ``k`` ended."""
        if self.on_target is not None:
            self.on_target(self.ident.get(k), k[0], self.pos - k[0], k[1])
        self.ident_end[k] = self.pos
        self.last_target_end = self.pos
        if not ref and self.pos > self.max_end:
            self.max_end = self.pos

    def _begin(self, addr: int, key: Any) -> tuple[Any, tuple[int, int, int, int]]:
        k = (addr, key)
        self._check_addr(addr)
        if k in self.in_progress:
            self.fail("CHECK", f"pointer cycle at 0x{addr:x}")
        self.in_progress.add(k)
        return k, self._move(addr)

    def _end(self, k: Any, saved: tuple[int, int, int, int]) -> None:
        self.in_progress.discard(k)
        self.pos, self.index, self.array_count, self.end = saved

    def target(
        self, addr: int, key: Any, read: Callable[[], T], ref: builtins.bool = False
    ) -> T:
        """Reads a pointer or ``at`` target at ``addr``."""
        if (addr, key) in self.ident:
            v: T = self._known((addr, key), addr, ref)
            return v
        save_max = self.max_end
        k, saved = self._begin(addr, key)
        try:
            v = self.ident[k] = read()
            self._read_end(k, ref)
            return v
        except YaffleError as e:
            self._target_failed(addr, saved, e)
            raise
        finally:
            self._end(k, saved)
            if ref:
                self.max_end = save_max

    async def target_async(
        self, addr: int, key: Any, read: Callable[[], Awaitable[T]], ref: builtins.bool = False
    ) -> T:
        if (addr, key) in self.ident:
            v: T = self._known((addr, key), addr, ref)
            return v
        save_max = self.max_end
        k, saved = self._begin(addr, key)
        try:
            v = self.ident[k] = await read()
            self._read_end(k, ref)
            return v
        except YaffleError as e:
            self._target_failed(addr, saved, e)
            raise
        finally:
            self._end(k, saved)
            if ref:
                self.max_end = save_max

    def _begin_struct(
        self, addr: int, key: Any, cls: Any
    ) -> tuple[Any, tuple[int, int, int, int]]:
        self._check_addr(addr)
        k = (addr, key)
        obj = self.ident[k] = cls.__new__(cls)
        self.ident_end[k] = addr
        saved = self._move(addr)
        self.into = obj
        return k, saved

    def target_struct(
        self, addr: int, key: Any, read: Callable[[], T], cls: Any, ref: builtins.bool = False
    ) -> T:
        """A struct target: its object is registered before its contents are read."""
        if self.ident.get((addr, key)) is not None or (ref and self._shared_ref(addr, key)):
            v: T = self._known((addr, key), addr, ref)
            return v
        save_max = self.max_end
        k, saved = self._begin_struct(addr, key, cls)
        try:
            v = read()
            self._read_end(k, ref)
            return v
        except BaseException as e:
            del self.ident[k]
            self._target_failed(addr, saved, e)
            raise
        finally:
            self.into = None
            self.pos, self.index, self.array_count, self.end = saved
            if ref:
                self.max_end = save_max

    async def target_struct_async(
        self,
        addr: int,
        key: Any,
        read: Callable[[], Awaitable[T]],
        cls: Any,
        ref: builtins.bool = False,
    ) -> T:
        if self.ident.get((addr, key)) is not None or (ref and self._shared_ref(addr, key)):
            v: T = self._known((addr, key), addr, ref)
            return v
        save_max = self.max_end
        k, saved = self._begin_struct(addr, key, cls)
        try:
            v = await read()
            self._read_end(k, ref)
            return v
        except BaseException as e:
            del self.ident[k]
            self._target_failed(addr, saved, e)
            raise
        finally:
            self.into = None
            self.pos, self.index, self.array_count, self.end = saved
            if ref:
                self.max_end = save_max

    def _shared_ref(self, addr: int, key: Any) -> builtins.bool:
        """A ``@ref`` target another reader of the view read (see ``shared``), now known here."""
        hit = self.shared(addr, key, False) if self.shared is not None else None
        if hit is None:
            return False
        self.ident[(addr, key)] = hit[0]
        self.ident_end[(addr, key)] = addr + hit[1]
        return True

    def _inline_object(self, key: Any, cls: Any) -> None:
        """The object of an inline struct of a type pointers can target: one per (address, type)."""
        k = (self.pos, key)
        obj = self.ident.get(k)
        if obj is None:
            # views: a target another reader read here first (a pointer before the value)
            hit = self.shared(self.pos, key, True) if self.shared is not None else None
            obj = self.ident[k] = hit[0] if hit is not None and isinstance(hit[0], cls) else cls.__new__(cls)
        self.into = obj

    def inline(self, key: Any, read: Callable[[], T], cls: Any) -> T:
        start = self.pos
        self._inline_object(key, cls)
        try:
            v = read()
            if self.on_inline is not None and self.union_inlines is not None:
                self.union_inlines.append((v, start, self.pos - start, key))
            return v
        finally:
            self.into = None

    async def inline_async(self, key: Any, read: Callable[[], Awaitable[T]], cls: Any) -> T:
        start = self.pos
        self._inline_object(key, cls)
        try:
            v = await read()
            if self.on_inline is not None and self.union_inlines is not None:
                self.union_inlines.append((v, start, self.pos - start, key))
            return v
        finally:
            self.into = None

    def peek(self, delta: int, read: Callable[[], T]) -> T:
        """``peek<T>(delta)``: reads at ``pos + delta`` without moving ``pos`` or expanding ``max_end``."""
        save_pos, save_end = self.pos, self.end
        target = save_pos + delta
        if isinstance(delta, builtins.bool) or not isinstance(delta, int) or target < 0 or target > save_end:
            self.fail("EOF", f"peek offset 0x{target:x} is outside the region", save_pos)
        self.pos = target
        try:
            return read()
        finally:
            self.pos, self.end = save_pos, save_end

    async def peek_async(self, delta: int, read: Callable[[], Awaitable[T]]) -> T:
        save_pos, save_end = self.pos, self.end
        target = save_pos + delta
        if isinstance(delta, builtins.bool) or not isinstance(delta, int) or target < 0 or target > save_end:
            self.fail("EOF", f"peek offset 0x{target:x} is outside the region", save_pos)
        self.pos = target
        try:
            return await read()
        finally:
            self.pos, self.end = save_pos, save_end

    def peek_at(self, addr: int, read: Callable[[], T], ref: builtins.bool = False) -> T:
        """Runs ``read`` at ``addr`` and restores ``pos`` (no identity tracking)."""
        save, save_end, save_max = self.pos, self.end, self.max_end
        self.end = self.target_end(addr)
        self.pos = addr
        try:
            v = read()
            if not ref:
                self.max_end = max(self.max_end, self.pos)
            return v
        finally:
            self.pos, self.end = save, save_end
            if ref:
                self.max_end = save_max

    async def peek_at_async(
        self, addr: int, read: Callable[[], Awaitable[T]], ref: builtins.bool = False
    ) -> T:
        save, save_end, save_max = self.pos, self.end, self.max_end
        self.end = self.target_end(addr)
        self.pos = addr
        try:
            v = await read()
            if not ref:
                self.max_end = max(self.max_end, self.pos)
            return v
        finally:
            self.pos, self.end = save, save_end
            if ref:
                self.max_end = save_max

    # ── unions ──────────────────────────────────────────────────────────────

    def union(self, variants: Sequence[tuple[builtins.str, Callable[[], Any]]]) -> Any:
        """Tries each variant at ``pos``; the first that reads without error wins."""
        from .jsonc import Variant

        start, save_end = self.pos, self.end
        errors: list[YaffleError] = []
        for name, read in variants:
            try:
                return Variant(name, self._variant(read))
            except YaffleError as e:
                errors.append(e.prefix(name))
                self.pos, self.end = start, save_end
        self._union_fail(errors, start)

    async def union_async(
        self, variants: Sequence[tuple[builtins.str, Callable[[], Awaitable[Any]]]]
    ) -> Any:
        from .jsonc import Variant

        start, save_end = self.pos, self.end
        errors: list[YaffleError] = []
        for name, read in variants:
            try:
                outer, self.union_inlines = self.union_inlines, []
                try:
                    v = await read()
                    self._keep_inlines(outer)
                finally:
                    self.union_inlines = outer
                return Variant(name, v)
            except YaffleError as e:
                errors.append(e.prefix(name))
                self.pos, self.end = start, save_end
        self._union_fail(errors, start)

    def _variant(self, read: Callable[[], Any]) -> Any:
        """Reads a union variant: the inline values it read are kept only if it matches."""
        if self.on_inline is None:
            return read()
        outer, self.union_inlines = self.union_inlines, []
        try:
            v = read()
            self._keep_inlines(outer)
            return v
        finally:
            self.union_inlines = outer

    def _keep_inlines(self, outer: list[tuple[Any, int, int, Any]] | None) -> None:
        mine = self.union_inlines or []
        if outer is not None:
            outer.extend(mine)
        elif self.on_inline is not None:
            for x in mine:
                self.on_inline(*x)

    def _union_fail(self, errors: list[YaffleError], start: int) -> NoReturn:
        detail = f"no variant matched ({'; '.join(e.describe() for e in errors)})"
        raise YaffleError("UNION", detail, self.at(start), [], errors)

    # ── extern types ────────────────────────────────────────────────────────

    def probe(self, n: int) -> builtins.bytes:
        """``n`` bytes at ``pos`` (within the region), without moving ``pos``."""
        return builtins.bytes(self.buf[self.pos : self.pos + n])

    def extern(self, host: Any, args: Sequence[Any], fixed_size: int | None = None) -> Any:
        """Reads an extern type: host ``size()`` (unless fixed) on a growing probe, then ``read()``."""
        start = self.pos
        size = fixed_size
        if size is None:
            n = min(self.end - self.pos, 16)
            while True:
                try:
                    s = host.size(self.probe(n), *args)
                except Exception as e:
                    raise host_error(e, "CODEC", "extern type size()", self.at(start)) from e
                if s is not None:
                    size = int(s)
                    break
                if n >= self.end - self.pos:
                    self.fail("EOF", "extern type needs more bytes than the region has")
                n = min(self.end - self.pos, n * 2)
        data = self.bytes(size)
        try:
            return host.read(data, *args)
        except Exception as e:
            raise host_error(e, "CODEC", "extern type read()", self.at(start)) from e
