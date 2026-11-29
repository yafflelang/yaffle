using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Linq;

namespace Yaffle.Runtime;

// The relocation-style writer (docs/IR.md §3.2):
//
// 1. Generated writers encode bottom-up into blocks: inline bytes plus fixups (a position, a width
//    and a closure computing the value once sizes and positions are final).
// 2. Pointer and `at` targets become placeables, each with its own block. Generated code also
//    records the structure (LStruct / LArray) the layout engine matches `layout` paths against.
// 3. When a base region (the root, a @base struct, a codec's decoded side) is complete, the layout
//    engine assigns every block a position, the blocks are assembled, and the fixups run.

/// <summary>An entry of the layout structure: a struct, an array or a placeable.</summary>
public abstract class LEntry
{
}

/// <summary>The placeables reachable from one struct instance, by field (declaration order).</summary>
public sealed class LStruct : LEntry
{
    /// <summary>The struct's layout items; set per instance when their arguments read fields.</summary>
    public LayoutItem[]? Layout;
    public readonly LFields Fields = new();

    public LStruct(LayoutItem[]? layout = null) => Layout = layout;

    public void Set(string name, LEntry? e)
    {
        if (e is not null) Fields[name] = e;
    }
}

/// <summary>
/// A struct's layout entries by field name, in insertion order (setting an existing name keeps
/// its position). A small stand-in for <c>OrderedDictionary</c>, which needs .NET 9.
/// </summary>
public sealed class LFields
{
    private readonly Dictionary<string, int> _index = new();
    private readonly List<LEntry> _values = new();

    public LEntry this[string name]
    {
        get => _values[_index[name]];
        set
        {
            if (_index.TryGetValue(name, out int i)) _values[i] = value;
            else
            {
                _index.Add(name, _values.Count);
                _values.Add(value);
            }
        }
    }

    public int Count => _values.Count;

    /// <summary>The entries in insertion order.</summary>
    public IReadOnlyList<LEntry> Values => _values;

    public bool TryGetValue(string name, [MaybeNullWhen(false)] out LEntry entry)
    {
        if (_index.TryGetValue(name, out int i))
        {
            entry = _values[i];
            return true;
        }
        entry = null;
        return false;
    }
}

public sealed class LArray : LEntry
{
    public readonly List<LEntry?> Items = new();

    public void Push(LEntry? e) => Items.Add(e);
}

/// <summary>Options of a placed target.</summary>
public sealed class PlaceOptions
{
    /// <summary><c>at</c> constraint from a derived linear offset: position ≡ remainder (mod modulus).</summary>
    public (long Modulus, long Remainder)? Constraint { get; init; }

    /// <summary>Fixed placement: exactly this base-relative offset.</summary>
    public long? Fixed { get; init; }

    /// <summary>Laid out no lower than this base-relative offset (<c>at base + start</c>).</summary>
    public long? Min { get; init; }

    /// <summary>Trailer placement (<c>at $end - K</c>): placed K bytes before the finished region's end.</summary>
    public long? Trailer { get; init; }
}

/// <summary>A pointer or <c>at</c> target: its block plus the structure of its content.</summary>
public class Placeable : LEntry
{
    public readonly Block Block;
    public LEntry? Content;
    public (long Modulus, long Remainder)? Constraint;
    public long? Fixed;
    public long? Min;
    /// <summary>Trailer placement (<c>at $end - K</c>): bytes before the finished region's end.</summary>
    public long? Trailer;
    /// <summary>Commit mode: original position and size (from a view).</summary>
    public long? Orig;
    public long? OrigSize;
    public readonly string Name;
    /// <summary>The extent of the field that placed it first (its recorded layer sizes).</summary>
    public Extent? Extent;

    public Placeable(Block block, string name, PlaceOptions? opts = null)
    {
        Block = block;
        Name = name;
        Constraint = opts?.Constraint;
        Fixed = opts?.Fixed;
        Min = opts?.Min;
        Trailer = opts?.Trailer;
        // A fixed placement's position is known before its content is written: inner alignment is
        // computed from it instead of constraining the block's start.
        if (opts?.Fixed is long f) block.FixedAt = f;
    }

