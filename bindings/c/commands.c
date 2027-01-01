#include "internal.h"

static json_object *action(const char *type, const char *path) {
    if (!path) return NULL;
    json_object *item = wt_field(path);
    json_object_object_add(item, "type", json_object_new_string(type));
    return item;
}

json_object *wt_command_set(const char *path, json_object *value) {
    json_object *item = action("SET_VALUE", path);
    if (item) json_object_object_add(item, "payload", json_object_get(value));
    return item;
}

json_object *wt_command_delete(const char *path) { return action("DELETE", path); }

json_object *wt_command_reset(const char *path, bool subtree, bool erase) {
    json_object *item = action("RESET", path);
    if (!item) return NULL;
    json_object *options = wt_pair("mode", json_object_new_string(erase ? "DELETE" : "TO_SCHEMA_DEFAULT"));
    json_object_object_add(options, "scope", json_object_new_string(subtree ? "SUBTREE" : "PATH"));
    json_object_object_add(item, "payload", options);
    return item;
}

json_object *wt_command_patch_metadata(const char *path, json_object *patch, json_object *unset) {
    json_object *item = action("PATCH_METADATA", path);
    if (!item) return NULL;
    json_object_object_add(item, "payload", json_object_get(patch));
    if (unset) json_object_object_add(item, "unset", json_object_get(unset));
    return item;
}

json_object *wt_command_append(const char *path, json_object *fields) {
    json_object *item = action("APPEND_ITEM", path);
    if (item && fields) json_object_object_add(item, "payload", json_object_get(fields));
    return item;
}

json_object *wt_command_remove(const char *path, uint64_t index) {
    json_object *item = action("REMOVE_ITEM", path);
    if (item) json_object_object_add(item, "index", json_object_new_uint64(index));
    return item;
}

static json_object *keyed(const char *type, const char *path, const char *key) {
    if (!key) return NULL;
    json_object *item = action(type, path);
    if (item) json_object_object_add(item, "rowKey", json_object_new_string(key));
    return item;
}

json_object *wt_command_remove_key(const char *path, const char *key) {
    return keyed("REMOVE_ITEM", path, key);
}

json_object *wt_command_move(const char *path, const char *key, uint64_t position) {
    json_object *item = keyed("MOVE_ITEM", path, key);
    if (item) json_object_object_add(item, "toPosition", json_object_new_uint64(position));
    return item;
}
