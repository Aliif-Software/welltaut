using System.Text.Json;
using System.Text.Json.Serialization;

namespace WellTaut.Blood;

/// <summary>Failure before publication. Field diagnostics are returned with a successful change.</summary>
public sealed class WellTautException(string code, string path = "", string? message = null)
    : InvalidOperationException(message ?? (path.Length == 0 ? code : $"{code} at {path}"))
{
    public string Code { get; } = code;
    public string Path { get; } = path;
}

public sealed record CollectionRow(string Key, int Index);

public interface IReadOnlyEngineView
{
    bool IsCompiled { get; }
    /// <summary>Returns Undefined for missing values and Null for an explicit JSON null.</summary>
    JsonElement GetValue(string path);
    bool IsFieldVisible(string path);
    JsonElement Explain(string path);
    IReadOnlyList<CollectionRow> GetCollectionRows(string path);
    IReadOnlyList<CollectionRow> GetPresentationRows(string path);
}

public interface IFunctionRegistry
{
    void RegisterFunction(string name, HostFunction function);
}

public sealed record ValidatorContext(string Path, IReadOnlyEngineView Engine);
public delegate bool Validator(JsonElement value, ValidatorContext context);
public delegate Task<IReadOnlyList<string>> AsyncValidator(
    JsonElement value, ValidatorContext context, CancellationToken cancellationToken);

public interface IValidatorRegistry
{
    void RegisterValidator(string name, Validator validate);
    void RegisterAsyncValidator(string path, AsyncValidator validate);
    void UnregisterAsyncValidator(string path);
}

/// <summary>Override only the hooks you need. Derivations run within the original transaction.</summary>
public interface IWtPlugin
{
    void Init(IReadOnlyEngineView view) { }
    void OnCompile(JsonElement schema, IReadOnlyEngineView view) { }
    IEnumerable<EngineCommand> DeriveCommands(EngineCommand command, IReadOnlyEngineView view) => [];
    void AfterTransaction(ChangeSet change, IReadOnlyEngineView view) { }
    void OnDestroy() { }
}

/// <summary>One command. A JSON null payload is distinct from an omitted payload.</summary>
public sealed record EngineCommand(
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("path")] string Path)
{
    [JsonPropertyName("payload"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public JsonElement Payload { get; init; }

    [JsonPropertyName("unset"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<string>? Unset { get; init; }

    [JsonPropertyName("index"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? Index { get; init; }

    [JsonPropertyName("rowKey"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? RowKey { get; init; }

    [JsonPropertyName("toPosition"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? ToPosition { get; init; }

    [JsonPropertyName("origin"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Origin { get; init; }

    public static EngineCommand SetValue(string path, object? value) =>
        new("SET_VALUE", path) { Payload = JsonSerializer.SerializeToElement(value, Calculator.ProtocolJson) };
}

/// <summary>A detached commit or preview. Raw contains all metadata and collection changes.</summary>
public sealed class ChangeSet
{
    internal ChangeSet(JsonElement reply) => Raw = reply;

    public JsonElement Raw { get; }
    public ulong Revision => Raw.GetProperty("revision").GetUInt64();
    public JsonElement Changes => Raw.GetProperty("values");
    public JsonElement Errors => Raw.GetProperty("errors");
    public JsonElement Diagnostics => Optional("diagnostics");
    public JsonElement VisibilityChanges => Optional("visibilityChanges");
    public JsonElement VisibilityErrorChanges => Optional("visibilityErrorChanges");
    public IReadOnlyList<string> Decimals => Paths("decimals");
    public IReadOnlyList<string> RemovedFields => Paths("removedFields");
    public IReadOnlyList<string> ReplacedFields => Paths("replacedFields");
    public IReadOnlyList<string> MembershipChangedPaths => Paths("membershipChangedPaths");
    public IReadOnlyList<string> ValidationChangedPaths => Paths("validationChangedPaths");
    public IReadOnlyList<string> DeletedPaths => Paths("deletedPaths");
    public IReadOnlyList<string> OrderChangedPaths => Paths("orderChangedPaths");
    public IReadOnlyList<string> PresenceChangedPaths => Paths("presenceChangedPaths");
    public IReadOnlyList<string> MetadataChangedPaths => Paths("metadataChangedPaths");

    private JsonElement Optional(string name) => Raw.TryGetProperty(name, out var value) ? value : default;
    private string[] Paths(string name) => Raw.TryGetProperty(name, out var value)
        ? value.EnumerateArray().Select(item => item.GetString()!).ToArray() : [];
}
