#ifndef WELLTAUT_EXTENSIONS_H
#define WELLTAUT_EXTENSIONS_H

#include <json-c/json.h>
#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Single owner per engine. JSON arguments and callback inputs are borrowed
 * and read-only. Successful JSON returns to callers are owned and must be
 * released with json_object_put(). NULL reports an error except for a field
 * whose JSON value is null or missing. Use wt_view_explain to distinguish. */
typedef struct wt_engine wt_engine;
typedef struct wt_view wt_view;
typedef struct wt_commands wt_commands;

wt_engine *wt_engine_create(void);
bool wt_engine_destroy(wt_engine *engine);
uint64_t wt_engine_revision(const wt_engine *engine);
const wt_view *wt_engine_view(const wt_engine *engine);
/* Borrowed until the next operation. A successful operation clears the error. */
const char *wt_engine_error_code(const wt_engine *engine);
const json_object *wt_engine_error(const wt_engine *engine);

bool wt_view_is_compiled(const wt_view *view);
json_object *wt_view_value(const wt_view *view, const char *path);
json_object *wt_view_explain(const wt_view *view, const char *path);
bool wt_view_is_visible(const wt_view *view, const char *path);
/* Returns numeric and presentation arrays of stable {key,index} pairs. */
json_object *wt_view_rows(const wt_view *view, const char *path);

/* A function transfers one reference in its value answer. A failure becomes
 * a field diagnostic, while an abort rolls back the enclosing command. */
typedef enum { WT_VALUE, WT_DIAGNOSTIC, WT_ABORT } wt_answer_kind;
typedef struct {
    wt_answer_kind kind;
    json_object *value;
    const char *code;
    const char *message;
} wt_answer;
typedef wt_answer (*wt_function)(void *user, json_object *arguments);
/* Use -1 for an unbounded maximum. Register before the first successful compile. */
bool wt_engine_register_function(wt_engine *engine, const char *name, int minimum, int maximum,
                                 wt_function evaluate, void *user);

typedef enum { WT_INVALID, WT_VALID, WT_VALIDATOR_ERROR } wt_verdict;
typedef wt_verdict (*wt_validator)(void *user, const wt_view *view, const char *path, json_object *value);
bool wt_engine_register_validator(wt_engine *engine, const char *name, wt_validator validate, void *user);
json_object *wt_engine_validate(wt_engine *engine, const char *path);
json_object *wt_engine_validate_value(wt_engine *engine, const char *path, json_object *value);
json_object *wt_engine_validation_status(wt_engine *engine, json_object *query);

/* Schedule work in start and return true. Complete or cancel later on the
 * engine's owner thread. A hidden field issues ticket 0 and calls no handler.
 * Checks for a field run in registration order. Resolve with a JSON array
 * of strings. A reply with pending:true has scheduled the next callback with
 * its own ticket. Only accepted:true carries a completed validation result.
 * Cancel stops the chain. Unregister retires all checks for this field. */
typedef bool (*wt_async_validator)(void *user, const wt_view *view, const char *path,
                                   json_object *value, uint64_t ticket);
bool wt_engine_register_async_validator(wt_engine *engine, const char *path, wt_async_validator start, void *user);
bool wt_engine_unregister_async_validator(wt_engine *engine, const char *path);
bool wt_engine_validate_async(wt_engine *engine, const char *path, json_object *value, uint64_t *ticket);
json_object *wt_engine_resolve_async(wt_engine *engine, uint64_t ticket, json_object *errors);
bool wt_engine_cancel_async(wt_engine *engine, uint64_t ticket);

/* Hooks are optional. The engine copies the table. Keep user data alive
 * through on_destroy. Returning false cancels init or the entire transaction. */
typedef struct {
    void *user;
    bool (*init)(void *user, const wt_view *view);
    void (*on_compile)(void *user, const wt_view *view, json_object *schema);
    bool (*derive_commands)(void *user, const wt_view *view, json_object *command, wt_commands *derived);
    void (*after_transaction)(void *user, const wt_view *view, json_object *change);
    void (*on_destroy)(void *user);
} wt_plugin;

bool wt_engine_register_plugin(wt_engine *engine, const wt_plugin *plugin);
/* These helpers retain the borrowed command or value until the callback returns. */
bool wt_derive(wt_commands *derived, json_object *command);
bool wt_derive_set(wt_commands *derived, const char *path, json_object *value);

typedef void (*wt_listener)(void *user, json_object *change);
uint64_t wt_engine_subscribe(wt_engine *engine, wt_listener listener, void *user);
bool wt_engine_unsubscribe(wt_engine *engine, uint64_t subscription);

json_object *wt_engine_compile(wt_engine *engine, json_object *schema, json_object *options);
json_object *wt_engine_execute(wt_engine *engine, json_object *commands);
json_object *wt_engine_preview(wt_engine *engine, json_object *commands);
json_object *wt_engine_set(wt_engine *engine, const char *path, json_object *value);
json_object *wt_engine_undo(wt_engine *engine);
json_object *wt_engine_redo(wt_engine *engine);
json_object *wt_engine_export(wt_engine *engine);
json_object *wt_engine_import(wt_engine *engine, json_object *state);

#ifdef __cplusplus
}
#endif
#endif
