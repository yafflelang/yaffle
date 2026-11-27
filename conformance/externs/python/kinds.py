"""Enum values across the extern boundary (docs/IR.md §5); see ../ts/kinds.ts.

Arguments arrive as the generated ``IntEnum`` members; results here are storage integers, which
the runtime converts.
"""

from __future__ import annotations

import enum
from typing import Any

_KIND = [0, 1, 0x10]


def _member(k: Any) -> int:
    if not isinstance(k, enum.Enum) or int(k) not in _KIND:
        raise TypeError(f"expected a Kind member, got {k!r}")
    return _KIND.index(int(k))


def shade(k: Any, by: int) -> int:
    return _KIND[(_member(k) + by) % len(_KIND)]


def openOf(v: int) -> int:  # noqa: N802 (the extern's name)
    return v


class _KindByte:
    def size(self, data: bytes) -> int:
        return 1

    def read(self, data: bytes) -> int:
        return data[0]

    def write(self, value: Any) -> bytes:
        return bytes((_KIND[_member(value)],))


KindByte = _KindByte()
