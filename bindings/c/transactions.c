#include "internal.h"

struct wt_commands {
    json_object *items;
    size_t remaining;
    const char *failure;
};

bool wt_derive(wt_commands *derived, json_object *command) {
    if (!derived || derived->failure) return false;
    if (!json_object_is_type(command, json_type_object)) derived->failure = "WT_INVALID_COMMAND";
    else if (!derived->remaining) derived->failure = "WT_MAX_DERIVED_COMMANDS_EXCEEDED";
    else {
        --derived->remaining;
        json_object_array_add(derived->items, json_object_get(command));
        return true;
    }
    return false;
}

bool wt_derive_set(wt_commands *derived, const char *path, json_object *value) {
    json_object *item = wt_command_set(path, value);
    bool ok = wt_derive(derived, item);
    json_object_put(item);
    return ok;
}

/* The first command has already been applied. Each successful derive both
 * applies the next command and returns it for the next callback round. */
static bool derive(wt_engine *engine, json_object *command) {
    json_object *reply = NULL;
    while (command) {
        wt_commands derived = { .items = json_object_new_array(), .remaining = engine->remaining };
        for (wt_hook *entry = engine->hooks; entry; entry = entry->next) {
            wt_plugin *plugin = &entry->plugin;
            if (!plugin->derive_commands) continue;
            bool ok = plugin->derive_commands(plugin->user, &engine->view, command, &derived);
            if (!ok || derived.failure) {
                json_object_put(reply);
                json_object_put(derived.items);
                return wt_fail(engine, derived.failure ? derived.failure : "WT_PLUGIN_REJECTED");
            }
        }
        engine->remaining = derived.remaining;
        json_object_put(reply);
        reply = wt_stage(engine, "derive", derived.items);
        if (!reply) return false;
        command = wt_get(reply, "action");
    }
    json_object_put(reply);
    return true;
}

static bool stage_commands(wt_engine *engine, json_object *commands) {
    for (size_t i = 0; i < json_object_array_length(commands); ++i) {
        json_object *command = json_object_array_get_idx(commands, i);
        json_object *reply = wt_stage(engine, "apply", json_object_get(command));
        if (!reply) return false;
        json_object_put(reply);
        if (engine->hooks && !derive(engine, command)) return false;
    }
    return true;
}

static bool stage_document(wt_engine *engine, json_object *document) {
    json_object *started = wt_stage(engine, "structuredBegin", json_object_get(document));
    if (!started) return false;
    json_object_put(started);
    for (;;) {
        json_object *step = wt_stage(engine, "structuredNext", NULL);
        if (!step) return false;
        json_object *command = wt_get(step, "action");
        if (command) json_object_object_add(command, "origin", json_object_new_string("SYSTEM"));
        bool done = !command;
        bool ok = done || derive(engine, command);
        json_object_put(step);
        if (done || !ok) return ok;
    }
}

typedef bool (*stage_writer)(wt_engine *, json_object *);

typedef struct {
    json_object *plan;
    json_object *paths;
} transition_check;

static bool check_transition(wt_engine *engine, transition_check *check, json_object *reply) {
    if (json_object_object_length(wt_get(reply, "errors"))) return wt_fail(engine, "WT_INVALID_COMMAND");
    json_object *visibility = wt_get(reply, "visibilityErrorChanges");
    if (visibility) {
        json_object_object_foreach(visibility, path, error) {
            (void)path;
            if (error) return wt_fail(engine, "WT_INVALID_COMMAND");
        }
    }
    json_object *selection = wt_pair("query", json_object_get(check->paths));
    json_object *context = wt_validation_context(engine, selection);
    json_object_put(selection);
    if (!context) return false;
    json_object *query = wt_pair("plan", json_object_get(check->plan));
    json_object_object_add(query, "context", context);
    json_object *status = wt_stage(engine, "read", wt_pair("transitionCheck", query));
    if (!status) return false;
    json_object_put(status);
    return true;
}

static json_object *staged_batch(wt_engine *engine, stage_writer write, json_object *input, bool preview,
                                 wt_projection project, void *user, transition_check *check) {
    json_object *started = wt_stage(engine, "begin", NULL);
    if (!started) return NULL;
    engine->remaining = (size_t)json_object_get_uint64(wt_get(started, "maxDerivedCommands"));
    json_object_put(started);
    engine->staged = true;
    bool ok = write(engine, input);
    json_object *reply = ok ? wt_stage(engine, preview || check ? "seal" : "finish", NULL) : NULL;
    if (reply && check) {
        bool valid = check_transition(engine, check, reply);
        if (!valid || !preview) {
            json_object_put(reply);
            reply = valid ? wt_stage(engine, "commit", NULL) : NULL;
        }
    }
    engine->staged = false;
    if (reply && project) {
        const wt_view view = { .owner = engine, .preview = true };
        if (!project(user, &view, reply)) {
            json_object_put(reply);
            reply = NULL;
            wt_fail(engine, "WT_PREVIEW_ABORTED");
        }
    }
    if ((preview || !reply) && engine->handle) {
        json_object *original = !reply ? json_object_get(engine->error) : NULL;
        json_object *discarded = wt_send(engine, wt_pair("stage", wt_pair("discard", NULL)));
        if (!discarded) {
            json_object_put(reply);
            if (original) {
                json_object_put(engine->error);
                engine->error = original;
            }
            return NULL;
        }
        json_object_put(original);
        json_object_put(discarded);
    }
    return reply;
}

