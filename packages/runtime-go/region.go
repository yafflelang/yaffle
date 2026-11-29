package yaffle

import "slices"

// What generated writers produce: blocks of bytes with fixups, placeables (pointer and `at`
// targets) and the structure the layout engine matches `layout` paths against; and regions,
// which lay their blocks out, assemble them and run the fixups.

// ── structure for layout ────────────────────────────────────────────────────

// LEntry is an LStruct, an LArray or a *Placeable.
type LEntry interface{ isLEntry() }

// LStruct holds the placeables reachable from one struct instance, by field.
type LStruct struct {
	Layout []LayoutItem
	names  []string
	fields map[string]LEntry
}

func (*LStruct) isLEntry() {}

// NewLStruct starts the layout structure of a struct instance.
func NewLStruct(layout []LayoutItem) *LStruct {
	return &LStruct{Layout: layout, fields: map[string]LEntry{}}
}

// Set records a field's entry (nil entries are ignored).
func (s *LStruct) Set(name string, e LEntry) {
	if e == nil || isNilEntry(e) {
		return
	}
	if _, ok := s.fields[name]; !ok {
		s.names = append(s.names, name)
	}
	s.fields[name] = e
}

func (s *LStruct) get(name string) LEntry { return s.fields[name] }

func isNilEntry(e LEntry) bool {
	switch x := e.(type) {
	case *LStruct:
		return x == nil
	case *LArray:
		return x == nil
	case *Placeable:
		return x == nil
	}
	return false
}

// LArray holds the entries of an array's elements.
type LArray struct {
	Items []LEntry
}

func (*LArray) isLEntry() {}

// Push appends an element's entry (nil allowed).
func (a *LArray) Push(e LEntry) {
	if e != nil && isNilEntry(e) {
		e = nil
	}
	a.Items = append(a.Items, e)
}

// PlaceOpts are the options of a placeable.
type PlaceOpts struct {
	// Modulus/Remainder: `at` constraint from a derived linear offset (Modulus 0 = none).
	Modulus, Remainder int
	// Fixed: exactly this base-relative offset (HasFixed).
	Fixed    int
	HasFixed bool
	// Min: laid out no lower than this base-relative offset (HasMin): `at base + start`.
	Min    int
	HasMin bool
	// Trailer: placed at `$end - Trailer` (HasTrailer).
	Trailer    int
	HasTrailer bool
}

type unresolvedRef struct{}

// Placeable is a pointer or `at` target: its block plus the structure of its content.
type Placeable struct {
	Block   *Block
	Content LEntry
	Opts    PlaceOpts
	Name    string
	// Commit mode (views): original position and size, -1 if none.
	Orig, OrigSize int
	// The extent of the field that placed it first (its recorded layer sizes).
	extent *Extent
	// An inline struct value a pointer or `at` field refers to: it sits where it was written.
	anchor *Mark
	// `@ref` target resolved after layout and block assembly.
	isRef        bool
	resolved     bool
	resolvedPos  int
	resolvedSize int
	escalate     bool
}

func (*Placeable) isLEntry() {}

func (p *Placeable) placed() bool {
	if p.isRef {
		return p.resolved
	}
	return p.anchor != nil || p.Block.Pos >= 0
}

// pos is the base-relative position (after layout), -1 before.
func (p *Placeable) pos() int {
	if p.isRef {
		if p.resolved {
			return p.resolvedPos
		}
		if p.escalate {
			panic(unresolvedRef{})
		}
		Fail(REF, "target %s was not resolved", p.Name)
	}
	if p.anchor != nil {
		if p.anchor.Block.Pos < 0 {
			return -1
		}
		return p.anchor.Block.Pos + p.anchor.At
	}
	return p.Block.Pos
}

// Pos returns the base-relative position once laid out.
func (p *Placeable) Pos() int { return p.pos() }

// Size returns the encoded byte size of the placeable once filled or resolved.
func (p *Placeable) Size() int {
	if p.isRef {
		return p.resolvedSize
	}
	return p.Block.Size
}

func newPlaceable(b *Block, name string, opts PlaceOpts) *Placeable {
	p := &Placeable{Block: b, Name: name, Opts: opts, Orig: -1, OrigSize: -1}
	if opts.HasFixed && !opts.HasTrailer {
		b.fixedAt = opts.Fixed
		b.hasFixedAt = true
	}
	return p
}

// ── blocks ──────────────────────────────────────────────────────────────────

