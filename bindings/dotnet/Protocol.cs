using System.Diagnostics.CodeAnalysis;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace WellTaut;

// Every envelope belongs to this closed set of types. Application values cross
// the boundary as JsonElements, including when reflection is disabled.
internal sealed class Message : Dictionary<string, object?>
{
    internal Message() : base(StringComparer.Ordinal) { }
    internal Message(string name, object? value = null) : this() => Add(name, value);
}

[JsonSourceGenerationOptions(GenerationMode = JsonSourceGenerationMode.Metadata,
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, MaxDepth = 256)]
[JsonSerializable(typeof(Message))]
[JsonSerializable(typeof(StateTransition))]
[JsonSerializable(typeof(Dictionary<string, List<Message>>))]
[JsonSerializable(typeof(Dictionary<string, Dictionary<string, bool?>>))]
[JsonSerializable(typeof(EngineCommand[]))]
[JsonSerializable(typeof(CollectionRow[]))]
[JsonSerializable(typeof(ValidationResult))]
[JsonSerializable(typeof(JsonElement))]
[JsonSerializable(typeof(string[]))]
[JsonSerializable(typeof(bool))]
[JsonSerializable(typeof(byte))]
[JsonSerializable(typeof(sbyte))]
[JsonSerializable(typeof(short))]
[JsonSerializable(typeof(ushort))]
[JsonSerializable(typeof(int))]
[JsonSerializable(typeof(uint))]
[JsonSerializable(typeof(long))]
[JsonSerializable(typeof(ulong))]
[JsonSerializable(typeof(float))]
[JsonSerializable(typeof(double))]
[JsonSerializable(typeof(decimal))]
internal partial class WireJson : JsonSerializerContext;

internal static class Protocol
{
    // Keep application property names untouched for object and anonymous
    // schemas. NativeAOT callers pass JSON or their own source-generated values.
    private static readonly JsonSerializerOptions? ApplicationJson = ReflectionOptions();

    [UnconditionalSuppressMessage("Trimming", "IL2026",
        Justification = "Only used for application objects when the host has enabled JSON reflection.")]
    [UnconditionalSuppressMessage("AOT", "IL3050",
        Justification = "The reflection resolver is unreachable when runtime code generation is unavailable.")]
    private static JsonSerializerOptions? ReflectionOptions()
    {
        if (!JsonSerializer.IsReflectionEnabledByDefault || !RuntimeFeature.IsDynamicCodeSupported) return null;
        var options = new JsonSerializerOptions(JsonSerializerOptions.Default) { MaxDepth = WireJson.Default.Options.MaxDepth };
        options.MakeReadOnly();
        return options;
    }

    internal static JsonElement Element(object? value)
    {
        if (value is JsonElement element) return element.Clone();
        var type = value?.GetType() ?? typeof(string);
        var metadata = WireJson.Default.GetTypeInfo(type);
        if (metadata == null)
        {
            if (ApplicationJson == null)
                throw new NotSupportedException("Supply a JsonElement serialized with the application's JsonTypeInfo.");
            metadata = ApplicationJson.GetTypeInfo(type);
        }
        return JsonSerializer.SerializeToElement(value, metadata);
    }

    internal static object Options(object? options) => options == null ? new Message() : Element(options);

    internal static JsonElement Read(ReadOnlySpan<byte> bytes) =>
        JsonSerializer.Deserialize(bytes, WireJson.Default.JsonElement);

    internal static byte[] Encode(Message command) =>
        JsonSerializer.SerializeToUtf8Bytes(command, WireJson.Default.Message);

    internal static JsonElement Check(JsonElement reply)
    {
        if (reply.GetProperty("ok").GetBoolean()) return reply;
        throw new WellTautException(reply.GetProperty("code").GetString()!,
            reply.TryGetProperty("path", out var path) ? path.GetString() ?? "" : "",
            reply.TryGetProperty("message", out var message) ? message.GetString() : null);
    }
}
