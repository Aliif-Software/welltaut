// Test adapter for running the same synchronous TypeScript client on the
// native application ABI. Node owns the input and the returned byte buffer.
#include <node_api.h>
#include "welltaut.h"

static napi_value error(napi_env env, const char *message) {
    napi_throw_error(env, NULL, message);
    return NULL;
}

static napi_value create(napi_env env, napi_callback_info info) {
    (void)info;
    uint64_t handle = wt_session_create_v1();
    if (blood_last_trap_code() || !handle) return error(env, "Cannot allocate native session");
    napi_value token;
    if (napi_create_bigint_uint64(env, handle, &token) != napi_ok) {
        wt_session_dispose_v1(handle);
        return error(env, "Cannot encode native session");
    }
    return token;
}

static bool arguments(napi_env env, napi_callback_info info, size_t count, napi_value *args, uint64_t *handle) {
    size_t length = count;
    bool exact = false;
    return napi_get_cb_info(env, info, &length, args, NULL, NULL) == napi_ok && length == count &&
        napi_get_value_bigint_uint64(env, args[0], handle, &exact) == napi_ok && exact && *handle;
}

static napi_value submit(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    uint64_t handle;
    void *input, *output;
    size_t size;
    if (!arguments(env, info, 2, args, &handle) || napi_get_buffer_info(env, args[1], &input, &size) != napi_ok)
        return error(env, "Invalid native request");
    int32_t required = wt_session_submit_v1(handle, input, size);
    if (blood_last_trap_code() || required <= 0 || required > 134217728)
        return error(env, "Invalid native response size");
    if (napi_create_buffer(env, (size_t)required, &output, &result) != napi_ok)
        return error(env, "Cannot allocate response");
    int32_t written = wt_session_take_v1(handle, output, (size_t)required);
    if (blood_last_trap_code() || written != required) return error(env, "Cannot read native response");
    return result;
}

static napi_value dispose(napi_env env, napi_callback_info info) {
    napi_value args[1], result;
    uint64_t handle;
    if (!arguments(env, info, 1, args, &handle)) return error(env, "Invalid native session");
    int32_t released = wt_session_dispose_v1(handle);
    if (blood_last_trap_code() || released != 1) return error(env, "Cannot release native session");
    napi_get_undefined(env, &result);
    return result;
}

NAPI_MODULE_INIT() {
    napi_property_descriptor methods[] = {
        {"create", NULL, create, NULL, NULL, NULL, napi_default, NULL},
        {"submit", NULL, submit, NULL, NULL, NULL, napi_default, NULL},
        {"dispose", NULL, dispose, NULL, NULL, NULL, napi_default, NULL}
    };
    if (napi_define_properties(env, exports, 3, methods) != napi_ok) return error(env, "Cannot bind native session");
    return exports;
}
