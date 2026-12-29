#include "internal.h"

typedef struct wt_check {
    wt_async_validator start;
    void *user;
    struct wt_check *next;
} wt_check;

/* Blood owns one pending validation per path. The host issues a fresh ticket
 * for each callback so a duplicate completion cannot consume its successor. */
typedef struct wt_remote {
    struct wt_remote *next;
    wt_check *first, *current;
    uint64_t request, ticket;
    json_object *candidate, *messages;
    char path[];
} wt_remote;

static void forget(wt_remote *field) {
    field->current = NULL;
    field->request = field->ticket = 0;
    json_object_put(field->candidate);
    json_object_put(field->messages);
    field->candidate = field->messages = NULL;
}

void wt_release_remote(wt_remote *list) {
    while (list) {
        wt_remote *next = list->next;
        forget(list);
        while (list->first) {
            wt_check *check = list->first;
            list->first = check->next;
            free(check);
        }
        free(list);
        list = next;
    }
}

static wt_remote **find_path(wt_engine *engine, const char *path) {
    wt_remote **link = &engine->remote;
    while (*link && strcmp((*link)->path, path) != 0) link = &(*link)->next;
    return link;
}

static json_object *async_command(const char *type, const char *path, uint64_t request) {
    json_object *command = wt_pair("type", json_object_new_string(type));
    if (path) json_object_object_add(command, "path", json_object_new_string(path));
    if (request) json_object_object_add(command, "ticket", json_object_new_uint64(request));
    return command;
}

static bool configure(wt_engine *engine, const char *path, wt_async_validator start, void *user) {
    if (!wt_enter(engine)) return false;
    if (!path) {
        wt_leave(engine, false);
        return false;
    }
    wt_remote **link = find_path(engine, path);
    wt_remote *created = NULL;
    wt_check *check = NULL;
    if (start) {
        if (!*link) created = calloc(1, sizeof(*created) + strlen(path) + 1);
        check = calloc(1, sizeof(*check));
        if (!check || (!*link && !created)) {
            free(created);
            free(check);
            wt_fail(engine, "WT_ALLOCATION_FAILED");
            wt_leave(engine, false);
            return false;
        }
    }
    const char *operation = start ? "register" : "unregister";
    json_object *reply = wt_send(engine, wt_pair("asyncValidation", async_command(operation, path, 0)));
    bool ok = reply != NULL;
    if (!ok) {
        free(created);
        free(check);
    } else if (start) {
        if (created) {
            memcpy(created->path, path, strlen(path) + 1);
            *link = created;
        }
        forget(*link);
        wt_check **tail = &(*link)->first;
        while (*tail) tail = &(*tail)->next;
        check->start = start;
        check->user = user;
        *tail = check;
    } else if (*link) {
        wt_remote *removed = *link;
        *link = removed->next;
        removed->next = NULL;
        wt_release_remote(removed);
    }
    json_object_put(reply);
    wt_leave(engine, ok);
    return ok;
}

bool wt_engine_register_async_validator(wt_engine *engine, const char *path, wt_async_validator start, void *user) {
    if (!start) return wt_fail(engine, "WT_INVALID_COMMAND");
    return configure(engine, path, start, user);
}

bool wt_engine_unregister_async_validator(wt_engine *engine, const char *path) {
    return configure(engine, path, NULL, NULL);
}

static wt_remote *pending(wt_engine *engine, uint64_t ticket) {
    if (ticket) {
        for (wt_remote *field = engine->remote; field; field = field->next)
            if (field->ticket == ticket) return field;
    }
    return NULL;
}

static bool cancel(wt_engine *engine, wt_remote *field) {
    json_object *command = async_command("cancel", field->path, field->request);
    json_object *reply = wt_send(engine, wt_pair("asyncValidation", command));
    if (!reply) return false;
    json_object_put(reply);
    forget(field);
    return true;
}

bool wt_engine_cancel_async(wt_engine *engine, uint64_t ticket) {
    if (!wt_enter(engine)) return false;
    wt_remote *field = pending(engine, ticket);
    bool ok = !field || cancel(engine, field);
    wt_leave(engine, ok);
    return ok;
}

