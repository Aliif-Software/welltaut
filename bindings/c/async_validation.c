#include "internal.h"
#include <inttypes.h>
#include <stdio.h>

typedef struct wt_check {
    wt_async_validator start;
    void *user;
    struct wt_check *next;
} wt_check;

/* Blood owns one pending validation per path. The host issues a fresh ticket
 * for each callback so a duplicate completion cannot consume its successor. */
typedef struct wt_remote {
    wt_check *first, *last, *current;
    uint64_t request, ticket;
    json_object *candidate, *messages;
    char path[];
} wt_remote;

/* Each path owns a chain. The ticket index references the same entry only
 * while a callback is pending. Neither index stores a pointer in JSON text. */
static void release_field(json_object *entry, void *data) {
    (void)entry;
    wt_remote *field = data;
    while (field->first) {
        wt_check *check = field->first;
        field->first = check->next;
        free(check);
    }
    json_object_put(field->candidate);
    json_object_put(field->messages);
    free(field);
}

static wt_remote *lookup(json_object *index, const char *key) {
    json_object *entry = wt_get(index, key);
    return entry ? json_object_get_userdata(entry) : NULL;
}

static wt_remote *add_field(wt_engine *engine, const char *path) {
    wt_remote *field = calloc(1, sizeof(*field) + strlen(path) + 1);
    if (!field) return NULL;
    json_object *entry = json_object_new_object();
    if (!entry) {
        free(field);
        return NULL;
    }
    memcpy(field->path, path, strlen(path) + 1);
    json_object_set_userdata(entry, field, release_field);
    if (json_object_object_add(engine->remote, path, entry) != 0) {
        json_object_put(entry);
        return NULL;
    }
    return field;
}

static const char *ticket_key(uint64_t ticket, char key[21]) {
    snprintf(key, 21, "%" PRIu64, ticket);
    return key;
}

static wt_remote *pending(wt_engine *engine, uint64_t ticket) {
    char key[21];
    return ticket ? lookup(engine->tickets, ticket_key(ticket, key)) : NULL;
}

static void retire(wt_engine *engine, wt_remote *field) {
    if (!field->ticket) return;
    char key[21];
    json_object_object_del(engine->tickets, ticket_key(field->ticket, key));
    field->ticket = 0;
}

static void forget(wt_engine *engine, wt_remote *field) {
    retire(engine, field);
    field->current = NULL;
    field->request = 0;
    json_object_put(field->candidate);
    json_object_put(field->messages);
    field->candidate = field->messages = NULL;
}

static json_object *async_command(const char *type, const char *path, uint64_t request) {
    json_object *command = wt_pair("type", json_object_new_string(type));
    if (path) json_object_object_add(command, "path", json_object_new_string(path));
    if (request) json_object_object_add(command, "ticket", json_object_new_uint64(request));
    return command;
}

static bool configure(wt_engine *engine, const char *path, wt_async_validator start, void *user, bool remove) {
    if (!wt_enter(engine)) return false;
    if (!path) return wt_reject(engine, "WT_INVALID_PATH");
    if (!remove && !start) return wt_reject(engine, "WT_INVALID_CALLBACK");
    wt_remote *field = lookup(engine->remote, path);
    wt_check *check = start ? calloc(1, sizeof(*check)) : NULL;
    if (start && !check) return wt_reject(engine, "WT_ALLOCATION_FAILED");
    bool created = start && !field;
    if (created) {
        field = add_field(engine, path);
        if (!field) {
            free(check);
            return wt_reject(engine, "WT_ALLOCATION_FAILED");
        }
    }

    const char *operation = start ? "register" : "unregister";
    json_object *reply = wt_send(engine, wt_pair("asyncValidation", async_command(operation, path, 0)));
    if (!reply) {
        if (created) json_object_object_del(engine->remote, path);
        free(check);
        wt_leave(engine, false);
        return false;
    }
    json_object_put(reply);
    if (field) forget(engine, field);
    if (check) {
        check->start = start;
        check->user = user;
        if (field->last) field->last->next = check;
        else field->first = check;
        field->last = check;
    } else json_object_object_del(engine->remote, path);
    wt_leave(engine, true);
    return true;
}

bool wt_engine_register_async_validator(wt_engine *engine, const char *path, wt_async_validator start, void *user) {
    return configure(engine, path, start, user, false);
}

bool wt_engine_unregister_async_validator(wt_engine *engine, const char *path) {
    return configure(engine, path, NULL, NULL, true);
}

