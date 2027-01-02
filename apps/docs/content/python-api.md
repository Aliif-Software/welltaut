# Python API

Import the public types and command builders from `welltaut`. The [Python guide](../../../bindings/python/README.md) includes setup, a complete invoice and a plugin. Use the calls below on one document at a time.

## WtEngine

`WtEngine(runtime=None, *, on_error=None)` opens an empty session. Use `with WtEngine() as engine:` to release the session even on an exception. With no argument or a path to a WebAssembly file, the engine owns its `Runtime`. If you pass an existing runtime, you own it.

| Member                             | Behavior                                                                                           |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| `compile(schema, *, options=None)` | Compile declarations and return the engine reply as a dictionary. Register custom functions first. |
| `view`                             | Read the committed document through a `ReadonlyEngineView`.                                        |
| `revision`                         | Current committed revision. A preview leaves it unchanged.                                         |
| `close()`                          | End the session and release an owned runtime.                                                      |

A rejected operation raises `WellTautError`. Inspect `code` and `path`. Check individual cells for evaluation errors even after a successful edit. Pass a function taking an exception as `on_error` to handle callback failures.

## ReadonlyEngineView

`engine.view` stays with the engine. The view passed to a projection reflects the staged document and expires at the end of the callback.

| Member                        | Result                                                                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `is_compiled`                 | Whether the view has a compiled document.                                                                                    |
| `get_cell(path)`              | A `Cell` with `exists`, `visible`, `has_value`, `value` and `error`. An explicit null has `has_value=True` and `value=None`. |
| `get_value(path)`             | The value, or `None` when no value is available. Use a cell to distinguish the cases.                                        |
| `is_field_visible(path)`      | Visibility only. An unknown path can return `True`.                                                                          |
| `explain(path)`               | A dictionary with the declaration, graph connections, evaluation and validation details.                                     |
| `get_collection_rows(path)`   | A tuple of `CollectionRow(key, index)` in numeric order.                                                                     |
| `get_presentation_rows(path)` | The same row identities in display order. See [collections](./collections.md).                                               |

## Transactions

Each edit returns a `ChangeSet`. A failed batch rolls back the staged commands. The [quantity example](./transactions.md) compares a preview, a commit and an undo.

| Call                              | Effect                                                                     |
| --------------------------------- | -------------------------------------------------------------------------- |
| `set_value(path, value)`          | Apply one assignment immediately.                                          |
| `dispatch(command)`               | Apply one `Command`.                                                       |
| `execute(commands)`               | Apply an iterable of commands as a single edit.                            |
| `preview(commands)`               | Return the proposed changes and discard the edit.                          |
| `with_preview(commands, project)` | Return `project(view, change)`. The callback must finish synchronously.    |
| `undo()`                          | Restore the preceding history entry.                                       |
| `redo()`                          | Reapply the next history entry.                                            |
| `subscribe(listener)`             | Return an `EventSubscription`. Use it in a `with` block or call `close()`. |

A `Listener` receives an independent change set after a commit. `changes` and `errors` map paths to values and error codes. Read `diagnostics` for details and `decimals` for decimal paths. `visibility_changes` and `visibility_error_changes` track conditional display. A deleted value appears in `deleted_paths`. A removed declaration appears in `removed_fields`. For a list, observe `membership_changed_paths` and `order_changed_paths` even when the total stays the same.

## Command builders

These are module functions. For example, `set_value("qty", 3)` returns a command, while `engine.set_value("qty", 3)` commits the edit.

| Builder                                                  | Meaning                                                                           |
| -------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `set_value(path, value)`                                 | Supply a `Value`. Pass `None` for JSON null.                                      |
| `delete(path)`                                           | Remove the stored value.                                                          |
| `reset(path, *, mode="TO_SCHEMA_DEFAULT", scope="PATH")` | Restore a default. Use `"DELETE"` to erase or `"SUBTREE"` to include descendants. |
| `patch_metadata(path, patch, *, unset=())`               | Update metadata. List removed keys in `unset`.                                    |
| `append_item(path, fields=None)`                         | Create a collection row, optionally with initial inputs.                          |
| `remove_item(path, row)`                                 | A string selects a stable key. An integer selects a numeric slot.                 |
| `move_item(path, row_key, to_position)`                  | Move a key to a zero-based display position.                                      |

