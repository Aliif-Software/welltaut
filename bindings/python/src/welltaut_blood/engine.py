"""Single-owner engine for a WellTaut WASM session."""

from __future__ import annotations

import json
import logging
from collections.abc import Callable, Iterable, Iterator, Sequence
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path
from typing import Any, cast

from .contracts import (
    Arity,
    AsyncValidator,
    ChangeSet,
    CollectionRow,
    Command,
    EventSubscription,
    Function,
    Listener,
    Plugin,
    ReadonlyEngineView,
    Record,
    ValidationResult,
    Validator,
    ValidatorContext,
    Value,
    WellTautError,
    set_value,
)
from .registry import Functions, Validators
from .runtime import Runtime


class _Missing:
    """Differentiate an omitted candidate from an explicit JSON null."""


_MISSING = _Missing()
_logger = logging.getLogger(__name__)


class _View:
    def __init__(self, compiled: Callable[[], bool], read: Callable[[Record], Record]):
        self._compiled = compiled
        self._read = read

    @property
    def is_compiled(self) -> bool:
        return self._compiled()

    def explain(self, path: str) -> Record:
        return cast(Record, self._read({"explain": path})["explanation"])

    def get_value(self, path: str) -> Value:
        return self.explain(path).get("value") if self.is_compiled else None

    def is_field_visible(self, path: str) -> bool:
        return bool(self.explain(path)["visible"])

    def _rows(self, path: str, order: str) -> tuple[CollectionRow, ...]:
        rows = self._read({"rows": path})["rows"][order]
        return tuple(CollectionRow(**item) for item in rows)

    def get_collection_rows(self, path: str) -> tuple[CollectionRow, ...]:
        return self._rows(path, "numeric")

    def get_presentation_rows(self, path: str) -> tuple[CollectionRow, ...]:
        return self._rows(path, "presentation")


