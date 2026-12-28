"""Run the prefix fixtures against the native Blood library."""

import ctypes
import json
import sys
from pathlib import Path

library = ctypes.CDLL(sys.argv[1])
matches = library.wt_probe_path_prefix
matches.argtypes = [ctypes.c_char_p, ctypes.c_size_t] * 2
matches.restype = ctypes.c_bool

cases = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))
for path, prefix, expected in cases:
    a, b = path.encode(), prefix.encode()
    result = matches(a, len(a), b, len(b))
    if library.blood_last_trap_code() or result != expected:
        raise AssertionError((path, prefix, expected, result))
print(f"Passed {len(cases)} native prefix cases")
