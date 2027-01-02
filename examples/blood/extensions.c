/* Compile this file with the C sources in bindings/c and link json-c and welltaut.native. */
#include "welltaut_extensions.h"
#include <json-c/json.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    json_object *lifecycle, *order, *events, *checks;
} pricing;

static json_object *get(json_object *object, const char *key) {
    json_object *value = NULL;
    json_object_object_get_ex(object, key, &value);
    return value;
}

static void require(wt_engine *engine, bool ok) {
    if (!ok) {
        const char *code = wt_engine_error_code(engine);
        fprintf(stderr, "Extension example failed: %s\n", code ? code : "unexpected response");
        exit(EXIT_FAILURE);
    }
}

static wt_answer twice(void *user, json_object *args) {
    (void)user;
    double value = json_object_get_double(json_object_array_get_idx(args, 0));
    return (wt_answer){ .kind = WT_VALUE, .value = json_object_new_double(value * 2) };
}

static wt_verdict under_limit(void *user, const wt_view *view, const char *path, json_object *value) {
    (void)user; (void)view; (void)path;
    return json_object_get_double(value) <= 3 ? WT_VALID : WT_INVALID;
}

static bool available(void *user, const wt_view *view, const char *path, json_object *value, uint64_t ticket) {
    (void)view; (void)path; (void)ticket;
    /* A real implementation schedules its I/O here and retains the ticket. */
    json_object_array_add(((pricing *)user)->checks, json_object_get(value));
    return true;
}

static void lifecycle(void *user, const char *event) {
    json_object_array_add(((pricing *)user)->lifecycle, json_object_new_string(event));
}

static bool init(void *user, const wt_view *view) {
    lifecycle(user, "init");
    return !wt_view_is_compiled(view);
}

static void compiled(void *user, const wt_view *view, json_object *schema) {
    (void)view; (void)schema;
    lifecycle(user, "compile");
}

static void committed(void *user, const wt_view *view, json_object *change) {
    (void)view; (void)change;
    lifecycle(user, "commit");
}

static void destroyed(void *user) { lifecycle(user, "destroy"); }

static bool derive_number(wt_commands *out, const char *path, double number) {
    json_object *value = json_object_new_double(number);
    bool ok = wt_derive_set(out, path, value);
    json_object_put(value);
    return ok;
}

static bool derive(void *user, const wt_view *view, json_object *command, wt_commands *out) {
    const char *path = json_object_get_string(get(command, "path"));
    json_object_array_add(((pricing *)user)->order, json_object_new_string(path));
    if (strcmp(path, "qty") == 0) {
        if (json_object_get_double(get(command, "payload")) < 0) return derive_number(out, "total", 0);
        json_object *line = wt_view_value(view, "line");
        if (!line) return false;
        double fee = json_object_get_double(line) + 1;
        json_object_put(line);
        return derive_number(out, "fee", fee) && derive_number(out, "tax", 3);
    }
    return strcmp(path, "fee") != 0 || derive_number(out, "discount", 1);
}

static void listener(void *user, json_object *change) {
    json_object_array_add(((pricing *)user)->events, json_object_get(get(get(change, "values"), "total")));
}

static json_object *total(wt_engine *engine, json_object *reply) {
    require(engine, reply != NULL);
    json_object *value = json_object_get(get(get(reply, "values"), "total"));
    json_object_put(reply);
    return value;
}

static json_object *set(wt_engine *engine, const char *path, json_object *owned) {
    json_object *reply = wt_engine_set(engine, path, owned);
    json_object_put(owned);
    return reply;
}

