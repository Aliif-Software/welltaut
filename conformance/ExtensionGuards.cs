using System.Text.Json;
using WellTaut.Blood;

using var calculator = new Calculator(args[0]);
var schema = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes("examples/blood/extensions.json"));
var errors = new List<string>();
using var engine = calculator.CreateEngine(error => errors.Add(error.Message));

static void Check(bool condition, string name)
{
    if (!condition) throw new InvalidOperationException(name);
}

static void Reject(string code, Action action)
{
    try { action(); }
    catch (WellTautException error) when (error.Code == code) { return; }
    throw new InvalidOperationException($"Expected {code}");
}

IFunctionRegistry functions = engine;
IValidatorRegistry validators = engine;
var twice = HostFunction.Exact(1, args => args[0].GetDouble() switch
{
    99 => throw new ArithmeticException("host aborted"),
    < 0 => FunctionAnswer.Failure("NEGATIVE", "Expected a positive quantity"),
    var quantity => FunctionAnswer.Value(2 * quantity),
});
functions.RegisterFunction("TWICE", twice);
Reject("WT_DUPLICATE_FUNCTION", () => functions.RegisterFunction("ABS", twice));
Reject("WT_DUPLICATE_FUNCTION", () => functions.RegisterFunction("TWICE", twice));
Reject("WT_INVALID_COMMAND", () => functions.RegisterFunction("BAD", new(2, 1, twice.Evaluate)));

var calls = new List<string>();
validators.RegisterValidator(" underLimit ", (value, context) =>
{
    calls.Add(context.Path);
    Check(context.Engine.GetValue("qty").GetDouble() == 2, "candidate mutated stored value");
    if (value.ValueKind == JsonValueKind.Null) throw new ArgumentException("missing candidate");
    return value.GetDouble() <= 3;
});

var destroyed = new List<string>();
var guard = new Guard(engine, "a", destroyed);
try
{
    engine.RegisterPlugin(new Guard(engine, "bad", destroyed));
    throw new InvalidOperationException("accepted failed plugin");
}
catch (ArgumentException error) when (error.Message == "init failed") { }
engine.RegisterPlugin(guard);
engine.RegisterPlugin(guard);
engine.RegisterPlugin(new Guard(engine, "b", destroyed));
Check(guard.Starts == 1, "duplicate init");
engine.Compile(schema);
Reject("WT_REGISTRY_FROZEN", () => functions.RegisterFunction("LATE", twice));
Check(engine.ValidationStatus(new[] { "fee" }).GetProperty("valid").GetBoolean() && calls.Count == 0, "scope");
Check(!engine.Validate("qty", 5).Valid && !engine.Validate("qty", null).Valid, "candidate check");
Check(engine.Validate("qty").Valid && calls.SequenceEqual(["qty", "qty", "qty"]), "stored value");
Check(errors.SequenceEqual(["missing candidate"]), "named validator failure");
errors.Clear();

var initial = engine.ExportState();
var revision = engine.Revision;
var events = new List<double>();
var faulty = engine.Subscribe(_ => throw new ArgumentException("listener"));
using (engine.Subscribe(change => events.Add(change.Changes.GetProperty("line").GetDouble())))
{
    guard.Mode = "nested";
    Reject("REENTRANT_TRANSACTION", () => engine.SetValue("qty", 5));
    guard.Mode = "loop";
    Reject("MAX_DERIVATION_PASSES_EXCEEDED", () => engine.SetValue("qty", 5));
    guard.Mode = "wide";
    Reject("WT_MAX_DERIVED_COMMANDS_EXCEEDED", () => engine.SetValue("qty", 5));
    guard.Mode = "ok";
    try
    {
        engine.Execute([EngineCommand.SetValue("fee", 5), EngineCommand.SetValue("qty", 99)]);
        throw new InvalidOperationException("accepted aborted callback");
    }
    catch (ArithmeticException) { }
    engine.SetValue("qty", 2);
    Check(engine.Revision == revision && events.Count == 0 && errors.Count == 0, "rollback or no-op published");
    Check(JsonElement.DeepEquals(engine.ExportState(), initial), "aborted state changed");
    engine.SetValue("qty", 5);
}
faulty.Dispose();
faulty.Dispose();
var change = engine.SetValue("qty", -1);
Check(change.Errors.GetProperty("line").GetString() == "NEGATIVE", "missing field diagnostic");
Check(engine.ImportState(initial).Changes.GetProperty("line").GetDouble() == 4, "state restore");
Check(events.SequenceEqual([10.0]), "unsubscribe during publication");
Check(errors.SequenceEqual(["committed", "listener", "committed", "committed"]), "notification isolation");

