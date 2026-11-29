// The read context (docs/IR.md §2.1) used by generated readers: position, base, region end, array
// index and strict flag over a byte space, plus primitive, string and padding readers and the
// identity map of pointer targets.
//
// Positions are absolute within the reader's byte space; `base` and `end` are absolute too.
#pragma once

#include "core.hpp"
#include "prim.hpp"
#include "store.hpp"
#include "strings.hpp"

namespace yaffle {

/// A union value (`std::variant`): views share union targets document-wide.
template <class T>
struct is_union_value : std::false_type {};
template <class... A>
struct is_union_value<std::variant<A...>> : std::true_type {};

/// Padding fill: a byte value, or a function of the byte's index within the padding run.
struct Fill {
  int byte = 0;
  std::function<i128(std::int64_t)> fn;
  Fill() = default;
  Fill(int b) : byte(b) {}
  template <class F>
  static Fill of(F f) {
    Fill x;
    x.fn = std::move(f);
    return x;
  }
  std::uint8_t at(std::int64_t i) const {
    return fn ? static_cast<std::uint8_t>(static_cast<std::uint64_t>(fn(i)) & 0xff)
              : static_cast<std::uint8_t>(byte);
  }
};

/// Original positions of values read for a view's materialization (sticky layout on commit).
struct Origins {
  struct Range {
    std::int64_t pos;
    std::int64_t size;
  };
  struct Base {
    std::int64_t base;
    std::int64_t inline_size;
    std::int64_t size;
  };
  std::unordered_map<const void*, Range> objects;
  std::map<std::pair<const void*, std::string>, Range> slots;
  std::unordered_map<const void*, Base> bases;
};

class Reader {
 public:
  explicit Reader(BytesView data, bool strict = false);
  /// A reader over a byte store (views): the window is refilled from the store as reads need it,
  /// and the region end stays unknown while the store's size is expensive.
  Reader(StorePtr store, bool strict, std::int64_t outer);
  Reader(Reader&&) = default;
  Reader& operator=(Reader&&) = default;
  Reader(const Reader&) = delete;
  Reader& operator=(const Reader&) = delete;

  /// A reader for a fresh region (stream or codec output): base 0, end = length. Errors
  /// inside report `at` (the encoded window in this region), or this reader's own outer offset.
  Reader sub(StorePtr store, std::int64_t at) const { return Reader(std::move(store), strict, outer >= 0 ? outer : at); }
  Reader sub(std::shared_ptr<const Bytes> bytes, std::int64_t at) const {
    return sub(std::make_shared<MemStore>(std::move(bytes)), at);
  }

  std::int64_t pos = 0;
  std::int64_t base = 0;
  std::int64_t index = -1;
  std::int64_t array_count = -1;
  bool strict = false;
  /// Offset reported for errors inside a decoded region (-1: none).
  std::int64_t outer = -1;
  /// Furthest position read inside the current base (a base struct consumes it all).
  std::int64_t max_end = 0;
  /// Number of enclosing `@base` structs being read (views measure base regions in full).
  int bases = 0;
  /// End position of the last target read with a target helper.
  std::int64_t last_target_end = 0;
  /// Records where targets were (views materializing a document), or null.
  Origins* origins = nullptr;
  /// Views: called with every inline struct value pointers can target (a union value's, read
  /// eagerly), so a pointer to the same address and type shares it.
  std::function<void(std::shared_ptr<void>, std::int64_t addr, const std::string& key)> on_inline;
  /// Views: union values read as targets, by "space:addr:key" with where they end, shared by
  /// every reader of the document (two targets at one address are one value, as in a parse;
  /// struct targets share through the views' kids).
  std::unordered_map<std::string, std::pair<std::shared_ptr<void>, std::int64_t>>* doc_targets = nullptr;
  int doc_space = 0;
  /// Views: struct values read eagerly by any reader of the document (inline values of union
  /// values, targets), by "space:addr:key", so a `@ref` pointer read inside a union value, and
  /// the same inline value read again, are that value.
  std::unordered_map<std::string, std::shared_ptr<void>>* doc_inlines = nullptr;

