#include "internal.h"

wt_engine *wt_engine_create(void) {
    wt_engine *engine = calloc(1, sizeof(*engine));
    if (!engine) return NULL;
    engine->handle = wt_session_create_v1();
    if (blood_last_trap_code() || !engine->handle) {
        free(engine);
        return NULL;
    }
    engine->view.owner = engine;
    engine->functions = json_object_new_object();
    engine->validators = json_object_new_object();
    engine->remote = json_object_new_object();
    engine->tickets = json_object_new_object();
    if (!engine->functions || !engine->validators || !engine->remote || !engine->tickets) {
        wt_engine_destroy(engine);
        return NULL;
    }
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
    free(engine->listeners);
    json_object_put(engine->functions);
    json_object_put(engine->validators);
    json_object_put(engine->tickets);
    json_object_put(engine->remote);
    json_object_put(engine->error);
    bool ok = !engine->handle || (wt_session_dispose_v1(engine->handle) == 1 && !blood_last_trap_code());
    free(engine);
    return ok;
}

uint64_t wt_engine_revision(const wt_engine *engine) { return engine ? engine->revision : 0; }
const wt_view *wt_engine_view(const wt_engine *engine) { return engine ? &engine->view : NULL; }
bool wt_view_is_compiled(const wt_view *view) { return view && view->owner->handle && view->owner->revision; }

static json_object *read_view(const wt_view *view, const char *operation, const char *path) {
    if (!view) return NULL;
    wt_engine *engine = view->owner;
    bool standalone = !engine->active;
    if (standalone && !wt_enter(engine)) return NULL;
    if (engine->calling) {
        wt_fail(engine, "REENTRANT_TRANSACTION");
        return NULL;
    }
    if (!path || !engine->handle) {
        wt_fail(engine, !path ? "WT_INVALID_PATH" : "WT_SESSION_CLOSED");
        if (standalone) wt_leave(engine, false);
        return NULL;
    }
    json_object *query = wt_pair(operation, json_object_new_string(path));
    json_object *reply = engine->staged || view->preview ? wt_stage(engine, "read", query) : wt_send(engine, query);
    if (standalone) wt_leave(engine, reply != NULL);
    return reply;
}

static json_object *read_member(const wt_view *view, const char *operation, const char *path, const char *key) {
    json_object *reply = read_view(view, operation, path);
    json_object *value = json_object_get(wt_get(reply, key));
    json_object_put(reply);
    return value;
}

json_object *wt_view_cell(const wt_view *view, const char *path) {
    return read_member(view, "cell", path, "cell");
}

json_object *wt_view_explain(const wt_view *view, const char *path) {
    return read_member(view, "explain", path, "explanation");
}

json_object *wt_view_rows(const wt_view *view, const char *path) {
    return read_member(view, "rows", path, "rows");
}

json_object *wt_view_value(const wt_view *view, const char *path) {
    if (!wt_view_is_compiled(view)) return NULL;
    json_object *field = wt_view_cell(view, path);
    json_object *value = json_object_get(wt_get(field, "value"));
    json_object_put(field);
    return value;
}

bool wt_view_is_visible(const wt_view *view, const char *path) {
    json_object *reply = read_view(view, "lookup", path);
    json_object *field = wt_get(reply, "field");
    bool visible = reply && (!field || json_object_get_boolean(wt_get(field, "visible")));
    json_object_put(reply);
    return visible;
}

