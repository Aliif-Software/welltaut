# WellTaut for C

WellTaut is a deterministic calculation and rules engine for forms, quotes, and APIs. Define calculations, validation, and field visibility once, and the engine tracks dependencies, recalculates only affected rules, preserves exact decimal arithmetic, and supports previews, undo/redo, and atomic rollback without `eval`.

This binding exposes the native WellTaut library to C11 applications and other FFI hosts. Use `welltaut_extensions.h` to add functions, validators, plugins and listeners to a native engine. The C11 header uses opaque `wt_json *` values and requires only standard headers. The implementation links json-c and the versioned `welltaut.h` interface. Include `<json-c/json.h>` if you want direct access to the backend's constructors and accessors. Programs using the raw ABI can continue to link only `welltaut.native`.

## Calculate an invoice

Save this program as `invoice.c` in the extracted SDK. It reads the computed total from each reply. The decimal string belongs to the reply, so print it before releasing the reply.

```c
#include "welltaut_extensions.h"
#include <stdio.h>

static bool print_total(wt_json *reply) {
    wt_json *values, *total;
    const char *text = NULL;
    if (reply && wt_json_member(reply, "values", &values) &&
        wt_json_member(values, "total", &total))
        text = wt_json_get_string(total, NULL);
    bool ok = text && puts(text) >= 0;
    wt_json_release(reply);
    return ok;
}

int main(void) {
    const char *fields =
        "{\"price\":{\"value\":\"12.49\",\"precision\":\"DECIMAL\"},"
        "\"qty\":{\"value\":2},\"total\":{\"rule\":\"price * qty\"}}";
    wt_engine *engine = wt_engine_create();
    if (!engine) return 1;
    wt_json *schema = NULL;
    wt_json *qty = wt_json_new_number(3);
    bool ok = qty && wt_json_parse(fields, &schema) &&
              print_total(wt_engine_compile(engine, schema, NULL)) &&
              print_total(wt_engine_set(engine, "qty", qty));
    wt_json_release(qty);
    wt_json_release(schema);
    wt_engine_destroy(engine);
    return ok ? 0 : 1;
}
```

## Build the example

Run from the extracted SDK with the json-c development files installed. On macOS with Homebrew, use the following commands.

```sh
JSON_C_PREFIX="$(brew --prefix json-c)"
cc -std=c11 -I. -Ibindings/c -I"$JSON_C_PREFIX/include" \
  invoice.c bindings/c/*.c -L"$JSON_C_PREFIX/lib" -ljson-c \
  ./welltaut.native -Wl,-rpath,@loader_path -o invoice
./invoice
```

On Linux, use a matching Linux build of the native library and the system include and library paths.

```sh
cc -std=c11 -I. -Ibindings/c invoice.c bindings/c/*.c \
  -ljson-c ./welltaut.native -Wl,-rpath,'$ORIGIN' -o invoice
./invoice
```

The program prints `24.98` and `37.47`. Use `wt_engine_error_code(engine)` after a rejected operation and before the next engine call.

For the pricing plugin, replace `invoice.c` with `examples/blood/extensions.c` and `-o invoice` with `-o extensions`. Run `./extensions examples/blood/extensions.json`. This example starts at 4, previews 23, commits 19 and rejects a derived write to a computed field. It also checks a visible candidate and suppresses remote work while the field is hidden.

## Add a function

```c
#include "welltaut_extensions.h"

static wt_answer twice(void *user, wt_json *args) {
    (void)user;
    wt_json *arg;
    double n;
    if (!wt_json_item(args, 0, &arg) || !wt_json_get_number(arg, &n))
        return (wt_answer){ .kind = WT_DIAGNOSTIC, .code = "NUMBER", .message = "Expected a number" };
    wt_json *result = wt_json_new_number(n * 2);
    if (!result) return (wt_answer){ .kind = WT_ABORT };
    return (wt_answer){ .kind = WT_VALUE, .value = result };
}

bool install(wt_engine *engine) {
    return wt_engine_register_function(engine, "TWICE", 1, 1, twice, NULL);
}
```

Create the engine with `wt_engine_create`. Register calculation functions before the first successful `wt_engine_compile`. Specify minimum and maximum argument counts or use `-1` for an unbounded maximum. A `WT_VALUE` answer transfers one reference to the engine. A `WT_DIAGNOSTIC` answer includes a code and message for the field. `WT_ABORT` rejects the operation.

## Construct JSON values

Use `wt_json_new_number`, `wt_json_new_boolean` and `wt_json_new_string` for scalars. Use `wt_json_new_string_len` to include embedded zero bytes. Pass `NULL` for a JSON null. Check constructor results first so an allocation failure cannot silently become a null member.

```c
#include "welltaut_extensions.h"

wt_json *make_options(void) {
    wt_json *mode = wt_json_new_string("patch");
    wt_json *defaults = wt_json_new_boolean(true);
    wt_json_entry fields[] = {{"mode", mode}, {"applyDefaults", defaults}};
    wt_json *options = mode && defaults ? wt_json_new_object(fields, 2) : NULL;
    wt_json_release(mode);
    wt_json_release(defaults);
    return options;
}
```

