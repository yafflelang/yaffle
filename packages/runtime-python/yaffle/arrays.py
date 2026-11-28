"""Array builtins and value equality (docs/IR.md §6).

Aggregates (``sum``, ``min``, ``max``, ``lengths``, indexing, ``indexOf``), derived arrays
(``map``, ``filter``, ``indicesWhere``, ``isSorted``, ``flatten``, ``findIndex``, ``contains``,
``concat``, slicing) and ``==``/``!=`` on arrays, strings, bytes and structs: arrays compare
element-wise, structs by canonical JSON. Generated code passes a *canonicalizer* (``canon``)
for element values whose plain Python equality differs from canonical-JSON equality: structs
(their ``to_json``), floats (NaN equals NaN, -0 differs from 0) and arrays of those.
"""

from __future__ import annotations

import math
from typing import Any, Callable, Sequence

from .errors import YaffleError, describe, fail

__all__ = [
    "as_bytes", "at", "canonical", "concat_of", "contains", "equal", "equals", "filter_of",
    "find_index", "flatten", "flatten_bytes", "index_of", "indices_where", "is_sorted",
    "lengths", "map_of", "max_of", "memo", "min_of", "offsets", "slice_arr", "slice_bytes",
    "sum_of", "zero_ranges",
]  # fmt: skip

Canon = Callable[[Any], Any] | None

_BYTES = (bytes, bytearray, memoryview)


def _indexable(arr: Any) -> Sequence[Any]:
    """An array for aggregates: anything with a length and items (views included)."""
    if isinstance(arr, (list, tuple, bytes, bytearray)):
        return arr
    if hasattr(arr, "__len__") and hasattr(arr, "__getitem__"):
        return arr  # type: ignore[no-any-return]
    fail("INPUT", f"expected an array, got {describe(arr)}")


def _elements(arr: Any) -> Sequence[Any]:
    """An array for derived arrays: a list, tuple or bytes (views are copied into a list)."""
    if isinstance(arr, (list, tuple)) or isinstance(arr, _BYTES):
        return arr
    if arr is not None and not isinstance(arr, (str, dict)) and hasattr(arr, "__len__") and hasattr(arr, "__getitem__"):
        return list(arr)
    fail("INPUT", f"expected an array, got {describe(arr)}")


# ── aggregates and indexing ────────────────────────────────────────────────────


def sum_of(arr: Any) -> Any:
    """Sum of an array of numbers (0 for an empty array)."""
    return sum(_indexable(arr))


def min_of(arr: Any) -> Any:
    a = _indexable(arr)
    if not len(a):
        fail("RANGE", "min of an empty array")
    return min(a)


def max_of(arr: Any) -> Any:
    a = _indexable(arr)
    if not len(a):
        fail("RANGE", "max of an empty array")
    return max(a)


def lengths(arr: Any) -> list[int]:
    """The length of each element of an array of arrays (None counts as empty)."""
    return [0 if x is None else len(_indexable(x)) for x in _indexable(arr)]


def offsets(
    placeables: Sequence[Any],
    origin: int | Callable[[int], int] = 0,
    null_value: int | None = None,
) -> list[int]:
    """``offsets(items[, origin[, nullVal]])``: base-relative positions of element placeables."""
    out: list[int] = []
    for i, p in enumerate(placeables):
        if p is None:
            out.append(null_value if null_value is not None else 0)
            continue
        orig = origin(i) if callable(origin) else origin
        v = p.pos - int(orig)
        if null_value is not None and v == null_value:
            fail("DERIVE", f"pointer offset {v} equals the null value")
        out.append(v)
    return out


def memo(f: Callable[[], Any]) -> Callable[[], Any]:
    """A function computing ``f()`` once (a derived array written element by element)."""
    cell: list[Any] = []

    def get() -> Any:
        if not cell:
            cell.append(f())
        return cell[0]

    return get


def at(arr: Any, i: int) -> Any:
    """Array or bytes index with a bounds check."""
    if i < 0 or i >= len(arr):
        fail("RANGE", f"index {i} is out of bounds (length {len(arr)})")
    return arr[i]