    /// <summary>
    /// An inline struct value a pointer or <c>at</c> field refers to: it sits where it was written,
    /// and layout never moves it.
    /// </summary>
    public Mark? Anchor;

    public virtual bool Placed => Anchor is not null || Block.Pos >= 0;

    /// <summary>Base-relative position (after layout), -1 before.</summary>
    public virtual long Pos => Anchor is Mark m ? (m.Block.Pos < 0 ? -1 : m.Block.Pos + m.At) : Block.Pos;
}

/// <summary>Provenance of a part copied unchanged from a source (views and codec reuse).</summary>
public readonly record struct Provenance(object Space, long Offset);

/// <summary>A run of bytes: the inline bytes of a struct and everything written after it.</summary>
public sealed class Block
{
    internal readonly List<(int At, ReadOnlyMemory<byte> Data, Provenance? Prov)> Parts = new();
    private byte[] cur = new byte[64];
    private int curLen;
    private int curAt;
    public int Size;
    /// <summary>Required start alignment (from align layers inside, relative to the block start).</summary>
    public long Align = 1;
    /// <summary>The base-relative start when known before layout (fixed placements).</summary>
    public long? FixedAt;
    /// <summary>Base-relative position, assigned by layout (-1 until then). The region root is at 0.</summary>
    public long Pos = -1;
    /// <summary>An empty target kept at its original offset past the end by a view commit.</summary>
    public bool Kept;
    public readonly Region Region;

    public Block(Region region) => Region = region;

    private void Ensure(int n)
    {
        if (curLen + n <= cur.Length) return;
        int cap = cur.Length * 2;
        while (cap < curLen + n) cap *= 2;
        Array.Resize(ref cur, cap);
    }

    private void Seal()
    {
        if (curLen > 0)
        {
            Parts.Add((curAt, new ReadOnlyMemory<byte>(cur, 0, curLen), null));
            cur = new byte[64];
            curLen = 0;
        }
        curAt = Size;
    }

    private Span<byte> Grow(int n)
    {
        Ensure(n);
        var s = cur.AsSpan(curLen, n);
        curLen += n;
        Size += n;
        return s;
    }

    public void U8(byte v) => Grow(1)[0] = v;

    /// <summary>Writes the low bytes of an integer (two's complement) in the given byte order.</summary>
    public void Int(ulong bits, int size, bool le)
    {
        var s = Grow(size);
        for (int i = 0; i < size; i++)
        {
            s[le ? i : size - 1 - i] = (byte)bits;
            bits >>= 8;
        }
    }

    /// <summary>Writes a validated dynamic-width integer (0..8 bytes).</summary>
    public void DynInt(int width, Int128 v, bool le)
    {
        if (width > 0) Int((ulong)v, width, le);
    }

    public void F32(float v, bool le)
    {
        if (float.IsNaN(v)) Int(0x7fc00000, 4, le);
        else if (le) BinaryPrimitives.WriteSingleLittleEndian(Grow(4), v);
        else BinaryPrimitives.WriteSingleBigEndian(Grow(4), v);
    }

    public void F64(double v, bool le)
    {
        if (double.IsNaN(v)) Int(0x7ff8000000000000, 8, le);
        else if (le) BinaryPrimitives.WriteDoubleLittleEndian(Grow(8), v);
        else BinaryPrimitives.WriteDoubleBigEndian(Grow(8), v);
    }

    /// <summary>Appends bytes. Large arrays are referenced, not copied.</summary>
    public void Bytes(ReadOnlyMemory<byte> b, Provenance? prov = null)
    {
        if (b.Length >= 512 || prov is not null)
        {
            Seal();
            if (b.Length > 0) Parts.Add((Size, b, prov));
            Size += b.Length;
            curAt = Size;
            return;
        }
        b.Span.CopyTo(Grow(b.Length));
    }