The caller owns the returned reference. `wt_json_new_object` copies keys and retains values. Duplicate keys take the last value. `wt_json_new_array(items, count)` retains its elements in order. Both constructors accept `(NULL, 0)` for an empty container. The caller keeps ownership of every supplied reference, even if construction fails.

## Attach callbacks

- `wt_engine_register_validator` installs a predicate by rule name. Return `WT_VALID`, `WT_INVALID` or `WT_VALIDATOR_ERROR`. Use `wt_engine_validate` for a stored field or `wt_engine_validate_value` for an explicit candidate. `wt_engine_validation_status` includes pending and resolved remote checks.
- Fill in the hooks you need on a zero-initialized `wt_plugin`. `wt_engine_register_plugin` copies the table and calls `init`. An identical table with the same user pointer registers once. `on_compile` receives the schema. `after_transaction` observes each published change. `on_destroy` runs in reverse order for successfully installed plugins.
- A `derive_commands` callback receives a read-only `wt_view` of the staged edit. Use `wt_view_rows` to read stable keys and indices in numeric and presentation order. Call `wt_derive` or `wt_derive_set` to enqueue changes. Return false to reject the transaction. Blood visits descendants before siblings and bounds each batch at 10 levels and 256 derived commands. `wt_engine_preview` discards the stage. `wt_engine_execute` and `wt_engine_set` publish on success.
- `wt_engine_subscribe` returns a nonzero subscription ID on success. `wt_engine_unsubscribe` is safe inside a listener. A listener attached during notification starts receiving changes at the next publication. Avoid nested writes and destruction from callbacks.
- Use `wt_engine_export` and `wt_engine_import` for V2 snapshots. `wt_engine_undo` and `wt_engine_redo` use the live session history. The application owns callback code and user data.

## Inspect and exchange data

- `wt_view_cell` returns `exists` and `visible` with an optional `value` or `error`. An unknown path defaults to visible. Test `exists` before treating the path as a declaration. `wt_json_member(cell, "value", &value)` returns true for an explicit null even though `value` is `NULL`. Use `wt_view_explain` for dependency details.
- The `wt_command_*` helpers build set, delete, reset, metadata and row commands. Use `wt_engine_dispatch` for a single command. `wt_engine_with_preview` calls a synchronous projection with a temporary view and proposed changes. Keep the projection's result in user data. The engine discards the stage when the projection returns.
- `wt_engine_lint` checks declarations and `wt_engine_migrate` transforms snapshots. `wt_engine_import_with_options` accepts `applyDefaults` and `allowSchemaVersionMismatch`. `wt_engine_import_structured` accepts `"patch"` or `"replace"` and applies plugin derivations in the same transaction. For `wt_engine_export_structured` use `includeComputed` and `leafPaths` to control projection.
- Install a `wt_error_handler` with `wt_engine_set_error_handler` to observe operation failures and `WT_VALIDATOR_ERROR`. Copy the supplied code and path if needed after the callback. Keep the handler free of engine writes.

## Schedule remote work

Call `wt_engine_register_async_validator` for each check on a path. Checks run in registration order. `wt_engine_validate_async` returns false on failure. A successful call with ticket zero means no work started. Each start callback must schedule its work, retain the ticket and return. Returning false aborts the chain.

On the engine's owner thread, call `wt_engine_resolve_async` with the callback's ticket and a JSON array of message strings. An empty array means success. A `pending` reply means the next callback has started with its own ticket. Read `result` only when `accepted` is true. Late or duplicate tickets are ignored. `wt_engine_cancel_async` stops a chain by its current ticket. `wt_engine_unregister_async_validator` retires all registrations on a path and invalidates its pending check.

## Ownership

Keep the engine on one thread. Stop or detach outstanding application work before `wt_engine_destroy`. After destruction no callback, view or ticket may be used with the engine.

JSON arguments and callback inputs are borrowed and read-only. Use `wt_json_parse` for input and `wt_json_text` for a borrowed serialization. Retain a reference with `wt_json_retain` to use an input after return. Release each owned JSON result with `wt_json_release`. `wt_view_value` can return `NULL` for a missing or null field. Use `wt_view_cell` to distinguish these cases. `wt_engine_error` and `wt_engine_error_code` are borrowed. Read them immediately after a failure. A transport failure closes the session because a write may already have committed.

## State transitions

Pass a borrowed JSON plan such as `{"updates":{"count":"next"},"condition":"can"}` to `wt_engine_preview_transition(engine, plan, &change)` or `wt_engine_transition(engine, plan, &change)`. Both return true on success. A false guard sets `change` to NULL. Release a non-null reply with `wt_json_release`. Use `size_t executed` with `wt_engine_repeat(engine, plan, 5, &executed)`. On a failed step the function returns false and preserves the count of completed steps. Read `wt_engine_error_code(engine)` for the failure.

Each update maps a destination input to a source field. The engine reads all sources before writing, then validates destinations and any extra paths in `validate`. A rejected step leaves earlier commits intact.
