using System;
using System.Collections.Generic;
using System.Threading.Tasks;

namespace Yaffle.Runtime;

/// <summary>The writer used by generated code.</summary>
public sealed class Writer
{
    /// <summary>Current block (inline bytes go here).</summary>
    public Block B;
    /// <summary>Current base region.</summary>
    public Region Region;
    public long Index = -1;
    public long Count = -1;
    /// <summary>One frame per struct being written: its current field and indices (for fixup error paths).</summary>
    private readonly List<Func<object[]>> frames = new();

    /// <summary>The region the writer started in (the root base).</summary>
    public Region RootRegion { get; }

    public Writer(Region? region = null)
    {
        Region = region ?? new Region();
        B = Region.Root;
        RootRegion = Region;
    }

    /// <summary>Enters a struct writer; <paramref name="get"/> returns its current field and indices.</summary>
    public void Enter(Func<object[]> get) => frames.Add(get);

    public void Leave() => frames.RemoveAt(frames.Count - 1);

    /// <summary>The current path from the root (snapshot).</summary>
    private IReadOnlyList<object> Path()
    {
        var segs = new List<object>();
        foreach (var g in frames) segs.AddRange(g());
        return YaffleException.Segments(segs);
    }

    // ── commit mode (views) ──────────────────────────────────────────────────

    /// <summary>Original absolute position/size of a value (pointer targets, <c>at</c> values) in the view's source.</summary>
    public Func<object?, (long Pos, long Size)?>? Origin;
    /// <summary>Original target of a field of a view struct (when the field got a new value).</summary>
    public Func<object?, string, (long Pos, long Size)?>? SlotOrigin;
    /// <summary>Original position of a nested base struct (its region keeps targets where they were).</summary>
    public Func<object?, (long Base, long Inline, long Size)?>? RegionOrigin;
    /// <summary>Byte arrays that are slices of this source are recorded as copied from the original (for patches).</summary>
    public Func<ReadOnlyMemory<byte>, Provenance?>? ProvenanceOf;
    private long originBase;
    /// <summary>The innermost open <c>@size</c> window of the current region.</summary>
    private OpenWindow? window;

    private Provenance? ProvOf(ReadOnlyMemory<byte> v)
    {
        if (ProvenanceOf is null || Region != RootRegion) return null;
        return ProvenanceOf(v);
    }

    private void NoteOrigin(Placeable p, object? value, object? owner)
    {
        if (Origin is null || Region.Sticky is null || Region.Sticky.OrigRootSize is null) return;
        var o = Origin(value) ?? (owner is not null ? SlotOrigin?.Invoke(owner, p.Name) : null);
        if (o is var (pos, size) && pos >= originBase)
        {
            p.Orig = pos - originBase;
            p.OrigSize = size;
        }
    }

    /// <summary>Offset of the next byte within the current block.</summary>
    public int Offset => B.Size;

    /// <summary><c>$offset</c> on write: the base-relative position (exact in a region's own block).</summary>
    /// <summary><c>$offset</c>: exact in a region's own block and in a fixed placement (known before layout).</summary>
    public long Position =>
        (B.Pos >= 0 ? B.Pos : B.FixedAt ?? throw new YaffleException(ErrorCode.DERIVE, "$offset depends on the layout and is not known while encoding")) + B.Size;

    public Mark Mark() => new(B, B.Size);

    public Extent Extent() => new(B, B.Size);

    public void Close(Extent e) => e.End = B.Size;

    // ── primitives ───────────────────────────────────────────────────────────

    public void U8(byte v) => B.U8(v);
    public void I8(sbyte v) => B.U8((byte)v);
    public void U16(ushort v, bool le) => B.Int(v, 2, le);
    public void I16(short v, bool le) => B.Int((ulong)v, 2, le);
    public void U24(uint v, bool le) => B.Int(Ck.U24((long)v), 3, le);
    public void I24(int v, bool le) => B.Int((ulong)Ck.I24((long)v), 3, le);
    public void U32(uint v, bool le) => B.Int(v, 4, le);
    public void I32(int v, bool le) => B.Int((ulong)v, 4, le);
    public void U40(ulong v, bool le) => B.Int(Ck.U40(checked((long)v)), 5, le);
    public void I40(long v, bool le) => B.Int((ulong)Ck.I40(v), 5, le);
    public void U48(ulong v, bool le) => B.Int(Ck.U48(checked((long)v)), 6, le);
    public void I48(long v, bool le) => B.Int((ulong)Ck.I48(v), 6, le);
    public void U56(ulong v, bool le) => B.Int(v <= 0xffffffffffffffUL ? v : throw new YaffleException(ErrorCode.RANGE, $"{v} is out of range for u56"), 7, le);
    public void I56(long v, bool le) => B.Int((ulong)Ck.I56(v), 7, le);
    public void U64(ulong v, bool le) => B.Int(v, 8, le);
    public void I64(long v, bool le) => B.Int((ulong)v, 8, le);
    public void F16(Half v, bool le) => B.Int(Half.IsNaN(v) ? 0x7e00UL : BitConverter.HalfToUInt16Bits(v), 2, le);
    public void F16(double v, bool le) => B.Int(HalfBits.FromDouble(v), 2, le);
    public void F32(float v, bool le) => B.F32(v, le);
    public void F64(double v, bool le) => B.F64(v, le);

