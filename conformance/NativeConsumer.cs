using System.Runtime.InteropServices;
using System.Text.Json;
using WellTaut;

// This consumer runs with reflection disabled and no native library path.
// It also serves as the installed NativeAOT smoke test.
static void Check(bool success, string message)
{
    if (!success) throw new InvalidOperationException(message);
}

static JsonElement Json(string source)
{
    using var doc = JsonDocument.Parse(source);
    return doc.RootElement.Clone();
}

if (args.Length > 0)
    Check(RuntimeInformation.RuntimeIdentifier == args[0],
        $"Expected {args[0]}, running on {RuntimeInformation.RuntimeIdentifier}");

var calculation = WtEngine.Calculate("""{"inputs":{"qty":2},"rules":{"total":"qty * 5"}}"""u8);
Check(calculation.GetProperty("values").GetProperty("total").GetDouble() == 10, "stateless request");

using var engine = new WtEngine();
var schema = Json("""
    {
      "qty":{"value":2,"validations":[{"rule":"small","message":"At most three"}]},
      "line":{"rule":"TWICE(qty)"},
      "fee":{"value":0},
      "total":{"rule":"line + fee"},
      "items":{"collection":{"itemSchema":{"n":{"value":1}}}}
    }
    """);
engine.RegisterFunction("TWICE", HostFunction.Exact(1, values => FunctionAnswer.Value(2 * values[0].GetDouble())));
engine.RegisterValidator("\uFEFF\u2003small\u00A0", (value, context) => value.GetDouble() <= 3);
engine.RegisterAsyncValidator("qty", (_, _, _) => Task.FromResult<IReadOnlyList<string>>(["remote"]));
engine.RegisterPlugin(new Fee());
Check(engine.Lint(schema).GetProperty("ok").GetBoolean(), "lint");
engine.Compile(schema, Json("""{"schemaVersion":"new"}"""));
Check(engine.View.GetValue("line").GetDouble() == 4, "calculation");
Check(!engine.View.GetCell("missing").Exists && engine.View.IsFieldVisible("missing"), "missing field");
using (var other = new WtEngine(onError: null))
{
    other.Compile(Json("""{"qty":{"value":7}}"""));
    Check(other.View.GetValue("qty").GetDouble() == 7, "independent default document");
}
using (var runtime = new WtRuntime())
{
    using (var peer = new WtEngine(runtime))
        peer.Compile(Json("""{"qty":{"value":8}}"""));
    var reply = runtime.Calculate("""{"inputs":{"qty":3},"rules":{"total":"qty * 5"}}"""u8);
    Check(reply.GetProperty("values").GetProperty("total").GetDouble() == 15, "borrowed runtime");
    using var session = runtime.CreateSession();
    Check(!session.IsClosed, "raw session after engine disposal");
}
Check(engine.View.GetValue("qty").GetDouble() == 2, "default document lifetime");
var initial = engine.ExportState();
var migrated = engine.Migrate(initial, Json("""[{"type":"rename","from":"qty","to":"count"}]"""));
Check(migrated.GetProperty("values").GetProperty("count").GetDouble() == 2, "migration");
// Reject statically known asynchronous projections before enumerating the
// commands or starting a projection, even without reflection metadata.
void RejectAsync<T>(T result)
{
    bool enumerated = false, called = false;
    IEnumerable<EngineCommand> Commands()
    {
        enumerated = true;
        yield return EngineCommand.SetValue("qty", 4);
    }
    try
    {
        engine.WithPreview(Commands(), (_, _) => { called = true; return result; });
        throw new InvalidOperationException("async preview accepted");
    }
    catch (ArgumentException ex) when (ex.ParamName == "project") { }
    Check(!enumerated && !called, "async preview had side effects");
}
RejectAsync(Task.CompletedTask);
RejectAsync(Task.FromResult(42));
RejectAsync(ValueTask.CompletedTask);
RejectAsync(ValueTask.FromResult(42));
try
{
    engine.WithPreview<object>([EngineCommand.SetValue("qty", 4)], (_, _) => ValueTask.FromResult(42));
    throw new InvalidOperationException("boxed async preview accepted");
}
catch (ArgumentException ex) when (ex.ParamName == "project") { }
Check(engine.View.GetValue("qty").GetDouble() == 2, "boxed async preview leaked");

var preview = engine.WithPreview([EngineCommand.SetValue("qty", 4)], (view, change) =>
{
    Check(view.IsCompiled && view.GetValue("total").GetDouble() == 17, "preview read");
    Check(engine.View.GetValue("total").GetDouble() == 4, "preview leaked");
    return (view, change);
});
Check(preview.change.TryGetValue("total", out var total) && total.GetDouble() == 17, "preview changes");
try
{
    preview.view.GetValue("qty");
    throw new InvalidOperationException("preview view retained after callback");
}
catch (WellTautException ex) when (ex.Code == "WT_NO_ACTIVE_TRANSACTION") { }
var updated = engine.ImportStructuredData(Json("""{"qty":5}"""), "patch");
Check(updated.Changes.GetProperty("total").GetDouble() == 21, "import derivation");
Check(engine.ExportStructuredData().GetProperty("total").GetDouble() == 21, "export");
Check(!engine.ExportStructuredData(includeComputed: false).TryGetProperty("total", out _), "input projection");
Check(!engine.Validate("qty").Valid && !engine.ValidationStatus().GetProperty("valid").GetBoolean(), "predicate");
var result = await engine.ValidateAsync("qty", 5);
Check(result.Accepted && result.Errors.Select(x => x.Message).SequenceEqual(["At most three", "remote"]), "evidence");
engine.ImportState(initial, Json("""{"applyDefaults":true}"""));
Check(engine.View.GetValue("qty").GetDouble() == 2, "snapshot");
engine.Dispatch(EngineCommand.PatchMetadata("fee", Json("""{"value":10}""")));
engine.Dispatch(EngineCommand.Delete("fee"));
Check(!engine.View.GetCell("fee").HasValue && engine.View.GetValue("fee").ValueKind == JsonValueKind.Undefined, "deleted input");
engine.Dispatch(EngineCommand.Reset("fee"));
Check(engine.View.GetValue("fee").GetDouble() == 10, "reset");
engine.SetValue("fee", null);
var cleared = engine.View.GetCell("fee");
Check(cleared.HasValue && cleared.Value.ValueKind == JsonValueKind.Null, "explicit null");
var rows = engine.Execute([EngineCommand.AppendItem("items"), EngineCommand.AppendItem("items", Json("""{"n":3}"""))]);
Check(ReferenceEquals(rows.MembershipChangedPaths, rows.MembershipChangedPaths), "uncached paths");
var numeric = engine.View.GetCollectionRows("items");
engine.Dispatch(EngineCommand.MoveItem("items", numeric[1].Key, 0));
Check(engine.View.GetPresentationRows("items")[0] == numeric[1], "row movement");
engine.Execute([EngineCommand.RemoveItem("items", numeric[0].Key), EngineCommand.RemoveItem("items", numeric[1].Index)]);
Check(engine.View.GetCollectionRows("items").Count == 0, "row removal");
Console.WriteLine("Reflection-free consumer passed.");

sealed class Fee : IWtPlugin
{
    public IEnumerable<EngineCommand> DeriveCommands(EngineCommand command, IReadOnlyEngineView view)
    {
        if (command.Path == "qty" && command.Type == "SET_VALUE")
            yield return EngineCommand.SetValue("fee", view.GetValue("line").GetDouble() + 1);
    }
}
