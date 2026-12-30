/* Exercise the exported interface only. This program links against the extracted SDK. */
#include "welltaut_extensions.h"
#include <json-c/json.h>
#include <assert.h>
#include <stdio.h>
#include <string.h>

typedef struct {
    wt_engine *engine;
    int starts, commits, events, checks, destroys;
    uint64_t subscription;
} probe;

static json_object *get(json_object *record, const char *name) {
    json_object *value = NULL;
    assert(record && json_object_object_get_ex(record, name, &value));
    return value;
}

static void error_is(wt_engine *engine, const char *code) {
    assert(wt_engine_error(engine) && strcmp(wt_engine_error_code(engine), code) == 0);
}

static json_object *set(wt_engine *engine, int quantity) {
    json_object *value = json_object_new_int(quantity);
    json_object *result = wt_engine_set(engine, "qty", value);
    json_object_put(value);
    return result;
}

static wt_answer twice(void *user, json_object *args) {
    (void)user;
    int qty = json_object_get_int(json_object_array_get_idx(args, 0));
    if (qty == 99) return (wt_answer){ .kind = WT_ABORT };
    if (qty < 0) return (wt_answer){ .kind = WT_DIAGNOSTIC, .code = "NEGATIVE", .message = "Expected positive" };
    return (wt_answer){ .kind = WT_VALUE, .value = json_object_new_int(qty * 2) };
}

static wt_verdict check(void *user, const wt_view *view, const char *path, json_object *value) {
    ++((probe *)user)->checks;
    assert(wt_view_is_compiled(view) && strcmp(path, "qty") == 0);
    if (!value) return WT_VALIDATOR_ERROR;
    return json_object_get_int(value) <= 3 ? WT_VALID : WT_INVALID;
}

static bool start(void *user, const wt_view *view) {
    assert(!wt_view_is_compiled(view) && !wt_view_value(view, "qty"));
    if (!user) return false;
    ++((probe *)user)->starts;
    return true;
}

static bool derive(void *user, const wt_view *view, json_object *command, wt_commands *derived) {
    wt_engine *engine = ((probe *)user)->engine;
    assert(wt_view_is_compiled(view));
    switch (json_object_get_int(get(command, "payload"))) {
        case 10:
            assert(!set(engine, 3));
            error_is(engine, "REENTRANT_TRANSACTION");
            assert(!wt_engine_set(engine, NULL, NULL));
            error_is(engine, "REENTRANT_TRANSACTION");
            assert(!wt_engine_register_async_validator(engine, NULL, NULL, NULL));
            error_is(engine, "REENTRANT_TRANSACTION");
            assert(!wt_engine_destroy(engine));
            return false;
        case 11: return wt_derive(derived, command);
        case 12:
            for (int i = 0; i < 256; ++i) assert(wt_derive(derived, command));
            return wt_derive(derived, command);
        default: return true;
    }
}

static void committed(void *user, const wt_view *view, json_object *change) {
    probe *state = user;
    assert(view == wt_engine_view(state->engine));
    assert(wt_engine_revision(state->engine) == json_object_get_uint64(get(change, "revision")));
    ++state->commits;
}

static void unsubscribe(void *user, json_object *change) {
    probe *state = user;
    assert(json_object_get_int(get(get(change, "values"), "line")) == 10);
    assert(wt_engine_unsubscribe(state->engine, state->subscription));
    ++state->events;
}

static void destroy(void *user) {
    probe *state = user;
    assert(state);
    ++state->destroys;
    assert(state->destroys == 2);
}

static void destroy_last(void *user) {
    probe *state = user;
    assert(state);
    ++state->destroys;
    assert(state->destroys == 1);
}

static bool remote(void *user, const wt_view *view, const char *path, json_object *value, uint64_t ticket) {
    assert(wt_view_is_compiled(view) && strcmp(path, "qty") == 0);
    assert(json_object_get_int(value) == 4);
    if (!user) return false;
    *(uint64_t *)user = ticket;
    return true;
}

static void stale(wt_engine *engine, uint64_t ticket, json_object *messages) {
    json_object *reply = wt_engine_resolve_async(engine, ticket, messages);
    assert(!json_object_get_boolean(get(reply, "accepted")));
    assert(!json_object_object_get_ex(reply, "pending", NULL));
    json_object_put(reply);
}

