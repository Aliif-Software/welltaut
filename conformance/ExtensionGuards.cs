using System.Text.Json;
using WellTaut;

using var runtime = new WtRuntime(args[0]);
var schema = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes("examples/blood/extensions.json"));
var errors = new List<string>();
using var engine = new WtEngine(runtime, error => errors.Add(error.Message));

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

using (var rows = new WtEngine(runtime))
{
    rows.RegisterPlugin(new NewestFirst());
    rows.Compile(new { rows = new { collection = new { itemSchema = new { } } } });
    var append = new EngineCommand("APPEND_ITEM", "rows");
    rows.Preview([append, append]);
    Check(rows.View.GetCollectionRows("rows").Count == 0, "preview published rows");
    var changes = rows.Execute([append, append]);
    var observed = new IReadOnlyList<string>[64];
    Parallel.For(0, observed.Length, i => observed[i] = changes.MembershipChangedPaths);
    Check(observed.All(paths => ReferenceEquals(paths, changes.MembershipChangedPaths)), "path cache race");
    Check(changes.MembershipChangedPaths.SequenceEqual(["rows"]), "missing membership change");
    var numeric = rows.View.GetCollectionRows("rows");
    Check(numeric.Select(row => row.Index).SequenceEqual([0, 1]), "numeric row order");
    Check(rows.View.GetPresentationRows("rows").SequenceEqual(numeric.Reverse()), "presentation row order");
    rows.Undo();
    Check(rows.View.GetPresentationRows("rows").Count == 0, "undo retained rows");
    rows.Redo();
    Check(rows.View.GetCollectionRows("rows").SequenceEqual(numeric), "redo lost row identity");
}