## Validation and callbacks

| Call                                       | Contract                                                                                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `validate(path)`                           | Validate the stored value. Pass a second argument to check a candidate, including `None`.                                                              |
| `validation_status(query=None)`            | Query pending and completed checks. Supply a sequence of paths to limit the result.                                                                    |
| `validate_async(path, value)`              | Await the chain for a candidate. Ignore a result if `accepted` is false.                                                                               |
| `register_validator(name, validate)`       | A `Validator` receives a value and `ValidatorContext(path, engine)` and returns a boolean.                                                             |
| `register_async_validator(path, validate)` | An `AsyncValidator` takes the same arguments. Await a sequence of error strings, empty on success.                                                     |
| `unregister_async_validator(path)`         | Remove the path's chain and retire pending work.                                                                                                       |
| `register_function(name, arity, function)` | Supply an integer or `Arity(minimum, maximum)`. A synchronous `Function` takes positional arguments. Return a value or `FunctionError(code, message)`. |
| `register_plugin(plugin)`                  | Install a `Plugin` subclass. Return command iterables from `derive_commands(command, view)`.                                                           |

A `ValidationResult` has `path`, `valid`, `accepted`, `errors` and `warnings`. Each `ValidationMessage` provides `rule`, `message` and an optional `code`. A candidate check leaves the stored value alone.

Use `FunctionRegistry` and `ValidatorRegistry` to type installers that only register callbacks. A plugin can also implement `init(view)`, `on_compile(schema, view)`, `after_transaction(change, view)` and `on_destroy()`. See [the order of callbacks](./extensions.md#follow-one-transaction).

## State and schemas

| Call                                                                 | Result                                                                                |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `export_state()`                                                     | A V2 snapshot including row identity.                                                 |
| `import_state(state, *, options=None)`                               | A committed change. Options include `applyDefaults` and `allowSchemaVersionMismatch`. |
| `export_structured_data(*, include_computed=True, leaf_paths=False)` | Nested application data. Set `include_computed=False` for editable inputs.            |
| `import_structured_data(data, *, mode, apply_defaults=False)`        | One committed import. Choose `"patch"` or `"replace"` explicitly.                     |
| `lint(schema, *, options=None)`                                      | A lint report. The live document stays open.                                          |
| `migrate(state, steps)`                                              | A transformed snapshot. Call `import_state` separately to apply it.                   |

Read [saving and restoring](./state.md) before writing an array patch or changing the schema version.

## Runtime

`Runtime(path=None)` creates one Wasmtime store and loads the wheel's module unless you pass a path. Give the store one owner. Use a separate runtime for independent threads.

| Call                 | Result                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------- |
| `calculate(request)` | Send UTF-8 JSON bytes and receive a dictionary. Check `ok` before reading `values` and `errors`.        |
| `session()`          | Use `with runtime.session() as send:` and call `send(command_bytes)` for each command in order.         |
| `close()`            | Release the store. Exit the session contexts before closing their runtime. `closed` reports its status. |

See the [JSON protocol](../../../docs/BLOOD-ABI.md) for request shapes and byte limits.

## State transitions

Use a `StateTransition` dictionary such as `plan = {"updates": {"count": "next"}, "condition": "can"}`. With `next` defined as `count + 1`, `engine.preview_transition(plan)` previews the increment and `engine.transition(plan)` commits it. Both return a `ChangeSet` or `None` for a false guard. `engine.repeat(plan, 5)` returns the number of completed steps. On failure, inspect `TransitionRepeatError.executed_count` and `__cause__`.

Each update maps a destination input to a source field. The engine reads all sources before writing, then validates destinations and any extra paths in `validate`. A rejected step leaves earlier commits intact. See the [counter example](./transactions.md#state-transitions).
