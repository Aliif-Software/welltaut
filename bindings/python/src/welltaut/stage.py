"""One transaction with host-side plugin callbacks, including preview reads."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Sequence
from types import TracebackType
from typing import Any, Self

from .contracts import (
    Command,
    Plugin,
    ReadonlyEngineView,
    Record,
    WellTautError,
    _snapshot,
)


class Stage:
    def __init__(
        self, request: Callable[[Record], Record], plugins: Sequence[Plugin], view: ReadonlyEngineView
    ):
        self._request = request
        self._plugins = plugins
        self._view = view
        self._open = False
        self._remaining = 0

    def _send(self, kind: str, body: Any = None) -> Record:
        return self._request({"stage": {kind: body}})

    def __enter__(self) -> Self:
        started = self._send("begin")
        self._open = True
        self._remaining = started["maxDerivedCommands"]
        return self

    def __exit__(
        self, cls: type[BaseException] | None, error: BaseException | None, traceback: TracebackType | None
    ) -> None:
        if self._open:
            self._open = False
            try:
                self._send("discard")
            except Exception as cleanup:
                if error is None:
                    raise
                error.add_note(f"Could not discard stage: {cleanup}")

    @property
    def active(self) -> bool:
        if not self._open:
            raise WellTautError("WT_NO_ACTIVE_TRANSACTION")
        return True

    def read(self, query: Record) -> Record:
        if not self._open:
            raise WellTautError("WT_NO_ACTIVE_TRANSACTION")
        return self._send("read", query)

    def _derive(self, action: Command | None) -> None:
        while action is not None:
            commands: list[Command] = []
            for plugin in self._plugins:
                for item in plugin.derive_commands(_snapshot(action), self._view):
                    # Bound lazy generators before materializing the reply.
                    if not self._remaining:
                        raise WellTautError("WT_MAX_DERIVED_COMMANDS_EXCEEDED")
                    self._remaining -= 1
                    commands.append(_snapshot(item))
            action = self._send("derive", commands)["action"]

    def apply(self, commands: Iterable[Command]) -> None:
        for command in commands:
            self._send("apply", command)
            if self._plugins:
                self._derive(command)

    def import_structured(self, request: Record) -> None:
        self._send("structuredBegin", request)
        while (action := self._send("structuredNext")["action"]) is not None:
            action["origin"] = "SYSTEM"
            self._derive(action)

    def seal(self) -> Record:
        return self._send("seal")

    def commit(self) -> Record:
        reply = self._send("commit")
        self._open = False
        return reply

    def finish(self) -> Record:
        reply = self._send("finish")
        self._open = False
        return reply
