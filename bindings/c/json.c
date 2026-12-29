#include "internal.h"
#include <limits.h>
#include <math.h>

bool wt_json_parse(const char *text, json_object **out) {
    if (!out) return false;
    *out = NULL;
    if (!text) return false;
    size_t length = strlen(text);
    if (length >= INT_MAX) return false;
    json_tokener *parser = json_tokener_new_ex(256);
    if (!parser) return false;
    json_tokener_set_flags(parser, JSON_TOKENER_STRICT | JSON_TOKENER_VALIDATE_UTF8);
    json_object *value = json_tokener_parse_ex(parser, text, (int)length + 1);
    bool ok = json_tokener_get_error(parser) == json_tokener_success;
    json_tokener_free(parser);
    if (ok) *out = value;
    else json_object_put(value);
    return ok;
}

const char *wt_json_text(json_object *value) {
    return json_object_to_json_string_ext(value, JSON_C_TO_STRING_PLAIN);
}

bool wt_json_member(const json_object *value, const char *name, json_object **out) {
    if (!out) return false;
    *out = NULL;
    return name && json_object_is_type(value, json_type_object) && json_object_object_get_ex(value, name, out);
}

bool wt_json_item(const json_object *array, size_t index, json_object **out) {
    if (!out) return false;
    *out = NULL;
    if (!json_object_is_type(array, json_type_array) || index >= json_object_array_length(array)) return false;
    *out = json_object_array_get_idx(array, index);
    return true;
}

const char *wt_json_get_string(json_object *value, size_t *length) {
    if (!json_object_is_type(value, json_type_string)) return NULL;
    if (length) *length = (size_t)json_object_get_string_len(value);
    return json_object_get_string(value);
}

bool wt_json_get_number(const json_object *value, double *out) {
    if (!out || (!json_object_is_type(value, json_type_int) && !json_object_is_type(value, json_type_double)))
        return false;
    double number = json_object_get_double(value);
    if (!isfinite(number)) return false;
    *out = number;
    return true;
}

bool wt_json_get_boolean(const json_object *value, bool *out) {
    if (!out || !json_object_is_type(value, json_type_boolean)) return false;
    *out = json_object_get_boolean(value);
    return true;
}

json_object *wt_json_new_number(double number) {
    return isfinite(number) ? json_object_new_double(number) : NULL;
}

json_object *wt_json_retain(json_object *value) { return json_object_get(value); }
void wt_json_release(json_object *value) { json_object_put(value); }