static void async_checks(wt_engine *engine) {
    uint64_t first = 0, second = 0, old, current;
    json_object *value = json_object_new_int(4);
    json_object *a = json_tokener_parse("[\"A\"]");
    json_object *b = json_tokener_parse("[\"B\"]");
    assert(wt_engine_register_async_validator(engine, "qty", remote, &first));
    assert(wt_engine_register_async_validator(engine, "qty", remote, &second));
    assert(wt_engine_validate_async(engine, "qty", value, &old) && old && old == first);
    assert(wt_engine_validate_async(engine, "qty", value, &current) && old != current && current == first);
    stale(engine, old, a);
    assert(!second);
    assert(!wt_engine_resolve_async(engine, first, value));
    error_is(engine, "WT_INVALID_VALIDATION_MESSAGES");
    json_object *bad = json_tokener_parse("[42]");
    assert(!wt_engine_resolve_async(engine, first, bad));
    json_object_put(bad);
    error_is(engine, "WT_INVALID_VALIDATION_MESSAGES");
    json_object *reply = wt_engine_resolve_async(engine, first, a);
    assert(json_object_get_boolean(get(reply, "pending")) && second && second != first);
    json_object_put(reply);
    stale(engine, first, a);
    reply = wt_engine_resolve_async(engine, second, b);
    assert(json_object_get_boolean(get(reply, "accepted")));
    json_object *errors = get(get(reply, "result"), "errors");
    assert(json_object_array_length(errors) == 3);
    assert(strcmp(json_object_get_string(get(json_object_array_get_idx(errors, 1), "message")), "A") == 0);
    assert(strcmp(json_object_get_string(get(json_object_array_get_idx(errors, 2), "message")), "B") == 0);
    json_object_put(reply);
    assert(wt_engine_validate_async(engine, "qty", value, &current));
    assert(wt_engine_cancel_async(engine, current));
    stale(engine, current, a);
    assert(wt_engine_validate_async(engine, "qty", value, &current));
    assert(wt_engine_unregister_async_validator(engine, "qty"));
    stale(engine, current, a);
    assert(wt_engine_register_async_validator(engine, "qty", remote, NULL));
    assert(!wt_engine_validate_async(engine, "qty", value, &current) && !current);
    error_is(engine, "WT_VALIDATION_ABORTED");
    reply = wt_engine_validation_status(engine, NULL);
    assert(json_object_array_length(get(reply, "pendingPaths")) == 0);
    json_object_put(reply);
    json_object_put(a);
    json_object_put(b);
    json_object_put(value);
}

static bool newest_first(void *user, const wt_view *view, json_object *command, wt_commands *derived) {
    (void)user;
    if (strcmp(json_object_get_string(get(command, "type")), "APPEND_ITEM") != 0) return true;
    json_object *rows = wt_view_rows(view, "rows");
    json_object *items = get(rows, "numeric");
    if (json_object_array_length(items) == 2) {
        json_object *key = get(json_object_array_get_idx(items, 1), "key");
        json_object *move = json_tokener_parse("{\"type\":\"MOVE_ITEM\",\"path\":\"rows\",\"toPosition\":0}");
        json_object_object_add(move, "rowKey", json_object_get(key));
        assert(wt_derive(derived, move));
        json_object_put(move);
    }
    json_object_put(rows);
    return true;
}

static void check_rows(void) {
    wt_engine *engine = wt_engine_create();
    assert(engine && wt_engine_register_plugin(engine, &(wt_plugin){ .derive_commands = newest_first }));
    json_object *schema = json_tokener_parse("{\"rows\":{\"collection\":{\"itemSchema\":{}}}}");
    json_object *reply = wt_engine_compile(engine, schema, NULL);
    assert(reply);
    json_object_put(reply);
    json_object_put(schema);
    const wt_view *view = wt_engine_view(engine);
    json_object *commands = json_tokener_parse("[{\"type\":\"APPEND_ITEM\",\"path\":\"rows\"},"
                                               "{\"type\":\"APPEND_ITEM\",\"path\":\"rows\"}]");
    reply = wt_engine_preview(engine, commands);
    assert(reply);
    json_object_put(reply);
    json_object *rows = wt_view_rows(view, "rows");
    assert(json_object_array_length(get(rows, "numeric")) == 0);
    json_object_put(rows);
    reply = wt_engine_execute(engine, commands);
    assert(json_object_array_length(get(reply, "membershipChangedPaths")) == 1);
    json_object_put(reply);
    json_object_put(commands);
    rows = wt_view_rows(view, "rows");
    json_object *numeric = get(rows, "numeric");
    assert(json_object_array_length(numeric) == 2);
    assert(json_object_equal(json_object_array_get_idx(numeric, 1), json_object_array_get_idx(get(rows, "presentation"), 0)));
    json_object_put(wt_engine_undo(engine));
    json_object_put(wt_engine_redo(engine));
    json_object *restored = wt_view_rows(view, "rows");
    assert(json_object_equal(rows, restored));
    json_object_put(restored);
    json_object_put(rows);
    assert(wt_engine_destroy(engine));
}

