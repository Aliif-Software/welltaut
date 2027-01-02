# API by task

Find the operation in your language. The guides for [TypeScript](../../../bindings/typescript/README.md), [Python](../../../bindings/python/README.md), [.NET](../../../bindings/dotnet/README.md) and [C](../../../bindings/c/README.md) show complete programs and how to release each resource.

For argument defaults, result types and lifecycle details, open the [TypeScript engine](../../../API.md#wtengine), [Python API](./python-api.md), [.NET API](./dotnet-api.md) or [C API](./c-api.md).

## Open a document

| Host       | Open and compile                                                  | Release                                                |
| ---------- | ----------------------------------------------------------------- | ------------------------------------------------------ |
| TypeScript | `new WtEngine()` then `compile(schema)`                           | `destroy()`                                            |
| Python     | `with WtEngine() as engine` then `engine.compile(schema)`         | Exit the block                                         |
| .NET       | `using var engine = new WtEngine()` then `engine.Compile(schema)` | Exit the scope                                         |
| C          | `wt_engine_create` then `wt_engine_compile`                       | `wt_engine_destroy` and release each owned JSON result |

For a single request, see [stateless calculations](../../../bindings/dotnet/README.md#stateless-calculations) and the [calculation protocol](../../../docs/BLOOD-ABI.md#run-a-calculation).

## Read fields

| Host       | Current value                                     | Dependencies and rule       |
| ---------- | ------------------------------------------------- | --------------------------- |
| TypeScript | `engine.getBlackboard().get(path)` returns a node | `engine.explain(path)`      |
| Python     | `engine.view.get_cell(path)`                      | `engine.view.explain(path)` |
| .NET       | `engine.View.GetCell(path)`                       | `engine.View.Explain(path)` |
| C          | `wt_view_cell`                                    | `wt_view_explain`           |

Use the existence, value and error flags to [distinguish missing fields from null](./troubleshooting.md#a-field-has-no-value). In C, get the view with `wt_engine_view` and release the JSON replies.

## Edit and preview

| Host       | One edit        | Batch               | Read proposed values     |
| ---------- | --------------- | ------------------- | ------------------------ |
| TypeScript | `dispatch`      | `execute`           | `withPreview`            |
| Python     | `set_value`     | `execute`           | `with_preview`           |
| .NET       | `SetValue`      | `Execute`           | `WithPreview`            |
| C          | `wt_engine_set` | `wt_engine_execute` | `wt_engine_with_preview` |

Use a synchronous projection for previews. See the [worked example](./transactions.md).

## State transitions

Use a [guarded step](./transactions.md#state-transitions) to feed computed values back into inputs. The TypeScript runner takes a name. Other bindings take the plan directly.

| Host | Preview | Commit | Repeat |
| --- | --- | --- | --- |
| TypeScript | `steps.previewTransition(name)` | `steps.transition(name)` | `steps.repeat(name, limit)` |
| Python | `engine.preview_transition(plan)` | `engine.transition(plan)` | `engine.repeat(plan, limit)` |
| .NET | `engine.PreviewTransition(plan)` | `engine.Transition(plan)` | `engine.Repeat(plan, limit)` |
| C | `wt_engine_preview_transition` | `wt_engine_transition` | `wt_engine_repeat` |

## Validate and extend

| Host       | Candidate check                   | Function registration         | Plugin registration         |
| ---------- | --------------------------------- | ----------------------------- | --------------------------- |
| TypeScript | `WtValidation.validateFieldValue` | `registerFunction`            | `registerPlugin`            |
| Python     | `validate(path, value)`           | `register_function`           | `register_plugin`           |
| .NET       | `Validate(path, value)`           | `RegisterFunction`            | `RegisterPlugin`            |
| C          | `wt_engine_validate_value`        | `wt_engine_register_function` | `wt_engine_register_plugin` |

## Exchange data

| Host       | Structured inputs             | Save a draft       | Restore a draft    |
| ---------- | ----------------------------- | ------------------ | ------------------ |
| TypeScript | `toStructuredData`            | `exportState`      | `importState`      |
| Python     | `export_structured_data`      | `export_state`     | `import_state`     |
| .NET       | `ExportStructuredData`        | `ExportState`      | `ImportState`      |
| C          | `wt_engine_export_structured` | `wt_engine_export` | `wt_engine_import` |

Disable computed output with `includeComputed: false` or `include_computed=False` in Python. Read [saving and restoring](./state.md) for array replacement and schema changes.

## Core exports

The TypeScript reference covers [engine methods](../../../API.md#wtengine), [structured data](../../../API.md#structured-domain-data), [previews and evaluation](../../../API.md#projecting-a-scenario), [validation](../../../API.md#wtvalidation), [schema tools and history](../../../API.md#schematransform--authoringschema) and [core types](../../../API.md#core-types). The [adapter API](../../../API.md#welltautcoreadapter) exposes committed snapshots to framework integrations.

## Angular entry points

Use [the Angular runtime](./angular.md#entry-points) for dependency injection and Signal Forms. See the [Angular reference](../../../API.md#welltautangular) for selectors, service methods and directives.

## React exports

Use [React components and hooks](./react.md) for fields, lists and forms. See the [React reference](../../../API.md#welltautreact) for signatures and options.

## Built-in functions

The [function table](../../../API.md#built-in-functions) includes arguments, precision and [pattern limits](../../../API.md#bounded-patterns).

## Error codes

Check the [error code table](../../../API.md#error-codes) or [diagnose a failing field](./troubleshooting.md).

## Full reference

The SDK implements the shared [0.3.1 TypeScript contract](https://github.com/aliif-software/welltaut/blob/v0.3.1/API.md). The native and WebAssembly exports have their own [JSON protocol](../../../docs/BLOOD-ABI.md).
