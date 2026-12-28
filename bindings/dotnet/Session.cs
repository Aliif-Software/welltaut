using System.Text.Json;

namespace WellTaut.Blood;

public sealed unsafe partial class Calculator
{
    private readonly delegate* unmanaged[Cdecl]<ulong> create;
    private readonly delegate* unmanaged[Cdecl]<ulong, byte*, nuint, int> submit;
    private readonly delegate* unmanaged[Cdecl]<ulong, byte*, nuint, int> take;
    private readonly delegate* unmanaged[Cdecl]<ulong, int> release;
    private readonly HashSet<ulong> sessions = [];
    private static readonly JsonSerializerOptions SessionJson = new() { MaxDepth = 256 };

    public Session CreateSession()
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            var handle = create();
            if (lastTrap() != 0 || handle == 0) throw new InvalidOperationException("Cannot create session.");
            sessions.Add(handle);
            return new Session(this, handle);
        }
    }

    internal JsonElement Execute(ulong handle, ReadOnlySpan<byte> request)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed || !sessions.Contains(handle), this);
            if (request.Length > 134_217_728) throw new ArgumentOutOfRangeException(nameof(request));
            try
            {
                int size;
                fixed (byte* source = request)
                    size = submit(handle, source, (nuint)request.Length);
                if (lastTrap() != 0 || size is <= 0 or > 134_217_728)
                    throw new InvalidDataException("Invalid session response length.");

                var output = new byte[size];
                int written;
                fixed (byte* target = output)
                    written = take(handle, target, (nuint)size);
                if (lastTrap() != 0 || written != size) throw new InvalidDataException("Cannot retrieve session result.");
                return JsonSerializer.Deserialize<JsonElement>(output, SessionJson);
            }
            catch
            {
                // A submitted edit can commit even if its result cannot be copied.
                Close(handle);
                throw;
            }
        }
    }

    internal void Close(ulong handle)
    {
        lock (gate)
        {
            if (disposed || !sessions.Remove(handle)) return;
            var result = release(handle);
            if (lastTrap() != 0 || result != 1) throw new InvalidOperationException("Cannot dispose session.");
        }
    }
}

public sealed partial class Session : IDisposable
{
    private readonly Calculator owner;
    private readonly ulong handle;

    internal Session(Calculator owner, ulong handle)
    {
        this.owner = owner;
        this.handle = handle;
    }

    public JsonElement Execute(ReadOnlySpan<byte> request) => owner.Execute(handle, request);

    public void Dispose() => owner.Close(handle);
}
