using System.Text.Json;
using System.Text.Json.Serialization;

namespace WellTaut.Blood;

/// <summary>Failure before publication. Field diagnostics are returned with a successful change.</summary>
public sealed class WellTautException(string code, string path = "", string? message = null)
    : InvalidOperationException(message ?? (path.Length == 0 ? code : $"{code} at {path}"))
{
    /// <summary>Stable protocol error code.</summary>
    public string Code { get; } = code;
    /// <summary>Affected path, or an empty string for a document error.</summary>
    public string Path { get; } = path;
}

/// <summary>The stable row key and its current numeric slot.</summary>
public sealed record CollectionRow(string Key, int Index);

/// <summary>One point read. Undefined represents an absent value or diagnostic. Null is a stored value.</summary>
public readonly record struct Cell(bool Exists, bool Visible, JsonElement Value, JsonElement Error)
{
    /// <summary>True for a stored or calculated value, including JSON null.</summary>
    public bool HasValue => Value.ValueKind != JsonValueKind.Undefined;
}

/// <summary>Read a live, staged or scoped preview document without issuing writes.</summary>
public interface IReadOnlyEngineView
{
    /// <summary>True for an open session with a successfully compiled schema.</summary>
    bool IsCompiled { get; }
    /// <summary>Read presence, visibility, value and failure without traversing graph edges.</summary>
    Cell GetCell(string path);
    /// <summary>Returns Undefined for missing values and Null for an explicit JSON null.</summary>
    JsonElement GetValue(string path);
    /// <summary>Test visibility. A missing declaration has no hiding rule and returns true.</summary>
    bool IsFieldVisible(string path);
    /// <summary>Read field rules, value, diagnostics and dependencies.</summary>
    JsonElement Explain(string path);
    /// <summary>Read rows in numeric slot order.</summary>
    IReadOnlyList<CollectionRow> GetCollectionRows(string path);
    /// <summary>Read rows in current display order.</summary>
    IReadOnlyList<CollectionRow> GetPresentationRows(string path);
}

/// <summary>Install calculation functions before the first successful compile.</summary>
public interface IFunctionRegistry
{
    /// <summary>Register a synchronous function with a unique name and arity.</summary>
    void RegisterFunction(string name, HostFunction function);
}

/// <summary>Identifies the field and provides read-only access to other values.</summary>
public sealed record ValidatorContext(string Path, IReadOnlyEngineView Engine);
/// <summary>Return true to pass a named rule.</summary>
public delegate bool Validator(JsonElement value, ValidatorContext context);
/// <summary>Return messages for an asynchronous field check. An empty result means success.</summary>
public delegate Task<IReadOnlyList<string>> AsyncValidator(
    JsonElement value, ValidatorContext context, CancellationToken cancellationToken);

/// <summary>Manage named predicates and ordered asynchronous checks.</summary>
public interface IValidatorRegistry
{
    /// <summary>Install or replace the predicate selected by a validation rule.</summary>
    void RegisterValidator(string name, Validator validate);
    /// <summary>Append a remote check to this field's chain.</summary>
    void RegisterAsyncValidator(string path, AsyncValidator validate);
    /// <summary>Retire this field's validators and invalidate pending evidence.</summary>
    void UnregisterAsyncValidator(string path);
}

/// <summary>Override only the hooks you need. Derivations run within the original transaction.</summary>
public interface IWtPlugin
{
    /// <summary>Initialize this plugin once before adding it to the engine.</summary>
    void Init(IReadOnlyEngineView view) { }
    /// <summary>Observe a successfully compiled schema.</summary>
    void OnCompile(JsonElement schema, IReadOnlyEngineView view) { }
    /// <summary>Return additional writes after the triggering command has been staged.</summary>
    IEnumerable<EngineCommand> DeriveCommands(EngineCommand command, IReadOnlyEngineView view) => [];
    /// <summary>Observe an effective commit after publication.</summary>
    void AfterTransaction(ChangeSet change, IReadOnlyEngineView view) { }
    /// <summary>Release resources during teardown in reverse registration order.</summary>
    void OnDestroy() { }
}

