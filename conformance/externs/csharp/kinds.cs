// Enum values across the extern boundary (docs/IR.md §5); see ../ts/kinds.ts. Generic over the
// generated enum types (`Kind`, `Open`), so it doesn't depend on their namespace: yaffle.json names
// `KindByte<Kind>` and `Externs.OpenOf<Open>`.
using System;
using Yaffle.Runtime;

public static partial class Externs
{
    private static readonly long[] KindValues = { 0, 1, 0x10 };

    internal static int KindIndex<E>(E k) where E : struct, Enum
    {
        int i = Array.IndexOf(KindValues, Convert.ToInt64(k));
        if (i < 0) throw new InvalidOperationException($"expected a Kind member, got {k:D}");
        return i;
    }

    public static E Shade<E>(E k, byte by) where E : struct, Enum =>
        (E)Enum.ToObject(typeof(E), KindValues[(KindIndex(k) + by) % KindValues.Length]);

    public static E OpenOf<E>(byte v) where E : struct, Enum => (E)Enum.ToObject(typeof(E), v);
}

public sealed class KindByte<E> : IExternType<E> where E : struct, Enum
{
    public int? Size(ReadOnlySpan<byte> bytes, object[] args) => 1;

    // Any byte as a Kind: an unknown value is the runtime's CODEC error.
    public E Read(ReadOnlySpan<byte> bytes, object[] args) => (E)Enum.ToObject(typeof(E), bytes[0]);

    public byte[] Write(E value, object[] args)
    {
        Externs.KindIndex(value);
        return new[] { (byte)Convert.ToInt64(value) };
    }
}
