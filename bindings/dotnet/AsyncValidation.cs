using System.Text.Json;

namespace WellTaut.Blood;

public sealed record ValidationMessage(string Rule, string Message, string? Code = null);

public sealed record ValidationResult(
    string Path,
    bool Valid,
    IReadOnlyList<ValidationMessage> Errors,
    IReadOnlyList<ValidationMessage> Warnings);

public sealed partial class Session
{
    private static readonly JsonSerializerOptions ValidationJson = new(JsonSerializerDefaults.Web);

    private JsonElement AsyncCommand(object asyncValidation)
    {
        var result = Execute(JsonSerializer.SerializeToUtf8Bytes(new { asyncValidation }, Calculator.ProtocolJson));
        if (!result.GetProperty("ok").GetBoolean())
            throw new InvalidOperationException(result.GetProperty("code").GetString());
        return result;
    }

    /// <summary>Register a field for remote evidence or retire its current validators.</summary>
    public void SetAsyncValidation(string path, bool enabled) =>
        AsyncCommand(new { type = enabled ? "register" : "unregister", path });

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
        var issued = AsyncCommand(new { type = "begin", path, value = candidate }).GetProperty("ticket");
        if (issued.ValueKind == JsonValueKind.Null) return new(path, true, [], []);
        var ticket = issued.GetInt64();
        try
        {
            IReadOnlyList<string> errors;
            try
            {
                errors = await validate(candidate, cancellationToken).WaitAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
            {
                errors = [$"Async validation error: {ex.Message}"];
            }
            cancellationToken.ThrowIfCancellationRequested();
            var resolved = AsyncCommand(new { type = "resolve", path, ticket, errors });
            if (!resolved.GetProperty("accepted").GetBoolean()) return new(path, true, [], []);
            return resolved.GetProperty("result").Deserialize<ValidationResult>(ValidationJson)
                ?? throw new InvalidDataException("Missing validation result.");
        }
        catch
        {
            try { AsyncCommand(new { type = "cancel", path, ticket }); }
            catch (ObjectDisposedException) { /* Session teardown already discarded the ticket. */ }
            throw;
        }
    }
}
