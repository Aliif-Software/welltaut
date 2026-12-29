#include "internal.h"

struct wt_commands {
    json_object *items;
    bool failed;
};

wt_engine *wt_engine_create(void) {
    wt_engine *engine = calloc(1, sizeof(*engine));
    if (!engine) return NULL;
    engine->handle = wt_session_create_v1();
    if (blood_last_trap_code() || !engine->handle) {
        free(engine);
        return NULL;
    }
    engine->view.owner = engine;
    engine->definitions = json_object_new_object();
    return engine;
}

bool wt_engine_destroy(wt_engine *engine) {
    if (!engine) return true;
    if (engine->active) return wt_fail(engine, "REENTRANT_TRANSACTION");
    engine->active = true;
    while (engine->last_hook) {
        wt_hook *hook = engine->last_hook;
        engine->last_hook = hook->prev;
        if (hook->plugin.on_destroy) hook->plugin.on_destroy(hook->plugin.user);
        free(hook);
    }
    while (engine->listeners) {
        wt_subscription *item = engine->listeners;
        engine->listeners = item->next;
        free(item);
    }
    wt_release_callbacks(engine->functions);
    wt_release_callbacks(engine->validators);
    wt_release_remote(engine->remote);
    json_object_put(engine->definitions);
    json_object_put(engine->error);
    bool ok = !engine->handle || (wt_session_dispose_v1(engine->handle) == 1 && !blood_last_trap_code());
    free(engine);
    return ok;
}

uint64_t wt_engine_revision(const wt_engine *engine) { return engine->revision; }
const wt_view *wt_engine_view(const wt_engine *engine) { return &engine->view; }
bool wt_view_is_compiled(const wt_view *view) { return view->owner->handle && view->owner->revision; }

static json_object *read_view(const wt_view *view, const char *operation, const char *path, const char *key) {
    wt_engine *engine = view->owner;
    bool standalone = !engine->active;
    if (!path || (standalone && !wt_enter(engine))) return NULL;
    json_object *query = wt_pair(operation, json_object_new_string(path));
    json_object *reply = engine->staged ? wt_stage(engine, "read", query) : wt_request(engine, query);
    json_object *value = json_object_get(wt_get(reply, key));
    json_object_put(reply);
    if (standalone) wt_leave(engine, value != NULL);
    return value;
}

json_object *wt_view_explain(const wt_view *view, const char *path) {
    return read_view(view, "explain", path, "explanation");
}

json_object *wt_view_rows(const wt_view *view, const char *path) {
    return read_view(view, "rows", path, "rows");
}

json_object *wt_view_value(const wt_view *view, const char *path) {
    if (!wt_view_is_compiled(view)) return NULL;
    json_object *field = wt_view_explain(view, path);
    json_object *value = json_object_get(wt_get(field, "value"));
    json_object_put(field);
    return value;
}

bool wt_view_is_visible(const wt_view *view, const char *path) {
    json_object *field = wt_view_explain(view, path);
    bool visible = json_object_get_boolean(wt_get(field, "visible"));
    json_object_put(field);
    return visible;
}

bool wt_engine_register_plugin(wt_engine *engine, const wt_plugin *plugin) {
    if (!wt_enter(engine)) return false;
    for (wt_hook *hook = engine->hooks; plugin && hook; hook = hook->next) {
        const wt_plugin *installed = &hook->plugin;
        if (installed->user == plugin->user && installed->init == plugin->init &&
            installed->on_compile == plugin->on_compile && installed->derive_commands == plugin->derive_commands &&
            installed->after_transaction == plugin->after_transaction && installed->on_destroy == plugin->on_destroy) {
            wt_leave(engine, true);
            return true;
        }
    }
    wt_hook *entry = plugin ? calloc(1, sizeof(*entry)) : NULL;
    bool ok = entry && (!plugin->init || plugin->init(plugin->user, &engine->view));
    if (ok) {
        entry->plugin = *plugin;
        entry->prev = engine->last_hook;
        if (entry->prev) entry->prev->next = entry;
        else engine->hooks = entry;
        engine->last_hook = entry;
    } else {
        free(entry);
        wt_fail(engine, "WT_PLUGIN_INIT_FAILED");
    }
    wt_leave(engine, ok);
    return ok;
}

