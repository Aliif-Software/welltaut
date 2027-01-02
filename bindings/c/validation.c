#include "internal.h"

bool wt_engine_register_validator(wt_engine *engine, const char *name, wt_validator validate, void *user) {
    if (!wt_enter(engine)) return false;
    if (!name) return wt_reject(engine, "WT_INVALID_VALIDATOR_NAME");
    if (!validate) return wt_reject(engine, "WT_INVALID_CALLBACK");
    json_object *reply = wt_send(engine, wt_pair("validatorName", json_object_new_string(name)));
    if (!reply) {
        wt_leave(engine, false);
        return false;
    }
    const char *key = json_object_get_string(wt_get(reply, "name"));
    json_object *definition = json_object_new_object();
    wt_callback *entry = key ? wt_bind(engine->validators, key, definition, user) : NULL;
    json_object_put(definition);
    json_object_put(reply);
    if (!entry) return wt_reject(engine, "WT_ALLOCATION_FAILED");
    entry->call.validator = validate;
    wt_leave(engine, true);
    return true;
}

/* Blood selects visible fields, deduplicates names and supplies candidate values.
 * The context is ephemeral. It never becomes part of a snapshot. */
json_object *wt_validation_context(wt_engine *engine, json_object *selection) {
    if (!json_object_object_length(engine->validators)) return json_object_new_object();
    json_object_object_add(selection, "names", wt_names(engine->validators));
    json_object *query = wt_pair("validationInputs", json_object_get(selection));
    json_object *reply = engine->staged ? wt_stage(engine, "read", query) : wt_send(engine, query);
    json_object_object_del(selection, "names");
    if (!reply) return NULL;
    json_object *inputs = wt_get(reply, "inputs");
    json_object *outcomes = json_object_new_object();
    for (size_t i = 0; i < json_object_array_length(inputs); ++i) {
        json_object *field = json_object_array_get_idx(inputs, i);
        const char *path = json_object_get_string(wt_get(field, "path"));
        json_object *rules = wt_get(field, "rules");
        json_object *values = json_object_new_object();
        json_object_object_add(outcomes, path, values);
        for (size_t j = 0; j < json_object_array_length(rules); ++j) {
            const char *name = json_object_get_string(json_object_array_get_idx(rules, j));
            wt_callback *entry = wt_find(engine->validators, name);
            wt_verdict result = entry ? entry->call.validator(entry->user, &engine->view, path, wt_get(field, "value"))
                                      : WT_VALIDATOR_ERROR;
            if (!engine->handle) {
                json_object_put(outcomes);
                json_object_put(reply);
                return NULL;
            }
            bool errored = result != WT_VALID && result != WT_INVALID;
            if (errored) wt_report(engine, "WT_VALIDATOR_ERROR", path);
            json_object_object_add(values, name,
                errored ? NULL : json_object_new_boolean(result == WT_VALID));
        }
    }
    json_object_put(reply);
    return wt_pair("validators", outcomes);
}

static json_object *validate(wt_engine *engine, json_object *selection, bool status) {
    if (!wt_enter(engine)) {
        json_object_put(selection);
        return NULL;
    }
    if (!status && !wt_get(selection, "path")) {
        json_object_put(selection);
        wt_reject(engine, "WT_INVALID_PATH");
        return NULL;
    }
    json_object *data = wt_validation_context(engine, selection);
    if (!data) {
        json_object_put(selection);
        wt_leave(engine, false);
        return NULL;
    }
    json_object_object_add(selection, "context", data);
    json_object *reply = wt_request(engine, wt_pair(status ? "validationView" : "validate", selection));
    json_object *result = json_object_get(wt_get(reply, status ? "status" : "result"));
    json_object_put(reply);
    wt_leave(engine, result != NULL);
    return result;
}

json_object *wt_engine_validate(wt_engine *engine, const char *path) {
    return validate(engine, wt_field(path), false);
}

json_object *wt_engine_validate_value(wt_engine *engine, const char *path, json_object *value) {
    json_object *selection = wt_field(path);
    json_object_object_add(selection, "value", json_object_get(value));
    return validate(engine, selection, false);
}

json_object *wt_engine_validation_status(wt_engine *engine, json_object *query) {
    return validate(engine, wt_pair("query", json_object_get(query)), true);
}