  void note_slot(const void* owner, const char* field, std::int64_t addr, std::int64_t size) {
    if (origins) origins->slots[std::make_pair(owner, std::string(field))] = Origins::Range{addr, size};
  }
  void note_base(const void* v, std::int64_t base_pos, std::int64_t inline_size, std::int64_t size) {
    if (origins) origins->bases[v] = Origins::Base{base_pos, inline_size, size};
  }

  /// Size of the whole byte space (resolves a lazy store).
  std::int64_t size() { return store_ ? store_->size() : wend_; }

  // ── region end ──────────────────────────────────────────────────────────────

  /// End of the current region (absolute); resolves an unknown end (may decode a lazy store).
  std::int64_t end() {
    if (end_ == kUnknownEnd) end_ = size();
    return end_;
  }
  /// The end as stored (kUnknownEnd while unknown): for saving and restoring.
  std::int64_t raw_end() const { return end_; }
  /// The end a target at `addr` is read against: a target at or past the `@size` windows being
  /// read (where the writer lays them out) is bounded by the byte space, one inside them by the
  /// window.
  std::int64_t target_end(std::int64_t addr) const {
    if (end_ == kUnknownEnd || addr < end_) return end_;
    const std::int64_t space = store_ ? (store_->lazy_size() ? kUnknownEnd : store_->size()) : wend_;
    return space == kUnknownEnd || space > end_ ? space : end_;
  }
  void set_end(std::int64_t e) { end_ = e; }
  /// `pos < end` without resolving an unknown end.
  bool more() { return has(1); }
  /// Whether `n` bytes from `pos` are inside the region (without resolving an unknown end).
  bool has(std::int64_t n) {
    if (n < 0) return false;
    if (end_ != kUnknownEnd) return n <= end_ - pos;
    return covers(pos + n);
  }
  /// `at >= end` without resolving an unknown end.
  bool past_end(std::int64_t at) { return end_ != kUnknownEnd ? at >= end_ : !covers(at + 1); }
  /// Bytes known to be left in the region (0 while the end is unknown).
  std::int64_t room() const { return end_ != kUnknownEnd ? std::max<std::int64_t>(0, end_ - pos) : 0; }
  /// Moves to the end of the region.
  void skip_to_end() { pos = end(); }
  /// Whether bytes [0, e) of the byte space exist.
  bool covers(std::int64_t e) { return store_ ? store_->covers(e) : e <= wend_; }

  // ── errors ──────────────────────────────────────────────────────────────────

  std::int64_t at(std::int64_t off) const { return outer >= 0 ? outer : off; }
  [[noreturn]] void fail_at(ErrorCode c, std::string detail, std::int64_t off) const {
    throw Error(c, std::move(detail), at(off));
  }
  [[noreturn]] void fail(ErrorCode c, std::string detail) const {
    fail_at(c, std::move(detail), pos);
  }
  [[noreturn]] void check_fail(const char* message, std::int64_t off) const {
    fail_at(ErrorCode::Check, std::string("check failed: ") + message, off);
  }

  // ── bounds and windows ────────────────────────────────────────────────────

  void need(std::int64_t n) {
    if (n == 0) return;
    if (n < 0 || n > end_ - pos) eof(n);
    if (pos < wstart_ || pos + n > wend_) refill(pos, n);
  }
  /// The byte at `pos` in the window (after `need`).
  const std::uint8_t* here() const { return wptr_ + (pos - wstart_); }
  [[noreturn]] void eof(std::int64_t n) const;

  /// Narrows the region to `n` bytes from `pos`; returns the previous end for `close_window`.
  std::int64_t window(std::int64_t n);
  /// Skips the rest of the window (padding: `fill` in strict mode) and restores the outer end.
  void close_window(std::int64_t saved, bool strict_pad, const Fill& fill = Fill(0));