uint64_t wt_engine_subscribe(wt_engine *engine, wt_listener listener, void *user) {
    if (!listener || engine->next_listener == UINT64_MAX) return 0;
    wt_subscription *item = calloc(1, sizeof(*item));
    if (!item) return 0;
    item->id = ++engine->next_listener;
    item->listener = listener;
    item->user = user;
    wt_subscription **tail = &engine->listeners;
    while (*tail) tail = &(*tail)->next;
    *tail = item;
    return item->id;
}

static void collect_listeners(wt_engine *engine) {
    wt_subscription **link = &engine->listeners;
    while (*link) {
        wt_subscription *item = *link;
        if (item->listener) link = &item->next;
        else {
            *link = item->next;
            free(item);
        }
    }
}

bool wt_engine_unsubscribe(wt_engine *engine, uint64_t subscription) {
    for (wt_subscription *item = engine->listeners; item; item = item->next) {
        if (item->id != subscription || !item->listener) continue;
        item->listener = NULL;
        if (!engine->notifying) collect_listeners(engine);
        return true;
    }
    return false;
}

static void publish(wt_engine *engine, json_object *change) {
    uint64_t revision = json_object_get_uint64(wt_get(change, "revision"));
    if (engine->revision == revision) return;
    engine->revision = revision;
    for (wt_hook *entry = engine->hooks; entry; entry = entry->next) {
        wt_plugin *plugin = &entry->plugin;
        if (plugin->after_transaction) plugin->after_transaction(plugin->user, &engine->view, change);
    }

    // A listener can unsubscribe itself or subscribe another listener.
    engine->notifying = true;
    uint64_t through = engine->next_listener;
    for (wt_subscription *item = engine->listeners; item && item->id <= through; item = item->next)
        if (item->listener) item->listener(item->user, change);
    engine->notifying = false;
    collect_listeners(engine);
}

json_object *wt_engine_compile(wt_engine *engine, json_object *schema, json_object *options) {
    if (!wt_enter(engine)) return NULL;
    json_object *input = wt_pair("schema", json_object_get(schema));
    if (options) json_object_object_add(input, "options", json_object_get(options));
    json_object *reply = wt_request(engine, wt_pair("compile", input));
    if (reply) {
        engine->revision = json_object_get_uint64(wt_get(reply, "revision"));
        for (wt_hook *entry = engine->hooks; entry; entry = entry->next) {
            wt_plugin *plugin = &entry->plugin;
            if (plugin->on_compile) plugin->on_compile(plugin->user, &engine->view, schema);
        }
    }
    wt_leave(engine, reply != NULL);
    return reply;
}

static json_object *set_value(const char *path, json_object *value) {
    json_object *item = wt_field(path);
    json_object_object_add(item, "type", json_object_new_string("SET_VALUE"));
    json_object_object_add(item, "payload", json_object_get(value));
    return item;
}

bool wt_derive(wt_commands *derived, json_object *command) {
    if (!json_object_is_type(command, json_type_object) || json_object_array_length(derived->items) >= 256) {
        derived->failed = true;
        return false;
    }
    json_object_array_add(derived->items, json_object_get(command));
    return true;
}

bool wt_derive_set(wt_commands *derived, const char *path, json_object *value) {
    json_object *item = path ? set_value(path, value) : NULL;
    bool ok = wt_derive(derived, item);
    json_object_put(item);
    return ok;
}

