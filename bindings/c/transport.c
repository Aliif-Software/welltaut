#include "internal.h"
#include <math.h>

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

static uint64_t read_u64_le(const uint8_t *p) {
    uint64_t v = 0;
    for (int i = 0; i < 8; ++i) v |= ((uint64_t)p[i]) << (8 * i);
    return v;
}

static json_object *decode_scalar_reply(const char *path, const uint8_t *buf, size_t len) {
    if (len < 8) return NULL;
    json_object *reply = json_object_new_object();
    json_object *values = json_object_new_object();
    json_object *errors = json_object_new_object();
    json_object *decimals = json_object_new_array();
    json_object *visibility = NULL;
    if (!reply || !values || !errors || !decimals) {
        json_object_put(reply);
        json_object_put(values);
        json_object_put(errors);
        json_object_put(decimals);
        return NULL;
    }
    json_object_object_add(reply, "ok", json_object_new_boolean(1));
    json_object_object_add(reply, "revision", json_object_new_uint64(read_u64_le(buf)));
    json_object_object_add(reply, "values", values);
    json_object_object_add(reply, "errors", errors);
    json_object_object_add(reply, "decimals", decimals);

    size_t i = 8;
    char name_buf[256];
    bool can_undo = false;
    bool can_redo = false;
    while (i < len) {
        uint8_t tag = buf[i++];
        if (tag == 6) {
            can_undo = true;
            continue;
        }
        if (tag == 7) {
            can_redo = true;
            continue;
        }
        if (i + 1 > len) goto fail;
        uint8_t nlen = buf[i++];
        if (i + nlen > len) goto fail;
        const char *name = path;
        if (nlen) {
            if (memchr(buf + i, 0, nlen)) goto fail;
            memcpy(name_buf, buf + i, nlen);
            name_buf[nlen] = '\0';
            name = name_buf;
            i += nlen;
        }
        if (tag == 0) {
            if (i + 8 > len) goto fail;
            uint64_t bits = read_u64_le(buf + i);
            double d;
            memcpy(&d, &bits, sizeof(d));
            json_object_object_add(values, name, json_object_new_double(d));
            i += 8;
        } else if (tag == 1 || tag == 2) {
            json_object_object_add(values, name, json_object_new_boolean(tag == 2));
        } else if (tag == 5) {
            if (i + 2 > len) goto fail;
            uint16_t vlen = (uint16_t)(buf[i] | ((uint16_t)buf[i + 1] << 8));
            i += 2;
            if (i + vlen > len) goto fail;
            json_object_object_add(values, name, json_object_new_string_len((const char *)(buf + i), vlen));
            json_object_array_add(decimals, json_object_new_string(name));
            i += vlen;
        } else if (tag == 3 || tag == 4) {
            if (!visibility) {
                visibility = json_object_new_object();
                if (!visibility) goto fail;
                json_object_object_add(reply, "visibilityChanges", visibility);
            }
            json_object_object_add(visibility, name, json_object_new_boolean(tag == 4));
        } else {
            goto fail;
        }
    }
    json_object_object_add(reply, "canUndo", json_object_new_boolean(can_undo));
    json_object_object_add(reply, "canRedo", json_object_new_boolean(can_redo));
    return reply;
fail:
    json_object_put(reply);
    return NULL;
}

json_object *wt_send_scalar(wt_engine *engine, const char *path, json_object *value, bool *declined) {
    *declined = true;
    if (!engine || !path || !value || engine->calling || json_object_object_length(engine->functions)) return NULL;
    size_t plen = strlen(path);
    if (!plen || plen >= 256) return NULL;
    for (size_t i = 0; i < plen; ++i) {
        if ((unsigned char)path[i] >= 128) return NULL;
    }
    double num;
    int32_t mode;
    enum json_type kind = json_object_get_type(value);
    if (kind == json_type_boolean) {
        num = json_object_get_boolean(value) ? 1.0 : 0.0;
        mode = 3;
    } else if (kind == json_type_int) {
        int64_t iv = json_object_get_int64(value);
        if (iv < -9007199254740991LL || iv > 9007199254740991LL) return NULL;
        num = (double)iv;
        mode = 0;
    } else if (kind == json_type_double) {
        num = json_object_get_double(value);
        if (!isfinite(num)) return NULL;
        if (num == 0.0) num = 0.0;
        mode = 0;
    } else {
        return NULL;
    }
    uint8_t out[4096];
    int32_t n = wt_session_edit_v2(engine->handle, (const uint8_t *)path, plen, num, mode, out, sizeof(out));
    if (blood_last_trap_code() || n < -134217728) {
        *declined = false;
        wt_session_dispose_v1(engine->handle);
        engine->handle = 0;
        wt_fail(engine, "WT_TRANSPORT_ERROR");
        return NULL;
    }
    if (n == 0) return NULL;
    *declined = false;
    if (n < -3) {
        json_object *reply = receive(engine->handle, -n);
        if (!reply) {
            wt_session_dispose_v1(engine->handle);
            engine->handle = 0;
            wt_fail(engine, "WT_TRANSPORT_ERROR");
            return NULL;
        }
        if (json_object_get_boolean(wt_get(reply, "ok"))) return reply;
        set_error(engine, reply);
        return NULL;
    }
    if (n < 8 || (size_t)n > sizeof(out)) {
        wt_session_dispose_v1(engine->handle);
        engine->handle = 0;
        wt_fail(engine, "WT_TRANSPORT_ERROR");
        return NULL;
    }
    json_object *reply = decode_scalar_reply(path, out, (size_t)n);
    if (!reply) {
        wt_session_dispose_v1(engine->handle);
        engine->handle = 0;
        wt_fail(engine, "WT_TRANSPORT_ERROR");
    }
    return reply;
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
