using System.Buffers;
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
