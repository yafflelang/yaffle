// Enum values across the extern boundary (docs/IR.md §5); see ../ts/kinds.ts. Uses the generated
// enums of the conformance namespace.
using System;
using Yaffle.Generated;
using Yaffle.Runtime;

public static partial class Externs
{
    private static readonly Kind[] KindOrder = { Kind.Sys, Kind.Vram, Kind.Other };

    internal static int KindIndex(Kind k)
    {
        int i = Array.IndexOf(KindOrder, k);
        if (i < 0) throw new InvalidOperationException($"expected a Kind member, got {(int)k}");
        return i;
    }

    public static Kind Shade(Kind k, byte by) => KindOrder[(KindIndex(k) + by) % KindOrder.Length];

    public static Open OpenOf(byte v) => (Open)v;
}

public sealed class KindByte : IExternType<Kind>
{
    public int? Size(ReadOnlySpan<byte> bytes, object[] args) => 1;

    // Any byte as a Kind: an unknown value is the runtime's CODEC error.
    public Kind Read(ReadOnlySpan<byte> bytes, object[] args) => (Kind)bytes[0];

    public byte[] Write(Kind value, object[] args)
    {
        Externs.KindIndex(value);
        return new[] { (byte)value };
    }
}