static bool cancel(wt_engine *engine, wt_remote *field) {
    json_object *command = async_command("cancel", field->path, field->request);
    json_object *reply = wt_send(engine, wt_pair("asyncValidation", command));
    if (!reply) {
        if (!engine->handle) forget(engine, field);
        return false;
    }
    json_object_put(reply);
    forget(engine, field);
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
    retire(engine, field);
    const char *failure = "WT_VALIDATION_ABORTED";
    if (engine->next_ticket != UINT64_MAX) {
        uint64_t ticket = ++engine->next_ticket;
        char key[21];
        json_object *entry = json_object_get(wt_get(engine->remote, field->path));
        if (json_object_object_add(engine->tickets, ticket_key(ticket, key), entry) == 0) {
            field->ticket = ticket;
            field->current = check;
            bool started = check->start(check->user, &engine->view, field->path, field->candidate, ticket);
            if (!engine->handle) {
                forget(engine, field);
                return false;
            }
            if (started) return true;
        } else {
            json_object_put(entry);
            failure = "WT_ALLOCATION_FAILED";
        }
    }
    if (cancel(engine, field)) wt_fail(engine, failure);
    return false;
}

bool wt_engine_validate_async(wt_engine *engine, const char *path, json_object *value, uint64_t *ticket) {
    if (!wt_enter(engine)) return false;
    if (ticket) *ticket = 0;
    if (!path) return wt_reject(engine, "WT_INVALID_PATH");
    if (!ticket) return wt_reject(engine, "WT_INVALID_TICKET");
    wt_remote *field = lookup(engine->remote, path);
    if (!field) return wt_reject(engine, "WT_ASYNC_VALIDATOR_NOT_FOUND");
    json_object *candidate = NULL;
    if (value && json_object_deep_copy(value, &candidate, NULL) != 0)
        return wt_reject(engine, "WT_ALLOCATION_FAILED");
    json_object *command = async_command("begin", path, 0);
    json_object_object_add(command, "value", json_object_get(candidate));
    json_object *reply = wt_send(engine, wt_pair("asyncValidation", command));
    if (!reply) {
        json_object_put(candidate);
        wt_leave(engine, false);
        return false;
    }
    forget(engine, field);
    field->request = json_object_get_uint64(wt_get(reply, "ticket"));
    json_object_put(reply);
    bool ok = true;
    if (field->request) {
        field->messages = json_object_new_array();
        if (!field->messages) {
            json_object_put(candidate);
            wt_fail(engine, "WT_ALLOCATION_FAILED");
            wt_leave(engine, false);
            return false;
        }
        field->candidate = candidate;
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
    json_object *query = async_command("pending", field->path, field->request);
    json_object *state = wt_send(engine, wt_pair("asyncValidation", query));
    if (!state) return NULL;
    bool current = json_object_get_boolean(wt_get(state, "pending"));
    json_object_put(state);
    if (!current) {
        forget(engine, field);
        return incomplete(false);
    }
    if (!json_object_is_type(errors, json_type_array)) {
        wt_fail(engine, "WT_INVALID_VALIDATION_MESSAGES");
        return NULL;
    }
    size_t count = json_object_array_length(errors);
    for (size_t i = 0; i < count; ++i)
        if (!json_object_is_type(json_object_array_get_idx(errors, i), json_type_string)) {
            wt_fail(engine, "WT_INVALID_VALIDATION_MESSAGES");
            return NULL;
        }
    size_t added = 0;
    for (size_t i = 0; i < count; ++i) {
        json_object *message = json_object_array_get_idx(errors, i);
        json_object *copy = json_object_new_string_len(json_object_get_string(message), json_object_get_string_len(message));
        if (!copy || json_object_array_add(field->messages, copy) != 0) {
            json_object_put(copy);
            if (added) json_object_array_del_idx(field->messages, json_object_array_length(field->messages) - added, added);
            wt_fail(engine, "WT_ALLOCATION_FAILED");
            return NULL;
        }
        added += 1;
    }
    if (field->current->next)
        return schedule(engine, field, field->current->next) ? incomplete(true) : NULL;
    json_object *reply = finish(engine, field);
    if (reply) forget(engine, field);
    else if (added) json_object_array_del_idx(field->messages, json_object_array_length(field->messages) - added, added);
    return reply;
}

json_object *wt_engine_resolve_async(wt_engine *engine, uint64_t ticket, json_object *errors) {
    if (!wt_enter(engine)) return NULL;
    json_object *reply = resolve(engine, ticket, errors);
    wt_leave(engine, reply != NULL);
    return reply;
}