class WtEngine:
    """A live engine. Use as a context manager or call close() when finished."""

    def __init__(
        self,
        runtime: Runtime | Path | str | None = None,
        *,
        on_error: Callable[[Exception], None] | None = None,
    ):
        host = runtime if isinstance(runtime, Runtime) else Runtime(runtime)
        self._session = host.session()
        self._execute: Callable[[bytes], Record] | None = self._session.__enter__()
        self._busy = False
        self._staged = False
        self._revision = 0
        self._on_error = on_error
        self._view = _View(lambda: self._execute is not None and self._revision > 0, self._read)
        self._functions = Functions(self._send)
        self._validators = Validators(self._request, self._view, self._report)
        self._async: dict[str, tuple[AsyncValidator, ...]] = {}
        self._plugins: list[Plugin] = []
        self._listeners: dict[object, Listener] = {}

    def __enter__(self) -> WtEngine:
        self._ensure_open()
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _ensure_open(self) -> None:
        if self._execute is None:
            raise RuntimeError("The engine is closed")

    @contextmanager
    def _operation(self) -> Iterator[None]:
        self._ensure_open()
        if self._busy:
            raise WellTautError("REENTRANT_TRANSACTION")
        self._busy = True
        try:
            yield
        finally:
            self._busy = False

    def _send(self, command: Record) -> Record:
        if self._execute is None:
            raise RuntimeError("The engine is closed")
        data = json.dumps(command, allow_nan=False, separators=(",", ":")).encode()
        reply = self._execute(data)
        if not reply["ok"]:
            raise WellTautError(reply["code"], reply.get("path", ""), reply.get("message", ""))
        return reply

    def _request(self, command: Record) -> Record:
        return self._functions.execute(command)

    def _read(self, query: Record) -> Record:
        return self._request({"stage": {"read": query}} if self._staged else query)

    def _report(self, error: Exception) -> None:
        if self._on_error is not None:
            try:
                self._on_error(error)
                return
            except Exception:
                _logger.exception("WellTaut error handler failed")
        _logger.error("WellTaut extension failed", exc_info=error)

    def _notify(self, callback: Callable[..., None], *args: Any) -> None:
        try:
            callback(*args)
        except Exception as error:
            self._report(error)

    @property
    def view(self) -> ReadonlyEngineView:
        return self._view

    @property
    def revision(self) -> int:
        return self._revision

    def register_function(self, name: str, arity: int | Arity, function: Function) -> None:
        with self._operation():
            self._functions.register(name, arity, function)

    def register_validator(self, name: str, validate: Validator) -> None:
        with self._operation():
            self._validators.register(name, validate)

    def register_async_validator(self, path: str, validate: AsyncValidator) -> None:
        with self._operation():
            if not callable(validate):
                raise TypeError("An async validator must be callable")
            self._send({"asyncValidation": {"type": "register", "path": path}})
            self._async[path] = (*self._async.get(path, ()), validate)

    def unregister_async_validator(self, path: str) -> None:
        with self._operation():
            self._send({"asyncValidation": {"type": "unregister", "path": path}})
            self._async.pop(path, None)

    def register_plugin(self, plugin: Plugin) -> None:
        with self._operation():
            if any(item is plugin for item in self._plugins):
                return
            plugin.init(self._view)
            self._plugins.append(plugin)

    def subscribe(self, listener: Listener) -> EventSubscription:
        self._ensure_open()
        if not callable(listener):
            raise TypeError("A listener must be callable")
        key = object()
        self._listeners[key] = listener

        def unsubscribe() -> None:
            self._listeners.pop(key, None)

        return EventSubscription(unsubscribe)

    def compile(self, schema: Record, *, options: Record | None = None) -> Record:
        with self._operation():
            reply = self._request({"compile": {"schema": schema, "options": options or {}}})
            self._revision = reply["revision"]
            for plugin in self._plugins:
                self._notify(plugin.on_compile, deepcopy(schema), self._view)
            return reply

    def _publish(self, reply: Record) -> ChangeSet:
        change = ChangeSet.from_reply(reply)
        if change.revision != self._revision:
            self._revision = change.revision
            for plugin in self._plugins:
                self._notify(plugin.after_transaction, deepcopy(change), self._view)
            for listener in list(self._listeners.values()):
                self._notify(listener, deepcopy(change))
        return change

    def _derive(self, command: Command) -> None:
        self._request({"stage": {"apply": command}})
        action: Command | None = command
        while action is not None:
            commands: list[Command] = []
            for plugin in self._plugins:
                for item in plugin.derive_commands(deepcopy(action), self._view):
                    if len(commands) == 256:
                        raise WellTautError("WT_MAX_DERIVED_COMMANDS_EXCEEDED")
                    commands.append(deepcopy(item))
            action = self._request({"stage": {"derive": commands}})["action"]

    def _apply(self, commands: Iterable[Command], preview: bool) -> ChangeSet:
        with self._operation():
            batch = [deepcopy(action) for action in commands]
            if not self._plugins:
                reply = self._request({"preview" if preview else "batch": batch})
            else:
                self._send({"stage": {"begin": None}})
                self._staged = True
                try:
                    for command in batch:
                        self._derive(command)
                    reply = self._request({"stage": {"seal" if preview else "finish": None}})
                    self._staged = preview
                finally:
                    if self._staged:
                        self._staged = False
                        self._send({"stage": {"discard": None}})
            return ChangeSet.from_reply(reply) if preview else self._publish(reply)

    def execute(self, commands: Iterable[Command]) -> ChangeSet:
        return self._apply(commands, False)

    def dispatch(self, command: Command) -> ChangeSet:
        return self.execute([command])

    def set_value(self, path: str, value: Value) -> ChangeSet:
        return self.dispatch(set_value(path, value))

    def preview(self, commands: Iterable[Command]) -> ChangeSet:
        return self._apply(commands, True)

    def undo(self) -> ChangeSet:
        with self._operation():
            return self._publish(self._request({"undo": None}))

    def redo(self) -> ChangeSet:
        with self._operation():
            return self._publish(self._request({"redo": None}))

    def export_state(self) -> Record:
        with self._operation():
            return cast(Record, self._request({"export": None})["state"])

    def import_state(self, state: Record) -> ChangeSet:
        with self._operation():
            return self._publish(self._request({"import": {"state": state}}))

    def validate(self, path: str, value: Value | _Missing = _MISSING) -> ValidationResult:
        with self._operation():
            check: Record = {"path": path}
            if value is not _MISSING:
                check["value"] = value
            check["context"] = self._validators.context(check)
            return ValidationResult.from_reply(self._request({"validate": check})["result"])

    def validation_status(self, query: Record | Sequence[str] | None = None) -> Record:
        with self._operation():
            selection = {"query": query}
            context = self._validators.context(selection)
            return cast(
                Record, self._request({"validationView": {**selection, "context": context}})["status"]
            )

    async def validate_async(self, path: str, value: Value) -> ValidationResult:
        """Run registered checks in order. Blood rejects obsolete tickets."""
        handlers = self._async.get(path)
        if not handlers:
            return self.validate(path, value)
        candidate = deepcopy(value)
        selection = {"path": path, "value": candidate}
        with self._operation():
            ticket = self._send({"asyncValidation": {"type": "begin", **selection}})["ticket"]
        ignored = ValidationResult(path, True, accepted=False)
        if ticket is None:
            return ignored
        errors: list[str] = []
        try:
            for handler in handlers:
                try:
                    messages = await handler(deepcopy(candidate), ValidatorContext(path, self._view))
                    if (
                        not isinstance(messages, Sequence)
                        or isinstance(messages, str)
                        or not all(isinstance(item, str) for item in messages)
                    ):
                        raise TypeError("An async validator must return a sequence of messages")
                    errors.extend(messages)
                except Exception as error:
                    errors.append(f"Async validation error: {error}")
                if self._execute is None:
                    return ignored
                with self._operation():
                    pending = self._send({"asyncValidation": {"type": "inspect"}})["pending"]
                    if pending.get(path) != ticket:
                        return ignored
            with self._operation():
                request = {
                    "type": "resolve",
                    "path": path,
                    "ticket": ticket,
                    "errors": errors,
                    "context": self._validators.context(selection),
                }
                reply = self._request({"asyncValidation": request})
                return ValidationResult.from_reply(reply["result"]) if reply["accepted"] else ignored
        except BaseException:
            if self._execute is not None:
                self._send({"asyncValidation": {"type": "cancel", "path": path, "ticket": ticket}})
            raise

    def close(self) -> None:
        if self._execute is None:
            return
        with self._operation():
            try:
                for plugin in reversed(self._plugins):
                    self._notify(plugin.on_destroy)
            finally:
                self._plugins.clear()
                self._listeners.clear()
                self._async.clear()
                self._functions.clear()
                self._validators.clear()
                self._on_error = None
                self._execute = None
                self._session.__exit__(None, None, None)