static void report(void *user, const char *code, const char *path) {
    probe *state = user;
    ++state->events;
    if (strcmp(code, "WT_VALIDATOR_ERROR") == 0) assert(strcmp(path, "qty") == 0);
    else assert(strcmp(code, "WT_INVALID_BATCH") == 0);
    assert(!wt_engine_set(state->engine, NULL, NULL));
    assert(strncmp(code, "WT_", 3) == 0);
}

static void check_errors(void) {
    assert(!wt_engine_view(NULL) && !wt_view_is_compiled(NULL) && !wt_view_cell(NULL, "x"));
    assert(!wt_view_value(NULL, NULL) && !wt_view_is_visible(NULL, NULL) && !wt_view_explain(NULL, NULL));
    assert(!wt_engine_error_code(NULL) && !wt_engine_error(NULL) && !wt_engine_revision(NULL));
    assert(!wt_engine_subscribe(NULL, NULL, NULL) && !wt_engine_unsubscribe(NULL, 42));
    assert(!wt_engine_execute(NULL, NULL) && !wt_engine_set(NULL, NULL, NULL) && !wt_derive(NULL, NULL));
    assert(!wt_engine_validate_async(NULL, NULL, NULL, NULL) && wt_engine_destroy(NULL));
    wt_engine *engine = wt_engine_create();
    assert(engine && !wt_engine_register_function(engine, "TEST", 2, 1, twice, NULL));
    error_is(engine, "WT_INVALID_ARITY");
    assert(!wt_engine_set(engine, NULL, NULL));
    error_is(engine, "WT_INVALID_PATH");
    assert(!wt_engine_validate(engine, NULL));
    error_is(engine, "WT_INVALID_PATH");
    assert(!wt_engine_validate_value(engine, NULL, NULL));
    error_is(engine, "WT_INVALID_PATH");
    assert(!wt_engine_register_plugin(engine, NULL));
    error_is(engine, "WT_INVALID_PLUGIN");
    assert(!wt_engine_register_async_validator(engine, "x", NULL, NULL));
    error_is(engine, "WT_INVALID_CALLBACK");
    assert(!wt_engine_register_validator(engine, "\uFEFF\u2003", check, NULL));
    error_is(engine, "WT_INVALID_VALIDATOR_NAME");
    probe state = { .engine = engine };
    assert(wt_engine_set_error_handler(engine, report, &state));
    assert(!wt_engine_execute(engine, NULL));
    error_is(engine, "WT_INVALID_BATCH");
    assert(wt_engine_register_validator(engine, "\uFEFF\u2003underLimit\u00A0", check, &state));
    json_object *schema = json_object_from_file("examples/blood/extensions.json");
    json_object *reply = wt_engine_compile(engine, schema, NULL);
    assert(reply);
    json_object_put(reply);
    json_object_put(schema);
    reply = wt_engine_validate_value(engine, "qty", NULL);
    assert(reply && state.events == 2 && state.checks == 1 && !wt_engine_error_code(engine));
    json_object_put(reply);
    assert(wt_engine_destroy(engine));
}

enum { FIELD_COUNT = 64, LISTENER_COUNT = 256 };

typedef struct {
    wt_engine *engine;
    uint64_t self, next, ids[LISTENER_COUNT];
    int calls;
} listeners;

static void count_change(void *user, json_object *change) {
    (void)change;
    ++((listeners *)user)->calls;
}