  /// Bytes `[start, stop)` (absolute) without moving `pos`; valid until the reader reads again.
  BytesView peek_bytes(std::int64_t start, std::int64_t stop);

  // ── integers and floats ─────────────────────────────────────────────────────

  std::uint8_t u8() {
    need(1);
    std::uint8_t b = *here();
    pos++;
    return b;
  }
  std::int8_t i8() { return static_cast<std::int8_t>(u8()); }
  std::uint64_t uN(int size, bool le) {
    need(size);
    std::uint64_t v = load_uint(here(), size, le);
    pos += size;
    return v;
  }
  std::int64_t iN(int size, bool le) { return sign_extend(uN(size, le), size * 8); }
  std::uint16_t u16(bool le) { return static_cast<std::uint16_t>(uN(2, le)); }
  std::int16_t i16(bool le) { return static_cast<std::int16_t>(uN(2, le)); }
  std::uint32_t u32(bool le) { return static_cast<std::uint32_t>(uN(4, le)); }
  std::int32_t i32(bool le) { return static_cast<std::int32_t>(uN(4, le)); }
  std::uint64_t u64(bool le) { return uN(8, le); }
  std::int64_t i64(bool le) { return static_cast<std::int64_t>(uN(8, le)); }
  float f16(bool le) { return half_to_float(static_cast<std::uint16_t>(uN(2, le))); }
  float f32(bool le) { return bits_to_f32(static_cast<std::uint32_t>(uN(4, le))); }
  double f64(bool le) { return bits_to_f64(uN(8, le)); }
  std::uint64_t dyn_uint(i128 width, bool le) {
    if (width < 0 || width > 8)
      fail(ErrorCode::Range, "integer width " + to_string(width) + " is not 0..8");
    int w = static_cast<int>(width);
    return w == 0 ? 0 : uN(w, le);
  }
  std::int64_t dyn_int(i128 width, bool le) {
    if (width < 0 || width > 8)
      fail(ErrorCode::Range, "integer width " + to_string(width) + " is not 0..8");
    int w = static_cast<int>(width);
    return w == 0 ? 0 : sign_extend(uN(w, le), w * 8);
  }

  bool boolean(bool strict_check) {
    std::int64_t s = pos;
    std::uint8_t b = u8();
    if (strict_check && b > 1) fail_at(ErrorCode::Check, "bool byte " + hex(b) + " is not 0 or 1", s);
    return b != 0;
  }

  /// A count read from the data: negative is RANGE; a count no region could hold is EOF.
  std::int64_t count(i128 v, int unit = 1, const char* what = "length");

  // ── bytes ─────────────────────────────────────────────────────────────────

  Bytes bytes(std::int64_t n) {
    need(n);
    if (n == 0) return Bytes();
    const std::uint8_t* p = here();
    pos += n;
    return Bytes(p, p + n);
  }
  /// Bytes up to a terminator byte (consumed, not part of the value).
  Bytes bytes_until(i128 term);
  Bytes bytes_rest(std::int64_t reserve_end = 0);

  // ── strings ───────────────────────────────────────────────────────────────

  /// `n_units` code units; the value stops at the first NUL unit unless `exact`.
  std::string str(std::int64_t n_units, int unit, Encoding enc, bool le, bool exact = false);
  std::string str_until(int unit, Encoding enc, bool le, i128 term = 0);
  std::string str_rest(int unit, Encoding enc, bool le, std::int64_t reserve_end = 0,
                       bool exact = false);

  // ── padding ─────────────────────────────────────────────────────────────

  void pad(std::int64_t n, const Fill& fill, bool strict_pad);
  void pad(i128 n, const Fill& fill, bool strict_pad) {
    if (n < 0 || n > (static_cast<i128>(1) << 62))
      fail(ErrorCode::Range, "invalid padding length " + to_string(n));
    pad(static_cast<std::int64_t>(n), fill, strict_pad);
  }
  /// Pads until `(pos - origin) % to == 0`; `origin` is `base`, or 0 (the start of this byte
  /// space) for `align(…, from: file)`.
  void align_at(i128 to, std::int64_t origin, const Fill& fill, bool strict_pad);
  void align(i128 to, const Fill& fill, bool strict_pad) { align_at(to, base, fill, strict_pad); }

