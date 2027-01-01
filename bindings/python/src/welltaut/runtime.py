"""Run WellTaut's standalone WebAssembly binary with Python and Wasmtime."""

from __future__ import annotations

import ctypes
import json
import struct
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Self

from wasmtime import Func, Instance, Memory, Module, Store, Trap, WasmtimeError

from .contracts import Record

_SCRATCH_PATH = 256
_SCRATCH_OUT = 4096
_SCRATCH_SIZE = _SCRATCH_PATH + _SCRATCH_OUT
_U64_LE = struct.Struct("<Q")
_F64_LE = struct.Struct("<d")
_U16_LE = struct.Struct("<H")


def _decode_scalar_reply(
    path: str, raw: bytes | bytearray
) -> tuple[int, Record, tuple[str, ...], dict[str, bool]]:
    revision = _U64_LE.unpack_from(raw, 0)[0]
    values: Record = {}
    decimals: list[str] = []
    visibility: dict[str, bool] = {}
    pos = 8
    end = len(raw)
    while pos < end:
        tag = raw[pos]
        pos += 1
        if tag in (6, 7):
            continue
        if pos + 1 > end:
            raise RuntimeError("Truncated scalar reply")
        nlen = raw[pos]
        pos += 1
        if pos + nlen > end:
            raise RuntimeError("Truncated scalar name")
        if nlen:
            name = raw[pos : pos + nlen].decode("ascii")
            pos += nlen
        else:
            name = path
        if tag == 0:
            if pos + 8 > end:
                raise RuntimeError("Truncated scalar number")
            values[name] = _F64_LE.unpack_from(raw, pos)[0]
            pos += 8
        elif tag == 1:
            values[name] = False
        elif tag == 2:
            values[name] = True
        elif tag == 5:
            if pos + 2 > end:
                raise RuntimeError("Truncated exact length")
            vlen = _U16_LE.unpack_from(raw, pos)[0]
            pos += 2
            if pos + vlen > end:
                raise RuntimeError("Truncated exact value")
            values[name] = raw[pos : pos + vlen].decode("ascii")
            decimals.append(name)
            pos += vlen
        elif tag == 3:
            visibility[name] = False
        elif tag == 4:
            visibility[name] = True
        else:
            raise RuntimeError(f"Unknown scalar reply tag ({tag})")
    return revision, values, tuple(decimals) if decimals else (), visibility


