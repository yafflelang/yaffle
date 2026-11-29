// The layout engine (docs/IR.md §4): assigns every placeable of a base region a position.
//
// - Default order: the base's own bytes first, then each placeable's unit in pre-order (a unit =
//   the target's own bytes, then its own targets).
// - `layout { … }` items of a struct order that struct's own targets: a path naming a placeable
//   places its unit (minus anything already placed); a path naming inline data or `[*]` elements
//   places the remaining units reachable from there; `this` places the struct's own bytes. Items
//   of an outer struct claim the placeables they name, so they pull groups out of inner layouts.
// - Item layers apply to every block an item places unless a nested item has its own. Placement
//   constraints and the alignment a block's content needs add to that.
// - Fixed placements go exactly where they say; overlaps are OVERLAP errors and sequential
//   placement flows around them.
// - Sticky mode (view commits): placeables keep their original positions where possible.
#include <unordered_set>

#include "yaffle/yaffle.hpp"

namespace yaffle {

namespace {

std::int64_t align_up(std::int64_t x, std::int64_t a) { return a <= 1 ? x : (x + a - 1) / a * a; }

using Layers = std::vector<LayoutLayer>;

struct Range {
  std::int64_t start;
  std::int64_t end;
  std::string name;
};

std::int64_t mod(std::int64_t a, std::int64_t m) { return ((a % m) + m) % m; }

/// What an entry holds: a placeable's content (null when it has none), else the entry itself.
const LEntry* content_of(const LEntry& e) {
  auto pp = std::get_if<Placeable*>(&e);
  if (!pp) return &e;
  return std::holds_alternative<std::monostate>((*pp)->content) ? nullptr : &(*pp)->content;
}

/// Appends the (non-empty) elements of an array entry.
void push_elements(const LEntry* e, std::vector<LEntry>& out) {
  if (auto a = e ? std::get_if<std::shared_ptr<LArray>>(e) : nullptr)
    for (const auto& it : (*a)->items)
      if (!std::holds_alternative<std::monostate>(it)) out.push_back(it);
}

/// Entries a layout path reaches from `s` (descending through placeables' contents).
std::vector<LEntry> resolve_path(const LEntry& s, const std::vector<std::string>& path) {
  std::vector<LEntry> cur{s};
  for (const auto& seg : path) {
    std::vector<LEntry> next;
    for (const LEntry& e : cur) {
      const LEntry* c = content_of(e);
      if (seg == "*")
        push_elements(c, next);
      else if (auto st = c ? std::get_if<std::shared_ptr<LStruct>>(c) : nullptr) {
        if (const LEntry* f = (*st)->get(seg)) next.push_back(*f);
      }
    }
    cur = std::move(next);
  }
  return cur;
}

struct Requirement {
  std::int64_t align = 1;
  std::vector<std::pair<std::int64_t, std::int64_t>> residues;
};

bool meets_constraint(const Placeable* p, std::int64_t pos) {
  if (!p->constraint || p->constraint->modulus <= 1) return true;
  std::int64_t m = p->constraint->modulus;
  return mod(pos, m) == mod(p->constraint->remainder, m);
}

bool meets_residues(const Requirement& req, std::int64_t pos) {
  for (const auto& r : req.residues)
    if (mod(pos, r.first) != r.second) return false;
  return true;
}

bool fits(const Placeable* p, const Requirement& req, std::int64_t pos) {
  return (req.align <= 1 || pos % req.align == 0) && meets_residues(req, pos) && meets_constraint(p, pos);
}

class Engine {
 public:
  explicit Engine(Region& r) : region(r), cursor(r.root->size()) {
    if (r.root->size()) reserved.push_back(Range{0, r.root->size(), "base"});
  }

  Region& region;
  std::int64_t cursor;
  std::vector<Range> reserved;
  std::unordered_set<Placeable*> claimed;
  std::unordered_set<Placeable*> visiting;
  std::unordered_map<Placeable*, Requirement> trailer_reqs;
  /// Hook for sticky mode: called for every block placed (first time only).
  std::function<void(Placeable*, const Layers&)> on_place;
  std::unordered_set<Placeable*> seen;

