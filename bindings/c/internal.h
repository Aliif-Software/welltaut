#ifndef WELLTAUT_EXTENSIONS_INTERNAL_H
#define WELLTAUT_EXTENSIONS_INTERNAL_H

#include "welltaut_extensions.h"
#include "welltaut.h"
#include <json-c/json.h>
#include <stdlib.h>
#include <string.h>

typedef struct wt_callback {
    void *user;
    union {
        wt_function function;
        wt_validator validator;
    } call;
} wt_callback;

typedef struct wt_hook {
    wt_plugin plugin;
    struct wt_hook *prev, *next;
} wt_hook;

typedef struct wt_subscription {
    uint64_t id;
    wt_listener listener;
    void *user;
} wt_subscription;

struct wt_view { wt_engine *owner; bool preview; };
struct wt_engine {
    uint64_t handle, revision, next_listener, next_ticket;
    bool active, staged, calling, notifying;
    wt_view view;
    wt_error_handler report;
    void *report_user;
    size_t remaining;
    json_object *error, *functions, *validators;
    json_object *remote, *tickets;
    wt_hook *hooks, *last_hook;
    wt_subscription *listeners;
    size_t listener_count, listener_capacity, removed;
};

static inline json_object *wt_get(json_object *parent, const char *key) {
    json_object *value = NULL;
    if (parent) json_object_object_get_ex(parent, key, &value);
    return value;
}

/* Pass ownership to the new container. Use json_object_get for borrowed inputs. */
static inline json_object *wt_pair(const char *key, json_object *owned) {
    json_object *object = json_object_new_object();
    json_object_object_add(object, key, owned);
    return object;
}

static inline json_object *wt_field(const char *path) {
    return wt_pair("path", path ? json_object_new_string(path) : NULL);
}

bool wt_fail(wt_engine *engine, const char *code);
bool wt_enter(wt_engine *engine);
bool wt_reject(wt_engine *engine, const char *code);
void wt_report(wt_engine *engine, const char *code, const char *path);
void wt_publish(wt_engine *engine, json_object *change);
void wt_leave(wt_engine *engine, bool success);
wt_callback *wt_find(json_object *registry, const char *name);
wt_callback *wt_bind(json_object *registry, const char *name, json_object *definition, void *user);
json_object *wt_names(json_object *registry);
json_object *wt_validation_context(wt_engine *engine, json_object *selection);

/* Both helpers consume the request. Returns an owned success reply or NULL. */
json_object *wt_send(wt_engine *engine, json_object *command);
json_object *wt_send_scalar(wt_engine *engine, const char *path, json_object *value, bool *declined);
json_object *wt_request(wt_engine *engine, json_object *command);
json_object *wt_stage(wt_engine *engine, const char *kind, json_object *payload);

#endif