// Independent sessions and a stateless calculation must all be able to
// enter the native runtime together. A global lock fails this rendezvous.
using (var transport = new WtRuntime(args[1]))
using (var left = transport.CreateSession())
using (var right = transport.CreateSession())
{
    static Task<JsonElement> Worker(Func<JsonElement> call) =>
        Task.Factory.StartNew(call, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
    var replies = await Task.WhenAll(
        Worker(() => left.Execute("""{"meet":null}"""u8)),
        Worker(() => right.Execute("""{"meet":null}"""u8)),
        Worker(() => transport.Calculate("""{"meet":null}"""u8)));
    Check(replies.All(reply => reply.GetProperty("ok").GetBoolean()), "native calls were serialized globally");
    using var failed = new WtEngine(transport);
    failed.Compile(new { });
    Check(failed.View.IsCompiled, "test transport did not compile");
    try
    {
        failed.View.GetValue("loseReply");
        throw new InvalidOperationException("lost reply accepted");
    }
    catch (InvalidDataException) { }
    Check(!failed.View.IsCompiled && !left.IsClosed, "transport failure lifetime");

    using var checking = new WtEngine(transport);
    checking.RegisterAsyncValidator("qty", async (_, _, token) =>
    {
        await Task.Delay(Timeout.Infinite, token);
        return [];
    });
    using var cancel = new CancellationTokenSource();
    var abandoned = checking.ValidateAsync("qty", 2, cancel.Token);
    cancel.Cancel();
    try
    {
        await abandoned;
        throw new InvalidOperationException("failed cancellation was ignored");
    }
    catch (OperationCanceledException error)
    {
        Check(error.Data["WellTaut.CancelValidation"] is WellTautException { Code: "WT_CANCEL_FAILED" },
            "cancellation cleanup error was lost");
    }
    transport.Dispose();
    Check(left.IsClosed && right.IsClosed, "owner disposal left sessions open");
}

// First use of the packaged runtime can come from either entry point.
// This process has only used explicit library paths so far.
Parallel.For(0, 32, new ParallelOptions { MaxDegreeOfParallelism = 8 }, i =>
{
    if (i % 2 == 0)
    {
        var response = WtEngine.Calculate("""{"inputs":{"x":2},"rules":{"y":"x+1"}}"""u8);
        Check(response.GetProperty("values").GetProperty("y").GetDouble() == 3, "stateless calculation");
        return;
    }
    using var document = new WtEngine();
    document.Compile(new { n = new { value = i } });
    Check(document.View.GetValue("n").GetDouble() == i, "default document isolation");
});

var reported = new List<string>();
using (var independent = new WtEngine(error => reported.Add(error.Message)))
{
    independent.Compile(new { n = new { value = 1 } });
    using var subscription = independent.Subscribe(_ => throw new ArgumentException("default listener"));
    using var shared = new WtRuntime();
    using var sibling = new WtEngine(shared);
    sibling.Compile(new { n = new { value = 2 } });
    using (var peer = new WtEngine(shared))
    {
        peer.Compile(new { n = new { value = 3 } });
        peer.SetValue("n", 4);
    }
    Check(sibling.View.GetValue("n").GetDouble() == 2, "sibling disposal closed shared runtime");
    var detached = shared.Calculate("""{"inputs":{"n":5},"rules":{}}"""u8);
    using var direct = shared.CreateSession();
    shared.Dispose();
    Check(!sibling.View.IsCompiled && direct.IsClosed, "explicit runtime retained live sessions");
    Check(detached.GetProperty("values").GetProperty("n").GetDouble() == 5, "stateless response lifetime");
    independent.SetValue("n", 6);
    Check(reported.SequenceEqual(["default listener"]), "default runtime lifetime or error callback");
}

// Exercise the real Blood library concurrently, including creation and disposal.
Parallel.For(0, 64, new ParallelOptions { MaxDegreeOfParallelism = 8 }, i =>
{
    using var live = new WtEngine(runtime);
    live.Compile(new { n = new { value = i }, total = new { rule = "n * 2" } });
    for (var edit = 1; edit <= 16; ++edit)
    {
        var result = live.SetValue("n", i + edit);
        Check(result.Changes.GetProperty("total").GetDouble() == 2 * (i + edit), "interleaved documents");
    }
});

using (var compact = new WtEngine(runtime))
{
    compact.Compile(new
    {
        price = new { value = "12.49", precision = "DECIMAL" },
        qty = new { value = 3 },
        flag = new { value = true },
        note = new { value = 1, visibility = new { rule = "flag == true", onHide = "preserve" } },
        total = new { rule = "price * qty" },
    });
    var dec = compact.SetValue("qty", 2);
    Check(dec.Changes.GetProperty("total").GetString() == "24.98", "compact decimal value");
    Check(dec.Decimals.SequenceEqual(["total"]), "compact decimal tag");
    Check(dec.Raw.GetProperty("canUndo").GetBoolean() && !dec.Raw.GetProperty("canRedo").GetBoolean(), "compact undo flags");
    var hidden = compact.SetValue("flag", false);
    Check(!hidden.VisibilityChanges.GetProperty("note").GetBoolean(), "compact visibility change");
    compact.Undo();
    var noop = compact.SetValue("qty", 2);
    Check(noop.Changes.EnumerateObject().Count() == 0, "compact noop value");
    Check(noop.Raw.GetProperty("canUndo").GetBoolean() && noop.Raw.GetProperty("canRedo").GetBoolean(), "compact redo flag");
    Reject("WT_READONLY_COMPUTED_FIELD", () => compact.SetValue("total", 1));
    compact.Compile(new { n = new { value = 0 } });
    var big = compact.SetValue("n", 9_007_199_254_740_992L);
    Check(big.Changes.GetProperty("n").GetDouble() == 9_007_199_254_740_992.0, "safe integer fallback");
}

using (var concurrent = new WtRuntime(args[0]))
{
    var live = new WtEngine(concurrent);
    live.Compile(new { value = new { value = 1 } });
    var running = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var reads = Task.Run(() =>
    {
        for (var i = 0; i < 1000; ++i)
        {
            try { live.View.GetValue("value"); }
            catch (ObjectDisposedException) { return; }
            running.TrySetResult();
        }
    });
    await running.Task;
    var sessions = Enumerable.Range(0, 16).Select(_ => concurrent.CreateSession()).ToArray();
    var disposals = sessions.Select(session => Task.Run(session.Dispose))
        .Concat(Enumerable.Range(0, 8).Select(_ => Task.Run(concurrent.Dispose)));
    await Task.WhenAll(disposals.Append(reads)).WaitAsync(TimeSpan.FromSeconds(10));
    Check(sessions.All(session => session.IsClosed), "racing session disposal");
    try
    {
        concurrent.CreateSession();
        throw new InvalidOperationException("runtime reopened after disposal");
    }
    catch (ObjectDisposedException) { }
    try
    {
        using var invalid = new WtEngine(concurrent);
        throw new InvalidOperationException("engine opened on a disposed runtime");
    }
    catch (ObjectDisposedException) { }
    Check(!live.View.IsCompiled, "engine retained disposed owner");
    live.Dispose();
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
