using System.Runtime.InteropServices;
using System.Text.Json;

namespace WellTaut.Blood;

public sealed unsafe partial class Calculator : IDisposable
{
    // Array inputs can occupy 64 levels before the response envelope.
    internal static readonly JsonSerializerOptions ProtocolJson = new() { MaxDepth = 256 };

    private readonly nint library;
    private readonly delegate* unmanaged[Cdecl]<byte*, nuint, byte*, nuint, int> calculate;
    private readonly delegate* unmanaged[Cdecl]<int> lastTrap;
    private readonly object gate = new();
    private bool disposed;

    public Calculator(string libraryPath)
    {
        library = NativeLibrary.Load(Path.GetFullPath(libraryPath));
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

    public JsonElement Calculate(ReadOnlySpan<byte> request)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (request.Length > 1_048_576) throw new ArgumentOutOfRangeException(nameof(request));
            var capacity = Math.Max(request.Length, 4096);
            for (var attempt = 0; attempt < 2; attempt++)
            {
                var output = new byte[capacity];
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
                return JsonSerializer.Deserialize<JsonElement>(output.AsSpan(0, length), ProtocolJson);
            }
            throw new InvalidDataException("Response size changed during retry.");
        }
    }

    public void Dispose()
    {
        lock (gate)
        {
            if (disposed) return;
            disposed = true;
            foreach (var handle in sessions) release(handle);
            sessions.Clear();
            NativeLibrary.Free(library);
        }
    }
}