  void place_fixed(Placeable* p) {
    std::int64_t start = *p->fixed;
    if (start < 0) fail(ErrorCode::Range, "invalid fixed offset " + std::to_string(start) + " for " + p->name);
    std::int64_t stop = start + p->block->size();
    if (stop > start) {
      for (const auto& r : reserved) {
        if (start < r.end && r.start < stop)
          fail(ErrorCode::Overlap, p->name + " at [" + hex(start) + ", " + hex(stop) + ") overlaps " + r.name + " at [" +
                                       hex(r.start) + ", " + hex(r.end) + ")");
      }
      reserved.push_back(Range{start, stop, p->name});
    }
    p->block->pos = start;
    // an empty target at a given offset doesn't extend the region (any stored offset is accepted)
    if (stop == start) p->block->kept = true;
  }

  std::int64_t satisfy(const Placeable* p, std::int64_t align, std::int64_t from) {
    std::int64_t pos = align_up(p->min && *p->min > from ? *p->min : from, align);
    if (p->constraint && p->constraint->modulus > 1) {
      std::int64_t m = p->constraint->modulus;
      std::int64_t r = mod(p->constraint->remainder, m);
      std::int64_t guard = 0;
      while (mod(pos, m) != r) {
        pos += align;
        if (++guard > m)
          fail(ErrorCode::Derive, "placement constraint = " + std::to_string(r) + " (mod " + std::to_string(m) +
                                      ") cannot be met with alignment " + std::to_string(align));
      }
    }
    return pos;
  }

  /// Smallest position ≥ from satisfying alignment and constraint and not overlapping fixed ranges.
  std::int64_t find_pos(const Placeable* p, std::int64_t align, std::int64_t from) {
    std::int64_t size = p->block->size();
    std::int64_t pos = satisfy(p, align, from);
    for (int guard = 0; guard < 100000; guard++) {
      const Range* hit = nullptr;
      if (size > 0)
        for (const auto& r : reserved)
          if (pos < r.end && r.start < pos + size) {
            hit = &r;
            break;
          }
      if (!hit) return pos;
      pos = satisfy(p, align, hit->end);
    }
    fail(ErrorCode::Overlap, "no room for " + p->name);
  }

  Requirement requirement(const Placeable* p, const Layers& layers) const {
    Requirement req{p->block->align, {}};
    for (const auto& l : layers) {
      if (l.kind != LayoutLayer::Kind::Align) continue;
      if (l.file) {
        std::int64_t origin = file_start(region.root, l.n);
        req.residues.emplace_back(l.n, mod(-origin, l.n));
      } else
        req.align = lcm(req.align, l.n);
    }
    return req;
  }

  std::int64_t find_pos_for(const Placeable* p, const Requirement& req, std::int64_t from) {
    std::int64_t pos = find_pos(p, req.align, from);
    for (std::int64_t guard = 0; !meets_residues(req, pos); guard++) {
      if (guard > (1 << 20)) fail(ErrorCode::Derive, "no position satisfies the alignment of " + p->name);
      pos = find_pos(p, req.align, pos + 1);
    }
    return pos;
  }

  void place_block(Placeable* p, const Layers& layers) {
    if (on_place && seen.insert(p).second) on_place(p, layers);
    if (p->trailer) {
      if (!trailer_reqs.count(p)) trailer_reqs.emplace(p, requirement(p, layers));
      return;
    }
    if (p->placed()) {
      // Reaching a fixed placement moves the running position past it.
      if (p->fixed && !p->block->kept) cursor = std::max(cursor, p->block->pos + p->block->size());
      return;
    }
    Requirement req = requirement(p, layers);
    std::int64_t c = cursor;
    for (const auto& l : layers)
      if (l.kind == LayoutLayer::Kind::PadBefore) c += l.n;
    std::int64_t pos = find_pos_for(p, req, c);
    p->block->pos = pos;
    c = pos + p->block->size();
    for (const auto& l : layers) {
      if (l.kind == LayoutLayer::Kind::PadAfter)
        c += l.n;
      else if (l.kind == LayoutLayer::Kind::AlignEnd)
        c = align_up(c, l.n);
    }
    cursor = std::max(cursor, c);
  }

