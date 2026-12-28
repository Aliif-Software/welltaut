// Run each command file through the same session. A successful submission
// owns one reply, including when the command itself was rejected.
#include "welltaut.h"
#include <stdio.h>
#include <stdlib.h>

static bool submit_file(uint64_t handle, FILE *file) {
    if (fseek(file, 0, SEEK_END) != 0) return false;
    long size = ftell(file);
    if (size <= 0 || size > 134217728 || fseek(file, 0, SEEK_SET) != 0) return false;

    uint8_t *input = malloc((size_t)size);
    if (!input) return false;
    if (fread(input, 1, (size_t)size, file) != (size_t)size) {
        free(input);
        return false;
    }
    int32_t length = wt_session_submit_v1(handle, input, (size_t)size);
    bool submitted = !blood_last_trap_code() && length > 0;
    free(input);
    if (!submitted) return false;

    // Do not submit again if allocation or retrieval fails. The command may
    // already have committed. The caller releases the handle on every exit.
    uint8_t *reply = malloc((size_t)length);
    if (!reply) return false;
    int32_t written = wt_session_take_v1(handle, reply, (size_t)length);
    bool ok = !blood_last_trap_code() && written == length &&
              fwrite(reply, 1, (size_t)length, stdout) == (size_t)length &&
              fputc('\n', stdout) != EOF;
    free(reply);
    return ok;
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fputs("Usage: session <command.json> ...\n", stderr);
        return EXIT_FAILURE;
    }
    uint64_t handle = wt_session_create_v1();
    if (blood_last_trap_code() || !handle) return EXIT_FAILURE;
    bool ok = true;
    for (int i = 1; i < argc; ++i) {
        FILE *file = fopen(argv[i], "rb");
        ok = file && submit_file(handle, file);
        if (file) fclose(file);
        if (!ok) {
            fprintf(stderr, "Unable to exchange %s\n", argv[i]);
            break;
        }
    }
    int32_t released = wt_session_dispose_v1(handle);
    return !blood_last_trap_code() && released == 1 && ok ? EXIT_SUCCESS : EXIT_FAILURE;
}
