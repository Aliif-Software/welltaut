using System.Text.Json;

namespace WellTaut;

/// <summary>A synchronous eager callback. Field diagnostics are returned. Exceptions abort the command.</summary>
public sealed record HostFunction(int Minimum, int? Maximum, Func<JsonElement, FunctionAnswer> Evaluate)
{
    /// <summary>Require exactly the given number of evaluated arguments.</summary>
    public static HostFunction Exact(int count, Func<JsonElement, FunctionAnswer> evaluate) =>
        new(count, count, evaluate);

    internal Message Arity => Maximum is null
        ? new() { ["kind"] = "variadic", ["min"] = Minimum }
        : new() { ["kind"] = "range", ["min"] = Minimum, ["max"] = Maximum.Value };
}

/// <summary>Result returned to an expression by a registered host function.</summary>
public sealed class FunctionAnswer
{
    private FunctionAnswer(Message result) => Result = result;

    internal Message Result { get; }

    /// <summary>Return an input value, including JSON null.</summary>
    public static FunctionAnswer Value<T>(T value) => new(new("value", Protocol.Element(value)));

    /// <summary>Fail this calculation with a code and readable message.</summary>
    public static FunctionAnswer Failure(string code, string message) =>
        new(new("error", new Message { ["code"] = code, ["message"] = message }));
}

public sealed partial class Session
{
    /// <summary>Run an entire command and its host function rounds atomically on this session.</summary>
    public JsonElement Execute(ReadOnlySpan<byte> request, IReadOnlyDictionary<string, HostFunction> callbacks)
    {
        ArgumentNullException.ThrowIfNull(callbacks);
        if (callbacks.Count == 0) return Execute(request);
        return ExecuteWithFunctions(Protocol.Read(request), new Dictionary<string, HostFunction>(callbacks, StringComparer.Ordinal));
    }

    internal JsonElement ExecuteWithFunctions(object command, Dictionary<string, HostFunction> registry)
    {
        lock (gate)
        {
            if (executing) throw new WellTautException("REENTRANT_TRANSACTION");
            var functions = new Message();
            foreach (var (name, function) in registry) functions.Add(name, function.Arity);
            var answers = new Dictionary<string, List<Message>>(StringComparer.Ordinal);
            var data = new Message { ["command"] = command, ["functions"] = functions, ["answers"] = answers };
            var envelope = new Message("withFunctions", data);
            while (true)
            {
                var result = Execute(Protocol.Encode(envelope));
                if (!result.TryGetProperty("calls", out var calls)) return result;
                if (calls.GetArrayLength() == 0) throw new InvalidDataException("Empty extension request.");
                data["revision"] = result.GetProperty("revision").GetUInt64();
                executing = true;
                try
                {
                    foreach (var call in calls.EnumerateArray())
                    {
                        var name = call.GetProperty("name").GetString()!;
                        var scope = call.GetProperty("scope").GetString()!;
                        if (!answers.TryGetValue(scope, out var values)) answers[scope] = values = [];
                        var answer = registry[name].Evaluate(call.GetProperty("args"));
                        values.Add(answer.Result);
                    }
                }
                finally
                {
                    executing = false;
                }
            }
        }
    }
}
