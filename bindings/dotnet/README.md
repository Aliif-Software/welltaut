# WellTaut.Blood

The package includes .NET 8 and .NET 9 assemblies, XML documentation and native binaries for the runtime identifiers listed in the SDK's `manifest.json`. Install from the extracted SDK's `nuget` directory. `new Calculator()` resolves the packaged library. Use `new Calculator(path)` to load a matching local build explicitly.

```sh
dotnet add package WellTaut.Blood --version 0.0.1 --source /path/to/sdk/nuget
```

## Register an extension

`Calculator.CreateEngine()` creates an independent document. Its `WtEngine` implements `IFunctionRegistry` and `IValidatorRegistry`. A plugin can read calculated fields inside an edit and derive more commands. This console example uses one transaction and one subscription.

```cs
using WellTaut.Blood;

using var calculator = new Calculator();
using var engine = calculator.CreateEngine(error => Console.Error.WriteLine(error));
engine.RegisterFunction("TWICE", HostFunction.Exact(1,
    values => FunctionAnswer.Value(2 * values[0].GetDouble())));
engine.RegisterValidator("small", (value, context) => value.GetDouble() <= 3);
engine.RegisterPlugin(new HandlingFee());
engine.Compile(new
{
    qty = new { value = 2, validations = new[] { new { rule = "small", message = "At most three" } } },
    line = new { rule = "TWICE(qty)" },
    fee = new { value = 0 },
    total = new { rule = "line + fee" }
});

using var events = engine.Subscribe(change => Console.WriteLine(change.Changes.GetProperty("total")));
engine.SetValue("qty", 4); // prints 17
Console.WriteLine(engine.Validate("qty").Valid); // False

sealed class HandlingFee : IWtPlugin
{
    public IEnumerable<EngineCommand> DeriveCommands(EngineCommand command, IReadOnlyEngineView view)
    {
        if (command.Path == "qty")
            yield return EngineCommand.SetValue("fee", view.GetValue("line").GetDouble() + 1);
    }
}
```

- Install synchronous functions before the first successful compile. Use `new HostFunction(minimum, maximum, evaluate)` for a range. A null maximum allows additional arguments. The delegate receives a JSON array of evaluated arguments. Return `FunctionAnswer.Value` for a value or `FunctionAnswer.Failure` for a field diagnostic. A thrown exception aborts the edit.
- Named validators receive a `JsonElement` and a `ValidatorContext` containing the path and read-only view. Re-registering a name replaces its predicate. `Validate(path)` checks the stored field. `Validate(path, candidate)` also accepts an explicit null. `ValidationStatus(new[] { "qty" })` includes pending and resolved remote checks.
- Implement the hooks you need from `IWtPlugin`. `Init` runs once per instance. `OnCompile` runs after a successful compile. `DeriveCommands` receives an `IReadOnlyEngineView` of the staged edit. `GetCollectionRows` and `GetPresentationRows` expose stable row keys with their numeric indices in either order. `AfterTransaction` observes a published revision. `OnDestroy` runs in reverse registration order at disposal.
- `Execute` and `Preview` accept a sequence of `EngineCommand` values. `Dispatch` takes one command. Use derived commands for writes during a plugin callback. Blood applies them depth first with limits of 10 levels and 256 additional commands per batch. A rejected stage leaves state and history unchanged. A preview always discards the stage.
- `Subscribe` returns an `IDisposable`. The detached `ChangeSet` includes `Changes`, `Errors`, `Diagnostics` and collection and metadata changes. `Undo`, `Redo` and `ImportState` can publish changes too. `ExportState` saves a V2 snapshot. Install callbacks separately for each engine.
- A `WellTautException` carries `Code` and `Path`. Pass an error callback to `CreateEngine` to receive named validator and notification failures. A listener exception leaves the committed edit intact.

## Read and exchange data

