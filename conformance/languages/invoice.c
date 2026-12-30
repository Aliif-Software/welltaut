#define _POSIX_C_SOURCE 200809L
#include "welltaut_extensions.h"
#include <json-c/json.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static double now_ms(void) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t)) abort();
    return (double)t.tv_sec * 1000 + t.tv_nsec / 1e6;
}

static void check(wt_json *reply, wt_json *totals, int qty) {
    wt_json *values, *total, *expected;
    if (!reply || !wt_json_member(reply, "values", &values) ||
        !wt_json_member(values, "total", &total) || !wt_json_item(totals, qty - 2, &expected))
        abort();
    const char *text = wt_json_get_string(expected, NULL);
    if (text) {
        const char *actual = wt_json_get_string(total, NULL);
        if (!actual || strcmp(text, actual)) abort();
    } else {
        double a, b;
        if (!wt_json_get_number(expected, &a) || !wt_json_get_number(total, &b) || a != b) abort();
    }
    wt_json_release(reply);
}

static void compile(wt_engine *engine, wt_json *schema) {
    if (!engine) abort();
    wt_json *reply = wt_engine_compile(engine, schema, NULL);
    if (!reply) abort();
    wt_json_release(reply);
}

static void invoice(wt_json *schema, wt_json *totals) {
    wt_engine *engine = wt_engine_create();
    compile(engine, schema);
    check(wt_engine_export(engine), totals, 3);
    if (!wt_engine_destroy(engine)) abort();
}

static void edit(wt_engine *engine, wt_json *totals, int i) {
    int qty = 2 + i % 2;
    wt_json *input = wt_json_new_number(qty);
    if (!input) abort();
    check(wt_engine_set(engine, "qty", input), totals, qty);
    wt_json_release(input);
}

static void sample_memory(void) {
    puts("ready");
    fflush(stdout);
    if (getchar() == EOF) abort();
}

static void graph_edits(wt_engine *engine, int pairs, int start, int stop) {
    char path[32], output[32];
    for (int i = start; i < stop; i++) {
        snprintf(path, sizeof path, "in_%d", i % pairs);
        snprintf(output, sizeof output, "out_%d", i % pairs);
        wt_json *value = wt_json_new_number(500 + i);
        wt_json *reply = wt_engine_set(engine, path, value);
        wt_json *values, *cell;
        double actual;
        if (!reply || !wt_json_member(reply, "values", &values) ||
            !wt_json_member(values, output, &cell) ||
            !wt_json_get_number(cell, &actual) || actual != 1001 + 2 * i) abort();
        wt_json_release(reply);
        wt_json_release(value);
    }
}

static int graph(const char *file) {
    wt_json *fields = json_object_from_file(file);
    if (!fields) abort();
    int pairs = json_object_object_length(fields) / 2;
    wt_engine *engine = wt_engine_create();
    double start = now_ms();
    compile(engine, fields);
    double compiled = now_ms();
    graph_edits(engine, pairs, 0, 100);
    double edited = now_ms();
    sample_memory();
    double resumed = now_ms();
    graph_edits(engine, pairs, 100, 1100);
    double warm = now_ms() - resumed;
    char output[32];
    snprintf(output, sizeof output, "out_%d", 1099 % pairs);
    wt_json *last = wt_view_value(wt_engine_view(engine), output);
    double final;
    if (!last || !wt_json_get_number(last, &final) || final != 3199) abort();
    wt_json_release(last);
    wt_json_release(fields);
    printf("%.9f %.9f %.9f\n", compiled - start, edited - compiled, warm);
    return wt_engine_destroy(engine) ? 0 : 1;
}

int main(int argc, char **argv) {
    if (argc == 3 && !strcmp(argv[1], "graph")) return graph(argv[2]);
    wt_json *schema, *totals;
    if (argc != 3 || !wt_json_parse(argv[1], &schema) || !wt_json_parse(argv[2], &totals)) return 1;
    invoice(schema, totals);
    sample_memory();
    double start = now_ms();
    for (int i = 0; i < 100; i++) invoice(schema, totals);
    double repeat = now_ms() - start;
    wt_engine *engine = wt_engine_create();
    compile(engine, schema);
    for (int i = 0; i < 100; i++) edit(engine, totals, i);
    start = now_ms();
    for (int i = 0; i < 1000; i++) edit(engine, totals, i);
    printf("%.9f %.9f\n", repeat, now_ms() - start);
    wt_json_release(schema);
    wt_json_release(totals);
    return wt_engine_destroy(engine) ? 0 : 1;
}