static bool derive(wt_engine *engine, json_object *command) {
    json_object *reply = wt_stage(engine, "apply", json_object_get(command));
    if (!reply) return false;
    while (command) {
        wt_commands derived = { .items = json_object_new_array() };
        for (wt_hook *entry = engine->hooks; entry; entry = entry->next) {
            wt_plugin *plugin = &entry->plugin;
            if (!plugin->derive_commands) continue;
            bool ok = plugin->derive_commands(plugin->user, &engine->view, command, &derived);
            if (!ok || derived.failed) {
                const char *code = json_object_array_length(derived.items) >= 256 && derived.failed
                    ? "WT_MAX_DERIVED_COMMANDS_EXCEEDED" : "WT_PLUGIN_REJECTED";
                json_object_put(reply);
                json_object_put(derived.items);
                return wt_fail(engine, code);
            }
        }
        json_object_put(reply);
        reply = wt_stage(engine, "derive", derived.items);
        if (!reply) return false;
        command = wt_get(reply, "action");
    }
    json_object_put(reply);
    return true;
}

static json_object *staged_batch(wt_engine *engine, json_object *commands, bool preview) {
    json_object *started = wt_stage(engine, "begin", NULL);
    if (!started) return NULL;
    json_object_put(started);
    engine->staged = true;
    bool ok = true;
    for (size_t i = 0; i < json_object_array_length(commands) && ok; ++i)
        ok = derive(engine, json_object_array_get_idx(commands, i));
    json_object *reply = ok ? wt_stage(engine, preview ? "seal" : "finish", NULL) : NULL;
    engine->staged = false;
    if ((preview || !reply) && engine->handle) {
        // The original protocol rejection is retained on success.
        json_object *discarded = wt_send(engine, wt_pair("stage", wt_pair("discard", NULL)));
        if (!discarded) {
            json_object_put(reply);
            return NULL;
        }
        json_object_put(discarded);
    }
    return reply;
}

static json_object *apply(wt_engine *engine, json_object *commands, bool preview) {
    if (!wt_enter(engine)) return NULL;
    json_object *reply = NULL;
    if (json_object_is_type(commands, json_type_array)) {
        reply = engine->hooks ? staged_batch(engine, commands, preview)
            : wt_request(engine, wt_pair(preview ? "preview" : "batch", json_object_get(commands)));
        if (reply && !preview) publish(engine, reply);
    }
    wt_leave(engine, reply != NULL);
    return reply;
}

json_object *wt_engine_execute(wt_engine *engine, json_object *commands) { return apply(engine, commands, false); }
json_object *wt_engine_preview(wt_engine *engine, json_object *commands) { return apply(engine, commands, true); }

json_object *wt_engine_set(wt_engine *engine, const char *path, json_object *value) {
    if (!path) {
        wt_fail(engine, "WT_INVALID_COMMAND");
        return NULL;
    }
    json_object *commands = json_object_new_array();
    json_object_array_add(commands, set_value(path, value));
    json_object *reply = apply(engine, commands, false);
    json_object_put(commands);
    return reply;
}

static json_object *history(wt_engine *engine, const char *operation, json_object *argument) {
    if (!wt_enter(engine)) {
        json_object_put(argument);
        return NULL;
    }
    json_object *reply = wt_request(engine, wt_pair(operation, argument));
    if (reply) publish(engine, reply);
    wt_leave(engine, reply != NULL);
    return reply;
}

json_object *wt_engine_undo(wt_engine *engine) { return history(engine, "undo", NULL); }
json_object *wt_engine_redo(wt_engine *engine) { return history(engine, "redo", NULL); }

json_object *wt_engine_import(wt_engine *engine, json_object *state) {
    return history(engine, "import", wt_pair("state", json_object_get(state)));
}

json_object *wt_engine_export(wt_engine *engine) {
    if (!wt_enter(engine)) return NULL;
    json_object *reply = wt_send(engine, wt_pair("export", NULL));
    json_object *state = json_object_get(wt_get(reply, "state"));
    json_object_put(reply);
    wt_leave(engine, state != NULL);
    return state;
}