  // ── targets and identity ──────────────────────────────────────────────────

  /// Reads a shared target (struct, array, union) at `addr` into a default-constructed object.
  /// The same address and type key give the same object; the object is registered before its
  /// contents are read, so cycles work: a pointer back to an object still being read gets a
  /// non-owning reference, which keeps cyclic graphs free of reference-count cycles.
  template <class T, class F>
  std::shared_ptr<T> target_obj(std::int64_t addr, const std::string& key, F&& read, bool ref = false) {
    std::string k = ident_key(addr, key);
    std::string dk;
    if constexpr (is_union_value<T>::value) {
      if (doc_targets) {
        dk = std::to_string(doc_space) + ":" + k;
        auto d = doc_targets->find(dk);
        if (d != doc_targets->end()) {
          last_target_end = d->second.second;
          if (!ref && d->second.second > max_end) max_end = d->second.second;
          return std::static_pointer_cast<T>(d->second.first);
        }
      }
    }
    auto it = ident_.find(k);
    if (it != ident_.end()) {
      last_target_end = it->second.end;
      if (!ref && it->second.end > max_end) max_end = it->second.end;
      auto p = std::static_pointer_cast<T>(it->second.obj);
      return it->second.in_progress ? non_owning(p) : p;
    }
    std::string ik;
    if constexpr (!is_union_value<T>::value) {
      if (doc_inlines) {
        ik = std::to_string(doc_space) + ":" + k;
        auto d = ref ? doc_inlines->find(ik) : doc_inlines->end();
        if (d != doc_inlines->end()) {
          // views: the value another reader of the document read there
          ident_[k] = IdentEntry{d->second, addr, false};
          last_target_end = addr;
          return std::static_pointer_cast<T>(d->second);
        }
      }
    }
    check_addr(addr);
    auto obj = std::make_shared<T>();
    ident_[k] = IdentEntry{obj, addr, true};
    {
      const std::int64_t from = pos;
      struct MaxGuard {
        std::int64_t& m;
        std::int64_t saved;
        bool restore;
        ~MaxGuard() {
          if (restore) m = saved;
        }
      } mg{max_end, max_end, ref};
      Restore<std::int64_t> re(end_, target_end(addr));
      Restore<std::int64_t> rp(pos, addr);
      Restore<std::int64_t> ri(index, -1);
      Restore<std::int64_t> rc(array_count, -1);
      try {
        read(*obj);
      } catch (...) {
        ident_.erase(k);
        target_failed(addr, from);
      }
      IdentEntry& e = ident_[k];
      e.end = pos;
      e.in_progress = false;
      last_target_end = pos;
      if (!ref && pos > max_end) max_end = pos;
      if (origins) origins->objects[obj.get()] = Origins::Range{addr, pos - addr};
      if (!dk.empty()) (*doc_targets)[dk] = {obj, pos};
      if (!ik.empty()) doc_inlines->emplace(ik, obj);
    }
    return obj;
  }

  /// Reads a value target (string, bytes, scalar) at `addr`; values have no identity.
  template <class F>
  auto target_value(std::int64_t addr, F&& read, bool ref = false) -> decltype(read()) {
    check_addr(addr);
    const std::int64_t from = pos;
    struct MaxGuard {
      std::int64_t& m;
      std::int64_t saved;
      bool restore;
      ~MaxGuard() {
        if (restore) m = saved;
      }
    } mg{max_end, max_end, ref};
    Restore<std::int64_t> re(end_, target_end(addr));
    Restore<std::int64_t> rp(pos, addr);
    Restore<std::int64_t> ri(index, -1);
    Restore<std::int64_t> rc(array_count, -1);
    auto v = [&] {
      try {
        return read();
      } catch (...) {
        target_failed(addr, from);
      }
    }();
    last_target_end = pos;
    if (!ref && pos > max_end) max_end = pos;
    return v;
  }

