# WellTaut for .NET

WellTaut is a deterministic calculation and rules engine for forms, quotes, and APIs. Define calculations, validation, and field visibility once, and the engine tracks dependencies, recalculates only affected rules, preserves exact decimal arithmetic, and supports previews, undo/redo, and atomic rollback without `eval`.

This package wraps the packaged native WellTaut library for .NET services, with trimming and NativeAOT support, so servers can evaluate and verify the same rules as TypeScript, Python, and C clients in-process. Use `new WtEngine()` to keep a document open across edits. For a single request, use `WtEngine.Calculate(request)`. Both load the packaged library on first use. An explicit `WtRuntime` lets you choose a native build, manage its lifetime or issue raw commands.

## Install from the SDK

Use a .NET 10 or 11 console application. Existing .NET 8 and 9 applications can also use the package. Check `runtimes` in the extracted SDK's `manifest.json` for your process architecture. The release workflow targets Linux with glibc, macOS and Windows on x64 and arm64. A local build can contain a subset.

From the root of the extracted SDK, create a project and install from the local feed.

```sh
dotnet new console -o Invoice
cd Invoice
dotnet add package WellTaut --version 0.0.2 --source ../nuget
```

## Calculate an invoice

Replace `Program.cs` with this code. `Compile` accepts the field declarations directly. The rule runs once at compilation and again when the quantity changes.

```cs
using WellTaut;

using var engine = new WtEngine();
engine.Compile(new
{
    price = new { value = "12.49", precision = "DECIMAL" },
    qty = new { value = 2 },
    total = new { rule = "price * qty" }
});
Console.WriteLine(engine.View.GetValue("total").GetString());

engine.SetValue("qty", 3);
Console.WriteLine(engine.View.GetValue("total").GetString());
```

Run `dotnet run` in the project directory. The program prints `24.98` and `37.47`. Decimal fields return strings. The `using` declaration closes this document's session when the block ends.

## Stateless calculations

`WtEngine.Calculate` accepts a UTF-8 JSON request and returns a detached `JsonElement`. It uses the same lazily loaded default runtime as `new WtEngine()` and opens no document session. Supply either `inputs` and `rules` together or a `schema` object containing field declarations. Check `ok` for a rejected request and `errors` for individual field failures.

```cs
using WellTaut;

var result = WtEngine.Calculate("""{"inputs":{"qty":2},"rules":{"total":"qty * 5"}}"""u8);
if (!result.GetProperty("ok").GetBoolean())
    throw new InvalidOperationException(result.GetRawText());
if (result.GetProperty("errors").TryGetProperty("total", out var error))
    throw new InvalidOperationException(error.ToString());
Console.WriteLine(result.GetProperty("values").GetProperty("total").GetDouble()); // 10
```

The equivalent request using declarations is useful when fields have metadata such as a precision mode.

```json
{ "schema": { "qty": { "value": 2 }, "total": { "rule": "qty * 5" } } }
```

## When to use WtRuntime

Use `WtRuntime` when your application controls library lifetime, needs a specific library path or sends raw commands. The default runtime normally lives for the life of the process. For deterministic release of your library reference, create an explicit runtime and use it for every operation. Pass a matching native file to `new WtRuntime(libraryPath)` to select a custom build.

```cs
using WellTaut;

using var runtime = new WtRuntime();
using var first = new WtEngine(runtime);
using var second = new WtEngine(runtime);
var result = runtime.Calculate("""{"inputs":{"qty":3},"rules":{"total":"qty * 5"}}"""u8);
if (!result.GetProperty("ok").GetBoolean())
    throw new InvalidOperationException(result.GetRawText());
Console.WriteLine(result.GetProperty("values").GetProperty("total").GetDouble()); // 15
```

The runtime owner disposes it after the engines and sessions. Engines borrow the runtime. When a container supplies it, let the container manage its lifetime. Call `runtime.Calculate(request)` and `runtime.CreateSession()` to stay on that runtime. The static `WtEngine.Calculate(request)` always uses the default.

