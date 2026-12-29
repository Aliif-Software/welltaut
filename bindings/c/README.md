# WellTaut C extensions

Use `welltaut_extensions.h` to add functions, validators, plugins and listeners to a native engine. This optional C11 layer uses json-c for values and calls the versioned `welltaut.h` interface. Programs using the raw ABI can continue to link only `welltaut.native`.

## Build the example

Run from the extracted SDK with the json-c development files installed. On macOS with Homebrew, use the following commands.

```sh
JSON_C_PREFIX="$(brew --prefix json-c)"
cc -std=c11 -I. -Ibindings/c -I"$JSON_C_PREFIX/include" \
  examples/blood/extensions.c bindings/c/*.c -L"$JSON_C_PREFIX/lib" -ljson-c \
  ./welltaut.native -Wl,-rpath,@loader_path -o extensions
./extensions examples/blood/extensions.json
```

On Linux, use a matching Linux build of the native library and the system include and library paths.

```sh
cc -std=c11 -I. -Ibindings/c examples/blood/extensions.c bindings/c/*.c \
  -ljson-c ./welltaut.native -Wl,-rpath,'$ORIGIN' -o extensions
./extensions examples/blood/extensions.json
```

The example starts at 4, previews 23, commits 19 and rejects a derived write to a computed field. It also checks a visible candidate and suppresses remote work while the field is hidden.

## Add a function

```c
#include "welltaut_extensions.h"

static wt_answer twice(void *user, json_object *args) {
    (void)user;
    double n = json_object_get_double(json_object_array_get_idx(args, 0));
    return (wt_answer){ .kind = WT_VALUE, .value = json_object_new_double(n * 2) };
}

bool install(wt_engine *engine) {
    return wt_engine_register_function(engine, "TWICE", 1, 1, twice, NULL);
}
```

Create the engine with `wt_engine_create`. Register calculation functions before the first successful `wt_engine_compile`. Specify minimum and maximum argument counts or use `-1` for an unbounded maximum. A `WT_VALUE` answer transfers one reference to the engine. A `WT_DIAGNOSTIC` answer includes a code and message for the field. `WT_ABORT` rejects the operation.

## Attach callbacks

- `wt_engine_register_validator` installs a predicate by rule name. Return `WT_VALID`, `WT_INVALID` or `WT_VALIDATOR_ERROR`. Use `wt_engine_validate` for a stored field or `wt_engine_validate_value` for an explicit candidate. `wt_engine_validation_status` includes pending and resolved remote checks.
- Fill in the hooks you need on a zero-initialized `wt_plugin`. `wt_engine_register_plugin` copies the table and calls `init`. An identical table with the same user pointer registers once. `on_compile` receives the schema. `after_transaction` observes each published change. `on_destroy` runs in reverse order for successfully installed plugins.
- A `derive_commands` callback receives a read-only `wt_view` of the staged edit. Use `wt_view_rows` to read stable keys and indices in numeric and presentation order. Call `wt_derive` or `wt_derive_set` to enqueue changes. Return false to reject the transaction. Blood visits descendants before siblings and bounds each batch at 10 levels and 256 derived commands. `wt_engine_preview` discards the stage. `wt_engine_execute` and `wt_engine_set` publish on success.
- `wt_engine_subscribe` returns a nonzero subscription ID on success. `wt_engine_unsubscribe` is safe inside a listener. A listener attached during notification starts receiving changes at the next publication. Avoid nested writes and destruction from callbacks.
- Use `wt_engine_export` and `wt_engine_import` for V2 snapshots. `wt_engine_undo` and `wt_engine_redo` use the live session history. The application owns callback code and user data.

## Schedule remote work

Call `wt_engine_register_async_validator` for each check on a path. Checks run in registration order. `wt_engine_validate_async` returns false on failure. A successful call with ticket zero means no work started. Each start callback must schedule its work, retain the ticket and return. Returning false aborts the chain.

On the engine's owner thread, call `wt_engine_resolve_async` with the callback's ticket and a JSON array of message strings. An empty array means success. A `pending` reply means the next callback has started with its own ticket. Read `result` only when `accepted` is true. Late or duplicate tickets are ignored. `wt_engine_cancel_async` stops a chain by its current ticket. `wt_engine_unregister_async_validator` retires all registrations on a path and invalidates its pending check.

## Ownership

Keep the engine on one thread. Stop or detach outstanding application work before `wt_engine_destroy`. After destruction no callback, view or ticket may be used with the engine.

JSON arguments and callback inputs are borrowed and read-only. Retain a reference with `json_object_get` to use an input after return. Release each owned JSON result with `json_object_put`. `wt_view_value` can return `NULL` for a missing or null field. Use `wt_view_explain` to distinguish these cases. `wt_engine_error` and `wt_engine_error_code` are borrowed. Read them immediately after a failure. A transport failure closes the session because a write may already have committed.
