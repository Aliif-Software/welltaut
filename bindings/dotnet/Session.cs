using System.Text.Json;

namespace WellTaut;

/// <summary>A document handle. Each submit and take pair is serialized for this handle only.</summary>
public sealed partial class Session : IDisposable
{
    private readonly WtRuntime owner;
    private readonly ulong handle;
    private readonly object gate = new();
    private volatile bool closed;
    private bool executing;

    internal Session(WtRuntime owner, ulong handle)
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
            if (executing) throw new WellTautException("REENTRANT_TRANSACTION");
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

    internal bool TryEditScalar(ReadOnlySpan<byte> path, double value, int mode, out JsonElement reply)
    {
        lock (gate)
        {
            if (executing) throw new WellTautException("REENTRANT_TRANSACTION");
            ObjectDisposedException.ThrowIf(IsClosed, this);
            try { return owner.TryEditScalar(handle, path, value, mode, out reply); }
            catch (Exception error)
            {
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
            if (executing) throw new WellTautException("REENTRANT_TRANSACTION");
            if (closed) return;
            closed = true;
            owner.Close(handle);
        }
    }
}
