using System.Text.Json;
using System.Text.Json.Serialization;

namespace WellTaut;

/// <summary>Each update maps a destination input to a source path in the prior state.</summary>
public sealed record StateTransition(
    IReadOnlyDictionary<string, string> Updates,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Condition = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? Validate = null);

/// <summary>A failed step leaves earlier iterations committed.</summary>
public sealed class TransitionRepeatException(int executedCount, Exception cause)
    : Exception($"Stopped after {executedCount} iterations. {cause.Message}", cause)
{
    /// <summary>Number of steps committed before the failure.</summary>
    public int ExecutedCount { get; } = executedCount;
}

public sealed partial class WtEngine
{
    /// <summary>Validate one step without committing. Returns null for a false guard.</summary>
    public ChangeSet? PreviewTransition(StateTransition plan) =>
        Operation(() => Step(Protocol.Element(plan), true));

    /// <summary>Commit one validated step. Returns null for a false guard.</summary>
    public ChangeSet? Transition(StateTransition plan) =>
        Operation(() => Step(Protocol.Element(plan), false));

    /// <summary>Commit up to limit steps, stopping at a false guard.</summary>
    public int Repeat(StateTransition plan, int limit) => Operation(() =>
    {
        ArgumentOutOfRangeException.ThrowIfNegative(limit);
        var snapshot = Protocol.Element(plan);
        var count = 0;
        try
        {
            if (limit == 0)
            {
                Request(new("transitionPlan", snapshot), false);
                return 0;
            }
            while (count < limit && Step(snapshot, false) != null) ++count;
            return count;
        }
        catch (Exception error) { throw new TransitionRepeatException(count, error); }
    });

    private ChangeSet? Step(JsonElement plan, bool preview)
    {
        var prepared = Request(new("transitionPlan", plan), false);
        if (!prepared.TryGetProperty("commands", out var commands)) return null;
        var batch = commands.Deserialize(WireJson.Default.EngineCommandArray)!;
        return Staged(() => StageCommands(batch), preview, check: reply =>
        {
            if (reply.GetProperty("errors").EnumerateObject().Any() ||
                (reply.TryGetProperty("visibilityErrorChanges", out var errors) &&
                 errors.EnumerateObject().Any(property => property.Value.ValueKind != JsonValueKind.Null)))
                throw new WellTautException("WT_INVALID_COMMAND", "transition");
            var context = Context(null, query: prepared.GetProperty("paths"));
            var check = new Message { ["plan"] = plan, ["context"] = context };
            Stage("read", new Message("transitionCheck", check));
        });
    }
}