/// <summary>One command. A JSON null payload is distinct from an omitted payload.</summary>
public sealed record EngineCommand(
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("path")] string Path)
{
    /// <summary>Value, metadata, reset options or initial row fields.</summary>
    [JsonPropertyName("payload"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public JsonElement Payload { get; init; }

    /// <summary>Metadata keys to remove.</summary>
    [JsonPropertyName("unset"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<string>? Unset { get; init; }

    /// <summary>Numeric slot to remove.</summary>
    [JsonPropertyName("index"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? Index { get; init; }

    /// <summary>Stable row key for removal or movement.</summary>
    [JsonPropertyName("rowKey"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? RowKey { get; init; }

    /// <summary>Zero-based target presentation position.</summary>
    [JsonPropertyName("toPosition"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? ToPosition { get; init; }

    /// <summary>Optional USER, SYSTEM or AI attribution.</summary>
    [JsonPropertyName("origin"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Origin { get; init; }

    /// <summary>Set a field, including an explicit JSON null.</summary>
    public static EngineCommand SetValue(string path, object? value) =>
        new("SET_VALUE", path) { Payload = Protocol.Element(value) };

    /// <summary>Remove a stored input while keeping its declaration.</summary>
    public static EngineCommand Delete(string path) => new("DELETE", path);

    /// <summary>Reset a field or subtree to its schema default, or delete its values.</summary>
    public static EngineCommand Reset(string path, string mode = "TO_SCHEMA_DEFAULT", string scope = "PATH") =>
        new("RESET", path) { Payload = Protocol.Element(new Message { ["mode"] = mode, ["scope"] = scope }) };

    /// <summary>Change or unset declaration properties.</summary>
    public static EngineCommand PatchMetadata(string path, object patch, IEnumerable<string>? unset = null) =>
        new("PATCH_METADATA", path) { Payload = Protocol.Element(patch), Unset = unset?.ToArray() };

    /// <summary>Add a collection row, optionally overriding input defaults.</summary>
    public static EngineCommand AppendItem(string path, object? fields = null) =>
        new("APPEND_ITEM", path) { Payload = fields == null ? default : Protocol.Element(fields) };

    /// <summary>Remove the row currently occupying a numeric slot.</summary>
    public static EngineCommand RemoveItem(string path, int index) => new("REMOVE_ITEM", path) { Index = index };

    /// <summary>Remove the row identified by a stable key.</summary>
    public static EngineCommand RemoveItem(string path, string rowKey) => new("REMOVE_ITEM", path) { RowKey = rowKey };

    /// <summary>Change presentation order without changing the row's numeric slot.</summary>
    public static EngineCommand MoveItem(string path, string rowKey, int toPosition) =>
        new("MOVE_ITEM", path) { RowKey = rowKey, ToPosition = toPosition };
}

/// <summary>A detached commit or preview. Raw contains all metadata and collection changes.</summary>
public sealed class ChangeSet
{
    internal ChangeSet(JsonElement reply) => Raw = reply;

    /// <summary>The complete wire response.</summary>
    public JsonElement Raw { get; }
    /// <summary>Document revision observed by the response.</summary>
    public ulong Revision => Raw.GetProperty("revision").GetUInt64();
    /// <summary>Changed field values by path.</summary>
    public JsonElement Changes => Raw.GetProperty("values");
    /// <summary>Evaluation error codes by path.</summary>
    public JsonElement Errors => Raw.GetProperty("errors");
    /// <summary>Optional evaluation diagnostics by path.</summary>
    public JsonElement Diagnostics => Optional("diagnostics");
    /// <summary>Optional visibility changes by path.</summary>
    public JsonElement VisibilityChanges => Optional("visibilityChanges");
    /// <summary>Optional visibility failures and cleared failures by path.</summary>
    public JsonElement VisibilityErrorChanges => Optional("visibilityErrorChanges");

    private IReadOnlyList<string>? decimals;
    /// <summary>Paths of changed values serialized as exact decimal strings.</summary>
    public IReadOnlyList<string> Decimals => Paths(ref decimals, "decimals");

    private IReadOnlyList<string>? removedFields;
    /// <summary>Declarations removed by this transaction.</summary>
    public IReadOnlyList<string> RemovedFields => Paths(ref removedFields, "removedFields");

    private IReadOnlyList<string>? replacedFields;
    /// <summary>Declarations replaced at their existing paths.</summary>
    public IReadOnlyList<string> ReplacedFields => Paths(ref replacedFields, "replacedFields");

    private IReadOnlyList<string>? membershipChangedPaths;
    /// <summary>Collections whose row membership changed.</summary>
    public IReadOnlyList<string> MembershipChangedPaths => Paths(ref membershipChangedPaths, "membershipChangedPaths");

    private IReadOnlyList<string>? validationChangedPaths;
    /// <summary>Paths with changed validation inputs.</summary>
    public IReadOnlyList<string> ValidationChangedPaths => Paths(ref validationChangedPaths, "validationChangedPaths");

    private IReadOnlyList<string>? deletedPaths;
    /// <summary>Input values that were deleted.</summary>
    public IReadOnlyList<string> DeletedPaths => Paths(ref deletedPaths, "deletedPaths");

    private IReadOnlyList<string>? orderChangedPaths;
    /// <summary>Collections whose presentation order changed.</summary>
    public IReadOnlyList<string> OrderChangedPaths => Paths(ref orderChangedPaths, "orderChangedPaths");

    private IReadOnlyList<string>? presenceChangedPaths;
    /// <summary>Containers that became present or absent.</summary>
    public IReadOnlyList<string> PresenceChangedPaths => Paths(ref presenceChangedPaths, "presenceChangedPaths");

    private IReadOnlyList<string>? metadataChangedPaths;
    /// <summary>Paths with changed declaration metadata.</summary>
    public IReadOnlyList<string> MetadataChangedPaths => Paths(ref metadataChangedPaths, "metadataChangedPaths");

    /// <summary>Look up one changed value. Returns false for an unchanged path and true for an explicit null.</summary>
    public bool TryGetValue(string path, out JsonElement value) => Changes.TryGetProperty(path, out value);

    /// <summary>Return the error code for a failed field, or null when there is no error.</summary>
    public string? GetError(string path) => Errors.TryGetProperty(path, out var code) ? code.GetString() : null;

    private JsonElement Optional(string name) => Raw.TryGetProperty(name, out var value) ? value : default;

    private IReadOnlyList<string> Paths(ref IReadOnlyList<string>? cache, string name)
    {
        if (Volatile.Read(ref cache) is { } ready) return ready;
        var paths = ReadPaths(name);
        return Interlocked.CompareExchange(ref cache, paths, null) ?? paths;
    }

    private IReadOnlyList<string> ReadPaths(string name)
    {
        var paths = Optional(name);
        if (paths.ValueKind == JsonValueKind.Undefined || paths.GetArrayLength() == 0) return [];
        var entries = new string[paths.GetArrayLength()];
        var i = 0;
        foreach (var path in paths.EnumerateArray()) entries[i++] = path.GetString()!;
        return Array.AsReadOnly(entries);
    }
}