    public void Fill(long n, Fill fill)
    {
        if (fill.IsConstant && n >= 512)
        {
            var z = new byte[n];
            if (fill.ByteAt(0) != 0) z.AsSpan().Fill(fill.ByteAt(0));
            Bytes(z);
            return;
        }
        var s = Grow((int)n);
        for (int i = 0; i < n; i++) s[i] = fill.ByteAt(i);
    }

    /// <summary>All parts in order (the current buffer included).</summary>
    internal IEnumerable<(int At, ReadOnlyMemory<byte> Data, Provenance? Prov)> AllParts()
    {
        foreach (var p in Parts) yield return p;
        if (curLen > 0) yield return (curAt, new ReadOnlyMemory<byte>(cur, 0, curLen), null);
    }

    /// <summary>Bytes [start, end) of the block (fixups not applied).</summary>
    public byte[] Slice(int start, int end)
    {
        var out_ = new byte[end - start];
        foreach (var p in AllParts())
        {
            int a = Math.Max(start, p.At), z = Math.Min(end, p.At + p.Data.Length);
            if (a < z) p.Data.Span[(a - p.At)..(z - p.At)].CopyTo(out_.AsSpan(a - start));
        }
        return out_;
    }

    /// <summary>The block's bytes (fixups not applied).</summary>
    public byte[] ToBytes()
    {
        var out_ = new byte[Size];
        foreach (var p in AllParts()) p.Data.Span.CopyTo(out_.AsSpan(p.At));
        return out_;
    }
}

/// <summary>A value computed after layout and written into the assembled region.</summary>
public sealed class Fixup
{
    public required Block Block;
    public required int At;
    /// <summary>Bytes reserved at <see cref="At"/> that <see cref="Run"/> fills in (0 for a deferred check).</summary>
    public int Width;
    /// <summary>0 = sizes, positions, pointers; 1 = @ref pointers; 2 = content-dependent values (checksums), innermost first.</summary>
    public required int Phase;
    public required int Depth;
    /// <summary>Path of the field that registered it (for errors).</summary>
    public required IReadOnlyList<object> Path;
    /// <summary>Computes and writes the value into the assembled bytes at the absolute position.</summary>
    public required Action<byte[], int> Run;
}

/// <summary>Thrown internally when a <c>@ref</c> target must escalate to an enclosing <c>@base</c> region.</summary>
internal sealed class UnresolvedRefException : ControlSignal
{
    public UnresolvedRefException() : base("unresolved @ref target") { }
}

/// <summary>Pseudo-placeable representing a <c>@ref</c> pointer resolved after layout and block assembly.</summary>
public sealed class RefTarget : Placeable
{
    public bool Resolved;
    public long ResolvedPos;
    public long ResolvedSize;
    public bool Escalate;

    public RefTarget(Region region, string name, bool escalate) : base(new Block(region), name) =>
        Escalate = escalate;

    public override bool Placed => Resolved;

    public override long Pos =>
        Resolved ? ResolvedPos
        : Escalate ? throw new UnresolvedRefException()
        : throw new YaffleException(ErrorCode.REF, $"target {Name} was not resolved");
}

/// <summary>A position inside a block (absolute = block.Pos + At once laid out).</summary>
public readonly record struct Mark(Block Block, int At)
{
    public long Abs => Block.Pos + At;
}

/// <summary>Start/end of a field's encoding, for sizeof/offsetof/bytesof.</summary>
public class Extent
{
    public Block Block;
    public int Start;
    public int End = -1;
    /// <summary>Byte length after each layer stage (<c>encodedSize(field, k)</c>); -1 = not recorded.</summary>
    public List<long> Stages = new();
    /// <summary>Set for placed fields: the placeable that holds the field.</summary>
    public Placeable? Placeable;
    /// <summary>An empty placed array whose offset is written as 0 (<c>@nullable(empty)</c>).</summary>
    public bool EmptyIsNull;
    /// <summary>The plain encoding (before any codec), if a via layer recorded it.</summary>
    public byte[]? Plain;
    /// <summary>Pre-encoded bytes before emission (for variable-width <c>@size</c> lengths).</summary>
    public byte[]? PreEncoded;

    public Extent(Block block, int start)
    {
        Block = block;
        Start = start;
    }