    /// <summary>An integer primitive from a checked Int128 value.</summary>
    public void Int(Prim kind, Int128 v, bool le) => B.Int((ulong)Ck.Prim(v, kind), Prims.Size(kind), le);

    /// <summary>Writes a dynamic-width integer (<c>uint(n)</c> / <c>int(n)</c>, 0..8 bytes).</summary>
    public void DynInt<T>(long width, bool signed, T v, bool le, string what = "integer") where T : System.Numerics.IBinaryInteger<T>
    {
        var val = Ck.DynInt(v, width, signed, what);
        B.DynInt((int)width, val, le);
    }

    /// <summary>Raw bits of a storage unit (bitfields).</summary>
    public void Bits(Prim kind, ulong bits, bool le) => B.Int(bits, Prims.Size(kind), le);

    public void Bool(bool v) => B.U8(v ? (byte)1 : (byte)0);

    public void Bytes(byte[]? v) => Raw(Check.Bytes(v));

    /// <summary>Raw bytes known to be valid.</summary>
    public void Raw(ReadOnlyMemory<byte> v) => B.Bytes(v, ProvOf(v));

    /// <summary><c>u8 x[n]</c>: exactly <paramref name="n"/> bytes (other lengths would read back differently: DERIVE).</summary>
    public void BytesN(byte[]? v, long n)
    {
        if (Check.Bytes(v).Length != n) throw new YaffleException(ErrorCode.DERIVE, $"{v!.Length} bytes given, the length expression says {n}");
        Raw(v);
    }

    /// <summary>Bytes followed by a terminator byte (which must not occur inside).</summary>
    public void BytesUntil(byte[]? v, long term)
    {
        byte t = (byte)(term & 0xff);
        if (Array.IndexOf(Check.Bytes(v), t) >= 0) throw new YaffleException(ErrorCode.INPUT, $"the bytes contain the terminator 0x{t:x}");
        B.Bytes(v);
        B.U8(t);
    }

    /// <summary>Writes an extern type through its host <c>Write</c>.</summary>
    public void Extern<T>(IExternType<T> host, T value, object[] args, int fixedSize)
    {
        byte[]? out_;
        try
        {
            out_ = host.Write(value, args);
        }
        catch (Exception e) when (e is not YaffleException)
        {
            throw new YaffleException(ErrorCode.CODEC, $"extern type write() failed: {e.Message}");
        }
        if (out_ is null) throw new YaffleException(ErrorCode.INPUT, "extern type write() must return bytes");
        if (fixedSize >= 0 && out_.Length != fixedSize)
            throw new YaffleException(ErrorCode.DERIVE, $"extern type wrote {out_.Length} bytes, its fixed size is {fixedSize}");
        B.Bytes(out_);
    }

    /// <summary>Marks an extent with pre-encoded bytes (before its bytes are emitted).</summary>
    public void SetPreEncoded(Extent e, byte[] bytes) => e.PreEncoded = bytes;

    /// <summary>Rebinds a pre-encoded extent to where its bytes sit in the current block.</summary>
    public void RebindExtent(Extent e, int start, int? end = null)
    {
        e.Block = B;
        e.Start = start;
        e.End = end ?? B.Size;
        e.PreEncoded = null;
    }

    /// <summary>
    /// Moves the extent of a field inside a pre-encoded block (recorded in the block's own region)
    /// to where the block's bytes landed: <paramref name="at"/> in the current block. Extents of
    /// fields not written (a branch not taken) or placed elsewhere stay as they are.
    /// </summary>
    public void ShiftExtent(Extent? e, int at)
    {
        if (e is null || e.Placeable is not null) return;
        e.Block = B;
        e.Start += at;
        if (e.End >= 0) e.End += at;
        e.PreEncoded = null;
    }

