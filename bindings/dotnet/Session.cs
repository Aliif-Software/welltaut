using System.Buffers;
using System.Collections.Concurrent;
using System.Text.Json;

namespace WellTaut.Blood;

public sealed unsafe partial class Calculator
{
    private readonly delegate* unmanaged[Cdecl]<ulong> create;
    private readonly delegate* unmanaged[Cdecl]<ulong, byte*, nuint, int> submit;
    private readonly delegate* unmanaged[Cdecl]<ulong, byte*, nuint, int> take;
    private readonly delegate* unmanaged[Cdecl]<ulong, int> release;
    private readonly ConcurrentDictionary<ulong, byte> sessions = new();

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
        lifetime.EnterReadLock();
        try
        {
            if (disposed || !sessions.TryRemove(handle, out _)) return;
            var result = release(handle);
            if (lastTrap() != 0 || result != 1) throw new InvalidOperationException("Cannot dispose session.");
        }
        finally { lifetime.ExitReadLock(); }
    }
}

/// <summary>A document handle. Each submit and take pair is serialized for this handle only.</summary>
public sealed partial class Session : IDisposable
{
    private readonly Calculator owner;
    private readonly ulong handle;
    private readonly object gate = new();
    private volatile bool closed;

    internal Session(Calculator owner, ulong handle)
    {
        this.owner = owner;
        this.handle = handle;
    }

    /// <summary>True after disposal or a failure retrieving a submitted response.</summary>
    public bool IsClosed => closed || owner.IsDisposed;

    /// <summary>Submit one command exactly once. Check the returned ok property for protocol errors.</summary>
    public JsonElement Execute(ReadOnlySpan<byte> request)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(IsClosed, this);
            if (request.Length > 134_217_728) throw new ArgumentOutOfRangeException(nameof(request));
            try { return owner.Execute(handle, request); }
            catch (Exception error)
            {
                // A submitted edit can commit even if its result cannot be copied.
                try { Dispose(); }
                catch (Exception cleanup) { error.Data["WellTaut.Dispose"] = cleanup; }
                throw;
            }
        }
    }

    /// <summary>Release this handle. Repeated calls are safe.</summary>
    public void Dispose()
    {
        lock (gate)
        {
            if (closed) return;
            closed = true;
            owner.Close(handle);
        }
    }
}
