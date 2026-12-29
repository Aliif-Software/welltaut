#include "internal.h"

static void set_error(wt_engine *engine, json_object *error) {
    json_object_put(engine->error);
    engine->error = error;
}

bool wt_fail(wt_engine *engine, const char *code) {
    if (engine) set_error(engine, wt_pair("code", json_object_new_string(code)));
    return false;
}

const char *wt_engine_error_code(const wt_engine *engine) {
    return engine ? json_object_get_string(wt_get(engine->error, "code")) : NULL;
}

const json_object *wt_engine_error(const wt_engine *engine) { return engine ? engine->error : NULL; }

bool wt_enter(wt_engine *engine) {
    if (!engine) return false;
    if (engine->active) return wt_fail(engine, "REENTRANT_TRANSACTION");
    if (!engine->handle) return wt_fail(engine, "WT_SESSION_CLOSED");
    set_error(engine, NULL);
    engine->active = true;
    return true;
}

bool wt_engine_set_error_handler(wt_engine *engine, wt_error_handler report, void *user) {
    if (!wt_enter(engine)) return false;
    engine->report = report;
    engine->report_user = user;
    wt_leave(engine, true);
    return true;
}

void wt_report(wt_engine *engine, const char *code, const char *path) {
    if (!engine->report) return;
    // Nested calls can fail. Keep the original error and its strings alive.
    json_object *original = json_object_get(engine->error);
    engine->report(engine->report_user, code, path ? path : "");
    set_error(engine, original);
}

void wt_leave(wt_engine *engine, bool success) {
    if (success) set_error(engine, NULL);
    else {
        if (!engine->error) wt_fail(engine, "WT_INVALID_COMMAND");
        wt_report(engine, wt_engine_error_code(engine), json_object_get_string(wt_get(engine->error, "path")));
    }
    engine->active = false;
}

bool wt_reject(wt_engine *engine, const char *code) {
    wt_fail(engine, code);
    wt_leave(engine, false);
    return false;
}

/* Each JSON definition owns a host-only callback. JSON serialization sends
 * only the definition. The same hash table serves registration and lookup. */
wt_callback *wt_find(json_object *registry, const char *name) {
    json_object *value = wt_get(registry, name);
    return value ? json_object_get_userdata(value) : NULL;
}

wt_callback *wt_bind(json_object *registry, const char *name, json_object *definition, void *user) {
    if (!definition) return NULL;
    wt_callback *entry = calloc(1, sizeof(*entry));
    if (!entry) return NULL;
    entry->user = user;
    json_object_set_userdata(definition, entry, json_object_free_userdata);
    if (json_object_object_add(registry, name, json_object_get(definition)) != 0) {
        json_object_put(definition);
        return NULL;
    }
    return entry;
}

json_object *wt_names(json_object *registry) {
    json_object *names = json_object_new_array();
    json_object_iter item;
    json_object_object_foreachC(registry, item) {
        json_object_array_add(names, json_object_new_string(item.key));
    }
    return names;
}

static json_object *receive(uint64_t handle, int32_t size) {
    uint8_t *data = malloc((size_t)size + 1);
    if (!data) return NULL;
    int32_t count = wt_session_take_v1(handle, data, (size_t)size);
    json_object *reply = NULL;
    if (!blood_last_trap_code() && count == size) {
        data[size] = 0;
        json_tokener *parser = json_tokener_new_ex(256);
        if (parser) {
            reply = json_tokener_parse_ex(parser, (const char *)data, size + 1);
            json_tokener_free(parser);
        }
    }
    free(data);
    return reply;
}

json_object *wt_send(wt_engine *engine, json_object *command) {
    size_t length = 0;
    const char *input = json_object_to_json_string_length(command, JSON_C_TO_STRING_PLAIN, &length);
    if (!input || length > 134217728) {
        json_object_put(command);
        wt_fail(engine, "WT_REQUEST_TOO_LARGE");
        return NULL;
    }
    int32_t size = wt_session_submit_v1(engine->handle, (const uint8_t *)input, length);
    bool submitted = !blood_last_trap_code() && size > 0 && size <= 134217728;
    json_object_put(command);
    json_object *reply = submitted ? receive(engine->handle, size) : NULL;
    if (!reply) {
        // A transport failure may follow a successful write. Never replay it.
        wt_session_dispose_v1(engine->handle);
        engine->handle = 0;
        wt_fail(engine, "WT_TRANSPORT_ERROR");
        return NULL;
    }
    if (json_object_get_boolean(wt_get(reply, "ok"))) return reply;
    set_error(engine, reply);
    return NULL;
}

