using System.Runtime.InteropServices;
using System.Text.Json;

namespace WellTaut.Blood;

public sealed unsafe class Calculator : IDisposable
{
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
                return JsonSerializer.Deserialize<JsonElement>(output.AsSpan(0, length));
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
            NativeLibrary.Free(library);
        }
    }
}
