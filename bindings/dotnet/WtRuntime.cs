using System.Buffers;
using System.Buffers.Binary;
using System.Buffers.Text;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace WellTaut;

/// <summary>Controls the native library lifetime for an explicit group of engines and sessions.</summary>
/// <remarks>Dispose after the last engine or session. Independent documents and stateless calls may run concurrently.</remarks>
public sealed unsafe class WtRuntime : IDisposable
{
    // The default runtime lives with the loaded assembly. A collectible load
    // context can release its library even though no caller owns that runtime.
    private sealed class Library : SafeHandle
    {
        internal Library(nint handle) : base(0, ownsHandle: true) => SetHandle(handle);
        public override bool IsInvalid => handle == 0;

        protected override bool ReleaseHandle()
        {
            NativeLibrary.Free(handle);
            return true;
        }
    }

    private readonly Library library;
    private readonly delegate* unmanaged[Cdecl]<byte*, nuint, byte*, nuint, int> calculate;
    private readonly delegate* unmanaged[Cdecl]<int> lastTrap;
    private readonly delegate* unmanaged[Cdecl]<ulong> create;
    private readonly delegate* unmanaged[Cdecl]<ulong, byte*, nuint, int> submit;
    private readonly delegate* unmanaged[Cdecl]<ulong, byte*, nuint, int> take;
    private readonly delegate* unmanaged[Cdecl]<ulong, byte*, nuint, double, int, byte*, nuint, int> editV2;
    private readonly delegate* unmanaged[Cdecl]<ulong, int> release;
    private readonly ConcurrentDictionary<ulong, byte> sessions = new();
    private readonly object lifetime = new();
    private int activeCalls;
    private volatile bool closing;

    /// <summary>Load the native asset supplied by the NuGet package for the current runtime.</summary>
    public WtRuntime() : this(NativeLibrary.Load("welltaut.native", typeof(WtRuntime).Assembly,
        DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.SafeDirectories)) { }

    /// <summary>Load the native library from an explicit path, for example a local build.</summary>
    public WtRuntime(string libraryPath) : this(NativeLibrary.Load(Path.GetFullPath(libraryPath))) { }

    private WtRuntime(nint handle)
    {
        library = new Library(handle);
        try
        {
            calculate = (delegate* unmanaged[Cdecl]<byte*, nuint, byte*, nuint, int>)
                NativeLibrary.GetExport(handle, "wt_calculate_v1");
            create = (delegate* unmanaged[Cdecl]<ulong>)NativeLibrary.GetExport(handle, "wt_session_create_v1");
            submit = (delegate* unmanaged[Cdecl]<ulong, byte*, nuint, int>)
                NativeLibrary.GetExport(handle, "wt_session_submit_v1");
            take = (delegate* unmanaged[Cdecl]<ulong, byte*, nuint, int>)
                NativeLibrary.GetExport(handle, "wt_session_take_v1");
            if (NativeLibrary.TryGetExport(handle, "wt_session_edit_v2", out var editPtr))
                editV2 = (delegate* unmanaged[Cdecl]<ulong, byte*, nuint, double, int, byte*, nuint, int>)editPtr;
            release = (delegate* unmanaged[Cdecl]<ulong, int>)NativeLibrary.GetExport(handle, "wt_session_dispose_v1");
            lastTrap = (delegate* unmanaged[Cdecl]<int>)NativeLibrary.GetExport(handle, "blood_last_trap_code");
        }
        catch
        {
            library.Dispose();
            throw;
        }
    }

    internal bool IsDisposed => closing;

    // Protect admission and unloading only. No monitor is held while a
    // document runs, and late Session.Dispose calls need no live wait handle.
    private bool TryEnterCall()
    {
        lock (lifetime)
        {
            if (closing) return false;
            ++activeCalls;
            return true;
        }
    }

    private void ExitCall()
    {
        lock (lifetime)
        {
            if (--activeCalls == 0 && closing) Monitor.PulseAll(lifetime);
        }
    }

    private readonly ref struct NativeCall
    {
        private readonly WtRuntime owner;

        public NativeCall(WtRuntime owner)
        {
            ObjectDisposedException.ThrowIf(!owner.TryEnterCall(), owner);
            this.owner = owner;
        }

        public void Dispose() => owner.ExitCall();
    }