static bool schedule(wt_engine *engine, wt_remote *field, wt_check *check) {
    field->current = check;
    if (engine->next_ticket != UINT64_MAX) {
        field->ticket = ++engine->next_ticket;
        if (check->start(check->user, &engine->view, field->path, field->candidate, field->ticket)) return true;
    }
    if (cancel(engine, field)) wt_fail(engine, "WT_VALIDATION_ABORTED");
    return false;
}

bool wt_engine_validate_async(wt_engine *engine, const char *path, json_object *value, uint64_t *ticket) {
    if (!wt_enter(engine)) return false;
    if (ticket) *ticket = 0;
    wt_remote *field = path ? *find_path(engine, path) : NULL;
    if (!field || !ticket) {
        wt_leave(engine, false);
        return false;
    }
    json_object *candidate = NULL;
    if (value && json_object_deep_copy(value, &candidate, NULL) != 0) {
        wt_leave(engine, false);
        return false;
    }
    json_object *command = async_command("begin", path, 0);
    json_object_object_add(command, "value", json_object_get(candidate));
    json_object *reply = wt_send(engine, wt_pair("asyncValidation", command));
    if (!reply) {
        json_object_put(candidate);
        wt_leave(engine, false);
        return false;
    }
    forget(field);
    field->request = json_object_get_uint64(wt_get(reply, "ticket"));
    json_object_put(reply);
    bool ok = true;
    if (field->request) {
        field->candidate = candidate;
        field->messages = json_object_new_array();
        ok = schedule(engine, field, field->first);
        if (ok) *ticket = field->ticket;
    } else json_object_put(candidate);
    wt_leave(engine, ok);
    return ok;
}

static json_object *incomplete(bool waiting) {
    json_object *reply = wt_pair("ok", json_object_new_boolean(true));
    json_object_object_add(reply, "accepted", json_object_new_boolean(false));
    if (waiting) json_object_object_add(reply, "pending", json_object_new_boolean(true));
    return reply;
}

static json_object *finish(wt_engine *engine, wt_remote *field) {
    json_object *selection = wt_field(field->path);
    json_object_object_add(selection, "value", json_object_get(field->candidate));
    json_object *data = wt_validation_context(engine, selection);
    json_object_put(selection);
    if (!data) return NULL;
    json_object *command = async_command("resolve", field->path, field->request);
    json_object_object_add(command, "errors", json_object_get(field->messages));
    json_object_object_add(command, "context", data);
    return wt_request(engine, wt_pair("asyncValidation", command));
}

static json_object *resolve(wt_engine *engine, uint64_t ticket, json_object *errors) {
    wt_remote *field = pending(engine, ticket);
    if (!field) return incomplete(false);
    json_object *state = wt_send(engine, wt_pair("asyncValidation", async_command("inspect", NULL, 0)));
    if (!state) return NULL;
    uint64_t current = json_object_get_uint64(wt_get(wt_get(state, "pending"), field->path));
    json_object_put(state);
    if (current != field->request) {
        forget(field);
        return incomplete(false);
    }
    if (!json_object_is_type(errors, json_type_array)) return NULL;
    size_t count = json_object_array_length(errors);
    for (size_t i = 0; i < count; ++i)
        if (!json_object_is_type(json_object_array_get_idx(errors, i), json_type_string)) return NULL;
    for (size_t i = 0; i < count; ++i) {
        json_object *message = json_object_array_get_idx(errors, i);
        json_object_array_add(field->messages,
            json_object_new_string_len(json_object_get_string(message), json_object_get_string_len(message)));
    }
    if (field->current->next)
        return schedule(engine, field, field->current->next) ? incomplete(true) : NULL;
    json_object *reply = finish(engine, field);
    if (reply) forget(field);
    else if (count) json_object_array_del_idx(field->messages, json_object_array_length(field->messages) - count, count);
    return reply;
}

json_object *wt_engine_resolve_async(wt_engine *engine, uint64_t ticket, json_object *errors) {
    if (!wt_enter(engine)) return NULL;
    json_object *reply = resolve(engine, ticket, errors);
    wt_leave(engine, reply != NULL);
    return reply;
}
