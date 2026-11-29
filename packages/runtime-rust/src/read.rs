//! The read context (docs/IR.md §2): a buffer, the position of the next inline byte, the
//! current base and region end, strict mode, `$index`, and the shared state of the parse
//! (pointer targets, struct identities, decoded regions).

use std::any::Any;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use super::codec::{Arg, Codec, CodecCtx};
use super::error::{ErrorCode, Result, YaffleError};
use super::helpers::{Ident, IdentMap};
use super::prim::{f16_to_f32, get_uint, sign_extend, Endian};
use super::space::{ranged_space, RangedFn, Space, SpaceData, Src};
use super::strings::{decode, find_nul, Encoding};
use super::write::Align;

/// Padding fill (docs/IR.md §2.4): a byte, or a function of the byte's index in the run.
#[derive(Clone, Copy)]
pub enum Fill<'f> {
    Byte(u8),
    Fn(&'f dyn Fn(i128) -> Result<u8>),
}

impl Fill<'_> {
    #[inline]
    pub fn at(&self, i: usize) -> Result<u8> {
        match self {
            Fill::Byte(b) => Ok(*b),
            Fill::Fn(f) => f(i as i128),
        }
    }
}

/// A value's position and type: the region, the address and a type key.
///
/// The last part holds the values that are part of the type at run time: the element count of an
/// array, byte or string target whose length is read from the data, or a struct's arguments. Two
/// values at one address with the same static type but different lengths
/// (`u8[lens[$index]] *lists[n]`) or arguments (`Blob(1)`, `Blob(2)`) are different values.
type IdKey = (u32, usize, &'static str, Box<[i128]>);

/// The key of a region (a codec's decoded side or a stream): the region it is in, the
/// position it starts at, and a tag (1 for codec regions, a hash of the field for streams).
pub type RegionKey = (u32, usize, u32);

/// The cell readers borrow the shared state through, briefly per operation: lazily filled
/// spaces (streams in views) read other bytes while a reader of them is active.
pub type SharedCell = RefCell<Shared>;

/// State shared by every region of one parse (or of one view: views keep it for their whole
/// life, so every read through a view sees the same identities and decoded regions).
#[derive(Default)]
pub struct Shared {
    /// Pointer targets read so far, and the ones being read.
    targets: HashMap<IdKey, Rc<dyn Any>>,
    /// Where each cached target finished reading (for `@base` `max_end` on cached hits).
    target_ends: HashMap<IdKey, usize>,
    in_progress: HashSet<IdKey>,
    idents: IdentMap<IdKey>,
    /// Targets and identities registered, in order (union attempts roll them back).
    journal: Vec<IdKey>,
    ident_journal: Vec<IdKey>,
    region_keys: HashMap<RegionKey, u32>,
    /// Views: decoded regions and streams are kept (and decoded once), and `@ranged` regions are
    /// decoded lazily.
    pub views: bool,
    spaces: HashMap<u32, Rc<Space>>,
    /// Views: every `@base` struct read in the document, by its start: the base it is in and its
    /// `@alignEnd` alignments (a target appended to the document pads them).
    pub bases: HashMap<usize, (usize, Vec<Align>)>,
}

impl Shared {
    /// `Shared::default()` in the cell readers borrow it through.
    pub fn cell() -> SharedCell {
        RefCell::new(Self::default())
    }
    /// State for a view: decoded regions are kept and ranged regions decoded lazily.
    pub fn for_views() -> Self {
        Shared { views: true, ..Default::default() }
    }

    /// The region id of a region key: the same key always gets the same id (0 is the document).
    fn region_for(&mut self, key: RegionKey) -> u32 {
        let next = self.region_keys.len() as u32 + 1;
        *self.region_keys.entry(key).or_insert(next)
    }
    /// A kept space (views) by region id.
    pub fn space(&self, region: u32) -> Option<Rc<Space>> {
        self.spaces.get(&region).cloned()
    }
    /// The space kept for a region key, if any.
    pub fn kept(&self, key: RegionKey) -> Option<Rc<Space>> {
        self.region_keys.get(&key).and_then(|r| self.spaces.get(r)).cloned()
    }
    /// Registers a decoded region or stream, made by `make` from its region id (stable per key);
    /// views keep it.
    pub fn add_space(&mut self, key: RegionKey, make: impl FnOnce(u32) -> Rc<Space>) -> Rc<Space> {
        let sp = make(self.region_for(key));
        if self.views {
            self.spaces.insert(sp.region, sp.clone());
        }
        sp
    }

    /// Registers the struct value at `(region, pos)`; pair with [`Shared::end_ident`].
    pub fn begin_ident(&mut self, region: u32, pos: usize, key: &'static str, parts: &[i128]) -> Ident {
        let k: IdKey = (region, pos, key, parts.into());
        let (id, new) = self.idents.begin(k.clone());
        if new {
            self.ident_journal.push(k);
        }
        id
    }
    /// Ends the read of the struct value at `(region, pos)`.
    pub fn end_ident(&mut self, region: u32, pos: usize, key: &'static str, parts: &[i128]) {
        self.idents.end(&(region, pos, key, parts.into()));
    }
    /// Forgets the targets read so far (views: after an edit, targets are read again).
    pub fn forget_targets(&mut self) {
        self.targets.clear();
        self.target_ends.clear();
        self.journal.clear();
    }
}

/// Saved reader state, for union attempts.
#[derive(Clone, Copy)]
pub struct Snapshot {
    pos: usize,
    base: usize,
    end: usize,
    strict: bool,
    index: Option<usize>,
    array_count: Option<usize>,
    max_end: usize,
    journal: usize,
    ident_journal: usize,
}

/// How a string's length is given.
#[derive(Clone, Copy, Debug)]
pub enum StrLen {
    /// Exactly n code units (text ends at the first NUL).
    Count(usize),
    /// Exactly n code units, NULs included (a counted string whose length is derived from it).
    Exact(usize),
    /// Code units up to and including a delimiter code unit (`0` = NUL; non-zero keeps NULs before it).
    Until(u64),
    /// Code units up to the region end (leaving `reserve_end` trailing bytes untouched).
    Rest(usize),
    /// Code units up to the region end, NULs included, leaving `reserve_end` trailing bytes untouched.
    RestExact(usize),
}

pub struct Reader<'a> {
    src: Src<'a>,
    /// Absolute position of the next inline byte.
    pub pos: usize,
    /// Absolute position of the current base.
    pub base: usize,
    /// Absolute end of the current region.
    pub end: usize,
    pub strict: bool,
    /// `$index`.
    pub index: Option<usize>,
    /// `$count`.
    pub array_count: Option<usize>,
    /// Highest non-`@ref` target end reached in the current `@base` struct.
    pub max_end: usize,
    /// Absolute position immediately after the last entered target.
    pub last_target_end: usize,
    region: u32,
    shared: &'a SharedCell,
    /// The struct read next is the value of a target with its own `@size` window (see
    /// [`Reader::take_window`]).
    window: bool,
}

