"""Single-owner engine for a WellTaut WASM session."""

from __future__ import annotations

import inspect
import json
import logging
import math
from collections.abc import Callable, Iterable, Iterator, Sequence
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Any, Literal, Self, TypeVar, cast

from .contracts import (
    Arity,
    AsyncValidator,
    Cell,
    ChangeSet,
    CollectionRow,
    Command,
    EventSubscription,
    Function,
    Listener,
    Plugin,
    ReadonlyEngineView,
    StateTransition,
    Record,
    ValidationResult,
    Validator,
    ValidatorContext,
    Value,
    WellTautError,
    _snapshot,
    set_value,
)
from .registry import Functions, Validators
from .runtime import Runtime
from .stage import Stage

_T = TypeVar("_T")


class _Missing:
    """Differentiate an omitted candidate from an explicit JSON null."""


_MISSING = _Missing()
_MAX_SAFE_INT = 9_007_199_254_740_991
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

    def get_cell(self, path: str) -> Cell:
        field = self._read({"cell": path})["cell"]
        return Cell(
            field["exists"], field["visible"], "value" in field, field.get("value"), field.get("error")
        )

    def get_value(self, path: str) -> Value:
        return self.get_cell(path).value if self.is_compiled else None

    def is_field_visible(self, path: str) -> bool:
        field = self._read({"lookup": path})["field"]
        return field is None or bool(field["visible"])

    def _rows(self, path: str, order: str) -> tuple[CollectionRow, ...]:
        rows = self._read({"rows": path})["rows"][order]
        return tuple(CollectionRow(**item) for item in rows)

    def get_collection_rows(self, path: str) -> tuple[CollectionRow, ...]:
        return self._rows(path, "numeric")

    def get_presentation_rows(self, path: str) -> tuple[CollectionRow, ...]:
        return self._rows(path, "presentation")


class TransitionRepeatError(WellTautError):
    """Earlier steps remain committed. The original failure is available as __cause__."""

    def __init__(self, executed_count: int, cause: Exception):
        self.executed_count = executed_count
        code = cause.code if isinstance(cause, WellTautError) else "WT_INVALID_COMMAND"
        path = cause.path if isinstance(cause, WellTautError) else ""
        super().__init__(code, path, f"Stopped after {executed_count} iterations. {cause}")