    public virtual long Size
    {
        get
        {
            if (PreEncoded is not null) return PreEncoded.Length;
            if (Placeable is RefTarget rt)
            {
                return rt.Resolved ? rt.ResolvedSize
                    : rt.Escalate ? throw new UnresolvedRefException()
                    : throw new YaffleException(ErrorCode.REF, $"target {rt.Name} was not resolved");
            }
            if (Placeable is not null) return Placeable.Block.Size;
            // While the field is still being written (its own size layer asks), the bytes so far.
            if (End < 0) return Block.Size - Start;
            return End - Start;
        }
    }

    /// <summary>Base-relative position (valid after layout).</summary>
    public long Pos
    {
        get
        {
            if (Placeable is not null)
                return EmptyIsNull && Placeable.Block.Size == 0 ? 0 : Placeable.Pos;
            if (Block.Pos < 0) throw new YaffleException(ErrorCode.DERIVE, "position used before layout");
            return Block.Pos + Start;
        }
    }

    public void SetStage(int k, long size)
    {
        while (Stages.Count <= k) Stages.Add(-1);
        Stages[k] = size;
    }

    /// <summary>Encoded size after <paramref name="k"/> layer stages (0 = plain encoding).</summary>
    public long Stage(int k)
    {
        if (k < Stages.Count && Stages[k] >= 0) return Stages[k];
        if (k >= Stages.Count && (End >= 0 || PreEncoded is not null)) return Size;
        throw new YaffleException(ErrorCode.DERIVE, $"encoded size at layer {k} is not available yet");
    }

    /// <summary>The field's bytes in the finished region (content-dependent fixups only).</summary>
    public byte[] Bytes()
    {
        if (PreEncoded is not null) return PreEncoded;
        var b = Placeable is not null ? Placeable.Block : Block;
        // An inline field already written: its bytes are final unless a value in them is still to
        // be filled in (`B(f(bytesof(hdr))) b`: an argument reading an earlier field).
        if (b.Region.Output is null && Placeable is null && End >= 0 && !b.Region.Pending(b, Start, End))
            return b.Slice(Start, End);
        var out_ = b.Region.Output ?? throw new YaffleException(ErrorCode.DERIVE, "bytes of a field used before its region was assembled");
        long pos = Pos;
        return out_.AsSpan((int)pos, (int)Size).ToArray();
    }

    /// <summary>The field's plain encoding (before layers).</summary>
    public byte[] PlainBytes()
    {
        if (Plain is not null) return Plain;
        var all = Bytes();
        return Stages.Count > 0 && Stages[0] >= 0 ? all.AsSpan(0, (int)Stages[0]).ToArray() : all;
    }
}

/// <summary><c>this</c> of a base struct: its whole region (size known once the region is finished).</summary>
internal sealed class RegionExtent : Extent
{
    private readonly Region region;

    public RegionExtent(Region region) : base(region.Root, 0) => this.region = region;

    public override long Size => region.Output is not null ? region.Output.Length : region.Root.Size;
}

/// <summary>A base region: the base's own block at offset 0, plus everything placed in it.</summary>
public sealed class Region
{
    internal sealed class RefSite
    {
        public required string Key;
        public required Block Block;
        public required int Start;
        public required int End;
        public object? Value;
    }

    internal sealed class RefResolve
    {
        public required RefTarget Target;
        public required string Key;
        public required IReadOnlyList<object> Path;
        public object? Value;
        public Func<byte[]>? Encode;
        public byte[]? Encoding;
        public Mark? Base;

        public RefResolve WithBase(Mark @base) => new()
        {
            Target = Target, Key = Key, Path = Path, Value = Value, Encode = Encode, Encoding = Encoding, Base = @base
        };
    }