    /// <summary>Evaluate an independent UTF-8 JSON request, returning a detached response.</summary>
    public JsonElement Calculate(ReadOnlySpan<byte> request)
    {
        if (request.Length > 1_048_576) throw new ArgumentOutOfRangeException(nameof(request));
        using var call = new NativeCall(this);
        var capacity = Math.Max(request.Length, 4096);
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var output = ArrayPool<byte>.Shared.Rent(capacity);
            try
            {
                int length;
                fixed (byte* source = request)
                fixed (byte* target = output)
                    length = calculate(source, (nuint)request.Length, target, (nuint)capacity);

                if (lastTrap() != 0) throw new InvalidOperationException("Native calculation trapped.");
                if (length < -capacity && length >= -4_194_304)
                {
                    capacity = -length;
                    continue;
                }
                if (length <= 0 || length > capacity) throw new InvalidDataException("Invalid response length.");
                return Protocol.Read(output.AsSpan(0, length));
            }
            finally { ArrayPool<byte>.Shared.Return(output, clearArray: true); }
        }
        throw new InvalidDataException("Response size changed during retry.");
    }

    /// <summary>Create an independent document using the direct JSON command protocol.</summary>
    public Session CreateSession()
    {
        using var call = new NativeCall(this);
        var handle = create();
        if (lastTrap() != 0 || handle == 0 || !sessions.TryAdd(handle, 0))
            throw new InvalidOperationException("Cannot create session.");
        return new Session(this, handle);
    }

    internal JsonElement Execute(ulong handle, ReadOnlySpan<byte> request)
    {
        using var call = new NativeCall(this);
        int size;
        fixed (byte* source = request)
            size = submit(handle, source, (nuint)request.Length);
        if (lastTrap() != 0 || size is <= 0 or > 134_217_728)
            throw new InvalidDataException("Invalid session response length.");
        return TakeLocked(handle, size);
    }

    internal bool TryEditScalar(ulong handle, ReadOnlySpan<byte> path, double value, int mode, out JsonElement reply)
    {
        if (editV2 == null)
        {
            reply = default;
            return false;
        }
        using var call = new NativeCall(this);
        Span<byte> output = stackalloc byte[4096];
        int size;
        fixed (byte* pathPtr = path)
        fixed (byte* outPtr = output)
            size = editV2(handle, pathPtr, (nuint)path.Length, value, mode, outPtr, (nuint)output.Length);
        if (lastTrap() != 0) throw new InvalidOperationException("Native edit trapped.");
        if (size == 0)
        {
            reply = default;
            return false;
        }
        if (size < -3)
        {
            if (size < -134_217_728) throw new InvalidDataException("Invalid session response length.");
            reply = TakeLocked(handle, -size);
            return true;
        }
        if (size < 8 || size > output.Length)
            throw new InvalidDataException("Invalid compact edit response length.");
        reply = DecodeScalarReply(path, output[..size]);
        return true;
    }

    private JsonElement TakeLocked(ulong handle, int size)
    {
        var output = ArrayPool<byte>.Shared.Rent(size);
        try
        {
            int written;
            fixed (byte* target = output)
                written = take(handle, target, (nuint)size);
            if (lastTrap() != 0 || written != size) throw new InvalidDataException("Cannot retrieve session result.");
            return Protocol.Read(output.AsSpan(0, size));
        }
        finally { ArrayPool<byte>.Shared.Return(output, clearArray: true); }
    }

    private ref struct JsonSink(Span<byte> initial)
    {
        private Span<byte> buffer = initial;
        private int position;

        public readonly ReadOnlySpan<byte> Written => buffer[..position];

        private void Ensure(int needed)
        {
            if (position + needed <= buffer.Length) return;
            var next = new byte[Math.Max(buffer.Length * 2, position + needed)];
            buffer[..position].CopyTo(next);
            buffer = next;
        }

        public void Append(ReadOnlySpan<byte> bytes)
        {
            Ensure(bytes.Length);
            bytes.CopyTo(buffer[position..]);
            position += bytes.Length;
        }

        public void AppendQuoted(ReadOnlySpan<byte> bytes)
        {
            Ensure(bytes.Length + 2);
            buffer[position++] = (byte)'"';
            for (var j = 0; j < bytes.Length; j++)
            {
                var ch = bytes[j];
                if (ch is < 32 or >= 128 or (byte)'"' or (byte)'\\')
                    throw new InvalidDataException("Invalid ASCII byte in scalar reply.");
                buffer[position++] = ch;
            }
            buffer[position++] = (byte)'"';
        }

        public void AppendUInt64(ulong value)
        {
            Ensure(20);
            if (!Utf8Formatter.TryFormat(value, buffer[position..], out var written))
                throw new InvalidDataException("Cannot format revision.");
            position += written;
        }

        public void AppendDouble(double value)
        {
            Ensure(32);
            if (value is >= -9_007_199_254_740_991.0 and <= 9_007_199_254_740_991.0)
            {
                var integer = (long)value;
                if (integer == value)
                {
                    if (integer == 0)
                    {
                        buffer[position++] = (byte)'0';
                        return;
                    }
                    if (Utf8Formatter.TryFormat(integer, buffer[position..], out var intWritten))
                    {
                        position += intWritten;
                        return;
                    }
                }
            }
            if (!Utf8Formatter.TryFormat(value, buffer[position..], out var written, new StandardFormat('G')))
                throw new InvalidDataException("Cannot format scalar number.");
            position += written;
        }
    }

    private static JsonElement DecodeScalarReply(ReadOnlySpan<byte> path, ReadOnlySpan<byte> data)
    {
        var revision = BinaryPrimitives.ReadUInt64LittleEndian(data);
        Span<byte> initial = stackalloc byte[1024];
        var json = new JsonSink(initial);

        json.Append("{\"ok\":true,\"revision\":"u8);
        json.AppendUInt64(revision);
        json.Append(",\"values\":{"u8);

        List<(int Offset, int Length)>? decimals = null;
        List<(int Offset, int Length, bool Visible)>? visibility = null;
        var canUndo = false;
        var canRedo = false;
        var first = true;
        var i = 8;
        while (i < data.Length)
        {
            var tag = data[i++];
            if (tag == 6)
            {
                canUndo = true;
                continue;
            }
            if (tag == 7)
            {
                canRedo = true;
                continue;
            }
            if (i + 1 > data.Length) throw new InvalidDataException("Truncated scalar reply.");
            var nameLength = data[i++];
            if (i + nameLength > data.Length) throw new InvalidDataException("Truncated scalar name.");
            var nameOffset = nameLength == 0 ? -1 : i;
            var actualLength = nameLength == 0 ? path.Length : nameLength;
            var name = nameLength == 0 ? path : data.Slice(i, nameLength);
            i += nameLength;
            if (tag == 0)
            {
                if (i + 8 > data.Length) throw new InvalidDataException("Truncated scalar number.");
                var number = BinaryPrimitives.ReadDoubleLittleEndian(data.Slice(i, 8));
                i += 8;
                if (!first) json.Append(","u8);
                first = false;
                json.AppendQuoted(name);
                json.Append(":"u8);
                json.AppendDouble(number);
            }
            else if (tag is 1 or 2)
            {
                if (!first) json.Append(","u8);
                first = false;
                json.AppendQuoted(name);
                json.Append(tag == 2 ? ":true"u8 : ":false"u8);
            }
            else if (tag == 5)
            {
                if (i + 2 > data.Length) throw new InvalidDataException("Truncated exact length.");
                var valueLength = BinaryPrimitives.ReadUInt16LittleEndian(data.Slice(i, 2));
                i += 2;
                if (i + valueLength > data.Length) throw new InvalidDataException("Truncated exact value.");
                if (!first) json.Append(","u8);
                first = false;
                json.AppendQuoted(name);
                json.Append(":"u8);
                json.AppendQuoted(data.Slice(i, valueLength));
                (decimals ??= []).Add((nameOffset, actualLength));
                i += valueLength;
            }
            else if (tag is 3 or 4)
            {
                (visibility ??= []).Add((nameOffset, actualLength, tag == 4));
            }
            else throw new InvalidDataException($"Unknown scalar reply tag {tag}.");
        }

        json.Append("},\"errors\":{},\"decimals\":["u8);
        if (decimals != null)
        {
            for (var j = 0; j < decimals.Count; j++)
            {
                if (j > 0) json.Append(","u8);
                var (offset, length) = decimals[j];
                json.AppendQuoted(offset < 0 ? path : data.Slice(offset, length));
            }
        }
        json.Append("]"u8);
        if (visibility != null)
        {
            json.Append(",\"visibilityChanges\":{"u8);
            for (var j = 0; j < visibility.Count; j++)
            {
                if (j > 0) json.Append(","u8);
                var (offset, length, visible) = visibility[j];
                json.AppendQuoted(offset < 0 ? path : data.Slice(offset, length));
                json.Append(visible ? ":true"u8 : ":false"u8);
            }
            json.Append("}"u8);
        }
        json.Append(canUndo ? ",\"canUndo\":true"u8 : ",\"canUndo\":false"u8);
        json.Append(canRedo ? ",\"canRedo\":true}"u8 : ",\"canRedo\":false}"u8);
        return Protocol.Read(json.Written);
    }

    internal void Close(ulong handle)
    {
        if (!TryEnterCall()) return;
        try
        {
            if (!sessions.TryRemove(handle, out _)) return;
            var result = release(handle);
            if (lastTrap() != 0 || result != 1) throw new InvalidOperationException("Cannot dispose session.");
        }
        finally { ExitCall(); }
    }

    /// <summary>Wait for active native calls, close remaining sessions and release this runtime's library reference.</summary>
    public void Dispose()
    {
        lock (lifetime)
        {
            closing = true;
            while (activeCalls != 0) Monitor.Wait(lifetime);
            if (library.IsClosed) return;
            foreach (var handle in sessions.Keys) release(handle);
            sessions.Clear();
            library.Dispose();
        }
    }
}