class Runtime:
    """A single-owner instance. Keep all pointers and handles local to this store."""

    def __init__(self, path: Path | str | None = None):
        self.store = Store()
        self._closed = False
        self._scratch_ptr = 0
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
        self._edit_v2 = self._function("wt_session_edit_v2") if "wt_session_edit_v2" in self.exports else None
        self._raw_edit = self._bind_raw_edit(self._edit_v2) if self._edit_v2 is not None else None
        self._dispose = self._function("wt_session_dispose_v1")

    def _bind_raw_edit(self, func: Func) -> tuple[object, ...] | None:
        # Wasmtime's Func.__call__ inspects types and boxes every parameter on
        # each call (~37 us for 7 arguments). Cache the unchecked C call when
        # the pinned binding layout is available and fall back otherwise.
        try:
            from wasmtime import _bindings as bindings

            raw_call = bindings._wasmtime_func_call_unchecked
            args = (bindings.wasmtime_val_raw_t * 7)()
            trap = ctypes.POINTER(bindings.wasm_trap_t)()
            return (
                raw_call,
                self.store._context(),
                ctypes.byref(func._func),
                args,
                trap,
                ctypes.byref(trap),
                WasmtimeError,
                Trap,
            )
        except (ImportError, AttributeError):
            return None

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

    def _call(self, function: Func, *args: int | float) -> int:
        try:
            return function(self.store, *args)
        except (Trap, WasmtimeError):
            # Blood retires the instance, including its allocator and sibling sessions.
            self.close()
            raise

    @contextmanager
    def _buffer(self, size: int) -> Iterator[int]:
        # The ABI takes lengths in bytes and does not require a terminator.
        size = max(size, 1)
        pointer = self._call(self._allocate, size, 16)
        if not pointer:
            raise MemoryError("WASM allocation failed")
        try:
            yield pointer
        finally:
            if not self.closed:
                self._call(self._free, pointer, size)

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
                    count = self._call(self._calculate, src, len(request), dst, size)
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
            size = self._call(self._submit, handle, src, len(command))
        # A write may already have committed. Never resubmit to resize the reply.
        if not 0 < size <= 134_217_728:
            raise RuntimeError(f"Session submission failed ({size})")
        with self._buffer(size) as dst:
            count = self._call(self._take, handle, dst, size)
            if count != size:
                raise RuntimeError("Cannot retrieve session result")
            return self._reply(dst, count)

    def _ensure_scratch(self) -> int:
        if not self._scratch_ptr:
            pointer = self._call(self._allocate, _SCRATCH_SIZE, 16)
            if not pointer:
                raise MemoryError("WASM allocation failed")
            self._scratch_ptr = pointer
        return self._scratch_ptr

    def _edit_scalar(
        self, handle: int, path_str: str, path: bytes, number: float, mode: int
    ) -> tuple[int, Record, tuple[str, ...], dict[str, bool]] | Record | None:
        if self._edit_v2 is None:
            return None
        scratch = self._ensure_scratch()
        out = scratch + _SCRATCH_PATH
        raw_edit = self._raw_edit
        if raw_edit is not None:
            raw_call, ctx, func_ref, args, trap, trap_ref, error_type, trap_type = raw_edit
            base = ctypes.addressof(self.memory.data_ptr(self.store).contents)
            ctypes.memmove(base + scratch, path, len(path))
            args[0].i64 = handle
            args[1].i32 = scratch
            args[2].i32 = len(path)
            args[3].f64 = number
            args[4].i32 = mode
            args[5].i32 = out
            args[6].i32 = _SCRATCH_OUT
            trap.value = None  # type: ignore[attr-defined]
            error = raw_call(ctx, func_ref, args, 7, trap_ref)  # type: ignore[operator]
            if error:
                self.close()
                raise error_type._from_ptr(error)  # type: ignore[attr-defined]
            if trap:
                self.close()
                raise trap_type._from_ptr(trap)  # type: ignore[attr-defined]
            count = args[0].i32
        else:
            self.memory.write(self.store, path, scratch)
            count = self._call(self._edit_v2, handle, scratch, len(path), number, mode, out, _SCRATCH_OUT)
        if count == 0:
            return None
        if count < -3:
            size = -count
            if size > 134_217_728:
                raise RuntimeError(f"Session submission failed ({count})")
            if size <= _SCRATCH_OUT:
                taken = self._call(self._take, handle, out, size)
                if taken != size:
                    raise RuntimeError("Cannot retrieve session result")
                return self._reply(out, size)
            with self._buffer(size) as dst:
                taken = self._call(self._take, handle, dst, size)
                if taken != size:
                    raise RuntimeError("Cannot retrieve session result")
                return self._reply(dst, size)
        if not 8 <= count <= _SCRATCH_OUT:
            raise RuntimeError(f"Invalid compact edit response length ({count})")
        if raw_edit is not None:
            base = ctypes.addressof(self.memory.data_ptr(self.store).contents)
            raw: bytes | bytearray = ctypes.string_at(base + out, count)
        else:
            raw = self.memory.read(self.store, out, out + count)
            if len(raw) != count:
                raise RuntimeError("Incomplete WASM reply")
        return _decode_scalar_reply(path_str, raw)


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
        self._handle = self.runtime._call(self.runtime._create)
        if not self._handle:
            raise RuntimeError("Cannot create session")
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        handle, self._handle = self._handle, 0
        if handle and not self.runtime.closed and self.runtime._call(self.runtime._dispose, handle) != 1:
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

    def edit_scalar(
        self, path_str: str, path: bytes, number: float, mode: int
    ) -> tuple[int, Record, tuple[str, ...], dict[str, bool]] | Record | None:
        if self.closed:
            raise RuntimeError("The session is closed")
        try:
            return self.runtime._edit_scalar(self._handle, path_str, path, number, mode)
        except BaseException as error:
            try:
                self.close()
            except Exception as cleanup:  # noqa: BLE001 - preserve the original transport error
                error.add_note(f"Could not dispose failed session: {cleanup}")
            raise