    public readonly Block Root;
    public readonly List<Block> Blocks = new();
    public readonly List<Placeable> Placeables = new();
    public readonly List<Fixup> Fixups = new();
    internal readonly Dictionary<object, Dictionary<string, Placeable>> Identity = new(ReferenceEqualityComparer.Instance);
    internal readonly List<RefSite> RefSites = new();
    internal readonly List<RefResolve> RefResolves = new();
    public LStruct? LRoot;
    public LayoutItem[]? Layout;
    /// <summary>Minimum total region size (set by trailer layout).</summary>
    public long MinSize;
    /// <summary>The region's total size is padded to a multiple of this (a base's <c>@alignEnd</c>).</summary>
    public long AlignEnd = 1;
    /// <summary>
    /// A base's <c>@alignEnd</c> with <c>from: file</c>: total size is padded until
    /// <c>(start + size) % to == 0</c>.
    /// </summary>
    internal readonly List<(long To, bool File)> AlignEnds = new();
    /// <summary>The base's <c>@alignEnd</c> layers with a fill other than 0, innermost first.</summary>
    internal readonly List<(long To, bool File, Fill Fill)> AlignEndFills = new();
    /// <summary>
    /// Where this region's bytes go in the enclosing region, when it is a nested <c>@base</c> written
    /// inline: <c>At</c> bytes into <c>Block</c>. Null for a region that starts its own byte space
    /// (the root, a codec's decoded side, a stream, a temporary encoding).
    /// </summary>
    public (Block Block, int At)? Anchor;
    /// <summary>A nested @base struct's region: unresolved @ref targets and dependent fixups go to the enclosing base.</summary>
    public bool Escalate;
    internal readonly List<RefResolve> UnresolvedRefs = new();
    internal readonly List<Fixup> UnresolvedFixups = new();
    /// <summary>Commit mode (views): keep unchanged placeables where they were.</summary>
    public StickyPolicy? Sticky;
    /// <summary>After finish: the assembled bytes.</summary>
    public byte[]? Output;
    public readonly List<(long At, int Len, Provenance Prov)> ProvenanceParts = new();

    public Region()
    {
        Root = new Block(this) { Pos = 0 };
        Blocks.Add(Root);
    }

    public Block NewBlock()
    {
        var b = new Block(this);
        Blocks.Add(b);
        return b;
    }

    /// <summary>True if a value in [start, end) of <paramref name="block"/> is still to be filled in after layout.</summary>
    internal bool Pending(Block block, int start, int end)
    {
        bool Hits(Block b, int at, int width) => b == block && at < end && at + width > start;
        foreach (var f in Fixups)
            if (Hits(f.Block, f.At, f.Width)) return true;
        return false;
    }

    /// <summary>Rounds <paramref name="size"/> up to satisfy the region's <c>@alignEnd</c> rules.</summary>
    internal static long AlignEndSize(Region region, long size)
    {
        size = Layouts.AlignUp(size, region.AlignEnd);
        for (bool changed = region.AlignEnds.Count > 0; changed;)
        {
            changed = false;
            foreach (var (to, file) in region.AlignEnds)
            {
                long start = file ? Writer.FileStart(region.Root, to) : 0;
                long pad = Layouts.Mod(-(start + size), to);
                if (pad != 0)
                {
                    size += pad;
                    changed = true;
                }
            }
            if (region.AlignEnd > 1 && size % region.AlignEnd != 0)
            {
                size = Layouts.AlignUp(size, region.AlignEnd);
                changed = true;
            }
        }
        return size;
    }