  /// Runs one union variant: inline values it read are kept only if it matches.
  template <class F>
  void variant(F&& read) {
    if (!on_inline) {
      read();
      return;
    }
    auto* outer = union_inlines_;
    std::vector<InlineRecord> mine;
    union_inlines_ = &mine;
    struct Guard {
      std::vector<InlineRecord>*& slot;
      std::vector<InlineRecord>* prev;
      ~Guard() { slot = prev; }
    } g{union_inlines_, outer};
    read();
    if (outer) {
      outer->insert(outer->end(), mine.begin(), mine.end());
    } else {
      for (const auto& rec : mine) on_inline(rec.obj, rec.addr, rec.key);
    }
  }

  /// An inline struct of a type pointers can target: one object per (address, type).
  template <class T, class F>
  std::shared_ptr<T> inline_obj(const std::string& key, F&& read) {
    const std::int64_t start = pos;
    std::string k = ident_key(pos, key);
    auto it = ident_.find(k);
    std::shared_ptr<T> obj;
    if (it != ident_.end()) {
      obj = std::static_pointer_cast<T>(it->second.obj);
      it->second.in_progress = true;
    } else {
      // views: a value another reader of the document read here (a pointer before the value)
      if (doc_inlines) {
        auto d = doc_inlines->find(std::to_string(doc_space) + ":" + k);
        if (d != doc_inlines->end()) obj = std::static_pointer_cast<T>(d->second);
      }
      if (!obj) obj = std::make_shared<T>();
      ident_[k] = IdentEntry{obj, pos, true};
    }
    try {
      read(*obj);
    } catch (...) {
      auto e = ident_.find(k);
      if (e != ident_.end()) e->second.in_progress = false;
      throw;
    }
    IdentEntry& e = ident_[k];
    e.end = pos;
    e.in_progress = false;
    if (on_inline) {
      if (union_inlines_)
        union_inlines_->push_back(InlineRecord{obj, start, key});
      else
        on_inline(obj, start, key);
    }
    return obj;
  }

  /// Runs `read` at absolute `addr` and restores `pos` (no identity tracking).
  template <class F>
  void peek_at(std::int64_t addr, F&& read, bool ref = false) {
    struct MaxGuard {
      std::int64_t& m;
      std::int64_t saved;
      bool restore;
      ~MaxGuard() {
        if (restore) m = saved;
      }
    } mg{max_end, max_end, ref};
    Restore<std::int64_t> re(end_, target_end(addr));
    Restore<std::int64_t> rp(pos, addr);
    read();
    if (!ref && pos > max_end) max_end = pos;
  }

  /// `peek<T>(delta)`: reads at `pos + delta` without advancing `pos` or expanding `max_end`.
  template <class F>
  auto peek(i128 delta, F&& read) -> decltype(read()) {
    const std::int64_t saved_pos = pos;
    i128 target_i = static_cast<i128>(saved_pos) + delta;
    if (target_i < 0 || target_i > (static_cast<i128>(1) << 62) ||
        !covers(static_cast<std::int64_t>(target_i))) {
      fail_at(ErrorCode::Eof, "peek offset " + to_string(target_i) + " is outside the region", saved_pos);
    }
    Restore<std::int64_t> re(end_, end_);
    Restore<std::int64_t> rp(pos, static_cast<std::int64_t>(target_i));
    return read();
  }

  [[noreturn]] void union_fail(std::vector<Error> errors, std::int64_t start) const;

  // ── extern types ──────────────────────────────────────────────────────────