def index_of(arr: Sequence[Any], v: Any) -> int:
    """``indexOf(array, value)`` inverse lookup: a missing value is an INPUT error on write."""
    for i, x in enumerate(arr):
        if equals(x, v):
            return i
    fail("INPUT", f"value {describe(v)} is not in the table")


def equals(a: Any, b: Any) -> bool:
    """Structural equality of values (table lookups, virtual fields reading back): numbers by
    value (NaN equals NaN), bools only with bools, sequences element-wise, objects field-wise."""
    if a is b:
        return True
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if isinstance(a, float) and isinstance(b, float) and math.isnan(a) and math.isnan(b):
            return True
        return a == b
    if isinstance(a, _BYTES) and isinstance(b, _BYTES):
        return bytes(a) == bytes(b)
    if isinstance(a, str) or isinstance(b, str):
        return isinstance(a, str) and isinstance(b, str) and a == b
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return len(a) == len(b) and all(equals(x, y) for x, y in zip(a, b))
    da = getattr(a, "__dict__", None)
    db = getattr(b, "__dict__", None)
    if da is not None and db is not None:
        # Side data (raw values, hidden pieces) is not part of the value.
        ka = [k for k in da if not k.startswith("_yfl")]
        kb = [k for k in db if not k.startswith("_yfl")]
        return sorted(ka) == sorted(kb) and all(equals(da[k], db[k]) for k in ka)
    eq: bool = a == b
    return eq


# ── derived arrays ─────────────────────────────────────────────────────────────


def map_of(arr: Any, fn: Callable[[Any], Any]) -> list[Any]:
    """``map(array, x => expr)``."""
    return [fn(x) for x in _elements(arr)]


def filter_of(arr: Any, fn: Callable[[Any], Any]) -> Any:
    """``filter(array, x => bool)`` (bytes stay bytes)."""
    a = _elements(arr)
    out = [x for x in a if fn(x)]
    return bytes(out) if isinstance(a, _BYTES) else out


def indices_where(arr: Any, fn: Callable[[Any], Any]) -> list[int]:
    """``indicesWhere(array, x => bool)``: the indices of the elements for which it holds."""
    return [i for i, x in enumerate(_elements(arr)) if fn(x)]


def _compare_keys(a: Any, b: Any) -> int:
    if isinstance(a, (int, float)) and not isinstance(a, bool) and isinstance(b, (int, float)) and not isinstance(b, bool):
        return -1 if a < b else (1 if a > b else 0)
    if isinstance(a, str) and isinstance(b, str):
        return -1 if a < b else (1 if a > b else 0)
    if isinstance(a, bool) and isinstance(b, bool):
        return int(a) - int(b)
    if isinstance(a, _BYTES) and isinstance(b, _BYTES):
        ba, bb = bytes(a), bytes(b)
        return -1 if ba < bb else (1 if ba > bb else 0)
    fail("INPUT", f"cannot compare sort keys {describe(a)} and {describe(b)}")


def is_sorted(arr: Any, fn: Callable[[Any], Any]) -> bool:
    """``isSorted(array, x => key)``: true if every consecutive pair satisfies key(a[i]) <= key(a[i+1])."""
    a = _elements(arr)
    if len(a) < 2:
        return True
    prev = fn(a[0])
    for i in range(1, len(a)):
        cur = fn(a[i])
        if _compare_keys(prev, cur) > 0:
            return False
        prev = cur
    return True


def flatten(arr: Any) -> list[Any]:
    """``flatten(array)``: flattens an array of arrays by one level."""
    return [x for sub in _elements(arr) for x in _elements(sub)]


def flatten_bytes(arr: Any) -> bytes:
    """``flatten(array)`` on ``array<u8[]>``: concatenates byte chunks into ``bytes``."""
    return b"".join(bytes(as_bytes(sub)) for sub in _elements(arr))


def find_index(arr: Any, pred: Callable[[Any], Any]) -> int:
    """``findIndex(array, x => pred)``: index of the first matching element, or -1."""
    for i, x in enumerate(_elements(arr)):
        if pred(x):
            return i
    return -1


def contains(arr: Any, value: Any, canon: Canon = None) -> bool:
    """``contains(array, value)``: true if any element equals ``value``."""
    return any(equal(x, value, canon) for x in _elements(arr))


