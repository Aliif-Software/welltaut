#ifndef WELLTAUT_EXTENSIONS_INTERNAL_H
#define WELLTAUT_EXTENSIONS_INTERNAL_H

#include "welltaut_extensions.h"
#include "welltaut.h"
#include <stdlib.h>
#include <string.h>

typedef struct wt_callback {
    char *name;
    void *user;
    union {
        wt_function function;
        wt_validator validator;
    } call;
    struct wt_callback *next;
} wt_callback;

typedef struct wt_hook {
    wt_plugin plugin;
    struct wt_hook *prev, *next;
} wt_hook;

typedef struct wt_subscription {
    uint64_t id;
    wt_listener listener;
    void *user;
    struct wt_subscription *next;
} wt_subscription;

struct wt_view { wt_engine *owner; };
struct wt_engine {
    uint64_t handle, revision, next_listener, next_ticket;
    bool active, staged, calling, notifying;
    wt_view view;
    json_object *error, *definitions;
    wt_callback *functions, *validators;
    struct wt_remote *remote;
    wt_hook *hooks, *last_hook;
    wt_subscription *listeners;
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
void wt_leave(wt_engine *engine, bool success);
wt_callback *wt_find(wt_callback *list, const char *name);
wt_callback *wt_bind(wt_callback **list, const char *name, void *user);
void wt_release_callbacks(wt_callback *list);
void wt_release_remote(struct wt_remote *list);
json_object *wt_validation_context(wt_engine *engine, json_object *selection);

/* Both helpers consume the request. Returns an owned success reply or NULL. */
json_object *wt_send(wt_engine *engine, json_object *command);
json_object *wt_request(wt_engine *engine, json_object *command);
json_object *wt_stage(wt_engine *engine, const char *kind, json_object *payload);

#endif
