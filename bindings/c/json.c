#include "internal.h"
#include <limits.h>
#include <math.h>

static bool valid_utf8(const unsigned char *bytes, size_t length) {
    size_t i = 0;
    while (i < length) {
        unsigned char c = bytes[i];
        if (c < 0x80) { i += 1; continue; }
        if (c >= 0xC2 && c <= 0xDF) {
            if (i + 1 >= length || (bytes[i + 1] & 0xC0) != 0x80) return false;
            i += 2;
        } else if (c >= 0xE0 && c <= 0xEF) {
            if (i + 2 >= length || (bytes[i + 1] & 0xC0) != 0x80 || (bytes[i + 2] & 0xC0) != 0x80) return false;
            if (c == 0xE0 && bytes[i + 1] < 0xA0) return false;
            if (c == 0xED && bytes[i + 1] >= 0xA0) return false;
            i += 3;
        } else if (c >= 0xF0 && c <= 0xF4) {
            if (i + 3 >= length || (bytes[i + 1] & 0xC0) != 0x80 || (bytes[i + 2] & 0xC0) != 0x80 ||
                (bytes[i + 3] & 0xC0) != 0x80) return false;
            if (c == 0xF0 && bytes[i + 1] < 0x90) return false;
            if (c == 0xF4 && bytes[i + 1] > 0x8F) return false;
            i += 4;
        } else {
            return false;
        }
    }
    return true;
}

static int hex_digit(unsigned char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static bool parse_u16_escape(const unsigned char *bytes, size_t length, size_t at, unsigned int *out) {
    if (at + 6 > length || bytes[at] != '\\' || bytes[at + 1] != 'u') return false;
    int d0 = hex_digit(bytes[at + 2]);
    int d1 = hex_digit(bytes[at + 3]);
    int d2 = hex_digit(bytes[at + 4]);
    int d3 = hex_digit(bytes[at + 5]);
    if (d0 < 0 || d1 < 0 || d2 < 0 || d3 < 0) return false;
    *out = (unsigned int)((d0 << 12) | (d1 << 8) | (d2 << 4) | d3);
    return true;
}

static bool valid_json_surrogates(const unsigned char *bytes, size_t length) {
    bool in_string = false;
    for (size_t i = 0; i < length; ++i) {
        unsigned char c = bytes[i];
        if (!in_string) {
            if (c == '"') in_string = true;
            continue;
        }
        if (c == '"') {
            in_string = false;
            continue;
        }
        if (c == '\\') {
            if (i + 1 >= length) return false;
            if (bytes[i + 1] == 'u') {
                unsigned int code = 0;
                if (!parse_u16_escape(bytes, length, i, &code)) return false;
                if (code >= 0xD800 && code <= 0xDBFF) {
                    unsigned int low = 0;
                    if (!parse_u16_escape(bytes, length, i + 6, &low) || low < 0xDC00 || low > 0xDFFF) return false;
                    i += 11;
                } else if (code >= 0xDC00 && code <= 0xDFFF) {
                    return false;
                } else {
                    i += 5;
                }
            } else {
                i += 1;
            }
        }
    }
    return true;
}

static bool valid_json_tree(const json_object *value) {
    if (!value) return true;
    json_type type = json_object_get_type(value);
    if (type == json_type_double) return isfinite(json_object_get_double(value));
    if (type == json_type_array) {
        size_t count = json_object_array_length(value);
        for (size_t i = 0; i < count; ++i) {
            if (!valid_json_tree(json_object_array_get_idx(value, i))) return false;
        }
        return true;
    }
    if (type == json_type_object) {
        json_object_object_foreach((json_object *)value, key, child) {
            (void)key;
            if (!valid_json_tree(child)) return false;
        }
    }
    return true;
}

bool wt_json_parse(const char *text, json_object **out) {
    if (!out) return false;
    *out = NULL;
    if (!text) return false;
    size_t length = strlen(text);
    if (length >= INT_MAX) return false;
    if (!valid_utf8((const unsigned char *)text, length)) return false;
    if (!valid_json_surrogates((const unsigned char *)text, length)) return false;
    json_tokener *parser = json_tokener_new_ex(256);
    if (!parser) return false;
    json_tokener_set_flags(parser, JSON_TOKENER_STRICT | JSON_TOKENER_VALIDATE_UTF8);
    json_object *value = json_tokener_parse_ex(parser, text, (int)length + 1);
    bool ok = json_tokener_get_error(parser) == json_tokener_success && valid_json_tree(value);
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

json_object *wt_json_new_boolean(bool value) { return json_object_new_boolean(value); }

json_object *wt_json_new_string_len(const char *text, size_t length) {
    if (!text || length >= INT_MAX || !valid_utf8((const unsigned char *)text, length)) return NULL;
    return json_object_new_string_len(text, (int)length);
}

json_object *wt_json_new_string(const char *text) {
    return text ? wt_json_new_string_len(text, strlen(text)) : NULL;
}

json_object *wt_json_new_array(json_object *const *items, size_t count) {
    if ((!items && count) || count > INT_MAX) return NULL;
    json_object *array = json_object_new_array_ext((int)count);
    if (!array) return NULL;
    for (size_t i = 0; i < count; ++i) {
        json_object *item = json_object_get(items[i]);
        if (json_object_array_add(array, item) != 0) {
            json_object_put(item);
            json_object_put(array);
            return NULL;
        }
    }
    return array;
}

json_object *wt_json_new_object(const wt_json_entry *entries, size_t count) {
    if ((!entries && count) || count > INT_MAX) return NULL;
    json_object *object = json_object_new_object();
    if (!object) return NULL;
    for (size_t i = 0; i < count; ++i) {
        json_object *value = json_object_get(entries[i].value);
        if (!entries[i].key || !valid_utf8((const unsigned char *)entries[i].key, strlen(entries[i].key)) ||
            json_object_object_add(object, entries[i].key, value) != 0) {
            json_object_put(value);
            json_object_put(object);
            return NULL;
        }
    }
    return object;
}

json_object *wt_json_retain(json_object *value) { return json_object_get(value); }
void wt_json_release(json_object *value) { json_object_put(value); }