    /// <summary><c>this</c> of a base struct: its whole region.</summary>
    public Extent RegionExtent() => new RegionExtent(Region);

    /// <summary>An extent for a placed field, created before its content is written (stages go into it).</summary>
    public Extent PendingExtent() => new(B, B.Size);

    /// <summary>
    /// Starts a pending extent where the placed content is written now (the placeable's block), so
    /// a size layer inside that measures the field sees the bytes written so far.
    /// </summary>
    public void AnchorExtent(Extent e)
    {
        e.Block = B;
        e.Start = B.Size;
    }

    /// <summary>Binds a pending extent to the placeable that holds the field.</summary>
    public void BindExtent(Extent e, Placeable p, bool emptyIsNull = false)
    {
        // A shared target (written once) keeps the layer sizes recorded when it was written.
        if (p.Extent is not null && p.Extent != e && e.Stages.Count == 0) e.Stages = p.Extent.Stages;
        p.Extent ??= e;
        e.Placeable = p;
        e.Block = p.Block;
        e.Start = 0;
        e.End = p.Block.Size;
        e.EmptyIsNull = emptyIsNull;
    }

    /// <summary>
    /// Text: Count pads with NUL units up to n (longer is INPUT), Until appends the delimiter unit
    /// (default 0 = NUL). <paramref name="exact"/>: a NUL in the text is written as is (its length is derived from it).
    /// </summary>
    public void Str(string? v, int unit, TextEncoding enc, bool le, StrMode mode, long n = 0, bool exact = false, long term = 0)
    {
        var bytes = Strings.Encode(v, enc, le, exact || (mode == StrMode.Until && term != 0));
        if (mode == StrMode.Count)
        {
            if (bytes.Length > n * unit)
                throw new YaffleException(ErrorCode.INPUT, $"string of {bytes.Length / unit} units exceeds the length {n}");
            B.Bytes(bytes);
            B.Fill(n * unit - bytes.Length, Runtime.Fill.Zero);
        }
        else if (mode == StrMode.Until)
        {
            if (term != 0)
            {
                if (Strings.FindUnit(bytes, 0, bytes.Length / unit, unit, le, term) >= 0)
                    throw new YaffleException(ErrorCode.INPUT, $"string contains delimiter 0x{term:x}");
                B.Bytes(bytes);
                if (unit == 1) B.U8((byte)term);
                else if (unit == 2) B.Int((ulong)(term & 0xffff), 2, le);
                else B.Int((ulong)(uint)term, 4, le);
            }
            else
            {
                B.Bytes(bytes);
                B.Fill(unit, Runtime.Fill.Zero);
            }
        }
        else
        {
            B.Bytes(bytes);
        }
    }

    // ── padding ──────────────────────────────────────────────────────────────

    public void Pad(long n, Fill fill)
    {
        if (n < 0) throw new YaffleException(ErrorCode.RANGE, $"invalid padding length {n}");
        B.Fill(n, fill);
    }

    /// <summary>Pads until the base-relative position is a multiple of <paramref name="to"/>.</summary>
    public void Align(long to, Fill fill) => AlignAt(to, fill, false);

    /// <summary>
    /// <c>@align(to, from: …)</c>: pads until <c>position % to == 0</c>,
    /// the position counting from the nearest base, or from the start of the current byte space
    /// (<paramref name="file"/>: the root, a codec's decoded side or a stream; nested
    /// <c>@base</c> regions count from where they are written). Block starts not known yet are
    /// required to be multiples of <paramref name="to"/>, and the padding comes from the known part.
    /// </summary>
    public void AlignAt(long to, Fill fill, bool file)
    {
        if (to <= 0) throw new YaffleException(ErrorCode.RANGE, $"invalid alignment {to}");
        long start = file ? FileStart(B, to) : BlockStart(B, to);
        B.Fill(Layouts.Mod(-(start + B.Size), to), fill);
    }

    /// <summary>A base's <c>@alignEnd</c> (pads its whole region, after its targets), optionally with <c>from: file</c>.</summary>
    public void RegionAlignEnd(long to, bool file, Fill? fill = null)
    {
        if (to <= 0) throw new YaffleException(ErrorCode.RANGE, $"invalid alignment {to}");
        if (fill is not null && (!fill.IsConstant || fill.ByteAt(0) != 0)) Region.AlignEndFills.Add((to, file, fill));
        if (!file) Region.AlignEnd = Layouts.Lcm(Region.AlignEnd, to);
        else Region.AlignEnds.Add((to, file));
    }