- `View.GetCell(path)` returns `Exists`, `Visible`, `HasValue`, `Value` and `Error` in a single point query. Missing paths have `Exists == false` and default to visible. A missing value is `JsonValueKind.Undefined`. An explicit null is `JsonValueKind.Null`. Use `Explain` for rules and graph details.
- Build batches with `EngineCommand.SetValue`, `Delete`, `Reset`, `PatchMetadata`, `AppendItem`, `RemoveItem` and `MoveItem`. Remove a row by numeric index or stable key. Use `change.TryGetValue` and `change.GetError` for individual fields. Path lists are cached.
- `WithPreview` projects a proposed change using a temporary view. The callback must finish synchronously. Its view expires on return, including when it throws. The regular view keeps reading the committed document.
- Use `Lint(schema)` to check declarations and `Migrate(snapshot, steps)` to apply rename and default operations. Both leave the live document unchanged. `ImportState(snapshot, options)` accepts `applyDefaults` and `allowSchemaVersionMismatch`.
- `ImportStructuredData(data, "patch")` and `ImportStructuredData(data, "replace", applyDefaults: true)` apply nested changes and plugin derivations atomically. `ExportStructuredData(includeComputed: false)` projects inputs. Specify `leafPaths: true` to locate the fields.

```cs
var proposedTotal = engine.WithPreview([EngineCommand.SetValue("qty", 3)],
    (view, changes) => view.GetValue("total").GetDouble());
```

## NativeAOT and trimming

The protocol uses generated JSON metadata. Applications with JSON reflection disabled can pass scalars, null and `JsonElement` values. Convert application types using `JsonSerializer.SerializeToElement(value, yourContext.YourType)`. Anonymous objects in the first example require a reflection-enabled runtime. To compile its schema without reflection, use a JSON document.

```cs
using var schema = System.Text.Json.JsonDocument.Parse("""
    {"qty":{"value":2},"line":{"rule":"TWICE(qty)"},"fee":{"value":0},"total":{"rule":"line + fee"}}
    """);
engine.Compile(schema.RootElement);
```

## Async validators

```cs
engine.RegisterAsyncValidator("code", (value, context, cancellation) =>
    Task.FromResult<IReadOnlyList<string>>(value.GetString() == "taken" ? ["In use"] : []));
var result = await engine.ValidateAsync("code", "taken", cancellationToken);
if (result.Accepted && !result.Valid)
    Console.WriteLine(result.Errors[0].Message);
```

Use this fragment with a compiled `code` field. Multiple checks on one path run in registration order and receive a `CancellationToken`. Returning an empty list means success. Hidden fields skip the callbacks. A newer request, an invalidating edit, disposal or `UnregisterAsyncValidator(path)` can cause a late response to return `Accepted == false`. On cancellation the engine attempts to retire the ticket. Cleanup failures are available in the original exception's `Data` dictionary.

The SDK example in `examples/blood/ExtensionCheck.cs` exercises the full sequence. Run it from the extracted SDK.

```sh
dotnet build examples/blood/Invoice.csproj -p:NuGetAudit=false
dotnet examples/blood/bin/Debug/net9.0/Invoice.dll ./welltaut.native --extensions examples/blood/extensions.json
```

## Direct requests

`Calculator.Calculate` accepts an independent UTF-8 calculation request. `CreateSession()` provides lower-level access to the command protocol.

```cs
using WellTaut.Blood;

using var calculator = new Calculator();
using var session = calculator.CreateSession();
var compiled = session.Execute("""
    {"compile":{"inputs":{"qty":2,"price":5},"rules":{"total":"qty * price"}}}
    """u8);
if (!compiled.GetProperty("ok").GetBoolean())
    throw new InvalidOperationException(compiled.GetRawText());
var result = session.Execute("""{"batch":[{"path":"qty","value":4}]}"""u8);
Console.WriteLine(result.GetProperty("values").GetProperty("total")); // 20
```

Check `ok` before accessing a protocol result. Successful calculations can still contain field errors. Share one calculator across independent documents. Each session serializes its own submit and take calls. Stateless calculations and different sessions can run concurrently. Calculator disposal waits for active native calls and releases outstanding handles. A failed response closes its session and invalidates `View.IsCompiled`. Keep one logical owner per engine and dispose engines before their calculator.
