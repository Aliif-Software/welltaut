using System.Buffers;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace WellTaut.Blood;

/// <summary>Owns the native library. Different documents and stateless calls may run concurrently.</summary>
public sealed unsafe partial class Calculator : IDisposable
{
    private readonly nint library;
    private readonly delegate* unmanaged[Cdecl]<byte*, nuint, byte*, nuint, int> calculate;
    private readonly delegate* unmanaged[Cdecl]<int> lastTrap;
    private readonly ReaderWriterLockSlim lifetime = new();
    private volatile bool disposed;

    /// <summary>Load the native asset supplied by the NuGet package for the current runtime.</summary>
    public Calculator() : this(NativeLibrary.Load("welltaut.native", typeof(Calculator).Assembly,
        DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.SafeDirectories)) { }

    /// <summary>Load the native library from an explicit path, for example a local build.</summary>
    public Calculator(string libraryPath) : this(NativeLibrary.Load(Path.GetFullPath(libraryPath))) { }

    private Calculator(nint handle)
    {
        library = handle;
        try
        {
            calculate = (delegate* unmanaged[Cdecl]<byte*, nuint, byte*, nuint, int>)
                NativeLibrary.GetExport(library, "wt_calculate_v1");
            create = (delegate* unmanaged[Cdecl]<ulong>)NativeLibrary.GetExport(library, "wt_session_create_v1");
            submit = (delegate* unmanaged[Cdecl]<ulong, byte*, nuint, int>)
                NativeLibrary.GetExport(library, "wt_session_submit_v1");
            take = (delegate* unmanaged[Cdecl]<ulong, byte*, nuint, int>)
                NativeLibrary.GetExport(library, "wt_session_take_v1");
            release = (delegate* unmanaged[Cdecl]<ulong, int>)NativeLibrary.GetExport(library, "wt_session_dispose_v1");
            lastTrap = (delegate* unmanaged[Cdecl]<int>)NativeLibrary.GetExport(library, "blood_last_trap_code");
        }
        catch
        {
            NativeLibrary.Free(library);
            throw;
        }
    }

    internal bool IsDisposed => disposed;

    // The only exclusive operation is unload. Never hold this lease across
    // user callbacks, waits for remote validators, or another document's gate.
    private readonly ref struct NativeCall
    {
        private readonly ReaderWriterLockSlim lifetime;

        public NativeCall(Calculator owner)
        {
            lifetime = owner.lifetime;
            lifetime.EnterReadLock();
            if (owner.disposed)
            {
                lifetime.ExitReadLock();
                throw new ObjectDisposedException(nameof(Calculator));
            }
        }

        public void Dispose() => lifetime.ExitReadLock();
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

    /// <summary>Wait for active native calls, release remaining sessions and unload the library.</summary>
    public void Dispose()
    {
        lifetime.EnterWriteLock();
        try
        {
            if (disposed) return;
            disposed = true;
            foreach (var handle in sessions.Keys) release(handle);
            sessions.Clear();
            NativeLibrary.Free(library);
        }
        finally { lifetime.ExitWriteLock(); }
    }
}