    private static long BlockStart(Block b, long to)
    {
        if (b == b.Region.Root) return 0;
        if (b.FixedAt is long f) return f;
        b.Align = Layouts.Lcm(b.Align, to);
        return 0;
    }

    /// <summary>
    /// The known part of block <paramref name="b"/>'s start in its byte space (<c>from: file</c>).
    /// A block whose position a later layout decides gets <paramref name="to"/> added to its
    /// alignment (so its start contributes a multiple of it) and counts as 0.
    /// </summary>
    public static long FileStart(Block b, long to)
    {
        long start = BlockStart(b, to);
        if (b.Region.Anchor is var (block, at)) start += FileStart(block, to) + at;
        return start;
    }

    /// <summary>An open <c>size(n)</c> window: <c>$end</c> inside it is its end (<c>Size</c> once closed).</summary>
    public sealed class OpenWindow
    {
        internal Block Block = null!;
        internal int At;
        internal long Size = -1;
        internal OpenWindow? Outer;
    }

    /// <summary>Opens a <c>size(n)</c> window at the current offset (<c>$end</c> inside it is its end).</summary>
    public OpenWindow OpenSizeWindow() => window = new OpenWindow { Block = B, At = B.Size, Outer = window };

    /// <summary>
    /// <c>$end</c> on write, evaluated after layout: the end of the innermost <c>@size</c> window
    /// open now, else of the current region (both base-relative).
    /// </summary>
    public Func<long> EndAt()
    {
        var win = window;
        var region = Region;
        return () =>
        {
            if (win is not null && win.Size >= 0) return Math.Max(win.Block.Pos, 0) + win.At + win.Size;
            return region.Output is not null ? region.Output.Length : region.Root.Size;
        };
    }

    /// <summary>Closes a size(n) window opened at <paramref name="start"/> with <see cref="OpenSizeWindow"/>.</summary>
    public void SizeWindow(int start, long n, OpenWindow win, bool fills = false, Fill? fill = null)
    {
        win.Size = n;
        window = win.Outer;
        SizeWindow(start, n, fills, fill);
    }

    /// <summary>Closes a size(n) window opened at <paramref name="start"/>: longer content is DERIVE, shorter is padded.</summary>
    /// <remarks><paramref name="fills"/>: the content reads to the window's end, so shorter content is DERIVE too.</remarks>
    public void SizeWindow(int start, long n, bool fills = false, Fill? fill = null)
    {
        if (n < 0) throw new YaffleException(ErrorCode.RANGE, $"invalid size {n}");
        long used = B.Size - start;
        if (used > n) throw new YaffleException(ErrorCode.DERIVE, $"content of {used} bytes does not fit size {n}");
        if (fills && used < n) throw new YaffleException(ErrorCode.DERIVE, $"content of {used} bytes reads to the end of its window: shorter than size {n}");
        B.Fill(n - used, fill ?? Runtime.Fill.Zero);
    }

    // ── fixups ───────────────────────────────────────────────────────────────

    private void AddFixup(Block block, int at, int phase, Action<byte[], int> run, int width = 0) =>
        Region.Fixups.Add(new Fixup { Block = block, At = at, Width = width, Phase = phase, Depth = frames.Count, Path = Path(), Run = run });

    /// <summary>Reserves <paramref name="n"/> zero bytes here and writes them after layout.</summary>
    private void Reserve(long n, int phase, Action<byte[], int> run)
    {
        var block = B;
        int at = block.Size;
        block.Fill(n, Runtime.Fill.Zero);
        AddFixup(block, at, phase, run, (int)n);
    }

    /// <summary>Reserves an integer primitive whose value is computed after layout.</summary>
    public void DeferInt(Prim kind, bool le, Func<Int128> compute, int phase = 0)
    {
        int size = Prims.Size(kind);
        Reserve(size, phase, (out_, abs) => WriteInt(out_, abs, (ulong)Ck.Prim(compute(), kind), size, le));
    }

    /// <summary>Reserves a dynamic-width integer whose value is computed after layout.</summary>
    public void DeferDynInt(long width, bool signed, bool le, Func<Int128> compute, int phase = 0, string what = "integer")
    {
        if (width < 0 || width > 8)
            throw new YaffleException(ErrorCode.RANGE, $"dynamic integer width {width} must be in 0..8");
        int size = (int)width;
        Reserve(size, phase, (out_, abs) =>
        {
            var v = Ck.DynInt(compute(), width, signed, what);
            if (size > 0) WriteInt(out_, abs, (ulong)v, size, le);
        });
    }