/// Saved reader state across entering an `at` placement ([`Reader::enter_rel`] / [`Reader::leave`]).
#[derive(Clone, Copy)]
pub struct RelSave {
    pos: usize,
    end: usize,
    index: Option<usize>,
    array_count: Option<usize>,
    max_end: usize,
}

/// The identity parts of a struct value: its arguments' (`parts`), plus the end of the `@size`
/// window of the target it is the value of (the same struct in another window is another value).
/// The identity part of an array argument: a hash of its elements (two values of a struct may
/// start at one position, with arrays apart).
pub fn array_part<T: std::hash::Hash>(v: &[T]) -> i128 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    v.hash(&mut h);
    h.finish() as i128
}

pub fn ident_parts(parts: &[i128], window: Option<usize>) -> Vec<i128> {
    let mut v = parts.to_vec();
    if let Some(end) = window {
        v.push(i128::MIN);
        v.push(end as i128);
    }
    v
}

impl<'a> Reader<'a> {
    pub fn new(buf: &'a [u8], shared: &'a SharedCell, strict: bool) -> Self {
        Self::over(Src::Bytes(buf), 0, shared, strict)
    }

    /// A reader over a space's bytes, in region `region` (views).
    pub fn over(src: Src<'a>, region: u32, shared: &'a SharedCell, strict: bool) -> Self {
        Reader {
            src,
            pos: 0,
            base: 0,
            end: src.len(),
            strict,
            index: None,
            array_count: None,
            max_end: 0,
            last_target_end: 0,
            region,
            shared,
            window: false,
        }
    }

    /// A reader over a decoded region or a stream (base 0, end = its length).
    pub fn sub_space<'b>(&'b mut self, space: &'b Space) -> Reader<'b> {
        Reader {
            index: self.index,
            array_count: self.array_count,
            ..Reader::over(space.src(), space.region, self.shared, self.strict)
        }
    }

