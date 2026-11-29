// The relocation-style writer (see writer.hpp).
#include "yaffle/yaffle.hpp"

namespace yaffle {

std::int64_t lcm(std::int64_t a, std::int64_t b) {
  std::int64_t x = a, y = b;
  while (y) {
    std::int64_t t = x % y;
    x = y;
    y = t;
  }
  return a / x * b;
}

// ── structure ──────────────────────────────────────────────────────────────────

void LStruct::set(std::string_view name, LEntry e) {
  if (std::holds_alternative<std::monostate>(e)) return;
  if (auto p = std::get_if<Placeable*>(&e); p && !*p) return;
  for (auto& f : fields)
    if (f.first == name) {
      f.second = std::move(e);
      return;
    }
  fields.emplace_back(std::string(name), std::move(e));
}

const LEntry* LStruct::get(std::string_view name) const {
  for (const auto& f : fields)
    if (f.first == name) return &f.second;
  return nullptr;
}

Placeable::Placeable(Block* b, std::string n, const PlaceOptions& o)
    : block(b), constraint(o.constraint), fixed(o.fixed), trailer(o.trailer), min(o.min), name(std::move(n)) {
  // A fixed placement's position is known before its content is written: inner alignment is
  // computed from it instead of constraining the block's start.
  if (o.fixed && !o.trailer) b->fixed_at = *o.fixed;
}

std::int64_t RefTarget::position() const {
  if (resolved) return resolved_pos;
  if (escalate) throw UnresolvedRefError();
  fail(ErrorCode::Ref, "target " + name + " was not resolved");
}

// ── extents ────────────────────────────────────────────────────────────────────

void Extent::set_stage(int k, std::int64_t size) {
  if (static_cast<int>(stages.size()) <= k) stages.resize(static_cast<std::size_t>(k) + 1, -1);
  stages[static_cast<std::size_t>(k)] = size;
}

std::int64_t Extent::size() const {
  if (pre_encoded) return static_cast<std::int64_t>(pre_encoded->size());
  if (!block && !whole) fail(ErrorCode::Derive, "size of a field that was not written");
  if (whole) return whole->output ? static_cast<std::int64_t>(whole->output->size()) : whole->root->size();
  if (placeable && placeable->is_ref_target()) return static_cast<const RefTarget*>(placeable)->resolved_size;
  if (placeable) return placeable->block->size();
  if (end < 0) return block->size() - start;
  return end - start;
}

std::int64_t Extent::pos() const {
  if (!block) fail(ErrorCode::Derive, "position of a field that was not written");
  if (placeable) return empty_is_null && placeable->block->size() == 0 ? 0 : placeable->position();
  if (block->pos < 0) fail(ErrorCode::Derive, "position used before layout");
  return block->pos + start;
}

std::int64_t Extent::stage(int k) const {
  if (k < static_cast<int>(stages.size()) && stages[static_cast<std::size_t>(k)] >= 0)
    return stages[static_cast<std::size_t>(k)];
  if (k >= static_cast<int>(stages.size()) && (end >= 0 || placeable || pre_encoded)) return size();
  fail(ErrorCode::Derive, "encoded size at layer " + std::to_string(k) + " is not available yet");
}

BytesView Extent::bytes() const {
  if (pre_encoded) return BytesView(*pre_encoded);
  const Block* b = placeable ? placeable->block : block;
  const Region* r = whole ? whole : b->region;
  if (!r->output) {
    // An inline field already written: its bytes are final unless a value in them is still to be
    // filled in (`B(f(bytesof(hdr))) b`: an argument reading an earlier field).
    if (!whole && !placeable && end >= 0 && !r->pending(b, start, end)) {
      early = Bytes(b->data.begin() + start, b->data.begin() + end);
      return BytesView(*early);
    }
    fail(ErrorCode::Derive, "bytes of a field used before its region was assembled");
  }
  std::int64_t p = whole ? 0 : pos();
  std::int64_t n = size();
  if (p < 0 || p + n > static_cast<std::int64_t>(r->output->size()))
    fail(ErrorCode::Derive, "field bytes are outside the region");
  return BytesView(*r->output).subspan(static_cast<std::size_t>(p), static_cast<std::size_t>(n));
}

BytesView Extent::plain_bytes() const {
  if (plain) return BytesView(*plain);
  BytesView all = bytes();
  if (!stages.empty() && stages[0] >= 0) return all.subspan(0, static_cast<std::size_t>(stages[0]));
  return all;
}

// ── regions ────────────────────────────────────────────────────────────────────

Region::Region() {
  blocks.push_back(std::make_unique<Block>(this));
  root = blocks.back().get();
  root->pos = 0;
}

Block* Region::new_block() {
  blocks.push_back(std::make_unique<Block>(this));
  return blocks.back().get();
}

bool Region::pending(const Block* block, std::int64_t start, std::int64_t end) const {
  auto hits = [&](const Block* b, std::int64_t at, std::int64_t width) {
    return b == block && at < end && at + width > start;
  };
  for (const Fixup& f : fixups)
    if (hits(f.block, f.at, f.width)) return true;
  return false;
}

std::int64_t align_region_end_size(const Region& region, std::int64_t size) {
  if (region.align_end > 1) size = (size + region.align_end - 1) / region.align_end * region.align_end;
  for (int guard = 0; !region.align_ends.empty() && guard < 64; guard++) {
    bool changed = false;
    for (const auto& a : region.align_ends) {
      std::int64_t start = a.file ? file_start(region.root, a.to) : 0;
      std::int64_t pad = (((-(start + size)) % a.to) + a.to) % a.to;
      if (pad) {
        size += pad;
        changed = true;
      }
    }
    if (region.align_end > 1 && size % region.align_end) {
      size = (size + region.align_end - 1) / region.align_end * region.align_end;
      changed = true;
    }
    if (!changed) break;
  }
  return size;
}

const Bytes& Region::finish() {
  layout_region(*this);
  std::int64_t size = min_size;
  for (const auto& b : blocks) {
    if (b->pos < 0 || (b->size() == 0 && b->kept)) continue;
    size = std::max(size, b->pos + b->size());
  }
  std::int64_t pos = size;
  size = align_region_end_size(*this, size);
  output.emplace(static_cast<std::size_t>(size), 0);
  Bytes& out = *output;
  // the fills of the @alignEnd layers, innermost first, each from where the previous one ended
  for (const auto& a : align_end_fills) {
    std::int64_t start = a.file ? file_start(root, a.to) : 0;
    std::int64_t next = std::min(size, pos + (((-(start + pos)) % a.to) + a.to) % a.to);
    for (std::int64_t i = 0; pos + i < next; i++) out[static_cast<std::size_t>(pos + i)] = a.fill.at(i);
    pos = next;
  }
  for (const auto& b : blocks) {
    if (b->pos < 0 || b->data.empty()) continue;
    std::memcpy(out.data() + b->pos, b->data.data(), b->data.size());
  }
  auto run = [&](Fixup& f, bool allow_escalate) {
    try {
      f.run(out, f.block->pos + f.at);
    } catch (const UnresolvedRefError&) {
      if (allow_escalate) {
        unresolved_fixups.push_back(f);
        return;
      }
      throw;
    } catch (Error& e) {
      e.seal_with(f.path);
      throw;
    }
  };
  for (auto& f : fixups)
    if (f.phase == 0) run(f, false);
  resolve_refs(out);
  for (auto& f : fixups)
    if (f.phase == 1) run(f, escalate);
  std::vector<Fixup*> late;
  for (auto& f : fixups)
    if (f.phase >= 2) late.push_back(&f);
  // content formulas: innermost struct first (an outer one may cover its bytes), then by phase
  std::stable_sort(late.begin(), late.end(), [](const Fixup* a, const Fixup* b) {
    return a->depth != b->depth ? a->depth > b->depth : a->phase < b->phase;
  });
  for (Fixup* f : late) run(*f, escalate);
  return out;
}

void Region::resolve_refs(Bytes& out) {
  if (ref_resolves.empty()) return;
  struct Hit {
    std::int64_t abs;
    std::int64_t len;
  };
  std::map<std::pair<const void*, std::string>, Hit> by_identity;
  for (const auto& s : ref_sites) {
    if (s.block->pos < 0 || !s.value) continue;
    std::int64_t abs = s.block->pos + s.start;
    std::int64_t len = s.end - s.start;
    auto key = std::make_pair(s.value, s.key);
    auto it = by_identity.find(key);
    if (it == by_identity.end() || abs < it->second.abs) by_identity[key] = Hit{abs, len};
  }
  std::optional<std::unordered_map<std::string, Hit>> by_encoding;
  auto encoding_index = [&]() -> std::unordered_map<std::string, Hit>& {
    if (by_encoding) return *by_encoding;
    by_encoding.emplace();
    for (const auto& s : ref_sites) {
      if (s.block->pos < 0) continue;
      std::int64_t abs = s.block->pos + s.start;
      std::int64_t len = s.end - s.start;
      std::string key = s.key;
      key += '|';
      key.append(reinterpret_cast<const char*>(out.data() + abs), static_cast<std::size_t>(len));
      auto it = by_encoding->find(key);
      if (it == by_encoding->end() || abs < it->second.abs) (*by_encoding)[key] = Hit{abs, len};
    }
    return *by_encoding;
  };
  for (auto& u : ref_resolves) {
    try {
      std::optional<Hit> hit;
      if (u.value) {
        auto it = by_identity.find(std::make_pair(u.value, u.key));
        if (it != by_identity.end()) hit = it->second;
      }
      if (!hit) {
        Bytes enc = u.encoding ? *u.encoding : u.encode();
        std::string key = u.key;
        key += '|';
        key.append(reinterpret_cast<const char*>(enc.data()), enc.size());
        auto& idx = encoding_index();
        auto it = idx.find(key);
        if (it != idx.end()) hit = it->second;
      }
      if (!hit) {
        if (escalate) {
          unresolved_refs.push_back(u);
          continue;
        }
        fail(ErrorCode::Ref, "no equal value is placed in this base for a @ref pointer");
      }
      std::int64_t base = u.base ? u.base->abs() : 0;
      u.target->resolved = true;
      u.target->resolved_pos = hit->abs - base;
      u.target->resolved_size = hit->len;
    } catch (Error& e) {
      e.seal_with(u.path);
      throw;
    }
  }
}

// ── writer ─────────────────────────────────────────────────────────────────────

Writer::Writer(Region* r) : b(r->root), region(r), root_region(r) {}

std::vector<PathSeg> Writer::path() const {
  std::vector<PathSeg> out;
  for (const Frame* f : frames_) {
    if (f->field && *f->field) out.push_back(PathSeg{f->field, -1});
    for (std::int64_t i : f->idx) {
      if (i < 0) break;
      out.push_back(PathSeg{"", i});
    }
  }
  return out;
}

ExtentPtr Writer::region_extent() {
  auto e = std::make_shared<Extent>(region->root, 0);
  e->whole = region;
  return e;
}

void Writer::bind_extent(const ExtentPtr& e, Placeable* p, bool empty_is_null) {
  // A shared target (written once) keeps the layer sizes recorded when it was written.
  if (p->extent && p->extent != e && e->stages.empty()) e->stages = p->extent->stages;
  if (!p->extent) p->extent = e;
  e->placeable = p;
  e->block = p->block;
  e->start = 0;
  e->end = p->block->size();
  e->empty_is_null = empty_is_null;
}

void Writer::bytes_n(BytesView v, std::int64_t n) {
  if (static_cast<std::int64_t>(v.size()) != n)
    fail(ErrorCode::Derive,
         std::to_string(v.size()) + " bytes given, the length expression says " + std::to_string(n));
  bytes(v);
}

void Writer::bytes_until(BytesView v, i128 term) {
  std::uint8_t t = static_cast<std::uint8_t>(static_cast<std::uint64_t>(term) & 0xff);
  if (std::find(v.begin(), v.end(), t) != v.end())
    fail(ErrorCode::Input, "the bytes contain the terminator " + hex(t));
  bytes(v);
  u8(t);
}

void Writer::str(std::string_view s, int unit, Encoding enc, bool le, StrMode mode, std::int64_t n,
                 bool exact, i128 term) {
  Bytes bs = encode_string(s, enc, le, exact || (mode == StrMode::Until && term != 0));
  if (mode == StrMode::Count) {
    if (static_cast<std::int64_t>(bs.size()) > n * unit)
      fail(ErrorCode::Input, "string of " + std::to_string(bs.size() / static_cast<std::size_t>(unit)) +
                                 " units exceeds the length " + std::to_string(n));
    bytes(bs);
    fill(n * unit - static_cast<std::int64_t>(bs.size()), Fill(0));
  } else if (mode == StrMode::Until) {
    if (term != 0) {
      std::uint32_t target = static_cast<std::uint32_t>(static_cast<std::uint64_t>(term));
      if (unit == 1)
        target &= 0xffu;
      else if (unit == 2)
        target &= 0xffffu;
      std::size_t units = bs.size() / static_cast<std::size_t>(unit);
      for (std::size_t i = 0; i < units; i++) {
        if (load_uint(bs.data() + i * static_cast<std::size_t>(unit), unit, le) == target)
          fail(ErrorCode::Input, "string contains delimiter " + hex(static_cast<std::int64_t>(target)));
      }
      bytes(bs);
      uint(unit, target, le);
    } else {
      bytes(bs);
      fill(unit, Fill(0));
    }
  } else {
    bytes(bs);
  }
}

void Writer::fill(std::int64_t n, const Fill& f) {
  if (n <= 0) return;
  std::size_t at = b->data.size();
  if (!f.fn) {
    b->data.resize(at + static_cast<std::size_t>(n), static_cast<std::uint8_t>(f.byte));
    return;
  }
  b->data.resize(at + static_cast<std::size_t>(n));
  for (std::int64_t i = 0; i < n; i++) b->data[at + static_cast<std::size_t>(i)] = f.at(i);
}

void Writer::pad(i128 n, const Fill& f) {
  if (n < 0 || n > (static_cast<i128>(1) << 40)) fail(ErrorCode::Range, "invalid padding length " + to_string(n));
  fill(static_cast<std::int64_t>(n), f);
}

static std::int64_t checked_align(i128 to) {
  if (to <= 0 || to > (static_cast<i128>(1) << 40)) fail(ErrorCode::Range, "invalid alignment " + to_string(to));
  return static_cast<std::int64_t>(to);
}

std::int64_t file_start(Block* b, std::int64_t to) {
  Region* r = b->region;
  std::int64_t start;
  if (b == r->root)
    start = 0;
  else if (b->fixed_at)
    start = *b->fixed_at;
  else {
    b->align = lcm(b->align, to);
    start = 0;
  }
  if (r->anchor) start += file_start(r->anchor->block, to) + r->anchor->at;
  return start;
}

void Writer::align_at(i128 to, const Fill& f, bool file) {
  std::int64_t t = checked_align(to);
  std::int64_t start;
  if (file)
    start = file_start(b, t);
  else {
    std::optional<std::int64_t> known = b == region->root ? std::optional<std::int64_t>(0) : b->fixed_at;
    if (!known) b->align = lcm(b->align, t);
    start = known.value_or(0);
  }
  std::int64_t v = start + b->size();
  fill((((-v) % t) + t) % t, f);
}

void Writer::region_align_end(i128 to, bool file, const Fill& fill) {
  std::int64_t t = checked_align(to);
  if (fill.fn || fill.byte != 0) region->align_end_fills.push_back(Region::AlignEndFill{t, file, fill});
  if (!file)
    region->align_end = lcm(region->align_end, t);
  else
    region->align_ends.push_back(Region::AlignEnd{t, file});
}

std::function<std::int64_t()> Writer::end_at() const {
  WindowPtr win = window_;
  Region* r = region;
  return [win, r]() -> std::int64_t {
    if (win && win->size >= 0) return std::max<std::int64_t>(win->block->pos, 0) + win->at + win->size;
    return r->output ? static_cast<std::int64_t>(r->output->size()) : r->root->size();
  };
}

void Writer::size_window(std::int64_t start, i128 n, const WindowPtr& win, bool fills, const Fill& f) {
  if (win) {
    win->size = n < 0 ? 0 : static_cast<std::int64_t>(n);
    window_ = win->outer;
  }
  if (n < 0 || n > (static_cast<i128>(1) << 53)) fail(ErrorCode::Range, "invalid size " + to_string(n));
  std::int64_t used = b->size() - start;
  if (used > n)
    fail(ErrorCode::Derive, "content of " + std::to_string(used) + " bytes does not fit size " + to_string(n));
  if (fills && used < n)
    fail(ErrorCode::Derive, "content of " + std::to_string(used) + " bytes reads to the end of its window: shorter than size " + to_string(n));
  fill(static_cast<std::int64_t>(n) - used, f);
}

void Writer::reserve(std::int64_t n, int phase, std::function<void(Bytes& out, std::int64_t abs)> run) {
  Block* block = b;
  std::int64_t at = block->size();
  fill(n, Fill(0));
  region->fixups.push_back(Fixup{block, at, phase, depth, path(), std::move(run), n});
}

void Writer::defer_prim(Prim k, bool le, std::function<i128()> compute, int phase) {
  reserve(prim_info(k).size, phase, [k, le, compute = std::move(compute)](Bytes& out, std::int64_t abs) {
    store_prim(out.data() + abs, k, check_prim(compute(), k), le);
  });
}

void Writer::defer_dyn_int(i128 width, bool is_signed, bool le, std::function<i128()> compute, int phase) {
  if (width < 0 || width > 8)
    fail(ErrorCode::Range, "integer width " + to_string(width) + " is not 0..8");
  int w = static_cast<int>(width);
  reserve(w, phase, [w, is_signed, le, compute = std::move(compute)](Bytes& out, std::int64_t abs) {
    write_dyn_int(out.data() + abs, w, compute(), is_signed, le);
  });
}

void Writer::defer_float(Prim k, bool le, std::function<double()> compute, int phase) {
  reserve(prim_info(k).size, phase, [k, le, compute = std::move(compute)](Bytes& out, std::int64_t abs) {
    store_prim_float(out.data() + abs, k, compute(), le);
  });
}

void Writer::defer_bytes(std::int64_t n, std::function<Bytes()> compute, int phase) {
  reserve(n, phase, [n, compute = std::move(compute)](Bytes& out, std::int64_t abs) {
    Bytes v = compute();
    if (static_cast<std::int64_t>(v.size()) != n)
      fail(ErrorCode::Derive, "derived bytes have length " + std::to_string(v.size()) + ", expected " + std::to_string(n));
    std::memcpy(out.data() + abs, v.data(), v.size());
  });
}

void Writer::defer_check(std::function<void()> run, int phase) {
  region->fixups.push_back(
      Fixup{b, 0, phase, depth, path(), [run = std::move(run)](Bytes&, std::int64_t) { run(); }});
}

void Writer::defer_check_late(std::function<void()> run) {
  root_region->fixups.push_back(Fixup{root_region->root, 0, 2, depth, path(),
                                      [run = std::move(run)](Bytes&, std::int64_t) { run(); }});
}

Placeable* Writer::new_placeable(std::string name, const PlaceOptions& opts) {
  region->placeables.push_back(std::make_unique<Placeable>(region->new_block(), std::move(name), opts));
  return region->placeables.back().get();
}

void Writer::fill_placeable(Placeable* p, const std::function<LEntry()>& write) {
  Restore<Block*> rb(b, p->block);
  Restore<std::int64_t> ri(index, -1);
  Restore<std::int64_t> rc(count, -1);
  p->content = write();
}

void Writer::note_origin(Placeable* p, const void* identity, const void* owner) {
  if (!origins || !region->sticky || !region->sticky->orig_root_size) return;
  const Origins::Range* o = nullptr;
  if (identity) {
    auto it = origins->objects.find(identity);
    if (it != origins->objects.end()) o = &it->second;
  }
  if (!o && owner) {
    auto it = origins->slots.find(std::make_pair(owner, p->name));
    if (it != origins->slots.end()) o = &it->second;
  }
  if (o && o->pos >= origin_base) {
    p->orig = o->pos - origin_base;
    p->orig_size = o->size;
  }
}

Placeable* Writer::target(const void* identity, const std::string& key, std::string name,
                          const std::function<LEntry()>& write, const PlaceOptions& opts, const void* owner) {
  if (identity) {
    auto k = std::make_pair(identity, key);
    auto it = region->identity.find(k);
    if (it != region->identity.end()) return it->second;
    Placeable* p = new_placeable(std::move(name), opts);
    region->identity.emplace(k, p);
    note_origin(p, identity, owner);
    fill_placeable(p, write);
    return p;
  }
  Placeable* p = new_placeable(std::move(name), opts);
  note_origin(p, nullptr, owner);
  fill_placeable(p, write);
  return p;
}

Placeable* Writer::place(std::string name, const std::function<LEntry()>& write, const PlaceOptions& opts,
                         const void* owner, const void* identity, const std::string& key) {
  if (identity) {
    auto k = std::make_pair(identity, key);
    auto it = region->identity.find(k);
    if (it != region->identity.end() && it->second->anchor_block) {
      // an inline value: it must sit at the fixed offset, if any
      Placeable* hit = it->second;
      if (opts.fixed) {
        std::int64_t fixed = *opts.fixed;
        defer_check([hit, fixed] {
          if (hit->position() != fixed)
            fail(ErrorCode::Overlap, hit->name + " is not at its fixed offset");
        });
      }
      return hit;
    }
    if (it != region->identity.end() && it->second->fixed == opts.fixed) return it->second;
    Placeable* p = new_placeable(std::move(name), opts);
    if (it == region->identity.end()) region->identity.emplace(k, p);
    note_origin(p, nullptr, owner);
    fill_placeable(p, write);
    return p;
  }
  Placeable* p = new_placeable(std::move(name), opts);
  note_origin(p, nullptr, owner);
  fill_placeable(p, write);
  return p;
}

void Writer::anchor(const void* identity, const std::string& key, std::string name) {
  if (!identity) return;
  auto k = std::make_pair(identity, key);
  if (region->identity.count(k)) return;
  region->anchor_blocks.push_back(std::make_unique<Block>(region));
  region->anchors.push_back(std::make_unique<Placeable>(region->anchor_blocks.back().get(), std::move(name), PlaceOptions{}));
  Placeable* p = region->anchors.back().get();
  p->anchor_block = b;
  p->anchor_at = b->size();
  region->identity.emplace(k, p);
}

RefTarget* Writer::ref_target(const std::string& key, const void* identity, std::string name,
                              std::function<Bytes()> encode) {
  region->anchor_blocks.push_back(std::make_unique<Block>(region));
  region->ref_targets.push_back(
      std::make_unique<RefTarget>(region->anchor_blocks.back().get(), std::move(name), region->escalate));
  RefTarget* target = region->ref_targets.back().get();
  RefResolve u;
  u.target = target;
  u.key = key;
  u.path = path();
  u.value = identity;
  // Objects resolve by identity first; their encoding is computed only when that fails. Values
  // match by encoding.
  if (identity)
    u.encode = std::move(encode);
  else
    u.encoding = encode();
  region->ref_resolves.push_back(std::move(u));
  return target;
}

void Writer::adopt_refs(Region& nested, Block* block, std::int64_t at) {
  for (const auto& u : nested.unresolved_refs) {
    std::int64_t inner = u.base ? u.base->abs() : 0;
    RefResolve v = u;
    v.target->escalate = region->escalate;
    v.base = Mark{block, at + inner};
    region->ref_resolves.push_back(std::move(v));
  }
  for (const auto& f : nested.unresolved_fixups) {
    Fixup g = f;
    g.block = block;
    g.at = at + f.block->pos + f.at;
    if (g.phase < 2) g.phase = 1;
    region->fixups.push_back(std::move(g));
  }
}

void Region::adopt_root(const LEntry& l, bool take_layout) {
  if (auto s = std::get_if<std::shared_ptr<LStruct>>(&l)) {
    lroot = *s;
    if (take_layout && !layout) layout = (*s)->layout;
  } else if (!std::holds_alternative<std::monostate>(l)) {
    lroot = std::make_shared<LStruct>();
    lroot->set("$", l);
  }
}

void Writer::finish_nested(Region& r, const std::function<LEntry()>& write, bool take_layout) {
  Restore<Region*> rr(region, &r);
  Restore<Block*> rb(b, r.root);
  Restore<WindowPtr> rw(window_, nullptr);
  Restore<std::int64_t> ri(index, index);
  Restore<std::int64_t> rc(count, count);
  r.adopt_root(write(), take_layout);
  r.finish();
}

Bytes Writer::sub_region(const Layout* layout, const std::function<LEntry()>& write) {
  Region nested;
  nested.layout = layout;
  if (region->sticky) nested.sticky = StickyPolicy{region->sticky->grow, std::nullopt, std::nullopt};
  finish_nested(nested, write, false);
  return std::move(*nested.output);
}

void Writer::base(const Layout* layout, const std::function<LEntry()>& write, const void* value) {
  auto nested = std::make_unique<Region>();
  nested->layout = layout;
  nested->escalate = true;
  // A nested base written inline lands where the enclosing block is now (`from: file` origins).
  nested->anchor = Region::Anchor{b, b->size()};
  std::int64_t base_origin = origin_base;
  if (region->sticky) {
    nested->sticky = StickyPolicy{region->sticky->grow, std::nullopt, std::nullopt};
    // An unchanged nested base keeps its targets where they were (relative to its own start).
    if (origins && value && region->sticky->orig_root_size) {
      auto it = origins->bases.find(value);
      if (it != origins->bases.end()) {
        nested->sticky = StickyPolicy{region->sticky->grow, it->second.inline_size, it->second.size};
        base_origin = it->second.base;
      }
    }
  }
  {
    Restore<std::int64_t> ro(origin_base, base_origin);
    finish_nested(*nested, write, true);
  }
  Block* block = b;
  std::int64_t at = block->size();
  bytes(*nested->output);
  if (!nested->unresolved_refs.empty() || !nested->unresolved_fixups.empty()) {
    adopt_refs(*nested, block, at);
    region->kept.push_back(std::move(nested));
  }
}

Bytes serialize_root(const Layout* layout, std::int64_t align_end, const std::function<LEntry(Writer&)>& write,
                     const Sticky* sticky) {
  Region region;
  region.layout = layout;
  region.align_end = align_end;
  Writer w(&region);
  if (sticky) {
    region.sticky = StickyPolicy{sticky->grow, sticky->root_inline, sticky->size};
    w.origins = sticky->origins;
  }
  region.adopt_root(write(w), true);
  region.finish();
  return std::move(*region.output);
}

std::int64_t layout_alignment(std::int64_t n) {
  if (n < 1) fail(ErrorCode::Range, "layout alignment " + std::to_string(n) + " is below 1");
  return n;
}

std::int64_t layout_padding(std::int64_t n) {
  if (n < 0) fail(ErrorCode::Range, "layout padding " + std::to_string(n) + " is negative");
  return n;
}

void check_placement(i128 offset, const Placeable* p, const char* name) {
  // An empty target reads back the same wherever its offset points.
  bool empty = p->is_ref_target() ? static_cast<const RefTarget*>(p)->resolved_size == 0
                                  : p->block->size() == 0;
  if (empty) return;
  if (offset != static_cast<i128>(p->position()))
    fail(ErrorCode::Derive, std::string(name) + " was placed at " + std::to_string(p->position()) +
                                " but its offset expression gives " + to_string(offset));
}

void check_length(std::int64_t actual, i128 expected) {
  if (static_cast<i128>(actual) != expected)
    fail(ErrorCode::Derive, std::to_string(actual) + " elements given, the length expression says " +
                                to_string(expected));
}

}  // namespace yaffle