    /// <summary>Reserves a fixed-size extern type whose value is computed after layout.</summary>
    public void DeferExtern<T>(IExternType<T> host, object[] args, int fixedSize, Func<T> compute, int phase = 0) =>
        Reserve(fixedSize, phase, (out_, abs) =>
        {
            byte[]? outBytes;
            try
            {
                outBytes = host.Write(compute(), args);
            }
            catch (Exception e) when (e is not YaffleException && e is not ControlSignal)
            {
                throw new YaffleException(ErrorCode.CODEC, $"extern type write() failed: {e.Message}");
            }
            if (outBytes is null) throw new YaffleException(ErrorCode.INPUT, "extern type write() must return bytes");
            if (outBytes.Length != fixedSize)
                throw new YaffleException(ErrorCode.DERIVE, $"extern type wrote {outBytes.Length} bytes, its fixed size is {fixedSize}");
            outBytes.CopyTo(out_, abs);
        });

    /// <summary>Reserves a float primitive whose value is computed after layout.</summary>
    public void DeferFloat(Prim kind, bool le, Func<double> compute, int phase = 0)
    {
        int size = Prims.Size(kind);
        Reserve(size, phase, (out_, abs) =>
        {
            double v = compute();
            ulong bits = kind switch
            {
                Prim.F16 => HalfBits.FromDouble(v),
                Prim.F32 => float.IsNaN((float)v) ? 0x7fc00000 : BitConverter.SingleToUInt32Bits((float)v),
                _ => double.IsNaN(v) ? 0x7ff8000000000000 : BitConverter.DoubleToUInt64Bits(v)
            };
            WriteInt(out_, abs, bits, size, le);
        });
    }

    /// <summary>Reserves <paramref name="n"/> bytes whose content is computed after layout.</summary>
    public void DeferBytes(long n, Func<byte[]> compute, int phase = 0) =>
        Reserve(n, phase, (out_, abs) =>
        {
            var v = compute();
            if (v.Length != n) throw new YaffleException(ErrorCode.DERIVE, $"derived bytes have length {v.Length}, expected {n}");
            v.CopyTo(out_, abs);
        });

    /// <summary>A check evaluated after layout (e.g. read-side placement offsets must match).</summary>
    public void DeferCheck(Action run, int phase = 0) => AddFixup(B, 0, phase, (_, _) => run());

    /// <summary>
    /// A check evaluated once the whole output is laid out (a check inside a codec's region that
    /// reads sizes of the layers around the codec).
    /// </summary>
    public void DeferCheckLate(Action run) =>
        RootRegion.Fixups.Add(new Fixup { Block = RootRegion.Root, At = 0, Phase = 2, Depth = frames.Count, Path = Path(), Run = (_, _) => run() });

    internal static void WriteInt(byte[] out_, int abs, ulong bits, int size, bool le)
    {
        for (int i = 0; i < size; i++)
        {
            out_[le ? abs + i : abs + size - 1 - i] = (byte)bits;
            bits >>= 8;
        }
    }

    internal static void WriteOffset(byte[] out_, int abs, Prim kind, bool le, long value, Int128? nullValue)
    {
        if (nullValue is Int128 nv && value == nv)
            throw new YaffleException(ErrorCode.DERIVE, $"pointer offset {value} equals the null value");
        if (!Prims.Signed(kind) && value < 0) throw new YaffleException(ErrorCode.RANGE, $"negative offset {value} for {Prims.Name(kind)}");
        var v = Ck.Prim(value, kind, "pointer");
        WriteInt(out_, abs, (ulong)v, Prims.Size(kind), le);
    }

    // ── targets ──────────────────────────────────────────────────────────────

    /// <summary>
    /// Places a pointer target: identical objects (by reference) with the same type key share one
    /// placeable. <paramref name="write"/> encodes the target into the placeable's block.
    /// </summary>
    public Placeable Target(object? value, string key, string name, Func<LEntry?> write, PlaceOptions? opts = null, object? owner = null)
    {
        var p = TargetPlaceable(value, key, name, opts, out bool created);
        if (created) Place(p, write, value, owner);
        return p;
    }