    /// The bytes being read.
    #[inline]
    pub fn src(&self) -> Src<'a> {
        self.src
    }
    /// The region id (identity scope) of the bytes being read.
    #[inline]
    pub fn region(&self) -> u32 {
        self.region
    }
    /// Views: notes a `@base` struct read in the document at `base`, inside the base `parent`,
    /// with its `@alignEnd` alignments.
    pub fn note_base(&self, base: usize, parent: usize, aligns: &[Align]) {
        if self.region != 0 {
            return;
        }
        let mut sh = self.shared.borrow_mut();
        if !sh.views {
            return;
        }
        let e = sh.bases.entry(base).or_insert((parent, Vec::new()));
        for a in aligns {
            if !e.1.contains(a) {
                e.1.push(*a);
            }
        }
    }
    /// The bytes `[a, b)` of the buffer (absolute positions).
    #[inline]
    pub fn slice(&self, a: usize, b: usize) -> Result<&'a [u8]> {
        self.src.get(a, b)
    }
    /// The bytes `[base + offset, base + offset + size)` (`bytesof` on the read side).
    pub fn slice_rel(&self, offset: i128, size: i128) -> Result<&'a [u8]> {
        let a = usize::try_from(self.base as i128 + offset).map_err(|_| YaffleError::range("negative offset"))?;
        let n = usize::try_from(size).map_err(|_| YaffleError::range("negative size"))?;
        self.src.get(a, a + n)
    }

    // ─── Positions ───────────────────────────────────────────────────────────

    /// `$offset`: position relative to the base.
    #[inline]
    pub fn offset(&self) -> i128 {
        self.pos as i128 - self.base as i128
    }
    /// `$end`: region end relative to the base.
    #[inline]
    pub fn end_rel(&self) -> i128 {
        self.end as i128 - self.base as i128
    }
    /// `$index`.
    #[inline]
    pub fn index_value(&self) -> Result<i128> {
        self.index.map(|i| i as i128).ok_or_else(|| YaffleError::range("$index used outside an array"))
    }
    /// `$count`.
    #[inline]
    pub fn array_count_value(&self) -> Result<i128> {
        self.array_count.map(|c| c as i128).ok_or_else(|| YaffleError::range("$count used outside an array"))
    }

    #[inline]
    pub fn need(&self, n: usize) -> Result<()> {
        if n == 0 {
            return Ok(());
        }
        if self.pos > self.end || self.end - self.pos < n {
            return Err(YaffleError::eof(
                self.pos,
                format!("need {n} bytes at 0x{:x}, region ends at 0x{:x}", self.pos, self.end),
            ));
        }
        Ok(())
    }

    /// The end a target at `addr` is read against: a target at or past the `@size` windows being
    /// read (where the writer lays them out) is bounded by the byte space, one inside them by the
    /// window.
    pub fn target_end(&self, addr: usize) -> usize {
        let space = self.src.len();
        if self.end < space && addr >= self.end {
            space
        } else {
            self.end
        }
    }

    /// Moves to `base + offset` (a placement) with the end a target there is read against
    /// ([`Reader::target_end`]); returns the saved state [`Reader::leave`] / [`Reader::leave_target`] restores.
    pub fn enter_rel(&mut self, offset: i128) -> Result<RelSave> {
        let saved_end = self.end;
        let saved_max = self.max_end;
        let saved_idx = self.index.take();
        let saved_cnt = self.array_count.take();
        let pos = match self.seek_rel(offset) {
            Ok(p) => p,
            Err(e) => {
                self.index = saved_idx;
                self.array_count = saved_cnt;
                return Err(e);
            }
        };
        self.end = self.target_end(self.pos);
        Ok(RelSave { pos, end: saved_end, index: saved_idx, array_count: saved_cnt, max_end: saved_max })
    }

    /// Back from a placement entered with [`Reader::enter_rel`].
    pub fn leave(&mut self, saved: RelSave) {
        self.leave_target(saved, false);
    }

    /// Back from a placement entered with [`Reader::enter_rel`]; updates `max_end` unless `ref_target`.
    pub fn leave_target(&mut self, saved: RelSave, ref_target: bool) {
        let end_pos = self.pos;
        self.last_target_end = end_pos;
        self.pos = saved.pos;
        self.end = saved.end;
        self.index = saved.index;
        self.array_count = saved.array_count;
        self.max_end = if ref_target { saved.max_end } else { saved.max_end.max(self.max_end).max(end_pos) };
    }

    /// Moves to `base + offset` (a placement), returning the old position.
    pub fn seek_rel(&mut self, offset: i128) -> Result<usize> {
        let abs = self.base as i128 + offset;
        // past the end: an EOF once the target reads a byte there (an empty one may sit anywhere)
        if abs < 0 || abs > usize::MAX as i128 {
            return Err(YaffleError::eof(self.pos, format!("offset {offset} is outside the region")));
        }
        Ok(std::mem::replace(&mut self.pos, abs as usize))
    }

    /// An error reading a placed target at `at`: past the end of the region, an EOF inside is the
    /// target's own error.
    pub fn past_end(&self, at: usize, e: YaffleError) -> YaffleError {
        if at > self.end && e.code == ErrorCode::Eof {
            YaffleError::eof(at, format!("target address 0x{at:x} is outside the data"))
        } else {
            e
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        let sh = self.shared.borrow();
        Snapshot {
            pos: self.pos,
            base: self.base,
            end: self.end,
            strict: self.strict,
            index: self.index,
            array_count: self.array_count,
            max_end: self.max_end,
            journal: sh.journal.len(),
            ident_journal: sh.ident_journal.len(),
        }
    }
    pub fn restore(&mut self, s: Snapshot) {
        self.pos = s.pos;
        self.base = s.base;
        self.end = s.end;
        self.strict = s.strict;
        self.index = s.index;
        self.array_count = s.array_count;
        self.max_end = s.max_end;
        let mut guard = self.shared.borrow_mut();
        let sh = &mut *guard;
        for k in sh.journal.drain(s.journal..) {
            sh.targets.remove(&k);
            sh.target_ends.remove(&k);
        }
        for k in sh.ident_journal.drain(s.ident_journal..) {
            sh.idents.remove(&k);
        }
    }

    // ─── Primitives ──────────────────────────────────────────────────────────

    #[inline]
    pub fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        self.need(n)?;
        if n == 0 {
            return Ok(&[]);
        }
        let s = self.src.get(self.pos, self.pos + n)?;
        self.pos += n;
        Ok(s)
    }
    #[inline]
    pub fn uint(&mut self, n: usize, e: Endian) -> Result<u64> {
        let b = self.take(n)?;
        Ok(get_uint(b, n, e))
    }
    #[inline]
    pub fn sint(&mut self, n: usize, e: Endian) -> Result<i64> {
        let v = self.uint(n, e)?;
        Ok(sign_extend(v, (n * 8) as u32))
    }
    #[inline]
    pub fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    #[inline]
    pub fn i8(&mut self) -> Result<i8> {
        Ok(self.take(1)?[0] as i8)
    }
    #[inline]
    pub fn u16(&mut self, e: Endian) -> Result<u16> {
        Ok(self.uint(2, e)? as u16)
    }
    #[inline]
    pub fn i16(&mut self, e: Endian) -> Result<i16> {
        Ok(self.uint(2, e)? as u16 as i16)
    }
    #[inline]
    pub fn u32(&mut self, e: Endian) -> Result<u32> {
        Ok(self.uint(4, e)? as u32)
    }
    #[inline]
    pub fn i32(&mut self, e: Endian) -> Result<i32> {
        Ok(self.uint(4, e)? as u32 as i32)
    }
    #[inline]
    pub fn u64(&mut self, e: Endian) -> Result<u64> {
        self.uint(8, e)
    }
    #[inline]
    pub fn i64(&mut self, e: Endian) -> Result<i64> {
        Ok(self.uint(8, e)? as i64)
    }
    #[inline]
    pub fn f16(&mut self, e: Endian) -> Result<f32> {
        Ok(f16_to_f32(self.uint(2, e)? as u16))
    }
    #[inline]
    pub fn f32(&mut self, e: Endian) -> Result<f32> {
        Ok(f32::from_bits(self.uint(4, e)? as u32))
    }
    #[inline]
    pub fn f64(&mut self, e: Endian) -> Result<f64> {
        Ok(f64::from_bits(self.uint(8, e)?))
    }
    /// Dynamic-width unsigned integer (`uint(n)`, `0..=8` bytes).
    pub fn dyn_uint(&mut self, width: i128, e: Endian) -> Result<u64> {
        if !(0..=8).contains(&width) {
            return Err(YaffleError::range(format!("dynamic integer width {width} must be in 0..8")));
        }
        let w = width as usize;
        if w == 0 {
            return Ok(0);
        }
        self.uint(w, e)
    }
    /// Dynamic-width signed integer (`int(n)`, `0..=8` bytes).
    pub fn dyn_sint(&mut self, width: i128, e: Endian) -> Result<i64> {
        if !(0..=8).contains(&width) {
            return Err(YaffleError::range(format!("dynamic integer width {width} must be in 0..8")));
        }
        let w = width as usize;
        if w == 0 {
            return Ok(0);
        }
        self.sint(w, e)
    }
    /// `peek<T>(delta)`: reads at `pos + delta` without advancing `pos` or expanding `max_end`.
    pub fn peek<T>(&mut self, delta: i128, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        let saved_pos = self.pos;
        let saved_end = self.end;
        let saved_max = self.max_end;
        let target = saved_pos as i128 + delta;
        if target < 0 || target > self.end as i128 {
            return Err(YaffleError::eof(
                saved_pos,
                format!("peek offset 0x{:x} is outside the region", target),
            ));
        }
        self.pos = target as usize;
        let r = f(self);
        self.pos = saved_pos;
        self.end = saved_end;
        self.max_end = saved_max;
        r
    }
    /// One byte: nonzero is true. Strict: only 0 or 1.
    pub fn bool(&mut self) -> Result<bool> {
        let at = self.pos;
        let b = self.u8()?;
        if self.strict && b > 1 {
            return Err(YaffleError::check(at, format!("bool must be 0 or 1, got {b}")));
        }
        Ok(b != 0)
    }

    // ─── Bytes and strings ───────────────────────────────────────────────────

    pub fn bytes(&mut self, n: usize) -> Result<Vec<u8>> {
        Ok(self.take(n)?.to_vec())
    }
    /// Bytes up to a terminator byte (consumed, not included).
    pub fn bytes_until(&mut self, term: u8) -> Result<Vec<u8>> {
        let from = self.pos.min(self.end);
        match self.src.find(from, self.end, 1, |u| u[0] == term)? {
            Some(p) => {
                let v = self.src.get(from, p)?.to_vec();
                self.pos = p + 1;
                Ok(v)
            }
            None => Err(YaffleError::eof(self.end, format!("no terminator 0x{term:02x} before the region end"))),
        }
    }
    /// Bytes up to the region end (leaving `reserve_end` trailing bytes untouched).
    pub fn bytes_rest(&mut self, reserve_end: usize) -> Result<Vec<u8>> {
        let avail = self.end.saturating_sub(self.pos);
        if avail < reserve_end {
            return Err(YaffleError::eof(
                self.pos,
                format!("need {reserve_end} trailing bytes at 0x{:x}, only {avail} left", self.pos),
            ));
        }
        self.bytes(avail - reserve_end)
    }

    pub fn string(&mut self, enc: Encoding, e: Endian, len: StrLen) -> Result<String> {
        let unit = enc.unit();
        let start = self.pos;
        let units: &[u8] = match len {
            StrLen::Count(n) => {
                let n = n.checked_mul(unit).ok_or_else(|| YaffleError::range("string length too large"))?;
                let b = self.take(n)?;
                &b[..find_nul(b, unit).unwrap_or(b.len())]
            }
            StrLen::Exact(n) => {
                let n = n.checked_mul(unit).ok_or_else(|| YaffleError::range("string length too large"))?;
                self.take(n)?
            }
            StrLen::Until(term) => {
                let from = self.pos.min(self.end);
                match self.src.find(from, self.end, unit, |u| {
                    if term == 0 {
                        u.iter().all(|&x| x == 0)
                    } else {
                        get_uint(u, unit, e) == term
                    }
                })? {
                    Some(p) => {
                        let b = self.src.get(from, p)?;
                        self.pos = p + unit;
                        b
                    }
                    None => return Err(YaffleError::eof(self.end, "unterminated string")),
                }
            }
            StrLen::Rest(reserve_end) | StrLen::RestExact(reserve_end) => {
                let avail = self.end.saturating_sub(self.pos);
                if avail < reserve_end {
                    return Err(YaffleError::eof(
                        self.pos,
                        format!("need {reserve_end} trailing bytes at 0x{:x}, only {avail} left", self.pos),
                    ));
                }
                let n = avail - reserve_end;
                if !n.is_multiple_of(unit) {
                    return Err(YaffleError::eof(self.end, "region end splits a code unit"));
                }
                let b = self.take(n)?;
                if matches!(len, StrLen::RestExact(_)) {
                    b
                } else {
                    &b[..find_nul(b, unit).unwrap_or(b.len())]
                }
            }
        };
        decode(units, enc, e).map_err(|m| YaffleError::check(start, m))
    }

    // ─── Padding and windows ─────────────────────────────────────────────────

    /// Skips `n` bytes of padding; `check` compares them with the fill (strict mode, or a
    /// `strict` padding layer).
    pub fn pad(&mut self, n: usize, fill: Fill, check: bool) -> Result<()> {
        let at = self.pos;
        if !check {
            self.need(n)?;
            self.pos += n;
            return Ok(());
        }
        let b = self.take(n)?;
        for (i, &x) in b.iter().enumerate() {
            let want = fill.at(i)?;
            if x != want {
                return Err(YaffleError::check(at + i, format!("padding byte 0x{x:02x}, expected 0x{want:02x}")));
            }
        }
        Ok(())
    }
    /// Skips until `(pos - origin) % to == 0` (`@align(to, from: …)`, the origin being the base
    /// or the start of the bytes).
    pub fn align(&mut self, to: usize, origin: usize, fill: Fill, check: bool) -> Result<()> {
        if to == 0 {
            return Err(YaffleError::range("alignment of 0"));
        }
        let rel = (self.pos as i128 - origin as i128).rem_euclid(to as i128) as usize;
        self.pad((to - rel) % to, fill, check)
    }
    /// Narrows the region to the next `n` bytes; returns the old end.
    pub fn narrow(&mut self, n: usize) -> Result<usize> {
        self.need(n)?;
        let old = self.end;
        self.end = self.pos + n;
        Ok(old)
    }
    /// Ends a window: the rest is padding (checked against `fill` when `check`); restores `old_end`.
    pub fn close_window(&mut self, old_end: usize, fill: Fill, check: bool) -> Result<()> {
        let n = self.end - self.pos.min(self.end);
        self.pad(n, fill, check)?;
        self.end = old_end;
        Ok(())
    }


    // ─── Codecs and extern types ─────────────────────────────────────────────

    /// Decodes the codec region at `pos` (the window up to `end`, or what a streaming codec
    /// consumes). Returns the decoded region and the encoded bytes, and moves past them.
    ///
    /// In views, decoded regions are kept (each is decoded once), and a `@ranged` codec (given
    /// `ranged`) is decoded lazily, block by block.
    pub fn decode<C: Codec + ?Sized>(
        &mut self,
        codec: &C,
        streaming: bool,
        args: &[Arg],
        output_size: Option<usize>,
        ranged: Option<RangedFn>,
    ) -> Result<(Rc<Space>, &'a [u8])> {
        let at = self.pos;
        let key: RegionKey = (self.region, at, 1);
        let kept = self.shared.borrow().kept(key);
        if let Some(sp) = kept {
            let enc = self.slice(at, at + sp.encoded_len)?;
            self.pos += sp.encoded_len;
            return Ok((sp, enc));
        }
        let codec_error = |m: String| YaffleError::at(ErrorCode::Codec, at, m);
        let window = self.src.get(at.min(self.end), self.end)?;
        let views = self.shared.borrow().views;
        let (sp, used) = match ranged {
            Some(f) if views && !streaming => {
                if let Some(n) = output_size.filter(|&n| n != window.len()) {
                    return Err(codec_error(format!(
                        "a ranged codec keeps lengths, but {} bytes decode to {n}",
                        window.len()
                    )));
                }
                let sp = self.shared.borrow_mut().add_space(key, |region| ranged_space(region, window.to_vec(), f, at));
                (sp, window.len())
            }
            _ => {
                let ctx = CodecCtx { args, output_size, position: None };
                let (out, used) = if streaming {
                    codec.decode_streaming(window, &ctx)
                } else {
                    codec.decode(window, &ctx).map(|o| (o, window.len()))
                }
                .map_err(codec_error)?;
                if used > window.len() {
                    return Err(codec_error("codec consumed more bytes than available".into()));
                }
                if let Some(n) = output_size.filter(|&n| n != out.len()) {
                    return Err(codec_error(format!("codec produced {} bytes, expected {n}", out.len())));
                }
                let sp = self.shared.borrow_mut().add_space(key, |region| Space::new(region, SpaceData::Bytes(out), used));
                (sp, used)
            }
        };
        self.pos += used;
        Ok((sp, &window[..used]))
    }

    /// A stream's bytes as a region keyed by `tag` at the current position (identity of
    /// values read from it is stable). Views keep it.
    pub fn stream(&mut self, tag: u32, bytes: impl FnOnce() -> Result<Vec<u8>>) -> Result<Rc<Space>> {
        let key: RegionKey = (self.region, self.pos, tag);
        let kept = self.shared.borrow().kept(key);
        if let Some(sp) = kept {
            return Ok(sp);
        }
        let data = bytes()?;
        Ok(self.shared.borrow_mut().add_space(key, |region| Space::new(region, SpaceData::Bytes(data), 0)))
    }

    /// The bytes of an extern type value at `pos`, using its `size`.
    pub fn extern_bytes(&mut self, size: impl Fn(&[u8]) -> Option<usize>, fixed: Option<usize>) -> Result<&'a [u8]> {
        let n = match fixed {
            Some(n) => n,
            None => {
                let avail = self.src.get(self.pos.min(self.end), self.end)?;
                size(avail).ok_or_else(|| YaffleError::eof(self.end, "extern type needs more bytes"))?
            }
        };
        self.take(n)
    }

    // ─── Pointers ────────────────────────────────────────────────────────────

    /// Marks (or unmarks) the struct read next as the value of a target with its own `@size`
    /// window.
    pub fn window_target(&mut self, on: bool) {
        self.window = on;
    }
    /// Called first by every struct read: the end of the `@size` window of the target it is the
    /// value of, if it is one (that window is part of its identity, see [`ident_parts`]).
    pub fn take_window(&mut self) -> Option<usize> {
        if std::mem::take(&mut self.window) {
            Some(self.end)
        } else {
            None
        }
    }

    /// Registers the struct value starting here: every read of one address and type within a
    /// parse gets the same identity. Pair with [`Reader::end_ident`].
    pub fn begin_ident(&mut self, key: &'static str, parts: &[i128]) -> Ident {
        self.shared.borrow_mut().begin_ident(self.region, self.pos, key, parts)
    }
    /// The identity of the struct value with identity key `key` being read at the current
    /// position with the identity parts `parts` of its arguments (an `at` field that is its own
    /// struct: a stub, like a pointer cycle).
    pub fn stub_here(&self, key: &'static str, parts: &[i128]) -> Option<Ident> {
        self.shared.borrow().idents.stub(&(self.region, self.pos, key, parts.into()))
    }
    /// Ends the read of the struct value that started at `at`.
    pub fn end_ident(&mut self, at: usize, key: &'static str, parts: &[i128]) {
        self.shared.borrow_mut().end_ident(self.region, at, key, parts);
    }

    /// Reads a pointer target at an absolute address, preserving identity: the same address
    /// and target type give the same `Rc` within one parse.
    ///
    /// For struct targets, `stub` gives the struct's identity key and a placeholder maker: a
    /// pointer to a struct whose read is still in progress (a cycle) gets a stub with its id.
    pub fn follow<T: 'static>(
        &mut self,
        addr: i128,
        key: &'static str,
        stub: Option<Stub<T>>,
        f: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<Rc<T>> {
        self.follow_keyed_opt(addr, key, &[], stub, false, f)
    }

    /// [`Reader::follow`] for `@ref` targets (does not expand the enclosing `@base`'s `max_end`).
    pub fn follow_ref<T: 'static>(
        &mut self,
        addr: i128,
        key: &'static str,
        stub: Option<Stub<T>>,
        f: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<Rc<T>> {
        self.follow_keyed_opt(addr, key, &[], stub, true, f)
    }

    /// [`Reader::follow`] with run-time parts of the target's type in its identity: the length of
    /// an array, byte or string target, or a struct target's arguments.
    pub fn follow_keyed<T: 'static>(
        &mut self,
        addr: i128,
        key: &'static str,
        parts: &[i128],
        stub: Option<Stub<T>>,
        f: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<Rc<T>> {
        self.follow_keyed_opt(addr, key, parts, stub, false, f)
    }

    /// [`Reader::follow_keyed`] for `@ref` targets (does not expand the enclosing `@base`'s `max_end`).
    pub fn follow_keyed_ref<T: 'static>(
        &mut self,
        addr: i128,
        key: &'static str,
        parts: &[i128],
        stub: Option<Stub<T>>,
        f: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<Rc<T>> {
        self.follow_keyed_opt(addr, key, parts, stub, true, f)
    }

    /// [`Reader::follow_keyed`] with explicit `ref_target` control.
    pub fn follow_keyed_opt<T: 'static>(
        &mut self,
        addr: i128,
        key: &'static str,
        parts: &[i128],
        stub: Option<Stub<T>>,
        ref_target: bool,
        f: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<Rc<T>> {
        if addr < 0 || addr > self.target_end(addr.min(usize::MAX as i128) as usize) as i128 {
            return Err(YaffleError::eof(self.pos, format!("pointer target 0x{addr:x} is outside the region")));
        }
        let addr = addr as usize;
        let saved_max = self.max_end;
        let (rc, target_end) = follow_in_target(self.shared, self.region, addr, key, parts, stub, || {
            let end = self.target_end(addr);
            let saved_end = std::mem::replace(&mut self.end, end);
            let saved = std::mem::replace(&mut self.pos, addr);
            let saved_idx = self.index.take();
            let saved_cnt = self.array_count.take();
            let r = f(self);
            let end_pos = self.pos;
            self.pos = saved;
            self.end = saved_end;
            self.index = saved_idx;
            self.array_count = saved_cnt;
            r.map(|v| (v, end_pos))
        })?;
        self.last_target_end = target_end;
        self.max_end = if ref_target { saved_max } else { saved_max.max(self.max_end).max(target_end) };
        Ok(rc)
    }
}

