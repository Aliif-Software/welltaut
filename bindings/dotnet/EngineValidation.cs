using System.Text.Json;

namespace WellTaut.Blood;

public sealed partial class WtEngine
{
    private readonly Dictionary<string, Validator> validators = new(StringComparer.Ordinal);
    private readonly Dictionary<string, AsyncValidator[]> remote = new(StringComparer.Ordinal);

    public void RegisterValidator(string name, Validator validate) => Operation(() =>
    {
        ArgumentNullException.ThrowIfNull(validate);
        if (string.IsNullOrWhiteSpace(name)) throw new WellTautException("WT_INVALID_VALIDATOR_NAME");
        validators[name.Trim()] = validate;
    });

    public void RegisterAsyncValidator(string path, AsyncValidator validate) => Operation(() =>
    {
        ArgumentNullException.ThrowIfNull(validate);
        session.SetAsyncValidation(path, true);
        remote[path] = [..remote.GetValueOrDefault(path, []), validate];
    });

    public void UnregisterAsyncValidator(string path) => Operation(() =>
    {
        session.SetAsyncValidation(path, false);
        remote.Remove(path);
    });

    private object Context(string? path, JsonElement value = default, object? query = null)
    {
        if (validators.Count == 0) return new { };
        var names = validators.Keys;
        object selection = path == null ? new { names, query }
            : value.ValueKind == JsonValueKind.Undefined ? new { names, path } : new { names, path, value };
        var inputs = Request(new { validationInputs = selection }, false).GetProperty("inputs");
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
        return new { validators = outcomes };
    }

    public ValidationResult Validate(string path) => ValidateField(path, default);

    public ValidationResult Validate(string path, object? value) =>
        ValidateField(path, JsonSerializer.SerializeToElement(value, Calculator.ProtocolJson));

    private ValidationResult ValidateField(string path, JsonElement value) => Operation(() =>
    {
        var context = Context(path, value);
        object validate = value.ValueKind == JsonValueKind.Undefined ? new { path, context } : new { path, value, context };
        return ValidationResult.Read(Request(new { validate }));
    });

    public JsonElement ValidationStatus(object? query = null) => Operation(() =>
    {
        var context = Context(null, query: query);
        return Request(new { validationView = new { query, context } }).GetProperty("status");
    });

    private bool IsPending(string path, long ticket)
    {
        var pending = Request(new { asyncValidation = new { type = "inspect" } }, false).GetProperty("pending");
        return pending.TryGetProperty(path, out var current) && current.GetInt64() == ticket;
    }

    public async Task<ValidationResult> ValidateAsync(
        string path, object? value, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var candidate = JsonSerializer.SerializeToElement(value, Calculator.ProtocolJson);
        var (handlers, ticket) = Operation<(AsyncValidator[]?, long?)>(() =>
        {
            if (!remote.TryGetValue(path, out var validator)) return (null, (long?)null);
            return (validator, session.BeginValidation(path, candidate));
        });
        if (handlers == null) return ValidateField(path, candidate);
        if (ticket == null) return ValidationResult.Ignored(path);

        try
        {
            var errors = new List<string>();
            var validation = new ValidatorContext(path, View);
            for (var i = 0; i < handlers.Length; ++i)
            {
                if (i != 0)
                {
                    lock (gate) if (disposed || !IsPending(path, ticket.Value)) return ValidationResult.Ignored(path);
                }
                cancellationToken.ThrowIfCancellationRequested();
                var handler = handlers[i];
                var messages = await Session.AwaitMessages(
                    () => handler(candidate, validation, cancellationToken), cancellationToken).ConfigureAwait(false);
                errors.AddRange(messages);
            }
            lock (gate)
            {
                if (disposed) return ValidationResult.Ignored(path);
                return Operation(() =>
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (!IsPending(path, ticket.Value)) return ValidationResult.Ignored(path);
                    var context = Context(path, candidate);
                    var result = Request(new { asyncValidation = new { type = "resolve", path, ticket, errors, context } });
                    return ValidationResult.Resolved(path, result);
                });
            }
        }
        catch
        {
            lock (gate) if (!disposed) session.CancelValidation(path, ticket.Value);
            throw;
        }
    }
}