    public async ValueTask<Placeable> TargetAsync(object? value, string key, string name, Func<ValueTask<LEntry?>> write, PlaceOptions? opts = null, object? owner = null)
    {
        var p = TargetPlaceable(value, key, name, opts, out bool created);
        if (created) await PlaceAsync(p, write, value, owner).ConfigureAwait(false);
        return p;
    }

    /// <summary>The placeable that already holds <paramref name="value"/> under <paramref name="key"/>, or a new one.</summary>
    private Placeable TargetPlaceable(object? value, string key, string name, PlaceOptions? opts, out bool created)
    {
        created = true;
        if (!Values.HasIdentity(value)) return new Placeable(Region.NewBlock(), name, opts);
        if (!Region.Identity.TryGetValue(value!, out var byKey)) Region.Identity[value!] = byKey = new Dictionary<string, Placeable>();
        if (byKey.TryGetValue(key, out var hit))
        {
            created = false;
            return hit;
        }
        return byKey[key] = new Placeable(Region.NewBlock(), name, opts);
    }

    /// <summary>
    /// Places an <c>at</c> field's value. <paramref name="owner"/> is the struct holding the field.
    /// With a type <paramref name="key"/>, an object value already placed under that key (by an
    /// <c>at</c> field or a pointer) is the same target, written once, unless the two are fixed at
    /// different offsets.
    /// </summary>
    public Placeable Place(string name, object? value, Func<LEntry?> write, PlaceOptions? opts = null, object? owner = null, string? key = null)
    {
        var p = AtPlaceable(name, value, opts, key, out bool created);
        if (created) Place(p, write, value, owner);
        return p;
    }

    public async ValueTask<Placeable> PlaceAsync(string name, object? value, Func<ValueTask<LEntry?>> write, PlaceOptions? opts = null, object? owner = null, string? key = null)
    {
        var p = AtPlaceable(name, value, opts, key, out bool created);
        if (created) await PlaceAsync(p, write, value, owner).ConfigureAwait(false);
        return p;
    }

    /// <summary>The placeable an <c>at</c> field shares (same object and type key, not fixed elsewhere), or a new one.</summary>
    private Placeable AtPlaceable(string name, object? value, PlaceOptions? opts, string? key, out bool created)
    {
        created = true;
        if (key is null || !Values.HasIdentity(value)) return new Placeable(Region.NewBlock(), name, opts);
        if (!Region.Identity.TryGetValue(value!, out var byKey)) Region.Identity[value!] = byKey = new Dictionary<string, Placeable>();
        if (byKey.TryGetValue(key, out var hit))
        {
            if (hit.Anchor is not null)
            {
                // an inline value: it must sit at the fixed offset, if any
                if (opts?.Fixed is long fixedAt)
                    DeferCheck(() =>
                    {
                        if (hit.Pos != fixedAt)
                            throw new YaffleException(ErrorCode.OVERLAP, $"{hit.Name} is at {hit.Pos}, not at its fixed offset {fixedAt}");
                    });
                created = false;
                return hit;
            }
            if (hit.Fixed == opts?.Fixed)
            {
                created = false;
                return hit;
            }
            return new Placeable(Region.NewBlock(), name, opts);
        }
        return byKey[key] = new Placeable(Region.NewBlock(), name, opts);
    }

    /// <summary>Fields rebuilt by <c>from</c> streams, per value (see <see cref="Written"/>).</summary>
    private readonly Dictionary<object, Dictionary<string, byte[]>> _records = new(ReferenceEqualityComparer.Instance);

    /// <summary>Remembers what was written for <paramref name="owner"/>'s field, rebuilt by a <c>from</c> stream.</summary>
    public void Record(object? owner, string name, byte[] value)
    {
        if (owner is null) return;
        if (!_records.TryGetValue(owner, out var m)) _records[owner] = m = new Dictionary<string, byte[]>();
        m[name] = value;
    }

    /// <summary>
    /// The value written for <paramref name="owner"/>'s field that a <c>from</c> stream rebuilt (a
    /// formula of another struct reads it once written); <paramref name="input"/> (the value's own)
    /// when it wasn't written.
    /// </summary>
    public byte[] Written(object? owner, string name, byte[]? input)
    {
        if (owner is not null && _records.TryGetValue(owner, out var m) && m.TryGetValue(name, out var v)) return v;
        return input ?? throw new YaffleException(ErrorCode.DERIVE, $"'{name}' is rebuilt when its struct is written, and isn't written");
    }