/// A struct target's identity key and its placeholder maker (a stub for a cycle).
pub type Stub<T> = (&'static str, fn(Ident) -> T);

fn follow_in_target<T: 'static>(
    shared: &SharedCell,
    region: u32,
    addr: usize,
    key: &'static str,
    parts: &[i128],
    stub: Option<Stub<T>>,
    f: impl FnOnce() -> Result<(T, usize)>,
) -> Result<(Rc<T>, usize)> {
    let id: IdKey = (region, addr, key, parts.into());
    {
        let sh = shared.borrow();
        if let Some(v) = sh.targets.get(&id) {
            let rc = v.clone().downcast::<T>().map_err(|_| YaffleError::check(addr, "pointer target type mismatch"))?;
            let end = sh.target_ends.get(&id).copied().unwrap_or(addr);
            return Ok((rc, end));
        }
        if let Some((skey, mk)) = stub {
            if let Some(i) = sh.idents.stub(&(region, addr, skey, parts.into())) {
                return Ok((Rc::new(mk(i)), addr));
            }
        }
    }
    if !shared.borrow_mut().in_progress.insert(id.clone()) {
        return Err(YaffleError::check(addr, "cyclic pointer to a value that is not a struct"));
    }
    let r = f();
    let mut sh = shared.borrow_mut();
    sh.in_progress.remove(&id);
    match r {
        Ok((val, end)) => {
            let rc = Rc::new(val);
            sh.targets.insert(id.clone(), rc.clone() as Rc<dyn Any>);
            sh.target_ends.insert(id.clone(), end);
            sh.journal.push(id);
            Ok((rc, end))
        }
        Err(e) => Err(e),
    }
}