  /// Reads an extern type: host `size()` (unless the size is fixed), then `read()`.
  template <class Host, class... Args>
  auto extern_read(const Host& host, std::int64_t fixed_size, const Args&... args)
      -> decltype(host.read(BytesView(), args...)) {
    std::int64_t start = pos;
    std::int64_t size = fixed_size;
    if (size < 0) {
      std::int64_t probe = has(16) ? 16 : end() - pos;
      for (;;) {
        need(probe);
        BytesView view = peek_bytes(pos, pos + probe);
        std::optional<std::size_t> s;
        try {
          s = host.size(view, args...);
        } catch (const Error&) {
          throw;
        } catch (const std::exception& e) {
          fail_at(ErrorCode::Codec, std::string("extern type size(): ") + e.what(), start);
        }
        if (s) {
          size = static_cast<std::int64_t>(*s);
          break;
        }
        if (!has(probe + 1)) fail(ErrorCode::Eof, "extern type needs more bytes than the region has");
        probe = has(probe * 2) ? probe * 2 : end() - pos;
      }
    }
    need(size);
    BytesView bytes = peek_bytes(pos, pos + size);
    pos += size;
    try {
      return host.read(bytes, args...);
    } catch (const Error&) {
      throw;
    } catch (const std::exception& e) {
      fail_at(ErrorCode::Codec, std::string("extern type read(): ") + e.what(), start);
    }
  }

 private:
  struct IdentEntry {
    std::shared_ptr<void> obj;
    std::int64_t end = 0;
    bool in_progress = false;
  };
  StorePtr store_;
  /// End of the current region (kUnknownEnd: not known yet).
  std::int64_t end_ = 0;
  /// The window: bytes [wstart_, wend_) of the byte space at wptr_, kept alive by wown_.
  const std::uint8_t* wptr_ = nullptr;
  std::int64_t wstart_ = 0;
  std::int64_t wend_ = 0;
  std::shared_ptr<const void> wown_;
  struct InlineRecord {
    std::shared_ptr<void> obj;
    std::int64_t addr;
    std::string key;
  };
  std::vector<InlineRecord>* union_inlines_ = nullptr;
  /// Offset from pos of the next unit (1, 2 or 4 bytes) equal to `term`, or -1 if the region ends
  /// first.
  std::int64_t find_unit(int unit, std::uint32_t term, bool le);
  /// Refills the window to hold [at, at + n) (EOF if the bytes don't exist).
  void refill(std::int64_t at, std::int64_t n);
  std::unordered_map<std::string, IdentEntry> ident_;

  static std::string ident_key(std::int64_t addr, const std::string& key) {
    std::string k = std::to_string(addr);
    k += ':';
    k += key;
    return k;
  }
  /// A target address: past the end is an EOF only once the target reads a byte there (an empty
  /// one may sit anywhere).
  void check_addr(std::int64_t addr) {
    if (addr < 0) fail(ErrorCode::Eof, "target address " + hex(addr) + " is outside the data");
  }
  /// Rethrows an error reading the target at `addr`: past the end of the data, an EOF inside is
  /// the target's own error.
  [[noreturn]] void target_failed(std::int64_t addr, std::int64_t at) {
    try {
      throw;
    } catch (const Error& e) {
      if (e.code == ErrorCode::Eof && !covers(addr))
        fail_at(ErrorCode::Eof, "target address " + hex(addr) + " is outside the data", at);
      throw;
    }
  }
};

/// Saves and restores the base around a `@base` struct (exception safe). On success the reader
/// moves past everything the base read (its targets included).
class BaseScope {
 public:
  explicit BaseScope(Reader& r) : r_(r), base_(r.base), max_(r.max_end) {
    r.base = r.pos;
    r.max_end = r.pos;
    r.bases++;
  }
  /// Called after the base's members: consume its whole region.
  void finish() {
    r_.pos = std::max(r_.pos, r_.max_end);
    done_ = true;
  }
  ~BaseScope() {
    r_.bases--;
    r_.base = base_;
    r_.max_end = done_ ? std::max(max_, r_.pos) : max_;
  }
  BaseScope(const BaseScope&) = delete;
  BaseScope& operator=(const BaseScope&) = delete;

 private:
  Reader& r_;
  std::int64_t base_;
  std::int64_t max_;
  bool done_ = false;
};

}  // namespace yaffle