    /// <summary>
    /// Records an inline struct value written here, so pointers and <c>at</c> fields whose value is
    /// the same object point at it instead of writing a copy (and a struct that is its own target
    /// doesn't recurse).
    /// </summary>
    public void Anchor(object? value, string key, string name)
    {
        if (!Values.HasIdentity(value)) return;
        if (!Region.Identity.TryGetValue(value!, out var byKey)) Region.Identity[value!] = byKey = new Dictionary<string, Placeable>();
        if (byKey.ContainsKey(key)) return;
        byKey[key] = new Placeable(new Block(Region), name) { Anchor = Mark() };
    }

    private void Place(Placeable p, Func<LEntry?> write, object? value, object? owner)
    {
        var saved = EnterPlaceable(p, value, owner);
        try
        {
            p.Content = write();
        }
        finally
        {
            (B, Index, Count) = saved;
        }
    }

    private async ValueTask PlaceAsync(Placeable p, Func<ValueTask<LEntry?>> write, object? value, object? owner)
    {
        var saved = EnterPlaceable(p, value, owner);
        try
        {
            p.Content = await write().ConfigureAwait(false);
        }
        finally
        {
            (B, Index, Count) = saved;
        }
    }

    /// <summary>Registers <paramref name="p"/> and makes its block current; returns what to restore.</summary>
    private (Block, long, long) EnterPlaceable(Placeable p, object? value, object? owner)
    {
        NoteOrigin(p, value, owner);
        Region.Placeables.Add(p);
        var saved = (B, Index, Count);
        B = p.Block;
        Index = -1;
        Count = -1;
        return saved;
    }

    /// <summary>
    /// Creates a <c>@ref</c> placement target resolved after layout to the first placed value in
    /// this base (or an enclosing base) matching identity or encoded bytes.
    /// </summary>
    public RefTarget RefTarget(string key, object? value, string name, Func<byte[]> encode)
    {
        var target = new RefTarget(Region, name, Region.Escalate);
        bool isObj = Values.HasIdentity(value);
        Region.RefResolves.Add(new Region.RefResolve
        {
            Target = target,
            Key = key,
            Path = Path(),
            Value = isObj ? value : null,
            Encode = isObj ? encode : null,
            Encoding = isObj ? null : encode(),
            Base = null
        });
        return target;
    }

    /// <summary>Registers an encoded value as a possible @ref target.</summary>
    public void RefSite(string key, int start, object? value) =>
        Region.RefSites.Add(new Region.RefSite
        {
            Key = key,
            Block = B,
            Start = start,
            End = B.Size,
            Value = Values.HasIdentity(value) ? value : null
        });

    // ── regions ──────────────────────────────────────────────────────────────

    /// <summary>
    /// Makes a fresh region current; returns the action that restores the enclosing one. A
    /// <paramref name="nested"/> base is anchored where it is written (<c>from: file</c> origins)
    /// and escalates unresolved @ref targets and dependent fixups to the enclosing base.
    /// </summary>
    private Action EnterRegion(LayoutItem[]? layout, object? value, bool nested)
    {
        var region = new Region { Layout = layout, Escalate = nested };
        if (nested) region.Anchor = (B, B.Size);
        var o = value is not null && Region.Sticky is not null && RegionOrigin is not null ? RegionOrigin(value) : null;
        long saveBase = originBase;
        if (o is var (oBase, oInline, oSize) && Region.Sticky is not null)
        {
            region.Sticky = new StickyPolicy(Region.Sticky.Grow, oInline, oSize);
            originBase = oBase;
        }
        else if (Region.Sticky is not null)
        {
            region.Sticky = new StickyPolicy(Region.Sticky.Grow, null);
        }
        var saveB = B;
        var saveR = Region;
        long saveIndex = Index;
        long saveCount = Count;
        var saveWindow = window;
        Region = region;
        B = region.Root;
        Index = -1;
        Count = -1;
        window = null;
        return () =>
        {
            Region = saveR;
            B = saveB;
            Index = saveIndex;
            Count = saveCount;
            originBase = saveBase;
            window = saveWindow;
        };
    }

    /// <summary>Finishes a region whose root wrote <paramref name="l"/> (a non-struct entry gets a wrapper struct).</summary>
    private static byte[] Finish(Region region, LEntry? l)
    {
        if (l is LStruct s) region.LRoot = s;
        else if (l is not null)
        {
            var s2 = new LStruct();
            s2.Set("$", l);
            region.LRoot = s2;
        }
        return region.Finish();
    }

