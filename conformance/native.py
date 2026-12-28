"""Invoke a native probe once, or replay the generated pattern corpus."""

import ctypes
import json
import sys

library = ctypes.CDLL(sys.argv[1])
capacity = int(sys.argv[2])
probe = getattr(library, "wt_probe_" + sys.argv[3])
probe.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_char_p, ctypes.c_size_t]
probe.restype = ctypes.c_int32
output = ctypes.create_string_buffer(capacity)


def run(source):
    size = probe(source, len(source), output, capacity)
    if library.blood_last_trap_code() or not 0 <= size <= capacity:
        raise RuntimeError(f"Native probe failed ({size})")
    return output.raw[:size]


if len(sys.argv) == 4:
    sys.stdout.buffer.write(run(sys.stdin.buffer.read()))
else:
    count = 0
    with open(sys.argv[4], encoding="utf-8") as traces:
        for line in traces:
            request, expected = json.loads(line)
            result = run(json.dumps(request).encode()).decode()
            if result != expected:
                raise AssertionError((request, expected, result))
            count += 1
    if count == 0:
        raise RuntimeError("No generated cases recorded")
    print(f"Native replay matched {count} generated pattern observations")
