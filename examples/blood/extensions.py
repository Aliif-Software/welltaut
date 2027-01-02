"""Run with the installed welltaut wheel and the supplied extensions.json."""

import asyncio
import json
from pathlib import Path

from welltaut import Plugin, TransitionRepeatError, WellTautError, WtEngine, set_value


class Pricing(Plugin):
    def __init__(self):
        self.order = []
        self.lifecycle = []

    def init(self, view):
        self.lifecycle.append("init")

    def on_compile(self, schema, view):
        self.lifecycle.append("compile")

    def derive_commands(self, command, view):
        self.order.append(command["path"])
        if command["path"] == "qty":
            if command["payload"] < 0:
                # A write to a computed field deliberately tests atomic rejection.
                return [set_value("total", 0)]
            return [set_value("fee", view.get_value("line") + 1), set_value("tax", 3)]
        if command["path"] == "fee":
            return [set_value("discount", 1)]
        return []

    def after_transaction(self, change, view):
        self.lifecycle.append("commit")

    def on_destroy(self):
        self.lifecycle.append("destroy")


async def main():
    pricing = Pricing()
    events = []
    checks = []

    async def available(value, context):
        checks.append(value)
        return ["In use"] if value == "taken" else []

    with WtEngine() as engine:
        engine.register_function("TWICE", 1, lambda value: 2 * value)
        engine.register_validator("underLimit", lambda value, context: value <= 3)
        engine.register_async_validator("code", available)
        engine.register_plugin(pricing)
        engine.compile(json.loads(Path(__file__).with_name("extensions.json").read_text()))
        result = {"initial": engine.view.get_value("total")}
        with engine.subscribe(lambda change: events.append(change.changes["total"])):
            result["preview"] = engine.preview([set_value("qty", 5)]).changes["total"]
            result["afterPreview"] = engine.view.get_value("total")
            pricing.order.clear()
            result["committed"] = engine.set_value("qty", 4).changes["total"]
            result["order"] = pricing.order.copy()
            try:
                engine.set_value("qty", -1)
            except WellTautError as error:
                result["rejected"] = error.code
            result["afterFailure"] = engine.view.get_value("total")

        result["localValid"] = engine.validate("qty").valid
        result["undo"] = engine.undo().changes["total"]
        result["redo"] = engine.redo().changes["total"]
        await engine.validate_async("code", "taken")
        result["hiddenCalls"] = len(checks)
        engine.set_value("show", True)
        result["remoteValid"] = (await engine.validate_async("code", "taken")).valid
        advance = {"updates": {"count": "next"}}
        step = {**advance, "condition": "can"}
        result["trial"] = engine.preview_transition(step).changes["count"]
        result["step"] = engine.transition(step).changes["count"]
        result["stopped"] = engine.repeat(step, 4)
        try:
            engine.repeat(advance, 4)
        except TransitionRepeatError as error:
            result["completed"] = error.executed_count
        try:
            engine.transition({"updates": {"qty": "line"}})
        except WellTautError:
            pass
        else:
            raise AssertionError("Expected staged validation to reject the quantity")
        result["count"] = engine.view.get_value("count")
        result["quantity"] = engine.view.get_value("qty")
    print(json.dumps(dict(result, checks=checks, events=events, lifecycle=pricing.lifecycle)))


if __name__ == "__main__":
    asyncio.run(main())