  void place_unit(Placeable* p, const Layers& layers) {
    if (visiting.count(p)) {
      place_block(p, layers);
      return;
    }
    visiting.insert(p);
    struct Unvisit {
      Engine& e;
      Placeable* p;
      ~Unvisit() { e.visiting.erase(p); }
    } unvisit{*this, p};
    if (auto s = std::get_if<std::shared_ptr<LStruct>>(&p->content)) {
      process_struct(*s, (*s)->layout, p, layers);
    } else {
      place_block(p, layers);
      if (!std::holds_alternative<std::monostate>(p->content)) place_remaining(p->content, layers);
    }
  }

  void place_remaining(const LEntry& e, const Layers& layers) {
    if (auto pp = std::get_if<Placeable*>(&e)) {
      // A placeable claimed by a container's item is placed by that item only.
      if (!claimed.count(*pp)) place_unit(*pp, layers);
    } else if (auto a = std::get_if<std::shared_ptr<LArray>>(&e)) {
      for (const auto& it : (*a)->items)
        if (!std::holds_alternative<std::monostate>(it)) place_remaining(it, layers);
    } else if (auto s = std::get_if<std::shared_ptr<LStruct>>(&e)) {
      process_struct(*s, (*s)->layout, nullptr, layers);
    }
  }

  void process_struct(const std::shared_ptr<LStruct>& s, const Layout* items, Placeable* self, const Layers& inherited) {
    if (items && !items->empty()) {
      // Claim every placeable an item names, so no other unit places it first.
      std::vector<Placeable*> mine;
      claim_items(LEntry(s), *items, mine);
      bool has_this = false;
      for (const auto& item : *items)
        if (item.is_this) has_this = true;
      if (self && !has_this) place_block(self, inherited);
      place_items(LEntry(s), *items, self, inherited, mine);
      for (Placeable* p : mine) claimed.erase(p);
      if (self) place_block(self, inherited);
    } else if (self) {
      place_block(self, inherited);
    }
    for (const auto& f : s->fields) place_remaining(f.second, inherited);
  }

  /// Claims every placeable the items name.
  void claim_items(const LEntry& s, const Layout& items, std::vector<Placeable*>& mine) {
    for (const auto& item : items) {
      if (item.is_this) continue;
      for (const LEntry& e : resolve_path(s, item.path)) {
        if (auto pp = std::get_if<Placeable*>(&e)) {
          Placeable* p = *pp;
          if (!claimed.count(p) && !p->placed()) {
            claimed.insert(p);
            mine.push_back(p);
          }
        }
      }
    }
  }

  /// Places the items in order (`self` is what `this` names).
  void place_items(const LEntry& s, const Layout& items, Placeable* self, const Layers& inherited,
                   const std::vector<Placeable*>& mine) {
    for (const auto& item : items) {
      const Layers& layers = item.layers.empty() ? inherited : item.layers;
      if (item.is_this) {
        if (self) place_block(self, layers);
        continue;
      }
      for (const LEntry& e : resolve_path(s, item.path)) {
        if (auto pp = std::get_if<Placeable*>(&e)) {
          Placeable* p = *pp;
          if (std::find(mine.begin(), mine.end(), p) != mine.end()) {
            claimed.erase(p);
            place_unit(p, layers);
          } else if (!claimed.count(p)) {
            place_unit(p, layers);
          }
        } else {
          place_remaining(e, layers);
        }
      }
    }
  }