Each engine keeps its own document, callbacks and history. The default .NET library is shared across engines. Python's `WtEngine()` owns a separate Wasmtime store and linear memory unless given an explicit `Runtime`.

## Register an extension

Each `WtEngine` owns one document and implements `IFunctionRegistry` and `IValidatorRegistry`. Independent engines share the packaged library. Disposing an engine closes only its own session. A plugin can read calculated fields inside an edit and derive more commands. This console example uses one transaction and one subscription.

```cs
using WellTaut;

using var engine = new WtEngine();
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
engine.SetValue("qty", 4); // prints 17.0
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
- `Execute` and `Preview` accept a sequence of `EngineCommand` values. `Dispatch` takes one command. Use derived commands for writes during a plugin callback. The engine applies them depth first with limits of 10 levels and 256 additional commands per batch. A rejected stage leaves state and history unchanged. A preview always discards the stage.
- `Subscribe` returns an `IDisposable`. The detached `ChangeSet` includes `Changes`, `Errors`, `Diagnostics` and collection and metadata changes. `Undo`, `Redo` and `ImportState` can publish changes too. `ExportState` saves a V2 snapshot. Install callbacks separately for each engine.
- A `WellTautException` carries `Code` and `Path`. Pass an error callback to `new WtEngine(onError: handler)` or `new WtEngine(runtime, handler)` to receive named validator and notification failures. A listener exception leaves the committed edit intact.

## Read and exchange data

- `View.GetCell(path)` returns `Exists`, `Visible`, `HasValue`, `Value` and `Error` in a single point query. Missing paths have `Exists == false` and default to visible. A missing value is `JsonValueKind.Undefined`. An explicit null is `JsonValueKind.Null`. Use `Explain` for rules and graph details.
- Build batches with `EngineCommand.SetValue`, `Delete`, `Reset`, `PatchMetadata`, `AppendItem`, `RemoveItem` and `MoveItem`. Remove a row by numeric index or stable key. Use `change.TryGetValue` and `change.GetError` for individual fields. Concurrent readers of a detached change share the same read-only path lists.
- `WithPreview` projects a proposed change using a temporary view. The callback must finish synchronously. A declared `Task` or `ValueTask` result, including generic forms, is rejected before enumerating commands or invoking the callback. A boxed task can only be detected after the callback runs. The temporary view expires and the stage is discarded even when the callback fails. The regular view keeps reading the committed document.
- Use `Lint(schema)` to check declarations and `Migrate(snapshot, steps)` to apply rename and default operations. Both leave the live document unchanged. `ImportState(snapshot, options)` accepts `applyDefaults` and `allowSchemaVersionMismatch`.
- `ImportStructuredData(data, "patch")` and `ImportStructuredData(data, "replace", applyDefaults: true)` apply nested changes and plugin derivations atomically. `ExportStructuredData(includeComputed: false)` projects inputs. Specify `leafPaths: true` to locate the fields.

In the invoice program, preview the order before `SetValue`. The preview returns `"37.47"` while the current total stays `"24.98"`.

```cs
var proposedTotal = engine.WithPreview([EngineCommand.SetValue("qty", 3)],
    (view, changes) => view.GetValue("total").GetString());
```

## NativeAOT and trimming

The protocol uses generated JSON metadata. Applications with JSON reflection disabled can pass scalars, null and `JsonElement` values. Convert application types using `JsonSerializer.SerializeToElement(value, yourContext.YourType)`. The anonymous objects in the invoice example require reflection. To compile the same invoice without reflection, pass a JSON document.

```cs
using WellTaut;

using var engine = new WtEngine();
using var schema = System.Text.Json.JsonDocument.Parse("""
    {
      "price": {"value":"12.49","precision":"DECIMAL"},
      "qty": {"value":2},
      "total": {"rule":"price * qty"}
    }
    """);
engine.Compile(schema.RootElement);
Console.WriteLine(engine.View.GetValue("total").GetString()); // 24.98
```

## Async validators

```cs
using WellTaut;

