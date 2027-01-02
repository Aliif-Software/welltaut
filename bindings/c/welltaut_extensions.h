#ifndef WELLTAUT_EXTENSIONS_H
#define WELLTAUT_EXTENSIONS_H

#include <stddef.h>
#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Single owner per engine. JSON arguments and callback inputs are borrowed
 * and read-only. Successful JSON returns to callers are owned and must be
 * released with wt_json_release(). NULL reports an error except for a field
 * whose JSON value is null or missing. Use wt_view_cell to distinguish. */
/* Opaque JSON values. The optional implementation uses json-c internally.
 * JSON null is represented by NULL. The parse result distinguishes bad input.
 * Text and members are borrowed. Retain a member before keeping it. */
typedef struct json_object wt_json;
bool wt_json_parse(const char *text, wt_json **out);
const char *wt_json_text(wt_json *value);
bool wt_json_member(const wt_json *value, const char *name, wt_json **out);
bool wt_json_item(const wt_json *array, size_t index, wt_json **out);
/* Typed access never coerces booleans or numeric strings. String data is
 * borrowed. For embedded zero bytes use the optional length in bytes. */
const char *wt_json_get_string(wt_json *value, size_t *length);
bool wt_json_get_number(const wt_json *value, double *out);
bool wt_json_get_boolean(const wt_json *value, bool *out);
/* Constructors return an owned value, or NULL on failure. Use NULL directly
 * for JSON null. Numbers must be finite. The length form copies UTF-8 bytes
 * including embedded zeros. The other string form expects a C string. */
wt_json *wt_json_new_number(double number);
wt_json *wt_json_new_boolean(bool value);
wt_json *wt_json_new_string(const char *text);
wt_json *wt_json_new_string_len(const char *text, size_t length);

/* Containers retain their elements, including nested arrays and objects.
 * The input array is borrowed for the call. Use (NULL, 0) for an empty
 * container. Keys are copied C strings. The last value for a key wins. */
typedef struct { const char *key; wt_json *value; } wt_json_entry;
wt_json *wt_json_new_array(wt_json *const *items, size_t count);
wt_json *wt_json_new_object(const wt_json_entry *entries, size_t count);

wt_json *wt_json_retain(wt_json *value);
void wt_json_release(wt_json *value);

typedef struct wt_engine wt_engine;
typedef struct wt_view wt_view;
typedef struct wt_commands wt_commands;

wt_engine *wt_engine_create(void);
bool wt_engine_destroy(wt_engine *engine);
uint64_t wt_engine_revision(const wt_engine *engine);
const wt_view *wt_engine_view(const wt_engine *engine);
/* Borrowed until the next operation. A successful operation clears the error. */
const char *wt_engine_error_code(const wt_engine *engine);
const wt_json *wt_engine_error(const wt_engine *engine);

/* Invoked for failed operations and named validator failures, on the owner
 * thread. The callback may inspect the code and path until it returns. */
typedef void (*wt_error_handler)(void *user, const char *code, const char *path);
bool wt_engine_set_error_handler(wt_engine *engine, wt_error_handler report, void *user);

bool wt_view_is_compiled(const wt_view *view);
/* The cell contains exists, visible and optionally value (including null) or error. */
wt_json *wt_view_cell(const wt_view *view, const char *path);
wt_json *wt_view_value(const wt_view *view, const char *path);
wt_json *wt_view_explain(const wt_view *view, const char *path);
bool wt_view_is_visible(const wt_view *view, const char *path);
/* Returns numeric and presentation arrays of stable {key,index} pairs. */
wt_json *wt_view_rows(const wt_view *view, const char *path);

/* A function transfers one reference in its value answer. A failure becomes
 * a field diagnostic, while an abort rolls back the enclosing command. */
typedef enum { WT_VALUE, WT_DIAGNOSTIC, WT_ABORT } wt_answer_kind;
typedef struct {
    wt_answer_kind kind;
    wt_json *value;
    const char *code;
    const char *message;
} wt_answer;
typedef wt_answer (*wt_function)(void *user, wt_json *arguments);
/* Use -1 for an unbounded maximum. Register before the first successful compile. */
bool wt_engine_register_function(wt_engine *engine, const char *name, int minimum, int maximum,
                                 wt_function evaluate, void *user);

typedef enum { WT_INVALID, WT_VALID, WT_VALIDATOR_ERROR } wt_verdict;
typedef wt_verdict (*wt_validator)(void *user, const wt_view *view, const char *path, wt_json *value);
bool wt_engine_register_validator(wt_engine *engine, const char *name, wt_validator validate, void *user);
wt_json *wt_engine_validate(wt_engine *engine, const char *path);
wt_json *wt_engine_validate_value(wt_engine *engine, const char *path, wt_json *value);
wt_json *wt_engine_validation_status(wt_engine *engine, wt_json *query);

