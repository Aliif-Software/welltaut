# C API

Include `welltaut_extensions.h` and link the C11 extension sources, json-c and the native library. See the [build commands](../../../bindings/c/README.md#build-the-example). The lower-level [JSON protocol](../../../docs/BLOOD-ABI.md) uses `welltaut.h` directly.

## Ownership

An engine has one owner thread. Function arguments, callback inputs and views are borrowed. Treat the JSON they reference as read-only. Release each owned `wt_json *` with `wt_json_release`. Retain borrowed data before keeping it past its owner.

| Call                                                | Result                                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `wt_engine_create()`                                | An owned `wt_engine *`, or `NULL` on failure.                                                     |
| `wt_engine_compile(engine, schema, options)`        | An owned compile reply. Pass `NULL` for default options.                                          |
| `wt_engine_revision(engine)`                        | The committed revision as a `uint64_t`.                                                           |
| `wt_engine_view(engine)`                            | A borrowed `const wt_view *`.                                                                     |
| `wt_engine_error_code(engine)`                      | Borrowed error code until the next operation.                                                     |
| `wt_engine_error(engine)`                           | Borrowed JSON diagnostic until the next operation.                                                |
| `wt_engine_set_error_handler(engine, report, user)` | Observe failures on the owner thread. Copy the code and path if needed later.                     |
| `wt_engine_destroy(engine)`                         | Tear down plugins and release the engine. Stop application work that might use its handles first. |

A failed engine operation returns `false` or `NULL`. Read the error immediately. A successful operation can still leave individual fields with errors. For reads, JSON null and a missing value can also return `NULL`.

## Fields and rows

| Call                             | Result                                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `wt_view_is_compiled(view)`      | Whether the view has a compiled document.                                                                                        |
| `wt_view_cell(view, path)`       | Owned object with `exists`, `visible` and optional `value` or `error`. Use `wt_json_member` to check whether `value` is present. |
| `wt_view_value(view, path)`      | Owned value when present. Use a cell to diagnose `NULL`.                                                                         |
| `wt_view_is_visible(view, path)` | Visibility only. An unknown path can be visible.                                                                                 |
| `wt_view_explain(view, path)`    | Owned explanation including the rule and graph connections.                                                                      |
| `wt_view_rows(view, path)`       | Owned object with `numeric` and `presentation` arrays of `{key,index}` entries. Keep it alive while reading borrowed keys.       |

## Transactions

The input commands are borrowed. Release the input and the result separately. `wt_engine_with_preview` returns a boolean. The other calls in this table return owned replies.

| Call                                                      | Effect                                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `wt_engine_set(engine, path, value)`                      | Commit one assignment. Use `NULL` for JSON null.                                           |
| `wt_engine_dispatch(engine, command)`                     | Commit a single command object.                                                            |
| `wt_engine_execute(engine, commands)`                     | Apply an array of commands atomically.                                                     |
| `wt_engine_preview(engine, commands)`                     | Calculate the changes and discard the edit.                                                |
| `wt_engine_with_preview(engine, commands, project, user)` | Read a staged view and change during `project(user, view, change)`. Both expire on return. |
| `wt_engine_undo(engine)`                                  | Restore the previous history entry.                                                        |
| `wt_engine_redo(engine)`                                  | Reapply the next history entry.                                                            |

See the [preview and undo program](./transactions.md) for the lifetime of the input, staged view and replies.

## Command constructors

Each successful constructor returns an owned `wt_json *`. The command retains any values it needs. Use an array of commands for a batch.

| Constructor                                     | Meaning                                                                                      |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `wt_command_set(path, value)`                   | Assign a value.                                                                              |
| `wt_command_delete(path)`                       | Remove a stored value.                                                                       |
| `wt_command_reset(path, subtree, erase)`        | Restore defaults or erase values when `erase` is true. Set `subtree` to include descendants. |
| `wt_command_patch_metadata(path, patch, unset)` | Update metadata. List removed keys in the `unset` array.                                     |
| `wt_command_append(path, fields)`               | Append a row with initial inputs.                                                            |
| `wt_command_remove(path, index)`                | Remove the row at a numeric slot.                                                            |
| `wt_command_remove_key(path, key)`              | Remove by stable key. Use this form after [sorting](./collections.md).                       |
| `wt_command_move(path, key, position)`          | Move a key to a zero-based display position.                                                 |

## Functions, plugins and events

Keep callback data alive through its last use. A plugin can release its user data in `on_destroy`. The engine copies the `wt_plugin` table.

| Call                                                                          | Contract                                                                                    |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `wt_engine_register_function(engine, name, minimum, maximum, evaluate, user)` | Register before compilation. Set `maximum` to `-1` for an unbounded argument count.         |
| `wt_engine_register_plugin(engine, plugin)`                                   | Attach a hook table. Initialize unused hooks to zero.                                       |
| `wt_derive(derived, command)`                                                 | Queue a command inside `derive_commands`. Return false on failure to abort the transaction. |
| `wt_derive_set(derived, path, value)`                                         | Queue one assignment using a borrowed value.                                                |
| `wt_engine_subscribe(engine, listener, user)`                                 | Receive a borrowed change after each commit. Returns a nonzero subscription ID on success.  |
| `wt_engine_unsubscribe(engine, subscription)`                                 | Remove a listener by ID. A listener can remove itself.                                      |

A `wt_function` receives a borrowed argument array. Return a `wt_answer` with `WT_VALUE` to transfer one owned result, `WT_DIAGNOSTIC` for a field error or `WT_ABORT` to roll back. See the [function example](./extensions.md).

## Validation and async tickets

| Call                                                            | Behavior                                                                                |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `wt_engine_register_validator(engine, name, validate, user)`    | Install a predicate returning `WT_VALID`, `WT_INVALID` or `WT_VALIDATOR_ERROR`.         |
| `wt_engine_validate(engine, path)`                              | Check the stored field. Returns owned JSON.                                             |
| `wt_engine_validate_value(engine, path, value)`                 | Check a candidate. Returns owned JSON and leaves the field unchanged.                   |
| `wt_engine_validation_status(engine, query)`                    | Get owned status for the requested scope, including pending checks.                     |
| `wt_engine_register_async_validator(engine, path, start, user)` | Add a check to the path's chain. Schedule work inside `start` and return.               |
| `wt_engine_validate_async(engine, path, value, &ticket)`        | Return false on failure. A successful start with ticket zero scheduled no work.         |
| `wt_engine_resolve_async(engine, ticket, errors)`               | Supply a JSON array of strings. Read the owned reply's `pending` and `accepted` fields. |
| `wt_engine_cancel_async(engine, ticket)`                        | Stop the chain by its current ticket.                                                   |
| `wt_engine_unregister_async_validator(engine, path)`            | Retire the path's registrations and pending check.                                      |

Complete work on the engine's owner thread. A pending reply means the next callback has its own ticket. Only read `result` when `accepted` is true. See [scheduling remote work](../../../bindings/c/README.md#schedule-remote-work).

## State and schemas

These functions return owned JSON. Use a [V2 snapshot](./state.md) to resume editing and a structured export for application data.

| Call                                                              | Result                                                                        |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `wt_engine_export(engine)`                                        | Snapshot including row identity.                                              |
| `wt_engine_import(engine, state)`                                 | Change from restoring a snapshot.                                             |
| `wt_engine_import_with_options(engine, state, options)`           | Restore with options such as `applyDefaults` or `allowSchemaVersionMismatch`. |
| `wt_engine_export_structured(engine, options)`                    | Nested data. Options include `includeComputed` and `leafPaths`.               |
| `wt_engine_import_structured(engine, data, mode, apply_defaults)` | Apply a `"patch"` or `"replace"` operation.                                   |
| `wt_engine_lint(engine, schema, options)`                         | Lint report for proposed declarations.                                        |
| `wt_engine_migrate(engine, state, steps)`                         | Transformed snapshot. Import it separately to apply the change.               |

## JSON values

Use `NULL` for JSON null. Constructors return owned references. Getter functions borrow data and perform no string or boolean coercion.

| Call                                   | Contract                                                                                           |
| -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `wt_json_parse(text, &out)`            | Check the boolean result. Valid `"null"` succeeds with a null pointer. The parsed value is owned.  |
| `wt_json_text(value)`                  | Borrow a serialized string.                                                                        |
| `wt_json_member(value, name, &out)`    | True if the key exists. The member is borrowed, including a present null.                          |
| `wt_json_item(array, index, &out)`     | True for a valid array slot. The item is borrowed.                                                 |
| `wt_json_get_string(value, &length)`   | Borrow UTF-8 bytes. Pass `NULL` for length only when embedded zero bytes need no special handling. |
| `wt_json_get_number(value, &out)`      | Read a number into a `double`. Read exact decimal results as strings instead.                      |
| `wt_json_get_boolean(value, &out)`     | Read a boolean into a `bool`.                                                                      |
| `wt_json_new_number(number)`           | Create a finite number.                                                                            |
| `wt_json_new_boolean(value)`           | Create a boolean.                                                                                  |
| `wt_json_new_string(text)`             | Copy a zero-terminated string.                                                                     |
| `wt_json_new_string_len(text, length)` | Copy exactly `length` bytes, including embedded zeros.                                             |
| `wt_json_new_array(items, count)`      | Retain each element. Pass `NULL, 0` for an empty array.                                            |
| `wt_json_new_object(entries, count)`   | Copy keys and retain values from `wt_json_entry` pairs. The last value for a key wins.             |
| `wt_json_retain(value)`                | Acquire a reference you can keep.                                                                  |
| `wt_json_release(value)`               | Release an owned reference. Safe for `NULL`.                                                       |

## State transitions

Pass a borrowed JSON plan such as `{"updates":{"count":"next"},"condition":"can"}` to `wt_engine_preview_transition(engine, plan, &change)` or `wt_engine_transition(engine, plan, &change)`. Both return true on success. A false guard sets `change` to NULL. Release a non-null reply with `wt_json_release`. Use `size_t executed` with `wt_engine_repeat(engine, plan, 5, &executed)`. On a failed step the function returns false and preserves the count of completed steps. Read `wt_engine_error_code(engine)` for the failure.

Each update maps a destination input to a source field. The engine reads all sources before writing, then validates destinations and any extra paths in `validate`. A rejected step leaves earlier commits intact. See the [counter example](./transactions.md#state-transitions).
