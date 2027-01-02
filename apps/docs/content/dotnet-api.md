# .NET API

Use the `WellTaut` namespace. Start with [the invoice program](../../../bindings/dotnet/README.md#calculate-an-invoice) for a complete project. The public API uses `System.Text.Json`. A value of `JsonValueKind.Null` represents an explicit null. `Undefined` represents an absent value.

## WtEngine

Use `using var engine = new WtEngine();` for a document. The default runtime loads on demand. Disposing the engine releases its session. Pass `new WtEngine(runtime, onError)` for a caller-owned runtime. Either constructor accepts an error handler of type `Action<Exception>`.

| Member                            | Behavior                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `WtEngine.Calculate(request)`     | Stateless call on the default runtime. Pass UTF-8 JSON as a `ReadOnlySpan<byte>`. Inspect `ok` and field errors on the returned `JsonElement`. |
| `Compile(schema, options = null)` | Compile declarations and return a `JsonElement`. Register custom functions first.                                                              |
| `View`                            | Read the committed document through `IReadOnlyEngineView`.                                                                                     |
| `Revision`                        | Current committed revision as a `ulong`.                                                                                                       |
| `Dispose()`                       | Release the session and run plugin teardown. An explicit runtime stays with its owner.                                                         |

`WellTautException` exposes `Code` and `Path` for rejected operations. A successful commit can still contain field errors. With JSON reflection disabled, use scalars, a `JsonElement` or the application's serialization context. See [NativeAOT and trimming](../../../bindings/dotnet/README.md#nativeaot-and-trimming).

## IReadOnlyEngineView

| Member                      | Result                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `IsCompiled`                | False before compilation or after the session closes.                                                         |
| `GetCell(path)`             | A `Cell` with `Exists`, `Visible`, `HasValue`, `Value` and `Error`. Check `HasValue` before reading a scalar. |
| `GetValue(path)`            | A `JsonElement`. Read decimal strings with `GetString()`. Use `GetCell` to diagnose an absent value.          |
| `IsFieldVisible(path)`      | Visibility only. An unknown path can be visible.                                                              |
| `Explain(path)`             | A `JsonElement` containing the declaration, graph connections and evaluation details.                         |
| `GetCollectionRows(path)`   | An `IReadOnlyList<CollectionRow>` in numeric order. Each row has a `Key` and `Index`.                         |
| `GetPresentationRows(path)` | The same identities in display order. See [collections](./collections.md).                                    |

## Edits and subscriptions

| Call                                | Effect                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `SetValue(path, value)`             | Apply a single assignment.                                                                                   |
| `Dispatch(command)`                 | Apply one `EngineCommand`.                                                                                   |
| `Execute(commands)`                 | Commit an `IEnumerable<EngineCommand>` as one change.                                                        |
| `Preview(commands)`                 | Return the proposed `ChangeSet` and discard the edit.                                                        |
| `WithPreview<T>(commands, project)` | Return `project(view, change)`. The projection is synchronous. Its temporary view expires when it returns.   |
| `Undo()`                            | Restore the previous history entry.                                                                          |
| `Redo()`                            | Reapply the next entry.                                                                                      |
| `Subscribe(listener)`               | Receive an `Action<ChangeSet>` notification after commit. Dispose the returned `IDisposable` to unsubscribe. |

Edits, undo and redo return a `ChangeSet`. Use `Changes` and `Errors` for updated paths, `Diagnostics` for details and `Decimals` for decimal paths. Check `VisibilityChanges` and `VisibilityErrorChanges` for display updates. `DeletedPaths` tracks removed values, `RemovedFields` tracks removed declarations. A reorder can update `OrderChangedPaths` without changing a total. `Raw` holds the full reply.

## EngineCommand

These static factories build commands for [execution or preview](./transactions.md). Calling `EngineCommand.SetValue` alone leaves the document unchanged.

| Builder                                                   | Meaning                                                                              |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `SetValue(path, value)`                                   | Assign a value, including `null`.                                                    |
| `Delete(path)`                                            | Remove a stored value.                                                               |
| `Reset(path, mode = "TO_SCHEMA_DEFAULT", scope = "PATH")` | Restore a default. Choose `"DELETE"` to erase or `"SUBTREE"` to include descendants. |
| `PatchMetadata(path, patch, unset = null)`                | Update metadata. List removed keys in `unset`.                                       |
| `AppendItem(path, fields = null)`                         | Create a row with optional initial values.                                           |
| `RemoveItem(path, index)`                                 | Remove the row at a numeric slot.                                                    |
| `RemoveItem(path, rowKey)`                                | Remove by stable key, including after a sort.                                        |
| `MoveItem(path, rowKey, toPosition)`                      | Move a key to a zero-based display position.                                         |

## Validation and extensions

| Call                                                      | Contract                                                                                                                                                                      |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Validate(path)`                                          | Check the stored field. The overload `Validate(path, value)` checks a candidate, including null.                                                                              |
| `ValidationStatus(query = null)`                          | Get a `JsonElement` with validation status, including pending work.                                                                                                           |
| `ValidateAsync(path, value, cancellationToken = default)` | Await `Task<ValidationResult>`. Check `Accepted` before displaying remote results.                                                                                            |
| `RegisterValidator(name, validate)`                       | A `Validator` receives a `JsonElement` and `ValidatorContext(Path, Engine)` and returns a boolean.                                                                            |
| `RegisterAsyncValidator(path, validate)`                  | An `AsyncValidator` also receives a `CancellationToken`. Return a task containing the error strings, empty on success.                                                        |
| `UnregisterAsyncValidator(path)`                          | Remove the path's chain and retire pending work.                                                                                                                              |
| `RegisterFunction(name, function)`                        | Use `HostFunction.Exact(count, evaluate)` or `new HostFunction(minimum, maximum, evaluate)`. Return `FunctionAnswer.Value(value)` or `FunctionAnswer.Failure(code, message)`. |
| `RegisterPlugin(plugin)`                                  | Supply an `IWtPlugin`. Return `IEnumerable<EngineCommand>` from `DeriveCommands(command, view)`.                                                                              |

`ValidationResult` exposes `Path`, `Valid`, `Accepted`, `Errors` and `Warnings`. A `ValidationMessage` carries `Rule`, `Message` and an optional `Code`. [Cancellation and late replies](../../../bindings/dotnet/README.md#async-validators) have different outcomes.

Use `IFunctionRegistry` and `IValidatorRegistry` for installers that only register callbacks. Other `IWtPlugin` hooks are `Init(view)`, `OnCompile(schema, view)`, `AfterTransaction(change, view)` and `OnDestroy()`. See [the order of callbacks](./extensions.md#follow-one-transaction).

## State and schemas

| Call                                                              | Result                                                                                |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `ExportState()`                                                   | A V2 snapshot as a `JsonElement`.                                                     |
| `ImportState(state, options = null)`                              | A committed change. Options include `applyDefaults` and `allowSchemaVersionMismatch`. |
| `ExportStructuredData(includeComputed = true, leafPaths = false)` | Nested application data. Set `includeComputed: false` to export editable inputs.      |
| `ImportStructuredData(data, mode, applyDefaults = false)`         | One committed import. Choose `"patch"` or `"replace"`.                                |
| `Lint(schema, options = null)`                                    | A lint report for a proposed schema.                                                  |
| `Migrate(state, steps)`                                           | A transformed snapshot. Call `ImportState` separately to apply it.                    |

See [saving and restoring](./state.md) for a round trip that preserves row identity.

## WtRuntime and Session

An explicit `new WtRuntime()` loads a packaged native asset. `new WtRuntime(libraryPath)` uses a specific file. Pass the same instance to every engine that should use that library. A runtime can serve independent documents concurrently. Keep one logical owner for each document.

| Member                                                                      | Behavior                                                                                              |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `runtime.Calculate(request)`                                                | Run a stateless UTF-8 JSON request on that runtime.                                                   |
| `runtime.CreateSession()`                                                   | Open a raw `Session`. Dispose it after the last request.                                              |
| `runtime.Dispose()`                                                         | Wait for active native calls, close remaining sessions and release this runtime's library reference.  |
| `session.Execute(request)`                                                  | Submit one command and collect its reply. An overload takes a dictionary of `HostFunction` callbacks. |
| `session.SetAsyncValidation(path, enabled)`                                 | Enable or retire remote validation on a path.                                                         |
| `session.ValidateAsync(path, value, validate, cancellationToken = default)` | Check a `JsonElement` through a callback taking the value and token.                                  |
| `session.IsClosed`                                                          | True after disposal or a transport failure.                                                           |
| `session.Dispose()`                                                         | Release this session handle.                                                                          |

Check the raw response's `ok` property. A transport failure can occur after a command committed. See [direct session requests](../../../bindings/dotnet/README.md#direct-session-requests) and the [JSON protocol](../../../docs/BLOOD-ABI.md).

## State transitions

Create a plan with `var plan = new StateTransition(new Dictionary<string, string> { ["count"] = "next" }, Condition: "can");`. With `next` defined as `count + 1`, `engine.PreviewTransition(plan)` previews the increment and `engine.Transition(plan)` commits it. Both return a `ChangeSet` or `null` for a false guard. `engine.Repeat(plan, 5)` returns the number of completed steps. On failure, inspect `TransitionRepeatException.ExecutedCount` and `InnerException`.

Each update maps a destination input to a source field. The engine reads all sources before writing, then validates destinations and any extra paths in `Validate`. A rejected step leaves earlier commits intact. See the [counter example](./transactions.md#state-transitions).