def _check_slice_bounds(start: Any, end: Any, length: int) -> tuple[int, int]:
    if isinstance(start, float) and start.is_integer():
        start = int(start)
    if isinstance(end, float) and end.is_integer():
        end = int(end)
    if (
        isinstance(start, bool)
        or not isinstance(start, int)
        or isinstance(end, bool)
        or not isinstance(end, int)
        or start < 0
        or start > end
        or end > length
    ):
        fail("RANGE", f"slice [{start}, {end}) out of bounds for length {length}")
    return start, end


def slice_bytes(b: Any, start: Any, end: Any = None) -> bytes:
    """``bytes[start..end]``: slice of bytes (``RANGE`` if bounds are invalid)."""
    if not isinstance(b, _BYTES):
        fail("INPUT", f"expected bytes, got {describe(b)}")
    s, e = _check_slice_bounds(start, len(b) if end is None else end, len(b))
    return bytes(b[s:e])


def slice_arr(arr: Any, start: Any, end: Any = None) -> list[Any]:
    """``arr[start..end]``: slice of an array (``RANGE`` if bounds are invalid)."""
    a = _elements(arr)
    s, e = _check_slice_bounds(start, len(a) if end is None else end, len(a))
    return list(a[s:e])


def zero_ranges(b: Any, ranges: Sequence[tuple[int, int]]) -> bytes:
    """Copy of ``b`` with each ``[start, end)`` byte range zeroed (for self-zeroing ``bytesof(this)``)."""
    out = bytearray(b)
    n = len(out)
    for start, end in ranges:
        lo = max(0, start)
        hi = min(n, end)
        for i in range(lo, hi):
            out[i] = 0
    return bytes(out)


def canonical(v: Any, canon: Canon = None) -> Any:
    """A hashable form of ``v`` whose Python equality is canonical-JSON equality."""
    if isinstance(v, _BYTES):
        return ("b", bytes(v))
    if isinstance(v, (list, tuple)) or (
        v is not None
        and not isinstance(v, (str, int, float, dict))
        and hasattr(v, "__len__")
        and hasattr(v, "__getitem__")
        and not hasattr(v, "__dataclass_fields__")
    ):
        items = list(v)
        if canon is None and all(
            isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= 255 for x in items
        ):
            # A list of byte values equals the same bytes (u8 arrays are bytes).
            return ("b", bytes(items))
        return ("a", tuple(canonical(x, canon) for x in items))
    if v is None:
        return None
    if canon is not None:
        return _freeze(canon(v))
    if isinstance(v, bool):
        return ("bool", v)
    return v


def _freeze(j: Any) -> Any:
    """Canonical JSON as a hashable value."""
    if isinstance(j, dict):
        return ("o", tuple((k, _freeze(x)) for k, x in j.items()))
    if isinstance(j, list):
        return ("a", tuple(_freeze(x) for x in j))
    if isinstance(j, bool):
        return ("bool", j)
    return j


def equal(a: Any, b: Any, canon: Canon = None) -> bool:
    """``a == b`` on composite values (canonical-JSON equality)."""
    if isinstance(a, _BYTES) and isinstance(b, _BYTES):
        return bytes(a) == bytes(b)
    if isinstance(a, str) or isinstance(b, str):
        return isinstance(a, str) and isinstance(b, str) and a == b
    try:
        eq: bool = canonical(a, canon) == canonical(b, canon)
    except YaffleError:
        return False
    return eq


def concat_of(*arrs: Any) -> Any:
    """``concat(a, b, …)``: arrays joined in order (all bytes: bytes)."""
    seqs = [_elements(a) for a in arrs]
    if seqs and all(isinstance(s, _BYTES) for s in seqs):
        return b"".join(bytes(s) for s in seqs)
    return [x for s in seqs for x in s]


def as_bytes(v: Any) -> Any:
    """A derived array written to a ``u8`` array field: its bytes."""
    if isinstance(v, _BYTES):
        return v
    items = _elements(v)
    for x in items:
        if isinstance(x, bool) or not isinstance(x, int):
            fail("INPUT", f"expected a byte value, got {describe(x)}")
        if not 0 <= x <= 255:
            fail("RANGE", f"{x} does not fit in u8")
    return bytes(items)
