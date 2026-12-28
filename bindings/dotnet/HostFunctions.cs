using System.Text.Json;

namespace WellTaut.Blood;

/// <summary>A synchronous eager callback. Errors become field diagnostics. Exceptions abort the command.</summary>
public sealed record HostFunction(int Minimum, int? Maximum, Func<JsonElement, FunctionAnswer> Evaluate)
{
    public static HostFunction Exact(int count, Func<JsonElement, FunctionAnswer> evaluate) =>
        new(count, count, evaluate);

    internal object Arity => Maximum is null
        ? new { kind = "variadic", min = Minimum }
        : new { kind = "range", min = Minimum, max = Maximum.Value };
}

public sealed class FunctionAnswer
{
    private FunctionAnswer(object result) => Result = result;

    internal object Result { get; }

    public static FunctionAnswer Value<T>(T value) => new(new { value = JsonSerializer.SerializeToElement(value, Calculator.ProtocolJson) });

    public static FunctionAnswer Failure(string code, string message) => new(new { error = new { code, message } });
}

public sealed partial class Session
{
    /// <summary>Supply functions for this command. Reject a retry if another writer published between calls.</summary>
    public JsonElement Execute(ReadOnlySpan<byte> request, IReadOnlyDictionary<string, HostFunction> callbacks)
    {
        ArgumentNullException.ThrowIfNull(callbacks);
        if (callbacks.Count == 0) return Execute(request);
        var command = JsonSerializer.Deserialize<JsonElement>(request, Calculator.ProtocolJson);
        var registry = new Dictionary<string, HostFunction>(callbacks, StringComparer.Ordinal);
        var functions = registry.ToDictionary(entry => entry.Key, entry => entry.Value.Arity);
        var answers = new Dictionary<string, List<object>>(StringComparer.Ordinal);
        var data = new Dictionary<string, object>
        {
            ["command"] = command, ["functions"] = functions, ["answers"] = answers
        };

        while (true)
        {
            var result = Execute(JsonSerializer.SerializeToUtf8Bytes(new { withFunctions = data }, Calculator.ProtocolJson));
            if (!result.TryGetProperty("calls", out var calls)) return result;
            if (calls.GetArrayLength() == 0) throw new InvalidDataException("Empty extension request.");
            data["revision"] = result.GetProperty("revision").GetUInt64();
            foreach (var call in calls.EnumerateArray())
            {
                var name = call.GetProperty("name").GetString()!;
                var scope = call.GetProperty("scope").GetString()!;
                if (!answers.TryGetValue(scope, out var values)) answers[scope] = values = [];
                var answer = registry[name].Evaluate(call.GetProperty("args"));
                values.Add(answer.Result);
            }
        }
    }
}