type part struct {
	at   int
	data []byte
	// prov is the offset in the view's original bytes the data was copied from (-1: none).
	prov int
}

// Block is a run of bytes placed as a unit.
type Block struct {
	parts  []part
	cur    []byte
	curAt  int
	Size   int
	align  int
	Pos    int
	region *Region

	fixedAt    int
	hasFixedAt bool
	kept       bool
}

func newBlock(r *Region) *Block { return &Block{align: 1, Pos: -1, region: r} }

func (b *Block) seal() {
	if len(b.cur) > 0 {
		b.parts = append(b.parts, part{at: b.curAt, data: b.cur, prov: -1})
		b.cur = nil
	}
	b.curAt = b.Size
}

func (b *Block) grow(n int) []byte {
	if b.cur == nil {
		b.cur = make([]byte, 0, max(64, n))
		b.curAt = b.Size
	}
	l := len(b.cur)
	if l+n > cap(b.cur) {
		next := make([]byte, l, max(2*cap(b.cur), l+n))
		copy(next, b.cur)
		b.cur = next
	}
	b.cur = b.cur[:l+n]
	b.Size += n
	return b.cur[l : l+n]
}

func (b *Block) u8(v byte) { b.grow(1)[0] = v }

func (b *Block) bytes(v []byte) { b.bytesProv(v, -1) }

func (b *Block) bytesProv(v []byte, prov int) {
	if len(v) >= 512 || prov >= 0 {
		b.seal()
		if len(v) > 0 {
			b.parts = append(b.parts, part{at: b.Size, data: v, prov: prov})
		}
		b.Size += len(v)
		b.curAt = b.Size
		return
	}
	copy(b.grow(len(v)), v)
}

func (b *Block) fill(n int, f Fill) {
	if n <= 0 {
		return
	}
	if f.Fn == nil && f.Byte == 0 && n >= 512 {
		b.bytes(make([]byte, n))
		return
	}
	dst := b.grow(n)
	for i := range dst {
		dst[i] = f.at(i)
	}
}

// slice copies bytes [start, end) of the block (fixups not applied).
func (b *Block) slice(start, end int) []byte {
	out := make([]byte, end-start)
	put := func(at int, data []byte) {
		a, z := max(start, at), min(end, at+len(data))
		if a < z {
			copy(out[a-start:], data[a-at:z-at])
		}
	}
	for _, p := range b.parts {
		put(p.at, p.data)
	}
	put(b.curAt, b.cur)
	return out
}

// pending reports whether a value in [start, end) of block is still to be filled in after layout.
func (r *Region) pending(block *Block, start, end int) bool {
	hits := func(b *Block, at, width int) bool { return b == block && at < end && at+width > start }
	for _, f := range r.fixups {
		if hits(f.block, f.at, f.width) {
			return true
		}
	}
	return false
}

func (b *Block) copyTo(out []byte, at int) {
	for _, p := range b.parts {
		copy(out[at+p.at:], p.data)
	}
	if len(b.cur) > 0 {
		copy(out[at+b.curAt:], b.cur)
	}
}

// ── fixups ──────────────────────────────────────────────────────────────────

// A fixup writes a value once the region is laid out. Phase 0 (sizes, positions, pointers) runs
// first, then @ref pointers are resolved, then phase 2 (content-dependent values: checksums,
// bytesof), innermost first.
type fixup struct {
	block *Block
	at    int
	width int // bytes reserved at `at` that run fills in (0 for a deferred check)
	phase int
	depth int
	path  []any
	run   func(out []byte, abs int)
}

// Mark is a position inside a block (absolute = block.Pos + At once laid out).
type Mark struct {
	Block *Block
	At    int
}

// SizeWin is an open `@size(n)` window: `$end` inside it is its end (size -1 until it closes).
type SizeWin struct {
	block *Block
	at    int
	size  int
	outer *SizeWin
}

// OpenWindow opens a `@size(n)` window at the current position (closed by SizeWindow).
func (w *Writer) OpenWindow() *SizeWin {
	w.window = &SizeWin{block: w.B, at: w.B.Size, size: -1, outer: w.window}
	return w.window
}

// EndAt is `$end` on write as a function evaluated after layout: the end of the innermost
// `@size` window open now, else of the current region (both base-relative).
func (w *Writer) EndAt() func() int {
	win, region := w.window, w.Region
	return func() int {
		if win != nil && win.size >= 0 {
			return max(win.block.Pos, 0) + win.at + win.size
		}
		if region.Output != nil {
			return len(region.Output)
		}
		return region.Root.Size
	}
}

