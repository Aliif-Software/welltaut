"""Failure and lifetime checks for the installed wheel, run by sdk.mjs."""

import asyncio
import gc
import json
import unittest
import weakref
from pathlib import Path

from welltaut_blood import (
    Arity,
    FunctionError,
    FunctionRegistry,
    Plugin,
    Runtime,
    ValidatorRegistry,
    WellTautError,
    WtEngine,
    set_value,
)

SCHEMA = json.loads(Path("examples/blood/extensions.json").read_text())


def install(functions: FunctionRegistry, validators: ValidatorRegistry) -> None:
    def twice(value):
        if value == 99:
            raise ArithmeticError("host aborted")
        if value < 0:
            return FunctionError("NEGATIVE", "Expected a positive quantity")
        return value * 2

    functions.register_function("TWICE", Arity(1, 1), twice)
    validators.register_validator("underLimit", lambda value, context: value <= 3)


class Extensions(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.runtime = Runtime()

    def setUp(self):
        self.errors = []
        self.engine = WtEngine(self.runtime, on_error=lambda error: self.errors.append(str(error)))
        self.addCleanup(self.engine.close)
        install(self.engine, self.engine)

    def test_registry_and_rollback(self):
        engine = self.engine
        for name in ["ABS", "TWICE"]:
            with self.assertRaisesRegex(WellTautError, "WT_DUPLICATE_FUNCTION"):
                engine.register_function(name, 1, abs)
        with self.assertRaisesRegex(WellTautError, "WT_INVALID_COMMAND"):
            engine.register_function("BAD", Arity(2, 1), abs)
        with self.assertRaises(WellTautError):
            engine.compile({"bad": {"rule": "1 +"}})
        engine.register_function("OPEN", 1, abs)
        engine.compile(SCHEMA)
        with self.assertRaisesRegex(WellTautError, "WT_REGISTRY_FROZEN"):
            engine.register_function("LATE", 1, abs)
        state = engine.export_state()
        revision = engine.revision
        with self.assertRaises(ArithmeticError):
            engine.execute([set_value("fee", 5), set_value("qty", 99)])
        self.assertEqual(engine.revision, revision)
        self.assertEqual(engine.export_state(), state)
        self.assertEqual(engine.set_value("qty", -1).errors["line"], "NEGATIVE")
        self.assertEqual(engine.import_state(state).changes["line"], 4)

    def test_plugins_and_subscriptions(self):
        engine = self.engine
        events = []
        destroyed = []

        class Broken(Plugin):
            def init(self, view):
                raise ValueError("init failed")

            def on_destroy(self):
                destroyed.append("never")

        class Guard(Plugin):
            def __init__(self, label):
                self.label = label
                self.mode = "ok"

            def init(self, view):
                events.append((self.label, view.is_compiled, view.get_value("qty")))

            def on_compile(self, schema, view):
                events.append(schema["qty"]["value"])
                schema["qty"]["value"] = 0

            def derive_commands(self, command, view):
                if self.mode == "nested":
                    engine.set_value("fee", 1)
                if self.mode == "loop":
                    return [command]
                if self.mode == "wide":
                    return (command for _ in range(257))
                if command["payload"] == 99:
                    view.get_value("line")
                return []

            def after_transaction(self, change, view):
                if self.label == "a":
                    raise ValueError("committed")

            def on_destroy(self):
                destroyed.append(self.label)

        with self.assertRaises(ValueError):
            engine.register_plugin(Broken())
        guard = Guard("a")
        engine.register_plugin(guard)
        engine.register_plugin(guard)
        engine.register_plugin(Guard("b"))
        engine.compile(SCHEMA)
        self.assertEqual(events, [("a", False, None), ("b", False, None), 2, 2])
        self.assertEqual(SCHEMA["qty"]["value"], 2)
        events.clear()
        revision = engine.revision

        def faulty(change):
            change.changes.clear()
            raise ValueError("listener")

        subscription = engine.subscribe(faulty)
        with engine.subscribe(lambda change: events.append(change.changes["line"])):
            for guard.mode, code in [
                ("nested", "REENTRANT_TRANSACTION"),
                ("loop", "MAX_DERIVATION_PASSES_EXCEEDED"),
                ("wide", "WT_MAX_DERIVED_COMMANDS_EXCEEDED"),
            ]:
                with self.assertRaisesRegex(WellTautError, code):
                    engine.set_value("qty", 5)
            guard.mode = "ok"
            with self.assertRaises(ArithmeticError):
                engine.preview([set_value("qty", 99)])
            self.assertEqual(engine.view.get_value("line"), 4)
            self.assertEqual(engine.revision, revision)
            engine.set_value("qty", 2)
            self.assertEqual(events, [])
            self.assertEqual(engine.set_value("qty", 5).changes["line"], 10)
        subscription.close()
        subscription.close()
        engine.set_value("qty", 6)
        self.assertEqual(events, [10])
        self.assertEqual(self.errors, ["committed", "listener", "committed"])
        ref = weakref.ref(guard)
        del guard
        engine.close()
        engine.close()
        gc.collect()
        self.assertIsNone(ref())
        self.assertEqual(destroyed, ["b", "a"])
        self.assertFalse(engine.view.is_compiled)
        with self.assertRaises(RuntimeError):
            engine.set_value("qty", 9)

    def test_plugin_reads_staged_rows_by_key(self):
        class NewestFirst(Plugin):
            def derive_commands(self, command, view):
                rows = view.get_collection_rows("rows")
                if command["type"] == "APPEND_ITEM" and len(rows) > 1:
                    return [{"type": "MOVE_ITEM", "path": "rows", "rowKey": rows[-1].key, "toPosition": 0}]
                return []

        engine = self.engine
        engine.register_plugin(NewestFirst())
        engine.compile({"rows": {"collection": {"itemSchema": {}}}})
        append = {"type": "APPEND_ITEM", "path": "rows"}
        engine.preview([append, append])
        self.assertEqual(engine.view.get_collection_rows("rows"), ())
        change = engine.execute([append, append])
        self.assertEqual(change.membership_changed_paths, ("rows",))
        rows = engine.view.get_collection_rows("rows")
        self.assertEqual([row.index for row in rows], [0, 1])
        self.assertEqual(engine.view.get_presentation_rows("rows"), tuple(reversed(rows)))
        engine.undo()
        self.assertEqual(engine.view.get_presentation_rows("rows"), ())
        engine.redo()
        self.assertEqual(engine.view.get_collection_rows("rows"), rows)

    def test_named_checks_are_scoped(self):
        engine = self.engine
        calls = []

        def check(value, context):
            calls.append((context.path, value, context.engine.get_value("qty")))
            if value is None:
                raise ValueError("missing candidate")
            return value <= 3

        engine.register_validator(" underLimit ", check)
        engine.compile(SCHEMA)
        self.assertTrue(engine.validation_status(["fee"])["valid"])
        self.assertEqual(calls, [])
        self.assertFalse(engine.validate("qty", 5).valid)
        self.assertFalse(engine.validate("qty", None).valid)
        self.assertTrue(engine.validation_status(["qty"])["valid"])
        self.assertEqual(calls, [("qty", 5, 2), ("qty", None, 2), ("qty", 2, 2)])
        self.assertEqual(self.errors, ["missing candidate"])

    async def test_async_lifetime(self):
        engine = self.engine
        engine.compile(SCHEMA)
        calls = []
        release = asyncio.Event()

        async def first(value, context):
            calls.append(("first", value))
            if value == 1:
                await release.wait()
            return ["A"]

        async def second(value, context):
            calls.append(("second", value))
            return ["B"]

        async def delayed():
            release.clear()
            task = asyncio.create_task(engine.validate_async("qty", 1))
            await asyncio.sleep(0)
            self.assertEqual(engine.validation_status(["qty"])["pendingPaths"], ["qty"])
            return task

        engine.register_async_validator("qty", first)
        engine.register_async_validator("qty", second)
        old = await delayed()
        result = await engine.validate_async("qty", 4)
        self.assertTrue(result.accepted)
        self.assertEqual([error.message for error in result.errors], ["At most three", "A", "B"])
        release.set()
        self.assertFalse((await old).accepted)
        self.assertEqual(calls, [("first", 1), ("first", 4), ("second", 4)])
        cancelled = await delayed()
        cancelled.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await cancelled
        self.assertEqual(engine.validation_status(["qty"])["pendingPaths"], [])
        removed = await delayed()
        engine.unregister_async_validator("qty")
        release.set()
        self.assertFalse((await removed).accepted)
        self.assertTrue((await engine.validate_async("qty", 2)).valid)
        engine.register_async_validator("qty", first)
        closing = await delayed()
        engine.close()
        release.set()
        self.assertFalse((await closing).accepted)


if __name__ == "__main__":
    unittest.main()
