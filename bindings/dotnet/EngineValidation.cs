using System.Text.Json;

namespace WellTaut;

public sealed partial class WtEngine
{
    private readonly Dictionary<string, Validator> validators = new(StringComparer.Ordinal);
    private readonly Dictionary<string, AsyncValidator[]> remote = new(StringComparer.Ordinal);

    /// <inheritdoc/>
    public void RegisterValidator(string name, Validator validate) => Operation(() =>
    {
        ArgumentNullException.ThrowIfNull(validate);
        ArgumentNullException.ThrowIfNull(name);
        var normalized = Request(new("validatorName", name), false).GetProperty("name").GetString()!;
        validators[normalized] = validate;
    });

    /// <inheritdoc/>
    public void RegisterAsyncValidator(string path, AsyncValidator validate) => Operation(() =>
    {
        ArgumentNullException.ThrowIfNull(validate);
        session.SetAsyncValidation(path, true);
        remote[path] = [..remote.GetValueOrDefault(path, []), validate];
    });

    /// <inheritdoc/>
    public void UnregisterAsyncValidator(string path) => Operation(() =>
    {
        session.SetAsyncValidation(path, false);
        remote.Remove(path);
    });

    private Message Context(string? path, JsonElement value = default, object? query = null)
    {
        if (validators.Count == 0) return new();
        var selection = new Message("names", validators.Keys.ToArray());
        if (path == null) selection.Add("query", query);
        else selection.Add("path", path);
        if (value.ValueKind != JsonValueKind.Undefined) selection.Add("value", value);
        var command = new Message("validationInputs", selection);
        var inputs = (staged ? Stage("read", command) : Request(command, false)).GetProperty("inputs");
        var outcomes = new Dictionary<string, Dictionary<string, bool?>>(StringComparer.Ordinal);
        foreach (var input in inputs.EnumerateArray())
        {
            var key = input.GetProperty("path").GetString()!;
            var context = new ValidatorContext(key, View);
            var results = outcomes[key] = new(StringComparer.Ordinal);
            input.TryGetProperty("value", out var candidate);
            foreach (var rule in input.GetProperty("rules").EnumerateArray())
            {
                var name = rule.GetString()!;
                try { results[name] = validators[name](candidate, context); }
                catch (Exception error)
                {
                    Report(error);
                    results[name] = null;
                }
            }
        }
        return new("validators", outcomes);
    }

    /// <summary>Check a stored field against its rules.</summary>
    public ValidationResult Validate(string path) => ValidateField(path, default, false);

    /// <summary>Check an explicit candidate value, including null.</summary>
    public ValidationResult Validate(string path, object? value) =>
        ValidateField(path, Protocol.Element(value), true);

    private ValidationResult ValidateField(string path, JsonElement value, bool hasCandidate) => Operation(() =>
    {
        if (hasCandidate && value.ValueKind == JsonValueKind.Undefined)
            throw new ArgumentException("Candidate value cannot be undefined.", nameof(value));
        var context = Context(path, value);
        var validate = new Message { ["path"] = path, ["context"] = context };
        if (hasCandidate) validate.Add("value", value);
        return ValidationResult.Read(Request(new("validate", validate)));
    });

    /// <summary>Return validation evidence for the document or a path or scope selection.</summary>
    public JsonElement ValidationStatus(object? query = null) => Operation(() =>
    {
        var selection = Protocol.Element(query);
        var context = Context(null, query: selection);
        return Request(new("validationView", new Message { ["query"] = selection, ["context"] = context }))
            .GetProperty("status");
    });

    private bool IsPending(string path, long ticket)
    {
        var query = new Message { ["type"] = "pending", ["path"] = path, ["ticket"] = ticket };
        return Request(new("asyncValidation", query), false).GetProperty("pending").GetBoolean();
    }

    /// <summary>Run field checks in order. Superseded or hidden checks do not publish evidence.</summary>
    public async Task<ValidationResult> ValidateAsync(
        string path, object? value, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var candidate = Protocol.Element(value);
        var (handlers, ticket) = Operation<(AsyncValidator[]?, long?)>(() =>
        {
            if (!remote.TryGetValue(path, out var validator)) return (null, (long?)null);
            return (validator, session.BeginValidation(path, candidate));
        });
        if (handlers == null) return ValidateField(path, candidate, true);
        if (ticket == null) return ValidationResult.Ignored(path);

        try
        {
            var errors = new List<string>();
            var validation = new ValidatorContext(path, View);
            for (var i = 0; i < handlers.Length; ++i)
            {
                if (i != 0)
                {
                    lock (gate) if (Closed || !IsPending(path, ticket.Value)) return ValidationResult.Ignored(path);
                }
                cancellationToken.ThrowIfCancellationRequested();
                var handler = handlers[i];
                var messages = await Session.AwaitMessages(
                    () => handler(candidate, validation, cancellationToken), cancellationToken).ConfigureAwait(false);
                errors.AddRange(messages);
            }
            lock (gate)
            {
                if (Closed) return ValidationResult.Ignored(path);
                return Operation(() =>
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (!IsPending(path, ticket.Value)) return ValidationResult.Ignored(path);
                    var context = Context(path, candidate);
                    var result = Request(new("asyncValidation", new Message
                    {
                        ["type"] = "resolve", ["path"] = path, ["ticket"] = ticket,
                        ["errors"] = errors.ToArray(), ["context"] = context
                    }));
                    return ValidationResult.Resolved(path, result);
                });
            }
        }
        catch (Exception error)
        {
            lock (gate) if (!Closed) session.CancelValidation(path, ticket.Value, error);
            throw;
        }
    }
}
