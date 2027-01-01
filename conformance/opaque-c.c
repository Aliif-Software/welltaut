/* Compile using just the extension header and standard C headers.
 * No json-c headers or include flags are needed at this boundary. */
#include "welltaut_extensions.h"
#include <assert.h>
#include <string.h>
#include <math.h>

static wt_json *parse(const char *text) {
    wt_json *out = NULL;
    assert(wt_json_parse(text, &out));
    return out;
}

static wt_json *member(wt_json *parent, const char *key) {
    wt_json *out;
    assert(wt_json_member(parent, key, &out));
    return out;
}

static void expect_number(wt_json *parent, const char *key, int expected) {
    double actual;
    assert(wt_json_get_number(member(parent, key), &actual) && actual == expected);
}

static wt_answer twice(void *user, wt_json *args) {
    (void)user;
    wt_json *arg;
    double n;
    if (!wt_json_item(args, 0, &arg) || !wt_json_get_number(arg, &n))
        return (wt_answer){ .kind = WT_DIAGNOSTIC, .code = "NUMBER", .message = "Expected a number" };
    wt_json *result = wt_json_new_number(n * 2);
    if (!result) return (wt_answer){ .kind = WT_ABORT };
    return (wt_answer){ .kind = WT_VALUE, .value = result };
}

static void dispatch(wt_engine *engine, wt_json *command) {
    wt_json *reply = wt_engine_dispatch(engine, command);
    assert(command && reply);
    wt_json_release(command);
    wt_json_release(reply);
}

static bool preview(void *user, const wt_view *view, wt_json *change) {
    wt_engine *engine = user;
    expect_number(member(change, "values"), "total", 8);
    wt_json *candidate = wt_view_cell(view, "total");
    wt_json *committed = wt_view_cell(wt_engine_view(engine), "total");
    expect_number(candidate, "value", 8);
    expect_number(committed, "value", 4);
    wt_json_release(candidate);
    wt_json_release(committed);
    return true;
}

static bool derive(void *user, const wt_view *view, wt_json *command, wt_commands *derived) {
    (void)view;
    if (strcmp(wt_json_get_string(member(command, "path"), NULL), "qty") == 0) {
        wt_json *origin;
        if (wt_json_member(command, "origin", &origin)) {
            assert(strcmp(wt_json_get_string(origin, NULL), "SYSTEM") == 0);
            ++*(int *)user;
        }
        return wt_derive_set(derived, "fee", member(command, "payload"));
    }
    return true;
}

static void constructed_values(void) {
    wt_json *flag = wt_json_new_boolean(false);
    wt_json *text = wt_json_new_string_len("x\0z", 3);
    wt_json *label = wt_json_new_string("İstanbul");
    assert(flag && text && label);
    wt_json *items[] = {flag, NULL, text, label};
    wt_json *array = wt_json_new_array(items, 4);
    assert(array);
    char key[] = "data";
    const wt_json_entry entries[] = {{key, flag}, {"nil", NULL}, {key, array}};
    wt_json *object = wt_json_new_object(entries, 3);
    assert(object);
    key[0] = 'x';
    assert(!wt_json_new_object((wt_json_entry[]){{"ok", text}, {NULL, flag}}, 2));
    wt_json_release(flag);
    wt_json_release(text);
    wt_json_release(label);
    wt_json_release(array);

    assert(member(object, "nil") == NULL);
    wt_json *nested = member(object, "data");
    wt_json *item;
    bool value = true;
    size_t length;
    assert(wt_json_item(nested, 0, &item) && wt_json_get_boolean(item, &value) && !value);
    assert(wt_json_item(nested, 1, &item) && item == NULL);
    assert(wt_json_item(nested, 2, &item));
    const char *bytes = wt_json_get_string(item, &length);
    assert(bytes && length == 3 && memcmp(bytes, "x\0z", 3) == 0);
    assert(wt_json_item(nested, 3, &item) && strcmp(wt_json_get_string(item, NULL), "İstanbul") == 0);
    wt_json_release(object);

    array = wt_json_new_array(NULL, 0);
    object = wt_json_new_object(NULL, 0);
    assert(array && strcmp(wt_json_text(array), "[]") == 0);
    assert(object && strcmp(wt_json_text(object), "{}") == 0);
    wt_json_release(object);
    wt_json_release(array);
    assert(!wt_json_new_string(NULL) && !wt_json_new_string_len(NULL, 0));
    assert(!wt_json_new_string_len("x", SIZE_MAX));
    assert(!wt_json_new_array(NULL, 1) && !wt_json_new_object(NULL, 1));
    assert(!wt_json_new_array(items, SIZE_MAX) && !wt_json_new_object(entries, SIZE_MAX));
}