/// Reads a target with identity in `shared`: a target already read at `(region, addr)` with type
/// key `key` and run-time type parts `parts` is shared, a struct whose read is in progress (a cycle) gets a stub (`stub`), and
/// otherwise `f` reads it. Used by readers and by views.
pub fn follow_in<T: 'static>(
    shared: &SharedCell,
    region: u32,
    addr: usize,
    key: &'static str,
    parts: &[i128],
    stub: Option<Stub<T>>,
    f: impl FnOnce() -> Result<T>,
) -> Result<Rc<T>> {
    follow_in_target(shared, region, addr, key, parts, stub, || f().map(|v| (v, addr))).map(|(rc, _)| rc)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rd(b: &[u8], f: impl FnOnce(&mut Reader) -> Result<()>) {
        let sh = Shared::cell();
        let mut r = Reader::new(b, &sh, false);
        f(&mut r).unwrap();
    }

    #[test]
    fn prims() {
        rd(&[1, 2, 3, 4, 5, 6, 7, 8, 0xff, 0xff, 0xff], |r| {
            assert_eq!(r.u16(Endian::Le)?, 0x0201);
            assert_eq!(r.u16(Endian::Be)?, 0x0304);
            assert_eq!(r.uint(3, Endian::Le)?, 0x070605);
            assert_eq!(r.u8()?, 8);
            assert_eq!(r.sint(3, Endian::Le)?, -1);
            assert_eq!(r.u8().unwrap_err().code, ErrorCode::Eof);
            Ok(())
        });
        rd(&[0, 0x3c, 0, 0, 0x80, 0x3f], |r| {
            assert_eq!(r.f16(Endian::Le)?, 1.0);
            assert_eq!(r.f32(Endian::Le)?, 1.0);
            Ok(())
        });
    }

    #[test]
    fn strict_bool() {
        let sh = Shared::cell();
        let mut r = Reader::new(&[2], &sh, true);
        assert_eq!(r.bool().unwrap_err().code, ErrorCode::Check);
        let sh = Shared::cell();
        let mut r = Reader::new(&[2], &sh, false);
        assert!(r.bool().unwrap());
    }

    #[test]
    fn strings() {
        rd(b"ab\0zzhi\0rest", |r| {
            assert_eq!(r.string(Encoding::Utf8, Endian::Le, StrLen::Count(5))?, "ab");
            assert_eq!(r.string(Encoding::Utf8, Endian::Le, StrLen::Until(0))?, "hi");
            assert_eq!(r.string(Encoding::Utf8, Endian::Le, StrLen::Rest(0))?, "rest");
            Ok(())
        });
        rd(&[0x41, 0, 0x42, 0, 0, 0, 0x43, 0], |r| {
            assert_eq!(r.string(Encoding::Utf16, Endian::Le, StrLen::Until(0))?, "AB");
            assert_eq!(r.pos, 6);
            assert!(r.string(Encoding::Utf16, Endian::Le, StrLen::Until(0)).is_err());
            Ok(())
        });
        rd(&[0xff, 0], |r| {
            assert_eq!(r.string(Encoding::Utf8, Endian::Le, StrLen::Until(0)).unwrap_err().code, ErrorCode::Check);
            Ok(())
        });
        // Arbitrary delimiter keeps internal NULs.
        rd(b"a\0b\ncd", |r| {
            assert_eq!(r.string(Encoding::Utf8, Endian::Le, StrLen::Until(0x0a))?, "a\0b");
            assert_eq!(r.string(Encoding::Utf8, Endian::Le, StrLen::Rest(1))?, "c");
            assert_eq!(r.u8()?, b'd');
            Ok(())
        });
    }

    #[test]
    fn windows_and_padding() {
        rd(&[1, 2, 0, 0, 9, 9, 9, 9], |r| {
            let old = r.narrow(4)?;
            assert_eq!(r.u16(Endian::Le)?, 0x0201);
            assert_eq!(r.u32(Endian::Le).unwrap_err().code, ErrorCode::Eof);
            r.close_window(old, Fill::Byte(0), false)?;
            assert_eq!(r.pos, 4);
            r.align(4, r.base, Fill::Byte(0), false)?;
            assert_eq!(r.pos, 4);
            r.pos = 5;
            r.align(4, r.base, Fill::Byte(0), false)?;
            assert_eq!(r.pos, 8);
            Ok(())
        });
        let sh = Shared::cell();
        let mut r = Reader::new(&[1, 0xcc, 0xcd], &sh, true);
        r.pos = 1;
        assert_eq!(r.pad(2, Fill::Byte(0xcc), true).unwrap_err().offset, Some(2));
        let sh = Shared::cell();
        let mut r = Reader::new(&[1, 2, 0xcc], &sh, false);
        let old = r.narrow(3).unwrap();
        assert_eq!(r.u16(Endian::Le).unwrap(), 0x0201);
        assert_eq!(r.close_window(old, Fill::Byte(0xaa), true).unwrap_err().code, ErrorCode::Check);
    }

    #[test]
    fn alignment_origins_and_strict_padding() {
        let b = vec![0u8; 0x40];
        let sh = Shared::cell();
        let mut r = Reader::new(&b, &sh, false);
        r.pos = 0x19;
        r.align(4, 0, Fill::Byte(0), false).unwrap();
        assert_eq!(r.pos, 0x1c);
        r.pos = 0x21;
        r.base = 0x20;
        r.align(0x10, 0, Fill::Byte(0), false).unwrap();
        assert_eq!(r.pos, 0x30);
        // A strict padding layer checks even outside strict mode.
        let sh = Shared::cell();
        let mut r = Reader::new(&[1, 2], &sh, false);
        r.pos = 1;
        assert_eq!(r.pad(1, Fill::Byte(0), true).unwrap_err().code, ErrorCode::Check);
    }

    #[test]
    fn identity_and_rollback() {
        let sh = Shared::cell();
        let mut r = Reader::new(&[7, 8], &sh, false);
        let a = r.follow(1, "u8", None, |r| r.u8()).unwrap();
        let b = r.follow(1, "u8", None, |r| r.u8()).unwrap();
        assert!(Rc::ptr_eq(&a, &b));
        assert_eq!(r.pos, 0);
        let snap = r.snapshot();
        let c = r.follow(0, "u8", None, |r| r.u8()).unwrap();
        r.restore(snap);
        let d = r.follow(0, "u8", None, |r| r.u8()).unwrap();
        assert!(!Rc::ptr_eq(&c, &d));
        assert!(r.follow(5, "u8", None, |r| r.u8()).is_err());
        // Cycles are reported.
        let e = r.follow(0, "cyc", None, |r| r.follow(0, "cyc", None, |r| r.u8()).map(|x| *x)).unwrap_err();
        assert_eq!(e.code, ErrorCode::Check);
    }

    #[test]
    fn identity_includes_the_length() {
        // `u8[lens[$index]] *lists[n]`: an empty list and the next one can share an address.
        let sh = Shared::cell();
        let mut r = Reader::new(&[7, 8], &sh, false);
        let empty = r.follow_keyed(0, "bytes", &[0], None, |r| r.bytes(0)).unwrap();
        let two = r.follow_keyed(0, "bytes", &[2], None, |r| r.bytes(2)).unwrap();
        assert!(empty.is_empty());
        assert_eq!(*two, vec![7, 8]);
        let again = r.follow_keyed(0, "bytes", &[2], None, |r| r.bytes(2)).unwrap();
        assert!(Rc::ptr_eq(&two, &again));
    }

    #[derive(Default)]
    struct N {
        id: Ident,
        v: u8,
        next: Option<Rc<N>>,
    }

    fn read_n(r: &mut Reader) -> Result<N> {
        let at = r.pos;
        let id = r.begin_ident("N", &[]);
        let v = r.u8()?;
        let p = r.u8()? as i128;
        let next = if p == 0 {
            None
        } else {
            Some(r.follow(p, "N", Some(("N", |i| N { id: i, ..Default::default() })), read_n)?)
        };
        r.end_ident(at, "N", &[]);
        Ok(N { id, v, next })
    }

    #[test]
    fn identity_of_inline_values_and_cycles() {
        let sh = Shared::cell();
        // A node at 1 pointing at itself.
        let mut r = Reader::new(&[0xff, 10, 1], &sh, false);
        r.pos = 1;
        let n = read_n(&mut r).unwrap();
        let next = n.next.as_ref().unwrap();
        assert!(next.id.stub && next.id.id == n.id.id && n.id.id != 0 && !n.id.stub);
        // Read inline, then through a pointer: one identity.
        let sh = Shared::cell();
        let mut r = Reader::new(&[0xff, 10, 0], &sh, false);
        r.pos = 1;
        let a = read_n(&mut r).unwrap();
        let b = r.follow(1, "N@ptr", Some(("N", |i| N { id: i, ..Default::default() })), read_n).unwrap();
        assert_eq!(a.id.id, b.id.id);
        assert!(!b.id.stub && b.v == 10);
    }

    #[test]
    fn bytes_until_and_rest() {
        rd(&[1, 2, 0, 3, 4, 5], |r| {
            assert_eq!(r.bytes_until(0)?, vec![1, 2]);
            assert_eq!(r.bytes_rest(1)?, vec![3, 4]);
            assert_eq!(r.u8()?, 5);
            assert_eq!(r.bytes_rest(1).unwrap_err().code, ErrorCode::Eof);
            assert_eq!(r.bytes_until(0).unwrap_err().code, ErrorCode::Eof);
            Ok(())
        });
    }

    #[test]
    fn dyn_ints_peek_and_max_end() {
        rd(&[0xfe, 0xff, 0x01, 0x02, 0x03, 0x04], |r| {
            assert_eq!(r.dyn_uint(0, Endian::Le)?, 0);
            assert_eq!(r.dyn_sint(0, Endian::Le)?, 0);
            assert_eq!(r.peek(1, |r| r.u8())?, 0xff);
            assert_eq!(r.pos, 0);
            assert_eq!(r.max_end, 0);
            assert_eq!(r.dyn_sint(2, Endian::Le)?, -2);
            assert_eq!(r.dyn_uint(9, Endian::Le).unwrap_err().code, ErrorCode::Range);
            // Non-ref target expands max_end; ref target does not; cached non-ref expands max_end.
            let _ = r.follow_ref(4, "u16", None, |r| r.u16(Endian::Le))?;
            assert_eq!(r.max_end, 0);
            let _ = r.follow(2, "u16", None, |r| r.u16(Endian::Le))?;
            assert_eq!(r.max_end, 4);
            r.max_end = 1;
            let _ = r.follow(2, "u16", None, |r| r.u16(Endian::Le))?;
            assert_eq!(r.max_end, 4);
            Ok(())
        });
    }

    struct Neg;
    impl Codec for Neg {
        fn decode(&self, input: &[u8], _: &CodecCtx) -> std::result::Result<Vec<u8>, String> {
            Ok(input.iter().map(|b| !b).collect())
        }
        fn encode(&self, input: &[u8], _: &CodecCtx) -> std::result::Result<Vec<u8>, String> {
            Ok(input.iter().map(|b| !b).collect())
        }
    }

    #[test]
    fn decoded_regions_are_keyed_and_kept_in_views() {
        let b = [0xfeu8, 0xfd, 0xfc];
        let sh = Shared::cell();
        let mut r = Reader::new(&b, &sh, false);
        let (sp, enc) = r.decode(&Neg, false, &[], None, None).unwrap();
        assert_eq!(sp.bytes().unwrap(), &[1, 2, 3]);
        assert_eq!(enc, &b);
        assert_eq!(r.pos, 3);
        let region = sp.region;
        r.pos = 0;
        let (sp2, _) = r.decode(&Neg, false, &[], None, None).unwrap();
        // The same key gives the same region id (and identity scope).
        assert_eq!(sp2.region, region);
        assert!(!Rc::ptr_eq(&sp, &sp2));
        // Views keep decoded regions (decoded once) and decode ranged ones lazily.
        let sh = RefCell::new(Shared::for_views());
        let mut r = Reader::new(&b, &sh, false);
        let (a, _) = r.decode(&Neg, false, &[], None, None).unwrap();
        r.pos = 0;
        let (a2, _) = r.decode(&Neg, false, &[], None, None).unwrap();
        assert!(Rc::ptr_eq(&a, &a2));
        r.pos = 0;
        r.end = 2;
        let f: RangedFn = Rc::new(|b: &[u8], _| Ok(b.iter().map(|x| !x).collect()));
        r.region = 5;
        let (l, _) = r.decode(&Neg, false, &[], None, Some(f)).unwrap();
        assert!(l.data.is_lazy());
        assert_eq!(l.bytes().unwrap(), &[1, 2]);
        let mut sub = r.sub_space(&l);
        assert_eq!(sub.u16(Endian::Le).unwrap(), 0x0201);
    }
}
