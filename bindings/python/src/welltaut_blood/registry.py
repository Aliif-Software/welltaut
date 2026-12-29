"""Host-owned callbacks. The engine supplies the evaluation order and inputs."""

import inspect
from collections.abc import Callable
from copy import deepcopy

from .contracts import (
    Arity,
    Function,
    FunctionError,
    ReadonlyEngineView,
    Record,
    Validator,
    ValidatorContext,
    WellTautError,
)


class Functions:
    def __init__(self, send: Callable[[Record], Record]):
        self._send = send
        self._handlers: dict[str, Function] = {}
        self._definitions: dict[str, Record] = {}
        self._calling = False

    def register(self, name: str, arity: int | Arity, function: Function) -> None:
        if not callable(function) or inspect.iscoroutinefunction(function):
            raise TypeError("A calculation function must be synchronous")
        definition = {"kind": "exact", "count": arity} if isinstance(arity, int) else arity.definition()
        self._send({"checkFunction": {"name": name, "arity": definition}})
        if name in self._handlers:
            raise WellTautError("WT_DUPLICATE_FUNCTION", name)
        self._handlers[name] = function
        self._definitions[name] = definition

    def clear(self) -> None:
        self._handlers.clear()
        self._definitions.clear()

    def execute(self, command: Record) -> Record:
        if self._calling:
            raise WellTautError("REENTRANT_TRANSACTION")
        if not self._handlers:
            return self._send(command)
        answers: dict[str, list[Record]] = {}
        body: Record = {"command": command, "functions": self._definitions, "answers": answers}
        while True:
            result = self._send({"withFunctions": body})
            if "calls" not in result:
                return result
            if not result["calls"]:
                raise RuntimeError("Empty function request")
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
                    entry = {"value": answer}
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
        name = name.strip()
        if not name:
            raise WellTautError("WT_INVALID_VALIDATOR_NAME")
        if not callable(validate) or inspect.iscoroutinefunction(validate):
            raise TypeError("A named validator must be synchronous")
        self._handlers[name] = validate

    def clear(self) -> None:
        self._handlers.clear()

    def context(self, selection: Record) -> Record:
        if not self._handlers:
            return {}
        request = {"names": list(self._handlers), **selection}
        inputs = self._request({"validationInputs": request})["inputs"]
        outcomes: dict[str, dict[str, bool | None]] = {}
        for item in inputs:
            context = ValidatorContext(item["path"], self._view)
            results: dict[str, bool | None] = {}
            outcomes[context.path] = results
            for name in item["rules"]:
                try:
                    passed = self._handlers[name](deepcopy(item.get("value")), context)
                    if not isinstance(passed, bool):
                        raise TypeError("A validator must return a boolean")
                    results[name] = passed
                except Exception as error:
                    self._report(error)
                    results[name] = None
        return {"validators": outcomes}