// Abs is the base-relative position of the mark (after layout).
func (m Mark) Abs() int { return m.Block.Pos + m.At }

// Extent is the start/end of a field's encoding, for sizeof/offsetof/bytesof.
type Extent struct {
	block      *Block
	start      int
	end        int
	stages     map[int]int
	placeable  *Placeable
	emptyNull  bool
	plain      []byte
	preEncoded []byte
	regionSize func() int
}

// Stage records the byte length after layer stage k.
func (e *Extent) Stage(k, size int) {
	if e.stages == nil {
		e.stages = map[int]int{}
	}
	e.stages[k] = size
}

// SetPlain records the plain encoding (before any codec) if not yet recorded.
func (e *Extent) SetPlain(b []byte) {
	if e.plain == nil {
		e.plain = b
	}
}

// Size is the encoded size (sizeof).
func (e *Extent) Size() int {
	if e.regionSize != nil {
		return e.regionSize()
	}
	if e.preEncoded != nil {
		return len(e.preEncoded)
	}
	if e.placeable != nil {
		if e.placeable.isRef {
			return e.placeable.resolvedSize
		}
		return e.placeable.Block.Size
	}
	if e.end < 0 {
		return e.block.Size - e.start
	}
	return e.end - e.start
}

// Pos is the base-relative position (offsetof; valid after layout).
func (e *Extent) Pos() int {
	if e.placeable != nil {
		if e.emptyNull && e.Size() == 0 {
			return 0
		}
		return e.placeable.pos()
	}
	if e.block.Pos < 0 {
		Fail(DERIVE, "position used before layout")
	}
	return e.block.Pos + e.start
}

// StageSize is the encoded size after k layer stages (encodedSize).
func (e *Extent) StageSize(k int) int {
	if v, ok := e.stages[k]; ok {
		return v
	}
	if e.end >= 0 || e.preEncoded != nil {
		maxK := -1
		for kk := range e.stages {
			maxK = max(maxK, kk)
		}
		if k > maxK {
			return e.Size()
		}
	}
	Fail(DERIVE, "encoded size at layer %d is not available yet", k)
	return 0
}

// Bytes is the field's bytes in the finished region (content-dependent fixups only).
func (e *Extent) Bytes() []byte {
	if e.preEncoded != nil {
		return e.preEncoded
	}
	b := e.block
	if e.placeable != nil {
		b = e.placeable.Block
	}
	out := b.region.Output
	if out == nil {
		// An inline field already written: its bytes are final unless a value in them is still
		// to be filled in (`B(f(bytesof(hdr))) b`: an argument reading an earlier field).
		if e.placeable == nil && e.end >= 0 && !b.region.pending(b, e.start, e.end) {
			return b.slice(e.start, e.end)
		}
		Fail(DERIVE, "bytes of a field used before its region was assembled")
	}
	pos := e.Pos()
	return out[pos : pos+e.Size()]
}

// PlainBytes is the field's plain encoding (before layers).
func (e *Extent) PlainBytes() []byte {
	if e.plain != nil {
		return e.plain
	}
	all := e.Bytes()
	if v, ok := e.stages[0]; ok {
		return all[:v]
	}
	return all
}

// ── regions ─────────────────────────────────────────────────────────────────

type refSite struct {
	key        string
	block      *Block
	start, end int
	value      any
}

type refResolve struct {
	target   *Placeable
	key      string
	path     []any
	value    any
	encode   func() []byte
	encoding []byte
	base     *Mark
}

// Region is a base region: the base's own block at offset 0, plus everything placed in it.
type Region struct {
	Root        *Block
	blocks      []*Block
	placeables  []*Placeable
	fixups      []*fixup
	identity    map[any]map[string]*Placeable
	refSites    []refSite
	refResolves []refResolve
	LRoot       *LStruct
	Layout      []LayoutItem
	// minSize is the minimum region size (set by trailer placement).
	minSize int
	// AlignEnd pads the region's total size to a multiple (a base's @alignEnd); alignEnds are
	// the ones counted from the file.
	AlignEnd  int
	alignEnds []alignEnd
	// alignEndFills are the @alignEnd layers with a fill other than 0, innermost first.
	alignEndFills []alignEndFill
	// anchor is where a nested @base written inline lands in the enclosing region: anchorAt
	// bytes into that block. nil for a region that starts its own byte space (the root, a
	// codec's decoded side, a stream, a temporary encoding).
	anchor   *Block
	anchorAt int
	// escalate: @ref targets this region can't resolve are left in unresolvedRefs for the
	// enclosing region (a nested @base).
	escalate         bool
	unresolvedRefs   []refResolve
	unresolvedFixups []*fixup
	// Sticky is set in commit mode (views): keep unchanged placeables where they were.
	Sticky *StickyPolicy
	// Output holds the assembled bytes once the region is finished.
	Output []byte
}

