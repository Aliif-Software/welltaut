"""Run WellTaut's standalone WebAssembly binary with Python and Wasmtime."""

import argparse
import json
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from wasmtime import Instance, Module, Store


class Runtime:
    """A single-owner instance. Keep all pointers and handles local to this store."""

    def __init__(self, path: Path):
        self.store = Store()
        module = Module.from_file(self.store.engine, str(path))
        self.exports = Instance(self.store, module, []).exports(self.store)
        self.memory = self.exports["memory"]
        if "__wasm_call_ctors" in self.exports:
            self.exports["__wasm_call_ctors"](self.store)

    @contextmanager
    def _buffer(self, size: int) -> Iterator[int]:
        # The ABI takes lengths in bytes and does not require a terminator.
        size = max(size, 1)
        pointer = self.exports["blood_alloc"](self.store, size, 16)
        if not pointer:
            raise MemoryError("WASM allocation failed")
        try:
            yield pointer
        finally:
            self.exports["blood_free"](self.store, pointer, size)

    def _reply(self, pointer: int, size: int) -> dict:
        # A call may grow memory. Read a fresh copy after the call returns.
        data = self.memory.read(self.store, pointer, pointer + size)
        if len(data) != size:
            raise RuntimeError("Incomplete WASM reply")
        return json.loads(data)

    def calculate(self, request: bytes) -> dict:
        if len(request) > 1_048_576:
            raise ValueError("Calculation input exceeds 1 MiB")
        size = 4096
        with self._buffer(len(request)) as src:
            self.memory.write(self.store, request, src)
            for _ in range(2):
                with self._buffer(size) as dst:
                    count = self.exports["wt_calculate_v1"](self.store, src, len(request), dst, size)
                    if 0 < count <= size:
                        return self._reply(dst, count)
                    if not size < -count <= 4_194_304:
                        raise RuntimeError("Invalid calculation response length")
                    size = -count
        raise RuntimeError("Calculation size changed on retry")

    @contextmanager
    def session(self) -> Iterator[Callable[[bytes], dict]]:
        handle = self.exports["wt_session_create_v1"](self.store)
        if not handle:
            raise RuntimeError("Cannot create session")

        def execute(command: bytes) -> dict:
            if len(command) > 134_217_728:
                raise ValueError("Session input exceeds 128 MiB")
            with self._buffer(len(command)) as src:
                self.memory.write(self.store, command, src)
                size = self.exports["wt_session_submit_v1"](self.store, handle, src, len(command))
            # The edit may already have committed. Never resubmit to resize the reply.
            if not 0 < size <= 134_217_728:
                raise RuntimeError(f"Session submission failed ({size})")
            with self._buffer(size) as dst:
                count = self.exports["wt_session_take_v1"](self.store, handle, dst, size)
                if count != size:
                    raise RuntimeError("Cannot retrieve session result")
                return self._reply(dst, count)

        try:
            yield execute
        finally:
            if self.exports["wt_session_dispose_v1"](self.store, handle) != 1:
                raise RuntimeError("Cannot dispose session")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--calculate", action="store_true", help="Run independent calculations")
    parser.add_argument("module", type=Path)
    parser.add_argument("inputs", type=Path, nargs="+")
    args = parser.parse_args()
    runtime = Runtime(args.module)
    if args.calculate:
        for path in args.inputs:
            print(json.dumps(runtime.calculate(path.read_bytes())))
    else:
        with runtime.session() as execute:
            for path in args.inputs:
                print(json.dumps(execute(path.read_bytes())))


if __name__ == "__main__":
    main()