static void replace_listeners(void *user, json_object *change) {
    (void)change;
    listeners *state = user;
    assert(wt_engine_unsubscribe(state->engine, state->self));
    assert(wt_engine_unsubscribe(state->engine, state->next));
    // Force growth from inside notification. Added listeners start next time.
    for (int i = 0; i < LISTENER_COUNT; ++i) {
        state->ids[i] = wt_engine_subscribe(state->engine, count_change, state);
        assert(state->ids[i] > (i ? state->ids[i - 1] : state->next));
    }
}

static bool record_ticket(void *user, const wt_view *view, const char *path, json_object *value, uint64_t ticket) {
    (void)view;
    (void)path;
    (void)value;
    *(uint64_t *)user = ticket;
    return true;
}

static void check_many_callbacks(void) {
    wt_engine *engine = wt_engine_create();
    json_object *schema = json_object_new_object();
    char paths[FIELD_COUNT][sizeof("field-2147483648")];
    uint64_t tickets[FIELD_COUNT];
    for (int i = 0; i < FIELD_COUNT; ++i) {
        snprintf(paths[i], sizeof(paths[i]), "field%d", i);
        json_object_object_add(schema, paths[i], json_object_new_object());
    }
    json_object *reply = wt_engine_compile(engine, schema, NULL);
    assert(reply);
    json_object_put(reply);
    json_object_put(schema);

    listeners state = { .engine = engine };
    state.self = wt_engine_subscribe(engine, replace_listeners, &state);
    state.next = wt_engine_subscribe(engine, count_change, &state);
    for (int i = 1; i <= 3; ++i) {
        json_object *value = json_object_new_int(i);
        reply = wt_engine_set(engine, paths[0], value);
        assert(reply);
        json_object_put(reply);
        json_object_put(value);
        if (i == 1) assert(state.calls == 0);
        if (i == 2) {
            assert(state.calls == LISTENER_COUNT);
            for (int j = LISTENER_COUNT - 1; j >= 0; j -= 2) {
                assert(wt_engine_unsubscribe(engine, state.ids[j]));
                assert(!wt_engine_unsubscribe(engine, state.ids[j]));
            }
        }
    }
    assert(state.calls == LISTENER_COUNT + LISTENER_COUNT / 2);

    for (int i = 0; i < FIELD_COUNT; ++i) {
        assert(wt_engine_register_async_validator(engine, paths[i], record_ticket, &tickets[i]));
        uint64_t ticket;
        assert(wt_engine_validate_async(engine, paths[i], NULL, &ticket));
        assert(ticket && ticket == tickets[i]);
    }
    json_object *errors = json_object_new_array();
    for (int i = FIELD_COUNT - 1; i >= 0; --i) {
        if (i % 3 == 0) assert(wt_engine_unregister_async_validator(engine, paths[i]));
        else if (i % 3 == 1) assert(wt_engine_cancel_async(engine, tickets[i]));
        else {
            reply = wt_engine_resolve_async(engine, tickets[i], errors);
            assert(reply && json_object_get_boolean(get(reply, "accepted")));
            json_object_put(reply);
        }
        stale(engine, tickets[i], errors);
    }
    json_object_put(errors);
    assert(wt_engine_destroy(engine));
}