static TaskCompletionSource<IReadOnlyList<string>> Gate() =>
    new(TaskCreationOptions.RunContinuationsAsynchronously);
var release = Gate();
calls.Clear();
AsyncValidator first = (value, context, token) =>
{
    calls.Add("first");
    return value.GetDouble() == 1 ? release.Task : Task.FromResult<IReadOnlyList<string>>(["A"]);
};
validators.RegisterAsyncValidator("qty", first);
validators.RegisterAsyncValidator("qty", (value, context, token) =>
{
    calls.Add("second");
    return Task.FromResult<IReadOnlyList<string>>(["B"]);
});
var old = engine.ValidateAsync("qty", 1);
var result = await engine.ValidateAsync("qty", 4);
Check(result.Accepted && result.Errors.Select(x => x.Message).SequenceEqual(["At most three", "A", "B"]),
    "combined validation messages");
release.SetResult(["stale"]);
Check(!(await old).Accepted && calls.SequenceEqual(["first", "first", "second", "qty"]), "stale completion");

release = Gate();
using var source = new CancellationTokenSource();
var cancelled = engine.ValidateAsync("qty", 1, source.Token);
source.Cancel();
try
{
    await cancelled;
    throw new InvalidOperationException("expected cancellation");
}
catch (OperationCanceledException) { }
Check(engine.ValidationStatus().GetProperty("pendingPaths").GetArrayLength() == 0, "cancellation left pending");
var removed = engine.ValidateAsync("qty", 1);
validators.UnregisterAsyncValidator("qty");
release.SetResult(["retired"]);
Check(!(await removed).Accepted && (await engine.ValidateAsync("qty", 2)).Valid, "unregister");

release = Gate();
validators.RegisterAsyncValidator("qty", first);
var closing = engine.ValidateAsync("qty", 1);
engine.Dispose();
engine.Dispose();
release.SetResult(["disposed"]);
Check(!(await closing).Accepted && destroyed.SequenceEqual(["b", "a"]), "teardown");
Check(!engine.View.IsCompiled, "disposed view");

using (var rows = calculator.CreateEngine())
{
    rows.RegisterPlugin(new NewestFirst());
    rows.Compile(new { rows = new { collection = new { itemSchema = new { } } } });
    var append = new EngineCommand("APPEND_ITEM", "rows");
    rows.Preview([append, append]);
    Check(rows.View.GetCollectionRows("rows").Count == 0, "preview published rows");
    var changes = rows.Execute([append, append]);
    Check(changes.MembershipChangedPaths.SequenceEqual(["rows"]), "missing membership change");
    var numeric = rows.View.GetCollectionRows("rows");
    Check(numeric.Select(row => row.Index).SequenceEqual([0, 1]), "numeric row order");
    Check(rows.View.GetPresentationRows("rows").SequenceEqual(numeric.Reverse()), "presentation row order");
    rows.Undo();
    Check(rows.View.GetPresentationRows("rows").Count == 0, "undo retained rows");
    rows.Redo();
    Check(rows.View.GetCollectionRows("rows").SequenceEqual(numeric), "redo lost row identity");
}

sealed class NewestFirst : IWtPlugin
{
    public IEnumerable<EngineCommand> DeriveCommands(EngineCommand command, IReadOnlyEngineView view)
    {
        var rows = view.GetCollectionRows("rows");
        if (command.Type == "APPEND_ITEM" && rows.Count > 1)
            yield return new EngineCommand("MOVE_ITEM", "rows") { RowKey = rows[^1].Key, ToPosition = 0 };
    }
}

sealed class Guard(WtEngine engine, string name, List<string> destroyed) : IWtPlugin
{
    public string Mode { get; set; } = "ok";
    public int Starts { get; private set; }

    public void Init(IReadOnlyEngineView view)
    {
        if (name == "bad") throw new ArgumentException("init failed");
        if (view.IsCompiled || view.GetValue("qty").ValueKind != JsonValueKind.Undefined)
            throw new InvalidOperationException("invalid initial view");
        ++Starts;
    }

    public IEnumerable<EngineCommand> DeriveCommands(EngineCommand command, IReadOnlyEngineView view)
    {
        if (Mode == "nested") engine.SetValue("fee", 1);
        if (Mode == "loop") return [command];
        if (Mode == "wide") return Enumerable.Repeat(command, 257);
        return [];
    }

    public void AfterTransaction(ChangeSet change, IReadOnlyEngineView view)
    {
        if (name == "a") throw new ArgumentException("committed");
    }

    public void OnDestroy() => destroyed.Add(name);
}