    /// <summary>
    /// Encodes a fresh region (a codec's plain side, a stream, a standalone encoding) and returns
    /// its finished bytes. Nothing inside escapes to the enclosing region.
    /// </summary>
    public byte[] SubRegion(Func<Writer, LEntry?> write) => SubRegion(null, write);

    public byte[] SubRegion(LayoutItem[]? layout, Func<Writer, LEntry?> write)
    {
        var leave = EnterRegion(layout, null, false);
        var region = Region;
        try
        {
            return Finish(region, write(this));
        }
        finally
        {
            leave();
        }
    }

    public ValueTask<byte[]> SubRegionAsync(Func<Writer, ValueTask<LEntry?>> write) => SubRegionAsync(null, write);

    public async ValueTask<byte[]> SubRegionAsync(LayoutItem[]? layout, Func<Writer, ValueTask<LEntry?>> write)
    {
        var leave = EnterRegion(layout, null, false);
        var region = Region;
        try
        {
            return Finish(region, await write(this).ConfigureAwait(false));
        }
        finally
        {
            leave();
        }
    }

    /// <summary>Encodes a value standalone (its plain encoding as a fresh region).</summary>
    public byte[] EncodeAlone(Func<Writer, LEntry?> write) => SubRegion(write);

    /// <summary>
    /// Writes a @base struct inline: its region (own block, targets, @alignEnd) is laid out and
    /// finished on its own, then appended here. @ref pointers it can't resolve search this base and
    /// the ones enclosing it.
    /// </summary>
    public void Base(LayoutItem[]? layout, Func<Writer, LEntry?> write, object? value = null)
    {
        var leave = EnterRegion(layout, value, true);
        var region = Region;
        byte[] bytes;
        try
        {
            bytes = Finish(region, write(this));
        }
        finally
        {
            leave();
        }
        AppendBase(region, bytes);
    }

    public async ValueTask BaseAsync(LayoutItem[]? layout, Func<Writer, ValueTask<LEntry?>> write, object? value = null)
    {
        var leave = EnterRegion(layout, value, true);
        var region = Region;
        byte[] bytes;
        try
        {
            bytes = Finish(region, await write(this).ConfigureAwait(false));
        }
        finally
        {
            leave();
        }
        AppendBase(region, bytes);
    }

    private void AppendBase(Region nested, byte[] bytes)
    {
        var block = B;
        int at = block.Size;
        Raw(bytes);
        foreach (var u in nested.UnresolvedRefs)
        {
            long inner = u.Base is Mark b ? b.Abs : 0;
            u.Target.Escalate = Region.Escalate;
            Region.RefResolves.Add(u.WithBase(new Mark(block, at + (int)inner)));
        }
        foreach (var f in nested.UnresolvedFixups)
        {
            Region.Fixups.Add(new Fixup
            {
                Block = block,
                At = at + (int)f.Block.Pos + f.At,
                Width = f.Width,
                Phase = f.Phase < 2 ? 1 : f.Phase,
                Depth = f.Depth,
                Path = f.Path,
                Run = f.Run
            });
        }
    }

    /// <summary>Serializes a root: runs <paramref name="write"/> in a fresh root region and finishes it.</summary>
    public static byte[] SerializeRoot(LayoutItem[]? layout, Func<Writer, LEntry?> write)
    {
        var region = new Region { Layout = layout };
        var w = new Writer(region);
        var l = write(w);
        if (l is LStruct s) region.LRoot = s;
        return region.Finish();
    }

    public static async ValueTask<byte[]> SerializeRootAsync(LayoutItem[]? layout, Func<Writer, ValueTask<LEntry?>> write)
    {
        var region = new Region { Layout = layout };
        var w = new Writer(region);
        var l = await write(w).ConfigureAwait(false);
        if (l is LStruct s) region.LRoot = s;
        return region.Finish();
    }

    /// <summary>Runs a writer callback in a fresh region and returns the bytes (view patch encoders).</summary>
    public static byte[] EncodeWith(Action<Writer> write)
    {
        var region = new Region();
        var w = new Writer(region);
        write(w);
        return region.Finish();
    }

    /// <summary>
    /// Encodes <paramref name="value"/> on its own in a fresh region (<c>sizeof</c>, <c>bytesof</c>
    /// and <c>encode</c> of an expression).
    /// </summary>
    public static byte[] EncodeWith<T>(T value, Action<Writer, T> write)
    {
        var region = new Region();
        var w = new Writer(region);
        write(w, value);
        return region.Finish();
    }
}