func newRegion() *Region {
	r := &Region{AlignEnd: 1, identity: map[any]map[string]*Placeable{}}
	r.Root = newBlock(r)
	r.Root.Pos = 0
	r.blocks = append(r.blocks, r.Root)
	return r
}

func (r *Region) newBlock() *Block {
	b := newBlock(r)
	r.blocks = append(r.blocks, b)
	return b
}

// finish lays out, assembles and runs the fixups. Returns the region's bytes.
func (r *Region) finish() []byte {
	layoutRegion(r)
	size := r.minSize
	for _, b := range r.blocks {
		// an empty target kept at its stored offset (view commits) doesn't extend the region
		if b.Pos < 0 || (b.Size == 0 && b.kept) {
			continue
		}
		size = max(size, b.Pos+b.Size)
	}
	unpadded := size
	size = alignRegionEndSize(r, size)
	out := make([]byte, size)
	r.fillEnd(out, unpadded)
	for _, b := range r.blocks {
		if b.Pos >= 0 {
			b.copyTo(out, b.Pos)
		}
	}
	r.Output = out
	run := func(f *fixup, allowEscalate bool) {
		defer func() {
			if p := recover(); p != nil {
				if _, ok := p.(unresolvedRef); ok && allowEscalate {
					r.unresolvedFixups = append(r.unresolvedFixups, f)
					return
				}
				sealWith(p, f.path)
				panic(p)
			}
		}()
		f.run(out, f.block.Pos+f.at)
	}
	for _, f := range r.fixups {
		if f.phase == 0 {
			run(f, false)
		}
	}
	r.resolveRefs(out)
	for _, f := range r.fixups {
		if f.phase == 1 {
			run(f, r.escalate)
		}
	}
	var late []*fixup
	for _, f := range r.fixups {
		if f.phase >= 2 {
			late = append(late, f)
		}
	}
	// content formulas: innermost struct first (an outer one may cover its bytes), then by phase
	slices.SortStableFunc(late, func(x, y *fixup) int {
		if x.depth != y.depth {
			return y.depth - x.depth
		}
		return x.phase - y.phase
	})
	for _, f := range late {
		run(f, r.escalate)
	}
	return out
}

type encKey struct {
	key string
	enc string
}

type refHit struct {
	abs int
	len int
}

func (r *Region) resolveRefs(out []byte) {
	if len(r.refResolves) == 0 {
		return
	}
	byIdentity := map[any]map[string]refHit{}
	for _, s := range r.refSites {
		if s.block.Pos < 0 || s.value == nil {
			continue
		}
		abs := s.block.Pos + s.start
		m := byIdentity[s.value]
		if m == nil {
			m = map[string]refHit{}
			byIdentity[s.value] = m
		}
		if prev, ok := m[s.key]; !ok || abs < prev.abs {
			m[s.key] = refHit{abs, s.end - s.start}
		}
	}
	var byEncoding map[encKey]refHit
	encodingIndex := func() map[encKey]refHit {
		if byEncoding != nil {
			return byEncoding
		}
		byEncoding = map[encKey]refHit{}
		for _, s := range r.refSites {
			if s.block.Pos < 0 {
				continue
			}
			abs := s.block.Pos + s.start
			k := encKey{s.key, string(out[abs : s.block.Pos+s.end])}
			if prev, ok := byEncoding[k]; !ok || abs < prev.abs {
				byEncoding[k] = refHit{abs, s.end - s.start}
			}
		}
		return byEncoding
	}
	for _, u := range r.refResolves {
		func() {
			defer func() {
				if p := recover(); p != nil {
					sealWith(p, u.path)
					panic(p)
				}
			}()
			var hit refHit
			found := false
			if u.value != nil {
				hit, found = byIdentity[u.value][u.key]
			}
			if !found {
				enc := u.encoding
				if enc == nil {
					enc = u.encode()
				}
				hit, found = encodingIndex()[encKey{u.key, string(enc)}]
			}
			if !found {
				if r.escalate {
					r.unresolvedRefs = append(r.unresolvedRefs, u)
					return
				}
				Fail(REF, "no equal value is placed in this base for a @ref pointer")
			}
			base := 0
			if u.base != nil {
				base = u.base.Abs()
			}
			u.target.resolved = true
			u.target.resolvedPos = hit.abs - base
			u.target.resolvedSize = hit.len
		}()
	}
}