using var engine = new WtEngine();
engine.Compile(new { code = new { value = "new" } });
engine.RegisterAsyncValidator("code", (value, context, cancellation) =>
    Task.FromResult<IReadOnlyList<string>>(value.GetString() == "taken" ? ["In use"] : []));
var result = await engine.ValidateAsync("code", "taken", CancellationToken.None);
if (result.Accepted && !result.Valid)
    Console.WriteLine(result.Errors[0].Message);
```

Multiple checks on one path run in registration order and receive a `CancellationToken`. Returning an empty list means success. Hidden fields skip the callbacks. A newer request, an invalidating edit, disposal or `UnregisterAsyncValidator(path)` can cause a late response to return `Accepted == false`. On cancellation the engine attempts to retire the ticket. Cleanup failures are available in the original exception's `Data` dictionary.

The SDK example in `examples/blood/ExtensionCheck.cs` exercises the full sequence. Its project targets `net9.0`, so running these commands from the extracted SDK requires the .NET 9 runtime.

```sh
dotnet build examples/blood/Invoice.csproj -p:NuGetAudit=false
dotnet examples/blood/bin/Debug/net9.0/Invoice.dll ./welltaut.native --extensions examples/blood/extensions.json
```

## Direct session requests

`CreateSession()` provides lower-level access to the JSON command protocol.

```cs
using WellTaut;

using var runtime = new WtRuntime();
using var session = runtime.CreateSession();
var compiled = session.Execute("""
    {"compile":{"inputs":{"qty":2,"price":5},"rules":{"total":"qty * price"}}}
    """u8);
if (!compiled.GetProperty("ok").GetBoolean())
    throw new InvalidOperationException(compiled.GetRawText());
var result = session.Execute("""{"batch":[{"path":"qty","value":4}]}"""u8);
if (!result.GetProperty("ok").GetBoolean())
    throw new InvalidOperationException(result.GetRawText());
Console.WriteLine(result.GetProperty("values").GetProperty("total")); // 20.0
```

Check `ok` before accessing a protocol result. Successful calculations can still contain field errors. Keep one logical owner per engine. Each session serializes its own submit and take calls. Stateless calculations and different sessions can run concurrently. A transport failure closes the affected session. On a high-level engine this also clears `View.IsCompiled`. An ordinary rejected command returns `ok: false` and leaves the session available.

Disposing an explicit runtime stops new calls, waits for active native calls, closes its remaining sessions and releases its library reference. Other runtimes can keep the same library loaded. Concurrent or repeated disposal is safe.

## Supported .NET versions

WellTaut 0.0.2 supports **.NET 10 (LTS)** and **.NET 11 (STS)**. Existing .NET 8 and 9 applications remain compatible. [Microsoft support for .NET 8 and 9](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core) ended on November 10, 2026.

| Application | Assembly selected by NuGet | Verified with the installed package |
| ----------- | -------------------------- | ----------------------------------- |
| .NET 11     | `net9.0`                   | 11.0.1 on macOS arm64               |
| .NET 10     | `net9.0`                   | 10.0.16 on macOS arm64              |
| .NET 9      | `net9.0`                   | macOS arm64                         |
| .NET 8      | `net8.0`                   | macOS and Linux on x64 and arm64    |

The .NET 10 and 11 checks covered framework-dependent applications with JSON reflection disabled, extension callbacks and concurrent use. These applications run on their own .NET runtime and do not require the .NET 9 runtime. NativeAOT was tested separately on .NET 8 for macOS arm64.

## State transitions

Create a plan with `var plan = new StateTransition(new Dictionary<string, string> { ["count"] = "next" }, Condition: "can");`. With `next` defined as `count + 1`, `engine.PreviewTransition(plan)` previews the increment and `engine.Transition(plan)` commits it. Both return a `ChangeSet` or `null` for a false guard. `engine.Repeat(plan, 5)` returns the number of completed steps. On failure, inspect `TransitionRepeatException.ExecutedCount` and `InnerException`.

Each update maps a destination input to a source field. The engine reads all sources before writing, then validates destinations and any extra paths in `Validate`. A rejected step leaves earlier commits intact.