/* Schedule work in start and return true. Complete or cancel later on the
 * engine's owner thread. A hidden field issues ticket 0 and calls no handler.
 * Checks for a field run in registration order. Resolve with a JSON array
 * of strings. A reply with pending:true has scheduled the next callback with
 * its own ticket. Only accepted:true carries a completed validation result.
 * Cancel stops the chain. Unregister retires all checks for this field. */
typedef bool (*wt_async_validator)(void *user, const wt_view *view, const char *path,
                                   wt_json *value, uint64_t ticket);
bool wt_engine_register_async_validator(wt_engine *engine, const char *path, wt_async_validator start, void *user);
bool wt_engine_unregister_async_validator(wt_engine *engine, const char *path);
bool wt_engine_validate_async(wt_engine *engine, const char *path, wt_json *value, uint64_t *ticket);
wt_json *wt_engine_resolve_async(wt_engine *engine, uint64_t ticket, wt_json *errors);
bool wt_engine_cancel_async(wt_engine *engine, uint64_t ticket);

/* Hooks are optional. The engine copies the table. Keep user data alive
 * through on_destroy. Returning false cancels init or the entire transaction. */
typedef struct {
    void *user;
    bool (*init)(void *user, const wt_view *view);
    void (*on_compile)(void *user, const wt_view *view, wt_json *schema);
    bool (*derive_commands)(void *user, const wt_view *view, wt_json *command, wt_commands *derived);
    void (*after_transaction)(void *user, const wt_view *view, wt_json *change);
    void (*on_destroy)(void *user);
} wt_plugin;

bool wt_engine_register_plugin(wt_engine *engine, const wt_plugin *plugin);
/* These helpers retain the borrowed command or value until the callback returns. */
bool wt_derive(wt_commands *derived, wt_json *command);
bool wt_derive_set(wt_commands *derived, const char *path, wt_json *value);

typedef void (*wt_listener)(void *user, wt_json *change);
uint64_t wt_engine_subscribe(wt_engine *engine, wt_listener listener, void *user);
bool wt_engine_unsubscribe(wt_engine *engine, uint64_t subscription);

wt_json *wt_engine_compile(wt_engine *engine, wt_json *schema, wt_json *options);
/* Command constructors return owned JSON objects. Payloads are borrowed. */
wt_json *wt_command_set(const char *path, wt_json *value);
wt_json *wt_command_delete(const char *path);
wt_json *wt_command_reset(const char *path, bool subtree, bool erase);
wt_json *wt_command_patch_metadata(const char *path, wt_json *patch, wt_json *unset);
wt_json *wt_command_append(const char *path, wt_json *fields);
wt_json *wt_command_remove(const char *path, uint64_t index);
wt_json *wt_command_remove_key(const char *path, const char *key);
wt_json *wt_command_move(const char *path, const char *key, uint64_t position);
wt_json *wt_engine_dispatch(wt_engine *engine, wt_json *command);

wt_json *wt_engine_execute(wt_engine *engine, wt_json *commands);
wt_json *wt_engine_preview(wt_engine *engine, wt_json *commands);
/* A false condition succeeds with *change == NULL. Release a non-null
 * change with wt_json_release. Repeat reports committed steps even on failure. */
bool wt_engine_preview_transition(wt_engine *engine, wt_json *plan, wt_json **change);
bool wt_engine_transition(wt_engine *engine, wt_json *plan, wt_json **change);
bool wt_engine_repeat(wt_engine *engine, wt_json *plan, size_t limit, size_t *executed);
/* The callback's view and change are borrowed for this call only. */
typedef bool (*wt_projection)(void *user, const wt_view *view, wt_json *change);
bool wt_engine_with_preview(wt_engine *engine, wt_json *commands, wt_projection project, void *user);
wt_json *wt_engine_set(wt_engine *engine, const char *path, wt_json *value);
wt_json *wt_engine_undo(wt_engine *engine);
wt_json *wt_engine_redo(wt_engine *engine);
wt_json *wt_engine_export(wt_engine *engine);
wt_json *wt_engine_import(wt_engine *engine, wt_json *state);
wt_json *wt_engine_import_with_options(wt_engine *engine, wt_json *state, wt_json *options);
wt_json *wt_engine_lint(wt_engine *engine, wt_json *schema, wt_json *options);
wt_json *wt_engine_migrate(wt_engine *engine, wt_json *state, wt_json *steps);
wt_json *wt_engine_export_structured(wt_engine *engine, wt_json *options);
wt_json *wt_engine_import_structured(wt_engine *engine, wt_json *data, const char *mode, bool apply_defaults);

#ifdef __cplusplus
}
#endif
#endif
