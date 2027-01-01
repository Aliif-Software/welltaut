using System.Text.Json;
using System.Text.Json.Serialization;

namespace WellTaut;

/// <summary>One error or warning produced by a validation rule.</summary>
public sealed record ValidationMessage(string Rule, string Message, string? Code = null);

/// <summary>Collected validation messages. Check Accepted before displaying a remote result.</summary>
public sealed record ValidationResult(
    string Path,
    bool Valid,
    IReadOnlyList<ValidationMessage> Errors,
    IReadOnlyList<ValidationMessage> Warnings)
{
    /// <summary>False when a hidden field or superseded request produced no evidence.</summary>
    [JsonIgnore]
    public bool Accepted { get; private set; } = true;

    internal static ValidationResult Ignored(string path) => new(path, true, [], []) { Accepted = false };
    internal static ValidationResult Read(JsonElement response) =>
        response.GetProperty("result").Deserialize(WireJson.Default.ValidationResult)
            ?? throw new InvalidDataException("Missing validation result.");
    internal static ValidationResult Resolved(string path, JsonElement response) =>
        response.GetProperty("accepted").GetBoolean() ? Read(response) : Ignored(path);
}

public sealed partial class Session
{
    private JsonElement AsyncCommand(Message operation) =>
        Protocol.Check(Execute(Protocol.Encode(new("asyncValidation", operation))));

    /// <summary>Register a field for remote evidence or retire its current validators.</summary>
    public void SetAsyncValidation(string path, bool enabled) =>
        AsyncCommand(new() { ["type"] = enabled ? "register" : "unregister", ["path"] = path });

    internal long? BeginValidation(string path, JsonElement value)
    {
        var result = AsyncCommand(new() { ["type"] = "begin", ["path"] = path, ["value"] = value });
        var ticket = result.GetProperty("ticket");
        return ticket.ValueKind == JsonValueKind.Null ? null : ticket.GetInt64();
    }

    internal void CancelValidation(string path, long ticket, Exception original)
    {
        lock (gate)
        {
            if (IsClosed) return;
            try { AsyncCommand(new() { ["type"] = "cancel", ["path"] = path, ["ticket"] = ticket }); }
            catch (Exception cleanup) { original.Data["WellTaut.CancelValidation"] = cleanup; }
        }
    }

    internal static async Task<IReadOnlyList<string>> AwaitMessages(
        Func<Task<IReadOnlyList<string>>> validate, CancellationToken cancellationToken)
    {
        IReadOnlyList<string> errors;
        try
        {
            errors = await validate().WaitAsync(cancellationToken).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
        }
        catch (Exception ex)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return [$"Async validation error: {ex.Message}"];
        }
        if (errors is null || errors.Any(message => message is null))
            throw new InvalidDataException("An async validator must return a list of messages.");
        return errors;
    }

    /// <summary>Run a host check only when Blood issues a ticket. Late replies cannot replace current evidence.</summary>
    public async Task<ValidationResult> ValidateAsync(
        string path,
        JsonElement value,
        Func<JsonElement, CancellationToken, Task<IReadOnlyList<string>>> validate,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(validate);
        cancellationToken.ThrowIfCancellationRequested();
        var candidate = value.Clone();
        var ticket = BeginValidation(path, candidate);
        if (ticket == null) return ValidationResult.Ignored(path);
        try
        {
            var errors = await AwaitMessages(() => validate(candidate, cancellationToken), cancellationToken)
                .ConfigureAwait(false);
            lock (gate)
            {
                if (IsClosed) return ValidationResult.Ignored(path);
                return ValidationResult.Resolved(path, AsyncCommand(new()
                {
                    ["type"] = "resolve", ["path"] = path, ["ticket"] = ticket, ["errors"] = errors.ToArray()
                }));
            }
        }
        catch (Exception error)
        {
            CancelValidation(path, ticket.Value, error);
            throw;
        }
    }
}