bool wt_engine_register_plugin(wt_engine *engine, const wt_plugin *plugin) {
    if (!wt_enter(engine)) return false;
    if (!plugin) return wt_reject(engine, "WT_INVALID_PLUGIN");
    for (wt_hook *hook = engine->hooks; hook; hook = hook->next) {
        const wt_plugin *installed = &hook->plugin;
        if (installed->user == plugin->user && installed->init == plugin->init &&
            installed->on_compile == plugin->on_compile && installed->derive_commands == plugin->derive_commands &&
            installed->after_transaction == plugin->after_transaction && installed->on_destroy == plugin->on_destroy) {
            wt_leave(engine, true);
            return true;
        }
    }
    wt_hook *entry = calloc(1, sizeof(*entry));
    if (!entry) return wt_reject(engine, "WT_ALLOCATION_FAILED");
    bool ok = !plugin->init || plugin->init(plugin->user, &engine->view);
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

/* IDs increase monotonically. Keep registration order while allowing binary
 * search and amortized constant-time appends, even inside a callback. */
uint64_t wt_engine_subscribe(wt_engine *engine, wt_listener listener, void *user) {
    if (!engine || !engine->handle || !listener || engine->next_listener == UINT64_MAX) return 0;
    if (engine->listener_count == engine->listener_capacity) {
        if (engine->listener_capacity > SIZE_MAX / 2 / sizeof(wt_subscription)) return 0;
        size_t capacity = engine->listener_capacity ? 2 * engine->listener_capacity : 8;
        wt_subscription *items = realloc(engine->listeners, capacity * sizeof(*items));
        if (!items) return 0;
        engine->listeners = items;
        engine->listener_capacity = capacity;
    }
    uint64_t id = ++engine->next_listener;
    engine->listeners[engine->listener_count++] = (wt_subscription){ id, listener, user };
    return id;
}

static void collect_listeners(wt_engine *engine) {
    if (!engine->removed || engine->removed < engine->listener_count / 2) return;
    size_t kept = 0;
    for (size_t i = 0; i < engine->listener_count; ++i) {
        wt_subscription item = engine->listeners[i];
        if (item.listener) engine->listeners[kept++] = item;
    }
    engine->listener_count = kept;
    engine->removed = 0;
}

static int compare_subscription(const void *key, const void *item) {
    uint64_t id = *(const uint64_t *)key;
    uint64_t other = ((const wt_subscription *)item)->id;
    return (id > other) - (id < other);
}

bool wt_engine_unsubscribe(wt_engine *engine, uint64_t subscription) {
    if (!engine || !subscription || !engine->listener_count) return false;
    wt_subscription *item = bsearch(&subscription, engine->listeners, engine->listener_count,
                                    sizeof(*item), compare_subscription);
    if (!item || !item->listener) return false;
    item->listener = NULL;
    item->user = NULL;
    ++engine->removed;
    if (!engine->notifying) collect_listeners(engine);
    return true;
}

void wt_publish(wt_engine *engine, json_object *change) {
    uint64_t revision = json_object_get_uint64(wt_get(change, "revision"));
    if (engine->revision == revision) return;
    engine->revision = revision;
    for (wt_hook *entry = engine->hooks; entry; entry = entry->next) {
        wt_plugin *plugin = &entry->plugin;
        if (plugin->after_transaction) plugin->after_transaction(plugin->user, &engine->view, change);
    }

    // A callback can reallocate the array or retire the next listener.
    // Take only the count and current item, never a pointer across a call.
    engine->notifying = true;
    const size_t count = engine->listener_count;
    for (size_t i = 0; i < count; ++i) {
        wt_subscription item = engine->listeners[i];
        if (item.listener) item.listener(item.user, change);
    }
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

static json_object *history(wt_engine *engine, const char *operation, json_object *argument) {
    if (!wt_enter(engine)) {
        json_object_put(argument);
        return NULL;
    }
    json_object *reply = wt_request(engine, wt_pair(operation, argument));
    if (reply) wt_publish(engine, reply);
    wt_leave(engine, reply != NULL);
    return reply;
}

json_object *wt_engine_undo(wt_engine *engine) { return history(engine, "undo", NULL); }
json_object *wt_engine_redo(wt_engine *engine) { return history(engine, "redo", NULL); }

json_object *wt_engine_import_with_options(wt_engine *engine, json_object *state, json_object *options) {
    json_object *input = wt_pair("state", json_object_get(state));
    if (options) json_object_object_add(input, "options", json_object_get(options));
    return history(engine, "import", input);
}

json_object *wt_engine_import(wt_engine *engine, json_object *state) {
    return wt_engine_import_with_options(engine, state, NULL);
}

/* Consume the input, return a detached member of the reply. */
static json_object *query_member(wt_engine *engine, json_object *input, const char *key) {
    json_object *reply = wt_request(engine, input);
    json_object *result = json_object_get(wt_get(reply, key));
    json_object_put(reply);
    wt_leave(engine, result != NULL);
    return result;
}

json_object *wt_engine_export(wt_engine *engine) {
    if (!wt_enter(engine)) return NULL;
    return query_member(engine, wt_pair("export", NULL), "state");
}

json_object *wt_engine_lint(wt_engine *engine, json_object *schema, json_object *options) {
    if (!wt_enter(engine)) return NULL;
    json_object *input = wt_pair("schema", json_object_get(schema));
    if (options) json_object_object_add(input, "options", json_object_get(options));
    json_object_object_add(input, "custom", wt_names(engine->functions));
    return query_member(engine, wt_pair("lint", input), "lint");
}

json_object *wt_engine_migrate(wt_engine *engine, json_object *state, json_object *steps) {
    if (!wt_enter(engine)) return NULL;
    json_object *input = wt_pair("state", json_object_get(state));
    json_object_object_add(input, "steps", json_object_get(steps));
    return query_member(engine, wt_pair("migrate", input), "state");
}

json_object *wt_engine_export_structured(wt_engine *engine, json_object *options) {
    if (!wt_enter(engine)) return NULL;
    json_object *input = options ? json_object_get(options) : json_object_new_object();
    return query_member(engine, wt_pair("structuredExport", input), "data");
}