int main(int argc, char **argv) {
    if (argc != 2) return EXIT_FAILURE;
    wt_engine *engine = wt_engine_create();
    if (!engine) return EXIT_FAILURE;
    pricing state = { json_object_new_array(), json_object_new_array(), json_object_new_array(), json_object_new_array() };
    wt_plugin plugin = { .user = &state, .init = init, .on_compile = compiled, .derive_commands = derive,
                         .after_transaction = committed, .on_destroy = destroyed };
    require(engine, wt_engine_register_function(engine, "TWICE", 1, 1, twice, NULL));
    require(engine, wt_engine_register_validator(engine, "underLimit", under_limit, NULL));
    require(engine, wt_engine_register_async_validator(engine, "code", available, &state));
    require(engine, wt_engine_register_plugin(engine, &plugin));
    json_object *result = json_object_new_object();
    json_object *schema = json_object_from_file(argv[1]);
    json_object_object_add(result, "initial", total(engine, wt_engine_compile(engine, schema, NULL)));
    json_object_put(schema);

    uint64_t id = wt_engine_subscribe(engine, listener, &state);
    require(engine, id != 0);
    json_object *edits = json_tokener_parse("[{\"type\":\"SET_VALUE\",\"path\":\"qty\",\"payload\":5}]");
    json_object_object_add(result, "preview", total(engine, wt_engine_preview(engine, edits)));
    json_object_put(edits);
    const wt_view *view = wt_engine_view(engine);
    json_object_object_add(result, "afterPreview", wt_view_value(view, "total"));
    json_object_put(state.order);
    state.order = json_object_new_array();
    json_object_object_add(result, "committed", total(engine, set(engine, "qty", json_object_new_int(4))));
    json_object_object_add(result, "order", state.order);
    state.order = json_object_new_array();
    require(engine, !set(engine, "qty", json_object_new_int(-1)));
    json_object_object_add(result, "rejected", json_object_new_string(wt_engine_error_code(engine)));
    json_object_object_add(result, "afterFailure", wt_view_value(view, "total"));
    require(engine, wt_engine_unsubscribe(engine, id));

    json_object *local = wt_engine_validate(engine, "qty");
    require(engine, local != NULL);
    json_object_object_add(result, "localValid", json_object_get(get(local, "valid")));
    json_object_put(local);
    json_object_object_add(result, "undo", total(engine, wt_engine_undo(engine)));
    json_object_object_add(result, "redo", total(engine, wt_engine_redo(engine)));
    uint64_t ticket;
    json_object *value = json_object_new_string("taken");
    require(engine, wt_engine_validate_async(engine, "code", value, &ticket) && !ticket);
    json_object_object_add(result, "hiddenCalls", json_object_new_int((int)json_object_array_length(state.checks)));
    json_object *reveal = set(engine, "show", json_object_new_boolean(true));
    require(engine, reveal != NULL);
    json_object_put(reveal);
    require(engine, wt_engine_validate_async(engine, "code", value, &ticket) && ticket != 0);
    json_object_put(value);
    json_object *errors = json_tokener_parse("[\"In use\"]");
    json_object *remote = wt_engine_resolve_async(engine, ticket, errors);
    require(engine, remote && json_object_get_boolean(get(remote, "accepted")));
    json_object_object_add(result, "remoteValid", json_object_get(get(get(remote, "result"), "valid")));
    json_object_put(remote);
    json_object_put(errors);

    json_object *plan = json_tokener_parse("{\"updates\":{\"count\":\"next\"},\"condition\":\"can\"}");
    json_object *change;
    require(engine, wt_engine_preview_transition(engine, plan, &change) && change);
    json_object_object_add(result, "trial", json_object_get(get(get(change, "values"), "count")));
    json_object_put(change);
    require(engine, wt_engine_transition(engine, plan, &change) && change);
    json_object_object_add(result, "step", json_object_get(get(get(change, "values"), "count")));
    json_object_put(change);
    size_t executed;
    require(engine, wt_engine_repeat(engine, plan, 4, &executed));
    json_object_object_add(result, "stopped", json_object_new_uint64(executed));
    json_object_object_del(plan, "condition");
    require(engine, !wt_engine_repeat(engine, plan, 4, &executed));
    json_object_object_add(result, "completed", json_object_new_uint64(executed));
    json_object_put(plan);
    plan = json_tokener_parse("{\"updates\":{\"qty\":\"line\"}}");
    require(engine, !wt_engine_transition(engine, plan, &change));
    json_object_put(plan);
    json_object_object_add(result, "count", wt_view_value(view, "count"));
    json_object_object_add(result, "quantity", wt_view_value(view, "qty"));

    if (!wt_engine_destroy(engine)) return EXIT_FAILURE;
    json_object_put(state.order);
    json_object_object_add(result, "checks", state.checks);
    json_object_object_add(result, "events", state.events);
    json_object_object_add(result, "lifecycle", state.lifecycle);
    puts(json_object_to_json_string_ext(result, JSON_C_TO_STRING_PLAIN));
    json_object_put(result);
    return EXIT_SUCCESS;
}