func writeOffset(out []byte, abs int, kind Prim, le bool, value int, nullVal *uint64) {
	if nullVal != nil && value >= 0 && uint64(value) == *nullVal {
		Fail(DERIVE, "pointer offset %d equals the null value", value)
	}
	if !kind.Signed() && value < 0 {
		Fail(RANGE, "negative offset %d for %s", value, kind)
	}
	PutUint(out[abs:], kind.Size(), intBits(kind, int64(value)), le)
}

func alignRegionEndSize(r *Region, size int) int {
	size = alignUp(size, r.AlignEnd)
	if len(r.alignEnds) == 0 {
		return size
	}
	for guard := 0; guard < 64; guard++ {
		changed := false
		for _, a := range r.alignEnds {
			start := 0
			if a.file {
				start = fileStart(r.Root, a.to)
			}
			if pad := mod(-(start + size), a.to); pad > 0 {
				size += pad
				changed = true
			}
		}
		if r.AlignEnd > 1 && size%r.AlignEnd != 0 {
			size = alignUp(size, r.AlignEnd)
			changed = true
		}
		if !changed {
			return size
		}
	}
	return size
}

// anchors lists the output ranges copied unchanged from a view's document (once finished).
func (r *Region) anchors() []Anchor {
	var out []Anchor
	for _, b := range r.blocks {
		if b.Pos < 0 {
			continue
		}
		for _, p := range b.parts {
			if p.prov >= 0 {
				out = append(out, Anchor{N: b.Pos + p.at, O: p.prov, Len: len(p.data)})
			}
		}
	}
	return out
}

type alignEnd struct {
	to   int
	file bool
}

type alignEndFill struct {
	to   int
	file bool
	fill Fill
}

// AlignEndFill is a base's @alignEnd with a fill: AlignEndAt (with file) or the lcm into
// AlignEnd, and the padding after the region's content is written with fill.
func (r *Region) AlignEndFill(to int, file bool, fill Fill) {
	if file {
		r.AlignEndAt(to, true)
	} else {
		if to <= 0 {
			Fail(RANGE, "invalid alignment %d", to)
		}
		r.AlignEnd = Lcm(r.AlignEnd, to)
	}
	r.alignEndFills = append(r.alignEndFills, alignEndFill{to: to, file: file, fill: fill})
}

// fillEnd writes the fills of the @alignEnd layers into the padding after end (innermost layer
// first, each from where the previous one ended; the fill index counts from each padding's start).
func (r *Region) fillEnd(out []byte, end int) {
	pos := end
	for _, a := range r.alignEndFills {
		start := 0
		if a.file {
			start = fileStart(r.Root, a.to)
		}
		next := min(len(out), pos+mod(-(start+pos), a.to))
		for i := 0; pos+i < next; i++ {
			out[pos+i] = a.fill.at(i)
		}
		pos = next
	}
}

// AlignEndAt makes the region's size satisfy size % to == 0, the size counted from the base or,
// with file, from the start of the byte space (a base's @alignEnd).
func (r *Region) AlignEndAt(to int, file bool) {
	if to <= 0 {
		Fail(RANGE, "invalid alignment %d", to)
	}
	r.alignEnds = append(r.alignEnds, alignEnd{to: to, file: file})
}

// fileStart is where block b starts in its byte space, as far as it matters for alignment to
// `to`: a block whose position a later layout decides gets `to` added to its alignment (so its
// start contributes a multiple of `to`) and counts as 0. Nested @base regions written inline
// count from where they land in the enclosing region.
func fileStart(b *Block, to int) int {
	r := b.region
	start := 0
	switch {
	case b == r.Root:
	case b.hasFixedAt:
		start = b.fixedAt
	default:
		b.align = lcm(b.align, to)
	}
	if r.anchor != nil {
		start += fileStart(r.anchor, to) + r.anchorAt
	}
	return start
}

// RegionEnd is the size of the finished region holding the mark (`$end` in deferred checks).
func (m Mark) RegionEnd() int {
	if m.Block.region.Output == nil {
		Fail(DERIVE, "$end used before its region was assembled")
	}
	return len(m.Block.region.Output)
}
