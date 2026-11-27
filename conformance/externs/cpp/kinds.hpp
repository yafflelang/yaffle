// Enum values across the extern boundary (docs/IR.md §5); see ../ts/kinds.ts. Generic over the
// generated enum types (`Kind`, `Open`), which the generated code converts to.
#pragma once

#include <array>

#include "types.hpp"

namespace conformance_externs {
inline constexpr std::array<unsigned, 3> kind_order{0, 1, 0x10};

inline std::size_t kind_index(unsigned v) {
  for (std::size_t i = 0; i < kind_order.size(); i++)
    if (kind_order[i] == v) return i;
  throw std::runtime_error("expected a Kind member, got " + std::to_string(v));
}
}  // namespace conformance_externs

// `extern fn shade(Kind k, u8 by) -> Kind`
template <class E>
E shade(E k, std::uint8_t by) {
  using namespace conformance_externs;
  return static_cast<E>(kind_order[(kind_index(static_cast<unsigned>(k)) + by) % kind_order.size()]);
}

// `extern fn openOf(u8 v) -> Open`: the integer (the generated code converts it).
inline unsigned openOf(std::uint8_t v) { return v; }

// `extern type KindByte : Kind @size(1)`: read returns the byte (an unknown value is the runtime's
// CODEC error).
struct KindByteType {
  std::optional<std::size_t> size(yaffle::BytesView) const { return 1; }
  unsigned read(yaffle::BytesView bytes) const { return bytes[0]; }
  template <class E>
  yaffle::Bytes write(const E& value) const {
    conformance_externs::kind_index(static_cast<unsigned>(value));
    return yaffle::Bytes{static_cast<std::uint8_t>(value)};
  }
};

inline const KindByteType KindByte{};