int main(void) {
    constructed_values();
    wt_json *invalid;
    assert(!wt_json_parse("{", &invalid) && !invalid);
    assert(!wt_json_parse("{} false", &invalid) && !invalid);
    assert(!wt_json_parse(NULL, &invalid) && !wt_json_parse("{}", NULL));
    assert(parse("null") == NULL);
    assert(!wt_json_member(NULL, "name", &invalid));
    assert(strcmp(wt_json_text(NULL), "null") == 0);

    wt_json *values = parse("[null,true,2,\"3\\u0000a\"]");
    wt_json *value;
    size_t length;
    bool boolean;
    double number;
    assert(wt_json_item(values, 0, &value) && !value);
    assert(wt_json_item(values, 1, &value) && wt_json_get_boolean(value, &boolean) && boolean);
    assert(!wt_json_get_number(value, &number));
    assert(wt_json_item(values, 2, &value) && wt_json_get_number(value, &number) && number == 2);
    assert(!wt_json_get_boolean(value, &boolean) && !wt_json_get_string(value, NULL));
    assert(wt_json_item(values, 3, &value) && !wt_json_get_number(value, &number));
    const char *text = wt_json_get_string(value, &length);
    assert(length == 3 && memcmp(text, "3\0a", length) == 0);
    assert(!wt_json_item(values, 4, &value) && !wt_json_item(NULL, 0, &value));
    assert(!wt_json_new_number(INFINITY) && !wt_json_new_number(NAN));
    wt_json_release(values);

    int system_count = 0;
    wt_engine *engine = wt_engine_create();
    assert(engine && wt_engine_register_plugin(engine, &(wt_plugin){.user = &system_count, .derive_commands = derive}));
    assert(wt_engine_register_function(engine, "TWICE", 1, 1, twice, NULL));
    wt_json *schema = parse("{\"qty\":{\"value\":2},\"fee\":{\"value\":2},\"total\":{\"rule\":\"qty + fee\"},"
                            "\"line\":{\"rule\":\"TWICE(qty)\"},\"rows\":{\"collection\":{\"itemSchema\":{}}}}");
    wt_json *lint = wt_engine_lint(engine, schema, NULL);
    assert(strcmp(wt_json_text(member(lint, "ok")), "true") == 0);
    wt_json_release(lint);
    wt_json *options = parse("{\"schemaVersion\":\"first\"}");
    wt_json *compile = wt_engine_compile(engine, schema, options);
    assert(compile);
    wt_json *line = wt_view_cell(wt_engine_view(engine), "line");
    expect_number(line, "value", 4);
    wt_json_release(line);
    wt_json_release(options);
    wt_json_release(compile);

    wt_json *state = wt_engine_export(engine);
    wt_json *steps = parse("[{\"type\":\"rename\",\"from\":\"qty\",\"to\":\"count\"}]");
    wt_json *moved = wt_engine_migrate(engine, state, steps);
    expect_number(member(moved, "values"), "count", 2);
    wt_json_release(moved);
    wt_json_release(steps);
    wt_json *four = wt_json_new_number(4);
    wt_json *command = wt_command_set("qty", four);
    wt_json_release(four);
    wt_json *batch = wt_json_new_array(&command, 1);
    wt_json_release(command);
    assert(wt_engine_with_preview(engine, batch, preview, engine));
    wt_json_release(batch);
    wt_json *data = parse("{\"qty\":5}");
    wt_json *reply = wt_engine_import_structured(engine, data, "patch", false);
    assert(reply && system_count == 1);
    expect_number(member(reply, "values"), "total", 10);
    wt_json_release(reply);
    wt_json_release(data);
    data = wt_engine_export_structured(engine, NULL);
    expect_number(data, "total", 10);
    wt_json_release(data);

    options = parse("{\"schemaVersion\":\"second\"}");
    compile = wt_engine_compile(engine, schema, options);
    assert(compile && !wt_engine_import(engine, state));
    assert(strcmp(wt_engine_error_code(engine), "WT_SCHEMA_VERSION_MISMATCH") == 0);
    wt_json_release(compile);
    wt_json_release(options);
    wt_json_release(schema);
    options = parse("{\"applyDefaults\":true,\"allowSchemaVersionMismatch\":true}");
    reply = wt_engine_import_with_options(engine, state, options);
    assert(reply);
    wt_json_release(reply);
    wt_json_release(options);
    wt_json_release(state);

    const wt_view *view = wt_engine_view(engine);
    assert(wt_view_is_visible(view, "missing"));
    wt_json *cell = wt_view_cell(view, "missing");
    assert(strcmp(wt_json_text(member(cell, "exists")), "false") == 0);
    wt_json_release(cell);
    dispatch(engine, wt_command_set("fee", NULL));
    cell = wt_view_cell(view, "fee");
    assert(!member(cell, "value"));
    wt_json_release(cell);
    dispatch(engine, wt_command_delete("fee"));
    cell = wt_view_cell(view, "fee");
    assert(!wt_json_member(cell, "value", &invalid));
    wt_json_release(cell);
    dispatch(engine, wt_command_reset("fee", false, false));
    wt_json *patch = parse("{\"value\":9}");
    dispatch(engine, wt_command_patch_metadata("fee", patch, NULL));
    wt_json_release(patch);
    cell = wt_view_cell(view, "fee");
    wt_json *retained = wt_json_retain(member(cell, "value"));
    wt_json_release(cell);
    assert(wt_json_text(retained)[0] == '9');
    wt_json_release(retained);
    dispatch(engine, wt_command_append("rows", NULL));
    dispatch(engine, wt_command_append("rows", NULL));
    dispatch(engine, wt_command_move("rows", "rows#2", 0));
    dispatch(engine, wt_command_remove_key("rows", "rows#2"));
    dispatch(engine, wt_command_remove("rows", 0));
    assert(wt_engine_destroy(engine));
    return 0;
}