  void run_default() {
    if (region.lroot) process_struct(region.lroot, region.layout, nullptr, {});
    for (const auto& p : region.placeables)
      if (!p->trailer && !p->placed()) place_unit(p.get(), {});
  }
};

void place_trailers(Region& region, const Engine& engine, const StickyPolicy* policy) {
  std::vector<Placeable*> trailers;
  for (const auto& p : region.placeables)
    if (p->trailer) trailers.push_back(p.get());
  if (trailers.empty()) return;
  for (Placeable* p : trailers) {
    std::int64_t k = *p->trailer;
    if (k < 0) fail(ErrorCode::Range, "invalid trailer offset $end - " + std::to_string(k) + " for " + p->name);
    if (p->block->size() > k)
      fail(ErrorCode::Overlap, "trailer " + p->name + " encodes to " + std::to_string(p->block->size()) +
                                   " bytes, exceeding $end - " + std::to_string(k));
  }
  for (std::size_t i = 0; i < trailers.size(); i++) {
    Placeable* a = trailers[i];
    if (a->block->size() == 0) continue;
    std::int64_t a_start = -*a->trailer;
    std::int64_t a_end = a_start + a->block->size();
    for (std::size_t j = i + 1; j < trailers.size(); j++) {
      Placeable* b = trailers[j];
      if (b->block->size() == 0) continue;
      std::int64_t b_start = -*b->trailer;
      std::int64_t b_end = b_start + b->block->size();
      if (a_start < b_end && b_start < a_end)
        fail(ErrorCode::Overlap, "trailers " + a->name + " and " + b->name + " overlap");
    }
  }
  std::vector<Range> occupied;
  std::int64_t max_end = region.root->size();
  if (region.root->size() > 0) occupied.push_back(Range{0, region.root->size(), "base"});
  for (const auto& p : region.placeables) {
    if (p->trailer || p->block->pos < 0) continue;
    if (p->block->size() > 0 || !p->block->kept) max_end = std::max(max_end, p->block->pos + p->block->size());
    if (p->block->size() > 0) occupied.push_back(Range{p->block->pos, p->block->pos + p->block->size(), p->name});
  }
  if (policy && policy->grow != Grow::Splice && policy->orig_size) max_end = std::max(max_end, *policy->orig_size);
  std::int64_t region_end = max_end;
  for (Placeable* p : trailers) {
    std::int64_t k = *p->trailer;
    region_end = std::max({region_end, k, p->min.value_or(0) + k});
    if (region.root->size() > 0) region_end = std::max(region_end, region.root->size() + k);
  }
  for (int guard = 0; guard < (1 << 16); guard++) {
    region_end = align_region_end_size(region, region_end);
    bool bumped = false;
    for (Placeable* p : trailers) {
      std::int64_t k = *p->trailer;
      std::int64_t pos = region_end - k;
      std::int64_t pmin = p->min.value_or(0);
      if (pos < pmin) {
        region_end = pmin + k;
        bumped = true;
        break;
      }
      if (p->block->size() > 0) {
        std::int64_t end = pos + p->block->size();
        const Range* hit = nullptr;
        for (const auto& r : occupied) {
          if (pos < r.end && r.start < end) {
            hit = &r;
            break;
          }
        }
        if (hit) {
          region_end = std::max(region_end + 1, hit->end + k);
          bumped = true;
          break;
        }
      }
      auto it = engine.trailer_reqs.find(p);
      Requirement req = it != engine.trailer_reqs.end() ? it->second : Requirement{p->block->align, {}};
      if (!fits(p, req, pos)) {
        region_end++;
        bumped = true;
        break;
      }
    }
    if (!bumped) {
      for (Placeable* p : trailers) p->block->pos = region_end - *p->trailer;
      region.min_size = std::max(region.min_size, region_end);
      return;
    }
  }
  fail(ErrorCode::Derive, "no region size satisfies all trailer alignments and constraints");
}

/// Default placement order and the requirement each placeable gets in it (sticky mode).
void default_order(Region& region, std::vector<Placeable*>& order,
                   std::unordered_map<Placeable*, Requirement>& reqs) {
  std::vector<std::int64_t> saved;
  for (const auto& p : region.placeables) saved.push_back(p->block->pos);
  for (const auto& p : region.placeables) p->block->pos = p->fixed && !p->trailer ? *p->fixed : -1;
  Engine engine(region);
  engine.on_place = [&](Placeable* p, const Layers& layers) {
    order.push_back(p);
    if (!p->placed()) reqs.emplace(p, engine.requirement(p, layers));
  };
  engine.run_default();
  for (std::size_t i = 0; i < region.placeables.size(); i++) region.placeables[i]->block->pos = saved[i];
}

void sticky_layout(Region& region, const StickyPolicy& policy) {
  std::vector<Placeable*> order;
  std::unordered_map<Placeable*, Requirement> reqs;
  default_order(region, order, reqs);
  auto req_of = [&](const Placeable* p) {
    auto it = reqs.find(const_cast<Placeable*>(p));
    return it != reqs.end() ? it->second : Requirement{p->block->align, {}};
  };
  for (const auto& p : region.placeables) p->block->pos = -1;
  Engine engine(region);
  for (const auto& p : region.placeables)
    if (p->fixed && !p->trailer) engine.place_fixed(p.get());

  std::int64_t orig_root = *policy.orig_root_size;
  if (policy.grow == Grow::Error && region.root->size() != orig_root)
    fail(ErrorCode::Derive, "the base grew from " + std::to_string(orig_root) + " to " +
                                std::to_string(region.root->size()) + " bytes (grow: \"error\")");
  std::vector<Placeable*> old;
  for (const auto& p : region.placeables)
    if (p->orig && !p->fixed && !p->trailer) old.push_back(p.get());
  std::stable_sort(old.begin(), old.end(), [](Placeable* a, Placeable* b) { return *a->orig < *b->orig; });
  std::vector<Placeable*> to_end;
  std::int64_t orig_cursor = orig_root;
  std::int64_t orig_end = policy.orig_size.value_or(orig_root);
  auto past_end = [&](const Placeable* p) { return p->orig_size && *p->orig_size == 0 && *p->orig > orig_end; };
  for (Placeable* p : old)
    if (!past_end(p)) orig_end = std::max(orig_end, *p->orig + p->orig_size.value_or(0));

  for (Placeable* p : old) {
    std::int64_t size = p->block->size();
    std::int64_t orig_size = p->orig_size.value_or(size);
    bool grows = size > orig_size;
    if (policy.grow == Grow::Error && size != orig_size)
      fail(ErrorCode::Derive, p->name + " changed size from " + std::to_string(orig_size) + " to " +
                                  std::to_string(size) + " (grow: \"error\")");
    Requirement req = req_of(p);
    if (size == 0 && orig_size == 0 && policy.grow != Grow::Splice && fits(p, req, *p->orig)) {
      p->block->pos = *p->orig;
      p->block->kept = past_end(p);
      continue;
    }
    if (grows && (policy.grow == Grow::Default || policy.grow == Grow::Append)) {
      to_end.push_back(p);
      orig_cursor = std::max(orig_cursor, *p->orig + orig_size);
      continue;
    }
    // The part of the original gap that alignment does not explain is kept.
    std::int64_t extra = std::max<std::int64_t>(0, *p->orig - align_up(orig_cursor, req.align));
    std::int64_t pos;
    bool keep = fits(p, req, *p->orig);
    if (policy.grow == Grow::Splice) {
      pos = engine.cursor == orig_cursor && keep ? *p->orig
                                                 : engine.find_pos_for(p, req, engine.cursor + extra);
    } else if (engine.cursor <= *p->orig && keep) {
      pos = *p->orig;
      bool clash = false;
      for (const auto& r : engine.reserved)
        if (pos < r.end && r.start < pos + size) clash = true;
      if (clash) pos = engine.find_pos_for(p, req, pos);
    } else if (policy.grow == Grow::Append || !keep) {
      to_end.push_back(p);
      orig_cursor = std::max(orig_cursor, *p->orig + orig_size);
      continue;
    } else {
      pos = engine.find_pos_for(p, req, engine.cursor + extra);
    }
    p->block->pos = pos;
    engine.cursor = std::max(engine.cursor, pos + size);
    orig_cursor = std::max(orig_cursor, *p->orig + orig_size);
  }
  // Moved and new placeables go at the end, in default layout order.
  if (policy.grow != Grow::Splice) engine.cursor = std::max(engine.cursor, orig_end);
  std::unordered_set<Placeable*> rest(to_end.begin(), to_end.end());
  for (const auto& p : region.placeables)
    if (!p->placed() && !p->trailer) rest.insert(p.get());
  for (Placeable* p : order) {
    if (!rest.count(p) || p->placed() || p->trailer) continue;
    p->block->pos = engine.find_pos_for(p, req_of(p), engine.cursor);
    engine.cursor = p->block->pos + p->block->size();
  }
  for (const auto& p : region.placeables) {
    if (!p->placed() && !p->trailer) {
      p->block->pos = engine.find_pos(p.get(), p->block->align, engine.cursor);
      engine.cursor = p->block->pos + p->block->size();
    }
  }
  place_trailers(region, engine, &policy);
}

}  // namespace

void layout_region(Region& region) {
  if (region.sticky && region.sticky->orig_root_size) {
    sticky_layout(region, *region.sticky);
    return;
  }
  for (const auto& p : region.placeables) p->block->pos = -1;
  Engine engine(region);
  for (const auto& p : region.placeables)
    if (p->fixed && !p->trailer) engine.place_fixed(p.get());
  engine.run_default();
  place_trailers(region, engine, nullptr);
}

}  // namespace yaffle