    /// <summary>Lays out, assembles and runs the fixups. Returns the region's bytes.</summary>
    public byte[] Finish()
    {
        LayoutEngine.LayoutRegion(this);
        long size = MinSize;
        foreach (var b in Blocks)
        {
            // an empty target kept at its stored offset (view commits) doesn't extend the region
            if (b.Pos < 0 || (b.Size == 0 && b.Kept)) continue;
            size = Math.Max(size, b.Pos + b.Size);
        }
        long pos = size;
        size = AlignEndSize(this, size);
        if (size > int.MaxValue) throw new YaffleException(ErrorCode.RANGE, $"output of {size} bytes is too large");
        var out_ = new byte[size];
        // the fills of the @alignEnd layers, innermost first, each from where the previous one ended
        foreach (var (to, file, fill) in AlignEndFills)
        {
            long start = file ? Writer.FileStart(Root, to) : 0;
            long next = Math.Min(size, pos + Layouts.Mod(-(start + pos), to));
            for (long i = 0; pos + i < next; i++) out_[pos + i] = fill.ByteAt(i);
            pos = next;
        }
        foreach (var b in Blocks)
        {
            if (b.Pos < 0) continue;
            foreach (var p in b.AllParts())
            {
                p.Data.Span.CopyTo(out_.AsSpan((int)(b.Pos + p.At)));
                if (p.Prov is Provenance pv) ProvenanceParts.Add((b.Pos + p.At, p.Data.Length, pv));
            }
        }
        Output = out_;
        void RunFixup(Fixup f, bool allowEscalate = false)
        {
            try
            {
                f.Run(out_, (int)(f.Block.Pos + f.At));
            }
            catch (UnresolvedRefException) when (allowEscalate)
            {
                UnresolvedFixups.Add(f);
            }
            catch (YaffleException e)
            {
                e.SealWith(f.Path);
                throw;
            }
        }
        foreach (var f in Fixups) if (f.Phase == 0) RunFixup(f);
        ResolveRefs(out_);
        foreach (var f in Fixups) if (f.Phase == 1) RunFixup(f, Escalate);
        // content formulas: innermost struct first (an outer one may cover its bytes), then by
        // phase, in registration order (a stable sort)
        var content = Fixups.FindAll(x => x.Phase >= 2)
            .OrderByDescending(x => x.Depth).ThenBy(x => x.Phase).ToList();
        foreach (var f in content) RunFixup(f, Escalate);
        return out_;
    }

    private void ResolveRefs(byte[] out_)
    {
        if (RefResolves.Count == 0) return;
        Dictionary<string, (long Abs, int Len)>? byEncoding = null;
        var byIdentity = new Dictionary<object, Dictionary<string, (long Abs, int Len)>>(ReferenceEqualityComparer.Instance);
        foreach (var s in RefSites)
        {
            if (s.Block.Pos < 0 || s.Value is null) continue;
            long abs = s.Block.Pos + s.Start;
            int len = s.End - s.Start;
            if (!byIdentity.TryGetValue(s.Value, out var m)) byIdentity[s.Value] = m = new Dictionary<string, (long, int)>();
            if (!m.TryGetValue(s.Key, out var prev) || abs < prev.Abs) m[s.Key] = (abs, len);
        }
        Dictionary<string, (long Abs, int Len)> EncodingIndex()
        {
            if (byEncoding is not null) return byEncoding;
            byEncoding = new Dictionary<string, (long, int)>();
            foreach (var s in RefSites)
            {
                if (s.Block.Pos < 0) continue;
                long abs = s.Block.Pos + s.Start;
                int len = s.End - s.Start;
                var key = s.Key + "|" + Hex.Encode(out_.AsSpan((int)abs, len));
                if (!byEncoding.TryGetValue(key, out var prev) || abs < prev.Abs) byEncoding[key] = (abs, len);
            }
            return byEncoding;
        }
        foreach (var u in RefResolves)
        {
            try
            {
                (long Abs, int Len)? hit = null;
                if (u.Value is not null && byIdentity.TryGetValue(u.Value, out var m) && m.TryGetValue(u.Key, out var t)) hit = t;
                if (hit is null)
                {
                    var enc = u.Encoding ?? u.Encode!();
                    if (EncodingIndex().TryGetValue(u.Key + "|" + Hex.Encode(enc), out var t2)) hit = t2;
                }
                if (hit is null)
                {
                    if (Escalate)
                    {
                        UnresolvedRefs.Add(u);
                        continue;
                    }
                    throw new YaffleException(ErrorCode.REF, "no equal value is placed in this base for a @ref pointer");
                }
                long @base = u.Base is Mark bm ? bm.Abs : 0;
                u.Target.Resolved = true;
                u.Target.ResolvedPos = hit.Value.Abs - @base;
                u.Target.ResolvedSize = hit.Value.Len;
            }
            catch (YaffleException e)
            {
                e.SealWith(u.Path);
                throw;
            }
        }
    }
}
