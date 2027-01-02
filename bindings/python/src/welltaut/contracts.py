"""Public callback contracts. Host code never receives the writable session."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any, Literal, NotRequired, Protocol, Self, TypedDict, TypeVar, cast

Value = bool | float | int | str | None | list["Value"]
Record = dict[str, Any]


_T = TypeVar("_T")


def _snapshot(value: _T) -> _T:
    """Copy mutable JSON containers. Numbers, strings and null can be shared."""
    if isinstance(value, dict):
        return cast(_T, {k: _snapshot(v) for k, v in value.items()})
    if isinstance(value, list):
        return cast(_T, [_snapshot(item) for item in value])
    if isinstance(value, tuple):
        return cast(_T, tuple(_snapshot(item) for item in value))
    return value


class StateTransition(TypedDict):
    """Copy each source to its destination from one snapshot."""

    updates: dict[str, str]
    condition: NotRequired[str]
    validate: NotRequired[list[str]]


class Command(TypedDict):
    type: Literal["SET_VALUE", "DELETE", "RESET", "PATCH_METADATA", "APPEND_ITEM", "REMOVE_ITEM", "MOVE_ITEM"]
    path: str
    payload: NotRequired[Value | Record]
    unset: NotRequired[Sequence[str]]
    index: NotRequired[int]
    rowKey: NotRequired[str]
    toPosition: NotRequired[int]
    origin: NotRequired[Literal["USER", "SYSTEM", "AI"]]


def set_value(path: str, value: Value) -> Command:
    return {"type": "SET_VALUE", "path": path, "payload": value}


def delete(path: str) -> Command:
    return {"type": "DELETE", "path": path}


def reset(
    path: str,
    *,
    mode: Literal["TO_SCHEMA_DEFAULT", "DELETE"] = "TO_SCHEMA_DEFAULT",
    scope: Literal["PATH", "SUBTREE"] = "PATH",
) -> Command:
    return {"type": "RESET", "path": path, "payload": {"mode": mode, "scope": scope}}


def patch_metadata(path: str, patch: Record, *, unset: Sequence[str] = ()) -> Command:
    if isinstance(unset, (str, bytes)):
        raise TypeError("unset must be a sequence of metadata field names")
    command: Command = {"type": "PATCH_METADATA", "path": path, "payload": patch}
    if unset:
        command["unset"] = tuple(unset)
    return command


def append_item(path: str, fields: Mapping[str, Value] | None = None) -> Command:
    return {"type": "APPEND_ITEM", "path": path, "payload": dict({} if fields is None else fields)}


def remove_item(path: str, row: int | str) -> Command:
    """Remove by numeric slot or stable key."""
    if isinstance(row, str):
        return {"type": "REMOVE_ITEM", "path": path, "rowKey": row}
    if type(row) is not int:
        raise TypeError("Expected a row index or stable key")
    return {"type": "REMOVE_ITEM", "path": path, "index": row}


def move_item(path: str, row_key: str, to_position: int) -> Command:
    return {"type": "MOVE_ITEM", "path": path, "rowKey": row_key, "toPosition": to_position}


class WellTautError(RuntimeError):
    """A rejected command. The code and path are independent of the message."""

    def __init__(self, code: str, path: str = "", message: str = ""):
        super().__init__(message or (f"{code} at {path}" if path else code))
        self.code = code
        self.path = path


@dataclass(frozen=True)
class FunctionError:
    """Return a field diagnostic. Raising an exception aborts the transaction."""

    code: str
    message: str


@dataclass(frozen=True)
class Arity:
    minimum: int
    maximum: int | None = None

    def definition(self) -> Record:
        if self.maximum is None:
            return {"kind": "variadic", "min": self.minimum}
        return {"kind": "range", "min": self.minimum, "max": self.maximum}


@dataclass(frozen=True)
class CollectionRow:
    key: str
    index: int


@dataclass(frozen=True)
class Cell:
    """An explicit null sets has_value=True. Absent fields have exists=False."""

    exists: bool
    visible: bool
    has_value: bool
    value: Value = None
    error: Record | None = None


class ReadonlyEngineView(Protocol):
    @property
    def is_compiled(self) -> bool: ...

    def get_cell(self, path: str) -> Cell: ...

    def get_value(self, path: str) -> Value: ...

    def is_field_visible(self, path: str) -> bool: ...

    def explain(self, path: str) -> Record: ...

    def get_collection_rows(self, path: str) -> tuple[CollectionRow, ...]: ...

    def get_presentation_rows(self, path: str) -> tuple[CollectionRow, ...]: ...


@dataclass(frozen=True)
class ChangeSet:
    revision: int
    changes: Mapping[str, Value]
    errors: Mapping[str, str]
    decimals: tuple[str, ...]
    removed_fields: tuple[str, ...]
    replaced_fields: tuple[str, ...]
    membership_changed_paths: tuple[str, ...]
    validation_changed_paths: tuple[str, ...]
    deleted_paths: tuple[str, ...]
    visibility_changes: Mapping[str, bool]
    order_changed_paths: tuple[str, ...]
    presence_changed_paths: tuple[str, ...]
    metadata_changed_paths: tuple[str, ...]
    diagnostics: Mapping[str, Record]
    visibility_error_changes: Mapping[str, Record | None]

    def _for_listener(self) -> ChangeSet:
        # The frozen path tuples are safe to share with every observer.
        return replace(
            self,
            changes=_snapshot(self.changes),
            errors=dict(self.errors),
            visibility_changes=dict(self.visibility_changes),
            diagnostics=_snapshot(self.diagnostics),
            visibility_error_changes=_snapshot(self.visibility_error_changes),
        )

    @classmethod
    def from_reply(cls, reply: Record) -> ChangeSet:
        return cls(
            revision=reply["revision"],
            changes=reply["values"],
            errors=reply["errors"],
            decimals=tuple(reply["decimals"]),
            removed_fields=tuple(reply.get("removedFields", ())),
            replaced_fields=tuple(reply.get("replacedFields", ())),
            membership_changed_paths=tuple(reply.get("membershipChangedPaths", ())),
            validation_changed_paths=tuple(reply.get("validationChangedPaths", ())),
            deleted_paths=tuple(reply.get("deletedPaths", ())),
            visibility_changes=reply.get("visibilityChanges", {}),
            order_changed_paths=tuple(reply.get("orderChangedPaths", ())),
            presence_changed_paths=tuple(reply.get("presenceChangedPaths", ())),
            metadata_changed_paths=tuple(reply.get("metadataChangedPaths", ())),
            diagnostics=reply.get("diagnostics", {}),
            visibility_error_changes=reply.get("visibilityErrorChanges", {}),
        )


class Plugin:
    """Override the hooks you use. Read the staged view when deriving edits."""

    def init(self, view: ReadonlyEngineView) -> None:
        pass

    def on_compile(self, schema: Record, view: ReadonlyEngineView) -> None:
        pass

    def derive_commands(self, command: Command, view: ReadonlyEngineView) -> Iterable[Command]:
        return ()

    def after_transaction(self, change: ChangeSet, view: ReadonlyEngineView) -> None:
        pass

    def on_destroy(self) -> None:
        pass


@dataclass(frozen=True)
class ValidatorContext:
    path: str
    engine: ReadonlyEngineView


@dataclass(frozen=True)
class ValidationMessage:
    rule: str
    message: str
    code: str | None = None


@dataclass(frozen=True)
class ValidationResult:
    path: str
    valid: bool
    errors: tuple[ValidationMessage, ...] = ()
    warnings: tuple[ValidationMessage, ...] = ()
    accepted: bool = True

    @classmethod
    def from_reply(cls, result: Record) -> ValidationResult:
        return cls(
            result["path"],
            result["valid"],
            tuple(ValidationMessage(**entry) for entry in result["errors"]),
            tuple(ValidationMessage(**entry) for entry in result["warnings"]),
        )


Function = Callable[..., Value | FunctionError]
Validator = Callable[[Value, ValidatorContext], bool]
AsyncValidator = Callable[[Value, ValidatorContext], Awaitable[Sequence[str]]]
Listener = Callable[[ChangeSet], None]


class FunctionRegistry(Protocol):
    def register_function(self, name: str, arity: int | Arity, function: Function) -> None: ...


class ValidatorRegistry(Protocol):
    def register_validator(self, name: str, validate: Validator) -> None: ...

    def register_async_validator(self, path: str, validate: AsyncValidator) -> None: ...

    def unregister_async_validator(self, path: str) -> None: ...


class EventSubscription:
    """Unsubscribe explicitly or use a with block. Closing twice is safe."""

    def __init__(self, cancel: Callable[[], None]):
        self._cancel: Callable[[], None] | None = cancel

    def close(self) -> None:
        if self._cancel is not None:
            callback, self._cancel = self._cancel, None
            callback()

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