class WtEngine:
    """A live engine. Use as a context manager or call close() when finished."""

    def __init__(
        self,
        runtime: Runtime | Path | str | None = None,
        *,
        on_error: Callable[[Exception], None] | None = None,
    ):
        with ExitStack() as resources:
            host = runtime if isinstance(runtime, Runtime) else resources.enter_context(Runtime(runtime))
            self._session = resources.enter_context(host.session())
            self._resources = resources.pop_all()
        self._closed = False
        self._busy = False
        self._staged: Stage | None = None
        self._revision = 0
        self._on_error = on_error
        self._view = _View(lambda: not self._session.closed and self._revision > 0, self._read)
        self._functions = Functions(self._send)
        self._validators = Validators(self._request, self._view, self._report)
        self._async: dict[str, tuple[AsyncValidator, ...]] = {}
        self._plugins: list[Plugin] = []
        self._listeners: dict[object, Listener] = {}

    def __enter__(self) -> Self:
        self._ensure_open()
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _ensure_open(self) -> None:
        if self._closed or self._session.closed:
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
        self._ensure_open()
        data = json.dumps(command, allow_nan=False, separators=(",", ":")).encode()
        reply = self._session(data)
        if not reply["ok"]:
            raise WellTautError(reply["code"], reply.get("path", ""), reply.get("message", ""))
        return reply

    def _request(self, command: Record) -> Record:
        return self._functions.execute(command)

    def _read(self, query: Record) -> Record:
        return self._staged.read(query) if self._staged else self._functions.execute(query, evaluate=False)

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
        except Exception as error:  # noqa: BLE001 - observers cannot roll back a published change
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
            observers = [
                p.on_compile
                for p in self._plugins
                if getattr(p.on_compile, "__func__", p.on_compile) is not Plugin.on_compile
            ]
            request = {"schema": schema, "options": {} if options is None else options}
            # Capture once before a host function or observer can change the
            # caller's schema. The last observer can keep the private copy.
            if observers:
                request = _snapshot(request)
            reply = self._functions.execute({"compile": request}, owned=bool(observers))
            self._revision = reply["revision"]
            for index, observer in enumerate(observers, 1):
                declarations = request["schema"]
                if index < len(observers):
                    declarations = _snapshot(declarations)
                self._notify(observer, declarations, self._view)
            return reply

    def _publish(self, reply: Record) -> ChangeSet:
        return self._publish_change(ChangeSet.from_reply(reply))

    def _publish_change(self, change: ChangeSet) -> ChangeSet:
        if change.revision != self._revision:
            self._revision = change.revision
            for plugin in self._plugins:
                if getattr(plugin.after_transaction, "__func__", plugin.after_transaction) is not Plugin.after_transaction:
                    self._notify(plugin.after_transaction, change._for_listener(), self._view)
            for listener in list(self._listeners.values()):
                self._notify(listener, change._for_listener())
        return change

    @contextmanager
    def _stage(self) -> Iterator[Stage]:
        with Stage(self._request, self._plugins, self._view) as stage:
            self._staged = stage
            try:
                yield stage
            finally:
                self._staged = None

    def _apply(self, commands: Iterable[Command], preview: bool) -> ChangeSet:
        with self._operation():
            # Without plugins, freeze a concrete batch only on a function round.
            # Capture iterators as they yield, since a producer can reuse a dict.
            if not self._plugins and isinstance(commands, (list, tuple)):
                batch: Sequence[Command] = commands
            else:
                batch = [_snapshot(action) for action in commands]
            if not self._plugins:
                reply = self._request({"preview" if preview else "batch": batch})
            else:
                with self._stage() as stage:
                    stage.apply(batch)
                    reply = stage.seal() if preview else stage.finish()
            return ChangeSet.from_reply(reply) if preview else self._publish(reply)

    def execute(self, commands: Iterable[Command]) -> ChangeSet:
        return self._apply(commands, False)

    def dispatch(self, command: Command) -> ChangeSet:
        return self.execute([command])

    def set_value(self, path: str, value: Value) -> ChangeSet:
        if not self._plugins and not self._functions._handlers and not self._staged:
            value_type = type(value)
            if value_type is bool:
                number = 1.0 if value else 0.0
                mode = 3
            elif value_type is int and -_MAX_SAFE_INT <= value <= _MAX_SAFE_INT:
                number = float(value)
                mode = 0
            elif value_type is float and math.isfinite(value):
                number = 0.0 if value == 0.0 else value
                mode = 0
            else:
                return self.dispatch(set_value(path, value))
            if type(path) is str and 0 < len(path) < 256 and path.isascii():
                with self._operation():
                    compact = self._session.edit_scalar(path, path.encode("ascii"), number, mode)
                    if compact is not None:
                        if isinstance(compact, dict):
                            if not compact["ok"]:
                                raise WellTautError(
                                    compact["code"], compact.get("path", ""), compact.get("message", "")
                                )
                            return self._publish(compact)
                        revision, values, decimals, visibility = compact
                        change = ChangeSet(
                            revision=revision,
                            changes=values,
                            errors={},
                            decimals=decimals,
                            removed_fields=(),
                            replaced_fields=(),
                            membership_changed_paths=(),
                            validation_changed_paths=(),
                            deleted_paths=(),
                            visibility_changes=visibility,
                            order_changed_paths=(),
                            presence_changed_paths=(),
                            metadata_changed_paths=(),
                            diagnostics={},
                            visibility_error_changes={},
                        )
                        return self._publish_change(change)
        return self.dispatch(set_value(path, value))

    def preview(self, commands: Iterable[Command]) -> ChangeSet:
        return self._apply(commands, True)

    def with_preview(
        self, commands: Iterable[Command], project: Callable[[ReadonlyEngineView, ChangeSet], _T]
    ) -> _T:
        """Read a tentative document synchronously, then discard it even on failure."""
        if not callable(project) or inspect.iscoroutinefunction(project):
            raise TypeError("A preview callback must be synchronous")
        with self._operation():
            batch = [_snapshot(command) for command in commands]
            with self._stage() as stage:
                stage.apply(batch)
                change = ChangeSet.from_reply(stage.seal())
                self._staged = None
                view = _View(lambda: stage.active, stage.read)
                result = project(view, change)
                if inspect.isawaitable(result):
                    if inspect.iscoroutine(result):
                        result.close()
                    raise TypeError("A preview callback must be synchronous")
                return result

    def _transition(self, plan: StateTransition, preview: bool) -> ChangeSet | None:
        prepared = self._request({"transitionPlan": plan})
        if "commands" not in prepared:
            return None
        with self._stage() as stage:
            stage.apply(prepared["commands"])
            reply = stage.seal()
            if reply["errors"] or any(reply.get("visibilityErrorChanges", {}).values()):
                raise WellTautError("WT_INVALID_COMMAND", "transition")
            context = self._validators.context({"query": prepared["paths"]}, stage.read)
            stage.read({"transitionCheck": {"plan": plan, "context": context}})
            if preview:
                return ChangeSet.from_reply(reply)
            committed = stage.commit()
        return self._publish(committed)

    def preview_transition(self, plan: StateTransition) -> ChangeSet | None:
        """Validate one step without publishing. A false guard returns None."""
        with self._operation():
            return self._transition(_snapshot(plan), True)

    def transition(self, plan: StateTransition) -> ChangeSet | None:
        """Commit one validated step unless the guard is false."""
        with self._operation():
            return self._transition(_snapshot(plan), False)

    def repeat(self, plan: StateTransition, limit: int) -> int:
        """Stop at the limit or a false guard. Each step commits independently."""
        if type(limit) is not int or not 0 <= limit <= 2**53 - 1:
            raise ValueError("Expected a nonnegative safe integer")
        with self._operation():
            plan = _snapshot(plan)
            count = 0
            try:
                if limit == 0:
                    self._request({"transitionPlan": plan})
                    return 0
                while count < limit and self._transition(plan, False) is not None:
                    count += 1
            except Exception as error:
                raise TransitionRepeatError(count, error) from error
            return count

    def undo(self) -> ChangeSet:
        with self._operation():
            return self._publish(self._request({"undo": None}))

    def redo(self) -> ChangeSet:
        with self._operation():
            return self._publish(self._request({"redo": None}))

    def export_state(self) -> Record:
        with self._operation():
            return cast(Record, self._request({"export": None})["state"])

    def import_state(self, state: Record, *, options: Record | None = None) -> ChangeSet:
        with self._operation():
            request = {"state": state, "options": {} if options is None else options}
            return self._publish(self._request({"import": request}))

    def lint(self, schema: Record, *, options: Record | None = None) -> Record:
        with self._operation():
            request = {
                "schema": schema,
                "options": {} if options is None else options,
                "custom": self._functions.names,
            }
            return cast(Record, self._send({"lint": request})["lint"])

    def migrate(self, state: Record, steps: Sequence[Record]) -> Record:
        with self._operation():
            return cast(Record, self._send({"migrate": {"state": state, "steps": steps}})["state"])

    def export_structured_data(self, *, include_computed: bool = True, leaf_paths: bool = False) -> Record:
        with self._operation():
            options = {"includeComputed": include_computed, "leafPaths": leaf_paths}
            return cast(Record, self._send({"structuredExport": options})["data"])

    def import_structured_data(
        self, data: Record, *, mode: Literal["patch", "replace"], apply_defaults: bool = False
    ) -> ChangeSet:
        with self._operation():
            request = {"data": data, "mode": mode, "applyDefaults": apply_defaults}
            if self._plugins:
                with self._stage() as stage:
                    stage.import_structured(request)
                    reply = stage.finish()
            else:
                reply = self._request({"structuredImport": request})
            return self._publish(reply)

    def validate(self, path: str, value: Value | _Missing = _MISSING) -> ValidationResult:
        with self._operation():
            check: Record = {"path": path}
            if value is not _MISSING:
                check["value"] = value
            return ValidationResult.from_reply(
                self._request({"validate": self._validators.prepare(check)})["result"]
            )

    def validation_status(self, query: Record | Sequence[str] | None = None) -> Record:
        with self._operation():
            selection = self._validators.prepare({"query": query})
            return cast(Record, self._request({"validationView": selection})["status"])

    async def validate_async(self, path: str, value: Value) -> ValidationResult:
        """Run registered checks in order. The engine rejects obsolete tickets."""
        handlers = self._async.get(path)
        if not handlers:
            return self.validate(path, value)
        candidate = _snapshot(value)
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
                    messages = await handler(_snapshot(candidate), ValidatorContext(path, self._view))
                except Exception as error:  # noqa: BLE001 - report user errors, propagate cancellation
                    errors.append(f"Async validation error: {error}")
                else:
                    if (
                        not isinstance(messages, Sequence)
                        or isinstance(messages, (str, bytes))
                        or not all(isinstance(item, str) for item in messages)
                    ):
                        raise TypeError("An async validator must return a sequence of messages")
                    errors.extend(messages)
                if self._session.closed:
                    return ignored
                with self._operation():
                    query = {"type": "pending", "path": path, "ticket": ticket}
                    if not self._send({"asyncValidation": query})["pending"]:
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
        except BaseException as error:
            if not self._session.closed:
                try:
                    with self._operation():
                        self._send({"asyncValidation": {"type": "cancel", "path": path, "ticket": ticket}})
                except Exception as cleanup:  # noqa: BLE001 - preserve the original cancellation
                    error.add_note(f"Could not cancel validation: {cleanup}")
            raise

    def close(self) -> None:
        if self._closed:
            return
        if self._busy:
            raise WellTautError("REENTRANT_TRANSACTION")
        self._busy = True
        try:
            for plugin in reversed(self._plugins):
                self._notify(plugin.on_destroy)
        finally:
            self._closed = True
            self._plugins.clear()
            self._listeners.clear()
            self._async.clear()
            self._functions.clear()
            self._validators.clear()
            self._on_error = None
            self._resources.close()