int main(void) {
    check_many_callbacks();
    check_rows();
    check_errors();
    wt_engine *engine = wt_engine_create();
    assert(engine);
    probe state = { .engine = engine };
    wt_plugin guard = {
        .user = &state, .init = start, .derive_commands = derive, .after_transaction = committed, .on_destroy = destroy
    };
    assert(!wt_engine_register_plugin(engine, &(wt_plugin){ .init = start, .on_destroy = destroy }));
    error_is(engine, "WT_PLUGIN_INIT_FAILED");
    assert(wt_engine_register_plugin(engine, &guard));
    assert(wt_engine_register_plugin(engine, &guard) && state.starts == 1);
    assert(wt_engine_register_plugin(engine, &(wt_plugin){ .user = &state, .on_destroy = destroy_last }));
    assert(!wt_engine_register_function(engine, "ABS", 1, 1, twice, NULL));
    error_is(engine, "WT_DUPLICATE_FUNCTION");
    assert(wt_engine_register_function(engine, "TWICE", 1, 1, twice, NULL));
    assert(!wt_engine_register_function(engine, "TWICE", 1, 1, twice, NULL));
    error_is(engine, "WT_DUPLICATE_FUNCTION");
    assert(wt_engine_register_validator(engine, " underLimit ", check, &state));
    json_object *schema = json_object_from_file("examples/blood/extensions.json");
    json_object *reply = wt_engine_compile(engine, schema, NULL);
    assert(reply && !wt_engine_error_code(engine));
    json_object_put(reply);
    json_object_put(schema);
    assert(!wt_engine_register_function(engine, "LATE", 1, -1, twice, NULL));
    error_is(engine, "WT_REGISTRY_FROZEN");
    json_object *query = json_tokener_parse("[\"fee\"]");
    reply = wt_engine_validation_status(engine, query);
    assert(reply && !state.checks);
    json_object_put(query);
    json_object_put(reply);
    reply = wt_engine_validate_value(engine, "qty", NULL);
    assert(!json_object_get_boolean(get(reply, "valid")) && state.checks == 1);
    json_object_put(reply);

    json_object *initial = wt_engine_export(engine);
    uint64_t revision = wt_engine_revision(engine);
    state.subscription = wt_engine_subscribe(engine, unsubscribe, &state);
    assert(state.subscription && !set(engine, 10));
    error_is(engine, "WT_PLUGIN_REJECTED");
    assert(!set(engine, 11));
    error_is(engine, "MAX_DERIVATION_PASSES_EXCEEDED");
    assert(!set(engine, 12));
    error_is(engine, "WT_MAX_DERIVED_COMMANDS_EXCEEDED");
    assert(!set(engine, 99));
    error_is(engine, "WT_FUNCTION_ABORTED");
    reply = set(engine, 2);
    assert(reply && !state.commits && !state.events && wt_engine_revision(engine) == revision);
    json_object_put(reply);
    reply = set(engine, 5);
    assert(reply && state.events == 1);
    json_object_put(reply);
    reply = set(engine, -1);
    assert(strcmp(json_object_get_string(get(get(reply, "errors"), "line")), "NEGATIVE") == 0);
    json_object_put(reply);
    reply = wt_engine_import(engine, initial);
    assert(reply && state.events == 1 && state.commits == 3);
    json_object_put(reply);
    json_object_put(initial);
    async_checks(engine);
    assert(wt_engine_destroy(engine) && state.destroys == 2);

    wt_engine *compact = wt_engine_create();
    assert(compact);
    json_object *dec_schema = json_tokener_parse(
        "{\"price\":{\"value\":\"12.49\",\"precision\":\"DECIMAL\"},\"qty\":{\"value\":3},"
        "\"flag\":{\"value\":true},\"note\":{\"value\":1,\"visibility\":{\"rule\":\"flag == true\",\"onHide\":\"preserve\"}},"
        "\"total\":{\"rule\":\"price * qty\"}}");
    reply = wt_engine_compile(compact, dec_schema, NULL);
    assert(reply);
    json_object_put(reply);
    json_object_put(dec_schema);
    json_object *two = wt_json_new_number(2);
    reply = wt_engine_set(compact, "qty", two);
    assert(reply && strcmp(json_object_get_string(get(get(reply, "values"), "total")), "24.98") == 0);
    assert(json_object_get_boolean(get(reply, "canUndo")) && !json_object_get_boolean(get(reply, "canRedo")));
    assert(json_object_array_length(get(reply, "decimals")) == 1);
    json_object_put(reply);
    json_object_put(two);
    json_object *off = json_object_new_boolean(0);
    reply = wt_engine_set(compact, "flag", off);
    assert(reply && !json_object_get_boolean(get(get(reply, "visibilityChanges"), "note")));
    json_object_put(reply);
    json_object_put(off);
    reply = wt_engine_undo(compact);
    assert(reply);
    json_object_put(reply);
    json_object *again = wt_json_new_number(2);
    reply = wt_engine_set(compact, "qty", again);
    assert(reply && json_object_object_length(get(reply, "values")) == 0);
    assert(json_object_get_boolean(get(reply, "canUndo")) && json_object_get_boolean(get(reply, "canRedo")));
    json_object_put(reply);
    json_object_put(again);
    json_object *one = wt_json_new_number(1);
    assert(!wt_engine_set(compact, "total", one));
    error_is(compact, "WT_READONLY_COMPUTED_FIELD");
    json_object_put(one);
    assert(wt_engine_destroy(compact));
    return 0;
}
