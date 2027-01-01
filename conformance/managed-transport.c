/* Native test double for managed lifetime, failed replies and contention.
 * Export exactly the SDK calling convention. Never linked into the SDK. */
#define _POSIX_C_SOURCE 200809L
#include "welltaut.h"
#include <stdatomic.h>
#include <string.h>
#include <time.h>

static atomic_uint arrived;
static atomic_uint next;
static const char *pending[16];

int32_t blood_last_trap_code(void) { return 0; }
uint64_t wt_session_create_v1(void) { return atomic_fetch_add(&next, 1) + 1; }
int32_t wt_session_dispose_v1(uint64_t handle) {
    pending[handle] = NULL;
    return 1;
}

static const char *meet(void) {
    atomic_fetch_add(&arrived, 1);
    for (int i = 0; i < 3000; ++i) {
        if (atomic_load(&arrived) == 3) return "{\"ok\":true}";
        nanosleep(&(struct timespec){ .tv_nsec = 1000000 }, NULL);
    }
    return "{\"ok\":false}";
}

static int32_t copy(const char *reply, uint8_t *out, size_t size) {
    if (!reply || strlen(reply) > size) return -1;
    memcpy(out, reply, strlen(reply));
    return (int32_t)strlen(reply);
}

int32_t wt_calculate_v1(const uint8_t *input, size_t count, uint8_t *out, size_t size) {
    (void)input; (void)count;
    return copy(meet(), out, size);
}

int32_t wt_session_submit_v1(uint64_t handle, const uint8_t *input, size_t count) {
    if (!handle || handle >= 16 || pending[handle] || count >= 512) return -1;
    char body[512];
    memcpy(body, input, count);
    body[count] = 0;
    const char *reply = "{\"ok\":true,\"revision\":1}";
    if (strstr(body, "meet")) reply = meet();
    if (strstr(body, "\"begin\"")) reply = "{\"ok\":true,\"ticket\":1}";
    if (strstr(body, "\"cancel\"")) reply = "{\"ok\":false,\"code\":\"WT_CANCEL_FAILED\"}";
    if (strstr(body, "loseReply")) return 10; /* The following take fails. */
    pending[handle] = reply;
    return (int32_t)strlen(reply);
}

int32_t wt_session_take_v1(uint64_t handle, uint8_t *out, size_t size) {
    const char *reply = pending[handle];
    pending[handle] = NULL;
    return copy(reply, out, size);
}
