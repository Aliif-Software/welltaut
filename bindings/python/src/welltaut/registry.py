"""Host-owned callbacks. The engine supplies the evaluation order and inputs."""

import inspect
from collections.abc import Callable

from .contracts import (
    Arity,
    Function,
    FunctionError,
    ReadonlyEngineView,
    Record,
    Validator,
    ValidatorContext,
    WellTautError,
    _snapshot,
)


class Functions:
    def __init__(self, send: Callable[[Record], Record]):
        self._send = send
        self._handlers: dict[str, Function] = {}
        self._definitions: dict[str, Record] = {}
        self._calling = False

    @property
    def names(self) -> list[str]:
        return list(self._handlers)

    def register(self, name: str, arity: int | Arity, function: Function) -> None:
        if not callable(function) or inspect.iscoroutinefunction(function):
            raise TypeError("A calculation function must be synchronous")
        if type(arity) is int:
            definition: Record = {"kind": "exact", "count": arity}
        elif (
            isinstance(arity, Arity)
            and type(arity.minimum) is int
            and (arity.maximum is None or type(arity.maximum) is int)
        ):
            definition = arity.definition()
        else:
            raise TypeError("Arity must use integer counts")
        self._send({"checkFunction": {"name": name, "arity": definition}})
        if name in self._handlers:
            raise WellTautError("WT_DUPLICATE_FUNCTION", name)
        self._handlers[name] = function
        self._definitions[name] = definition

    def clear(self) -> None:
        self._handlers.clear()
        self._definitions.clear()

    def execute(self, command: Record, *, evaluate: bool = True, owned: bool = False) -> Record:
        if self._calling:
            raise WellTautError("REENTRANT_TRANSACTION")
        if not evaluate or not self._handlers:
            return self._send(command)
        answers: dict[str, list[Record]] = {}
        body: Record = {"command": command, "functions": self._definitions, "answers": answers}
        while True:
            result = self._send({"withFunctions": body})
            if "calls" not in result:
                return result
            if not result["calls"]:
                raise RuntimeError("Empty function request")
            # Freeze the original input before a callback can mutate a shared
            # schema or snapshot. Replies without callbacks need no copy.
            if not owned and not answers:
                body["command"] = _snapshot(command)
            body["revision"] = result["revision"]
            for call in result["calls"]:
                self._calling = True
                try:
                    answer = self._handlers[call["name"]](*call["args"])
                finally:
                    self._calling = False
                if isinstance(answer, FunctionError):
                    entry: Record = {"error": {"code": answer.code, "message": answer.message}}
                else:
                    entry = {"value": _snapshot(answer)}
                answers.setdefault(call["scope"], []).append(entry)


class Validators:
    def __init__(
        self,
        request: Callable[[Record], Record],
        view: ReadonlyEngineView,
        report: Callable[[Exception], None],
    ):
        self._request = request
        self._view = view
        self._report = report
        self._handlers: dict[str, Validator] = {}

    def register(self, name: str, validate: Validator) -> None:
        if not callable(validate) or inspect.iscoroutinefunction(validate):
            raise TypeError("A named validator must be synchronous")
        name = self._request({"validatorName": name})["name"]
        self._handlers[name] = validate

    def clear(self) -> None:
        self._handlers.clear()

    def prepare(self, selection: Record) -> Record:
        # A validator may hold a reference to the caller's candidate or path
        # list. Both requests must see the selection used to choose the rules.
        if self._handlers:
            selection = _snapshot(selection)
        return {**selection, "context": self.context(selection)}

    def context(
        self, selection: Record, read: Callable[[Record], Record] | None = None
    ) -> Record:
        if not self._handlers:
            return {}
        request = {"names": list(self._handlers), **selection}
        inputs = (read or self._request)({"validationInputs": request})["inputs"]
        outcomes: dict[str, dict[str, bool | None]] = {}
        for item in inputs:
            context = ValidatorContext(item["path"], self._view)
            results: dict[str, bool | None] = {}
            outcomes[context.path] = results
            for name in item["rules"]:
                try:
                    passed = self._handlers[name](_snapshot(item.get("value")), context)
                    if not isinstance(passed, bool):
                        raise TypeError("A validator must return a boolean")
                    results[name] = passed
                except Exception as error:  # noqa: BLE001 - a failed plugin becomes a validation issue
                    self._report(error)
                    results[name] = None
        return {"validators": outcomes}