bool wt_engine_register_function(wt_engine *engine, const char *name, int minimum, int maximum,
                                 wt_function evaluate, void *user) {
    if (!wt_enter(engine)) return false;
    if (!name || !*name) return wt_reject(engine, "WT_INVALID_FUNCTION_NAME");
    if (!evaluate) return wt_reject(engine, "WT_INVALID_CALLBACK");
    if (minimum < 0 || (maximum != -1 && maximum < minimum))
        return wt_reject(engine, "WT_INVALID_ARITY");
    json_object *arity = wt_pair("kind", json_object_new_string(maximum == -1 ? "variadic" : "range"));
    json_object_object_add(arity, "min", json_object_new_int(minimum));
    if (maximum >= 0) json_object_object_add(arity, "max", json_object_new_int(maximum));
    json_object *check = wt_pair("name", json_object_new_string(name));
    json_object_object_add(check, "arity", json_object_get(arity));
    json_object *reply = wt_send(engine, wt_pair("checkFunction", check));
    bool ok = false;
    if (reply && wt_find(engine->functions, name)) wt_fail(engine, "WT_DUPLICATE_FUNCTION");
    else if (reply) {
        wt_callback *entry = wt_bind(engine->functions, name, arity, user);
        if (entry) {
            entry->call.function = evaluate;
            ok = true;
        } else wt_fail(engine, "WT_ALLOCATION_FAILED");
    }
    json_object_put(reply);
    json_object_put(arity);
    wt_leave(engine, ok);
    return ok;
}

static bool answer_call(wt_engine *engine, json_object *call, json_object *answers) {
    const char *scope = json_object_get_string(wt_get(call, "scope"));
    const char *name = json_object_get_string(wt_get(call, "name"));
    wt_callback *entry = name ? wt_find(engine->functions, name) : NULL;
    if (!scope || !entry) return wt_fail(engine, "WT_INVALID_FUNCTION_REQUEST");
    engine->calling = true;
    wt_answer result = entry->call.function(entry->user, wt_get(call, "args"));
    engine->calling = false;
    json_object *answer;
    if (result.kind == WT_VALUE) answer = wt_pair("value", result.value);
    else if (result.kind == WT_DIAGNOSTIC && result.code && result.message) {
        json_object *error = wt_pair("code", json_object_new_string(result.code));
        json_object_object_add(error, "message", json_object_new_string(result.message));
        answer = wt_pair("error", error);
    } else return wt_fail(engine, "WT_FUNCTION_ABORTED");

    json_object *group = wt_get(answers, scope);
    if (!group) {
        group = json_object_new_array();
        json_object_object_add(answers, scope, group);
    }
    json_object_array_add(group, answer);
    return true;
}

json_object *wt_request(wt_engine *engine, json_object *command) {
    if (engine->calling) {
        json_object_put(command);
        wt_fail(engine, "REENTRANT_TRANSACTION");
        return NULL;
    }
    if (!json_object_object_length(engine->functions)) return wt_send(engine, command);
    json_object *answers = json_object_new_object();
    json_object *body = wt_pair("command", command);
    json_object_object_add(body, "functions", json_object_get(engine->functions));
    json_object_object_add(body, "answers", answers);
    json_object *reply;
    for (;;) {
        reply = wt_send(engine, wt_pair("withFunctions", json_object_get(body)));
        json_object *calls = wt_get(reply, "calls");
        if (!calls) break;
        json_object_object_add(body, "revision", json_object_get(wt_get(reply, "revision")));
        size_t count = json_object_array_length(calls);
        bool ok = count != 0;
        if (!ok) wt_fail(engine, "WT_INVALID_FUNCTION_REQUEST");
        for (size_t i = 0; i < count && ok; ++i)
            ok = answer_call(engine, json_object_array_get_idx(calls, i), answers);
        json_object_put(reply);
        if (!ok) {
            reply = NULL;
            break;
        }
    }
    json_object_put(body);
    return reply;
}

json_object *wt_stage(wt_engine *engine, const char *kind, json_object *payload) {
    return wt_request(engine, wt_pair("stage", wt_pair(kind, payload)));
}
