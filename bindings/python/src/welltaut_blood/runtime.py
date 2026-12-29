"""Run WellTaut's standalone WebAssembly binary with Python and Wasmtime."""

from __future__ import annotations

import json
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Self

from wasmtime import Func, Instance, Memory, Module, Store

from .contracts import Record


class Runtime:
    """A single-owner instance. Keep all pointers and handles local to this store."""

    def __init__(self, path: Path | str | None = None):
        self.store = Store()
        self._closed = False
        try:
            self._load(path or Path(__file__).with_name("welltaut.wasm"))
        except BaseException:
            self.close()
            raise

    def _load(self, path: Path | str) -> None:
        with Module.from_file(self.store.engine, str(path)) as module:
            self.exports = Instance(self.store, module, []).exports(self.store)
        memory = self.exports["memory"]
        if not isinstance(memory, Memory):
            raise TypeError("Expected a WASM linear memory")
        self.memory = memory
        if "__wasm_call_ctors" in self.exports:
            self._function("__wasm_call_ctors")(self.store)
        self._allocate = self._function("blood_alloc")
        self._free = self._function("blood_free")
        self._calculate = self._function("wt_calculate_v1")
        self._create = self._function("wt_session_create_v1")
        self._submit = self._function("wt_session_submit_v1")
        self._take = self._function("wt_session_take_v1")
        self._dispose = self._function("wt_session_dispose_v1")

    @property
    def closed(self) -> bool:
        return self._closed

    def _ensure_open(self) -> None:
        if self.closed:
            raise RuntimeError("The runtime is closed")

    def __enter__(self) -> Self:
        self._ensure_open()
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        """Release the instance and all its sessions. Repeated calls are safe."""
        if not self._closed:
            self._closed = True
            self.store.close()
            self.store.engine.close()

    def _function(self, name: str) -> Func:
        export = self.exports[name]
        if not isinstance(export, Func):
            raise TypeError(f"Expected a WASM function at {name}")
        return export

    @contextmanager
    def _buffer(self, size: int) -> Iterator[int]:
        # The ABI takes lengths in bytes and does not require a terminator.
        size = max(size, 1)
        pointer = self._allocate(self.store, size, 16)
        if not pointer:
            raise MemoryError("WASM allocation failed")
        try:
            yield pointer
        finally:
            self._free(self.store, pointer, size)

    def _reply(self, pointer: int, size: int) -> Record:
        # A call may grow memory. Read a fresh copy after the call returns.
        data = self.memory.read(self.store, pointer, pointer + size)
        if len(data) != size:
            raise RuntimeError("Incomplete WASM reply")
        reply = json.loads(data)
        if not isinstance(reply, dict):
            raise TypeError("Expected a WASM response object")
        return reply

    def calculate(self, request: bytes) -> Record:
        self._ensure_open()
        if len(request) > 1_048_576:
            raise ValueError("Calculation input exceeds 1 MiB")
        size = 4096
        with self._buffer(len(request)) as src:
            self.memory.write(self.store, request, src)
            for _ in range(2):
                with self._buffer(size) as dst:
                    count = self._calculate(self.store, src, len(request), dst, size)
                    if 0 < count <= size:
                        return self._reply(dst, count)
                    if not size < -count <= 4_194_304:
                        raise RuntimeError("Invalid calculation response length")
                    size = -count
        raise RuntimeError("Calculation size changed on retry")

    def session(self) -> _Session:
        """Open one document with `with runtime.session() as execute`."""
        self._ensure_open()
        return _Session(self)

    def _execute(self, handle: int, command: bytes) -> Record:
        with self._buffer(len(command)) as src:
            self.memory.write(self.store, command, src)
            size = self._submit(self.store, handle, src, len(command))
        # A write may already have committed. Never resubmit to resize the reply.
        if not 0 < size <= 134_217_728:
            raise RuntimeError(f"Session submission failed ({size})")
        with self._buffer(size) as dst:
            count = self._take(self.store, handle, dst, size)
            if count != size:
                raise RuntimeError("Cannot retrieve session result")
            return self._reply(dst, count)


class _Session:
    def __init__(self, runtime: Runtime):
        self.runtime = runtime
        self._handle = 0

    @property
    def closed(self) -> bool:
        return not self._handle or self.runtime.closed

    def __enter__(self) -> Self:
        self.runtime._ensure_open()
        if self._handle:
            raise RuntimeError("The session is already open")
        self._handle = self.runtime._create(self.runtime.store)
        if not self._handle:
            raise RuntimeError("Cannot create session")
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        handle, self._handle = self._handle, 0
        if handle and not self.runtime.closed and self.runtime._dispose(self.runtime.store, handle) != 1:
            raise RuntimeError("Cannot dispose session")

    def __call__(self, command: bytes) -> Record:
        if self.closed:
            raise RuntimeError("The session is closed")
        if len(command) > 134_217_728:
            raise ValueError("Session input exceeds 128 MiB")
        try:
            return self.runtime._execute(self._handle, command)
        except BaseException as error:
            try:
                self.close()
            except Exception as cleanup:  # noqa: BLE001 - preserve the original transport error
                error.add_note(f"Could not dispose failed session: {cleanup}")
            raise