static json_object *apply(wt_engine *engine, json_object *commands, bool preview, wt_projection project, void *user) {
    if (!wt_enter(engine)) return NULL;
    json_object *reply = NULL;
    if (!json_object_is_type(commands, json_type_array)) wt_fail(engine, "WT_INVALID_BATCH");
    else {
        reply = engine->hooks || project ? staged_batch(engine, stage_commands, commands, preview, project, user, NULL)
            : wt_request(engine, wt_pair(preview ? "preview" : "batch", json_object_get(commands)));
        if (reply && !preview) wt_publish(engine, reply);
    }
    wt_leave(engine, reply != NULL);
    return reply;
}

json_object *wt_engine_execute(wt_engine *engine, json_object *commands) {
    return apply(engine, commands, false, NULL, NULL);
}

json_object *wt_engine_preview(wt_engine *engine, json_object *commands) {
    return apply(engine, commands, true, NULL, NULL);
}

bool wt_engine_with_preview(wt_engine *engine, json_object *commands, wt_projection project, void *user) {
    if (!project) {
        if (!wt_enter(engine)) return false;
        return wt_reject(engine, "WT_INVALID_CALLBACK");
    }
    json_object *reply = apply(engine, commands, true, project, user);
    if (!reply) return false;
    json_object_put(reply);
    return true;
}

json_object *wt_engine_dispatch(wt_engine *engine, json_object *command) {
    json_object *commands = json_object_new_array();
    json_object_array_add(commands, json_object_get(command));
    json_object *reply = wt_engine_execute(engine, commands);
    json_object_put(commands);
    return reply;
}

json_object *wt_engine_set(wt_engine *engine, const char *path, json_object *value) {
    if (!path) {
        if (wt_enter(engine)) wt_reject(engine, "WT_INVALID_PATH");
        return NULL;
    }
    if (engine && !engine->hooks && !engine->staged && !engine->calling) {
        if (!wt_enter(engine)) return NULL;
        bool declined = false;
        json_object *reply = wt_send_scalar(engine, path, value, &declined);
        if (!declined) {
            if (reply) wt_publish(engine, reply);
            wt_leave(engine, reply != NULL);
            return reply;
        }
        wt_leave(engine, true);
    }
    json_object *item = wt_command_set(path, value);
    json_object *reply = wt_engine_dispatch(engine, item);
    json_object_put(item);
    return reply;
}

json_object *wt_engine_import_structured(wt_engine *engine, json_object *data, const char *mode, bool apply_defaults) {
    if (!wt_enter(engine)) return NULL;
    if (!mode) {
        wt_reject(engine, "WT_INVALID_IMPORT_MODE");
        return NULL;
    }
    json_object *input = wt_pair("data", json_object_get(data));
    json_object_object_add(input, "mode", json_object_new_string(mode));
    json_object_object_add(input, "applyDefaults", json_object_new_boolean(apply_defaults));
    json_object *reply = engine->hooks ? staged_batch(engine, stage_document, input, false, NULL, NULL, NULL)
        : wt_request(engine, wt_pair("structuredImport", json_object_get(input)));
    json_object_put(input);
    if (reply) wt_publish(engine, reply);
    wt_leave(engine, reply != NULL);
    return reply;
}

static bool step(wt_engine *engine, json_object *plan, bool preview, json_object **change) {
    *change = NULL;
    json_object *prepared = wt_send(engine, wt_pair("transitionPlan", json_object_get(plan)));
    if (!prepared) return false;
    json_object *commands = wt_get(prepared, "commands");
    bool enabled = commands != NULL;
    if (enabled) {
        transition_check check = { plan, wt_get(prepared, "paths") };
        *change = staged_batch(engine, stage_commands, commands, preview, NULL, NULL, &check);
        if (*change && !preview) wt_publish(engine, *change);
    }
    json_object_put(prepared);
    return !enabled || *change != NULL;
}

static bool transition(wt_engine *engine, json_object *plan, bool preview, json_object **change) {
    if (!wt_enter(engine)) return false;
    if (!change) return wt_reject(engine, "WT_INVALID_COMMAND");
    bool ok = step(engine, plan, preview, change);
    wt_leave(engine, ok);
    return ok;
}

bool wt_engine_preview_transition(wt_engine *engine, json_object *plan, json_object **change) {
    return transition(engine, plan, true, change);
}

bool wt_engine_transition(wt_engine *engine, json_object *plan, json_object **change) {
    return transition(engine, plan, false, change);
}

bool wt_engine_repeat(wt_engine *engine, json_object *plan, size_t limit, size_t *executed) {
    if (!wt_enter(engine)) return false;
    if (!executed) return wt_reject(engine, "WT_INVALID_COMMAND");
    *executed = 0;
    bool ok = true;
    if (limit == 0) {
        json_object *prepared = wt_send(engine, wt_pair("transitionPlan", json_object_get(plan)));
        ok = prepared != NULL;
        json_object_put(prepared);
    } else {
        while (*executed < limit) {
            json_object *change;
            ok = step(engine, plan, false, &change);
            if (!change) break;
            json_object_put(change);
            ++*executed;
        }
    }
    wt_leave(engine, ok);
    return ok;
}
