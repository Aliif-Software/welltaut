"""Failure and lifetime checks for the installed wheel, run by sdk.mjs."""

import asyncio
import gc
import json
import unittest
import weakref
from pathlib import Path

from welltaut import (
    Arity,
    FunctionError,
    FunctionRegistry,
    Plugin,
    Runtime,
    ValidatorRegistry,
    WellTautError,
    WtEngine,
    append_item,
    delete,
    move_item,
    patch_metadata,
    remove_item,
    reset,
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
        cls.addClassCleanup(cls.runtime.close)

    def setUp(self):
        self.errors = []
        self.engine = WtEngine(self.runtime, on_error=lambda error: self.errors.append(str(error)))
        self.addCleanup(self.engine.close)
        install(self.engine, self.engine)

    def test_trap_retires_runtime_and_preserves_original_error(self):
        from unittest.mock import patch

        from wasmtime import Trap, TrapCode

        with Runtime() as runtime, runtime.session() as sibling:
            calculate = runtime._calculate

            def invalid_input(store, src, length, dst, capacity):
                return calculate(store, runtime.memory.data_len(store), length, dst, capacity)

            with patch.object(runtime, "_calculate", invalid_input), patch.object(runtime, "_free") as free:
                with self.assertRaises(Trap) as caught:
                    runtime.calculate(b"{}")
                self.assertEqual(caught.exception.trap_code, TrapCode.MEMORY_OUT_OF_BOUNDS)
                free.assert_not_called()
            self.assertTrue(runtime.closed)
            self.assertTrue(sibling.closed)
            with self.assertRaisesRegex(RuntimeError, "closed"):
                runtime.session()

    def test_runtime_ownership(self):
        with Runtime() as runtime:
            with WtEngine(runtime) as engine:
                engine.compile(SCHEMA)
            self.assertFalse(runtime.closed)
            with runtime.session() as execute:
                self.assertTrue(execute(b'{"compile":{"schema":{}}}')["ok"])
            with self.assertRaises(RuntimeError):
                execute(b'{"read":null}')
            with WtEngine(runtime) as engine:
                engine.compile(SCHEMA)
                runtime.close()
                self.assertFalse(engine.view.is_compiled)
                with self.assertRaises(RuntimeError):
                    engine.set_value("qty", 3)
        runtime.close()
        with self.assertRaises(RuntimeError):
            runtime.calculate(b"{}")
        with self.assertRaises(RuntimeError):
            WtEngine(runtime)

    def test_lost_reply_retires_only_that_session(self):
        from unittest.mock import patch

        engine = self.engine
        engine.compile(SCHEMA)
        with (
            patch.object(self.runtime, "_take", return_value=-3),
            self.assertRaisesRegex(RuntimeError, "retrieve session"),
        ):
            engine.set_value("qty", 5)
        self.assertFalse(engine.view.is_compiled)
        with self.assertRaises(RuntimeError):
            engine.export_state()
        with WtEngine(self.runtime) as another:
            another.compile({"ok": {"value": True}})
            self.assertTrue(another.view.is_compiled)

    def test_cell_and_helpers(self):
        engine = self.engine
        for arity in (True, Arity(False), Arity(1, True), 1.25):
            with self.assertRaises(TypeError):
                engine.register_function("INVALID", arity, abs)
        engine.compile(
            {
                "x": {"value": 2},
                "n": {"value": None},
                "bad": {"rule": "1/0"},
                "items": {"collection": {"itemSchema": {"a": {"value": 1}}}},
            }
        )
        view = engine.view
        self.assertTrue(view.get_cell("n").has_value)
        self.assertIsNone(view.get_value("n"))
        self.assertFalse(view.get_cell("unknown").exists)
        self.assertTrue(view.is_field_visible("unknown"))
        self.assertEqual(view.get_cell("bad").error["code"], "EVAL_DIVISION_BY_ZERO")
        engine.dispatch(delete("x"))
        self.assertTrue(view.get_cell("x").exists)
        self.assertFalse(view.get_cell("x").has_value)
        self.assertEqual(engine.dispatch(reset("x")).changes["x"], 2)
        self.assertEqual(engine.dispatch(patch_metadata("x", {"value": 9})).metadata_changed_paths, ("x",))
        engine.execute([append_item("items", {"a": 4}), append_item("items")])
        a, b = view.get_collection_rows("items")
        engine.dispatch(move_item("items", b.key, 0))
        self.assertEqual(view.get_presentation_rows("items"), (b, a))
        engine.execute([remove_item("items", b.key), remove_item("items", a.index)])
        self.assertEqual(view.get_collection_rows("items"), ())

    def test_metadata_unset(self):
        command = patch_metadata("qty", {"value": 2})
        self.assertNotIn("unset", command)
        self.assertEqual(command, patch_metadata("qty", {"value": 2}, unset=[]))
        keys = ["value"]
        clear = patch_metadata("qty", {}, unset=keys)
        keys.clear()
        self.assertEqual(clear["unset"], ("value",))
        self.engine.compile({"qty": {"value": 1}})
        self.engine.dispatch(command)
        self.engine.dispatch(reset("qty"))
        self.assertEqual(self.engine.view.get_value("qty"), 2)
        self.engine.dispatch(clear)
        self.engine.dispatch(reset("qty"))
        self.assertFalse(self.engine.view.get_cell("qty").has_value)

    def test_import_and_scoped_preview(self):
        engine = self.engine
        seen = []

        class Fee(Plugin):
            def derive_commands(self, command, view):
                if command["path"] == "qty" and command["type"] == "SET_VALUE":
                    seen.append(command.get("origin"))
                    return [set_value("fee", view.get_value("line") + 1)]
                return []

        engine.register_plugin(Fee())
        self.assertTrue(engine.lint(SCHEMA)["ok"])
        self.assertFalse(engine.lint({"bad": {"rule": "1+"}})["ok"])
        engine.compile(SCHEMA, options={"schemaVersion": "old"})
        before = engine.export_state()
        moved = engine.migrate(before, [{"type": "rename", "from": "qty", "to": "newQty"}])
        self.assertEqual(moved["values"]["newQty"], 2)
        self.assertNotIn("newQty", before["values"])

        def project(view, change):
            self.assertEqual(change.changes["total"], view.get_value("total"))
            self.assertEqual(engine.view.get_value("total"), 4)
            return view, view.get_value("total")

        stale, total = engine.with_preview([set_value("qty", 4)], project)
        self.assertEqual(total, 17)
        with self.assertRaisesRegex(WellTautError, "WT_NO_ACTIVE_TRANSACTION"):
            stale.get_value("qty")
        with self.assertRaisesRegex(WellTautError, "REENTRANT_TRANSACTION"):
            engine.with_preview([set_value("qty", 4)], lambda v, c: engine.set_value("qty", 2))
        self.assertEqual(engine.export_state(), before)
        engine.import_structured_data({"qty": 5}, mode="patch")
        self.assertEqual(seen[-1], "SYSTEM")
        self.assertEqual(engine.export_structured_data()["total"], 21)
        self.assertNotIn("total", engine.export_structured_data(include_computed=False))
        with self.assertRaises(WellTautError):
            engine.import_structured_data({"qty": 4, "fee": 2}, mode="patch")
        self.assertEqual(engine.view.get_value("total"), 21)
        engine.compile(SCHEMA, options={"schemaVersion": "new"})
        with self.assertRaisesRegex(WellTautError, "WT_SCHEMA_VERSION_MISMATCH"):
            engine.import_state(before)
        engine.import_state(before, options={"allowSchemaVersionMismatch": True, "applyDefaults": True})
        self.assertEqual(engine.view.get_value("qty"), 2)

    def test_function_replay_uses_original_input(self):
        engine = self.engine
        schema = {"qty": {"value": 2}, "total": {"rule": "CHANGE(qty)"}}

        def change(value):
            schema["qty"]["value"] = 10
            return value * 2

        engine.register_function("CHANGE", 1, change)
        engine.compile(schema)
        self.assertEqual(schema["qty"]["value"], 10)
        self.assertEqual(engine.view.get_value("qty"), 2)
        self.assertEqual(engine.view.get_value("total"), 4)

    def test_compile_hooks_observe_the_submitted_schema(self):
        schema = {"qty": {"value": 2}, "total": {"rule": "CHANGE(qty)"}}
        seen = []

        def change(value):
            schema["qty"]["value"] = 10
            return value * 2

        class Observer(Plugin):
            def on_compile(self, declarations, view):
                seen.append((declarations["qty"]["value"], view.get_value("qty")))
                declarations["qty"]["value"] = 11
                schema["qty"]["value"] = 12

        self.engine.register_function("CHANGE", 1, change)
        self.engine.register_plugin(Observer())
        self.engine.register_plugin(Observer())
        self.engine.compile(schema)
        self.assertEqual(seen, [(2, 2), (2, 2)])
        self.assertEqual(schema["qty"]["value"], 12)
        self.assertEqual(self.engine.view.get_value("total"), 4)

    def test_named_check_cannot_redirect_a_pending_query(self):
        candidate = [2]
        paths = ["items"]

        def check(value, context):
            candidate.clear()
            paths[0] = "other"
            return True

        self.engine.register_validator("checkItems", check)
        rules = [
            {"rule": "checkItems", "message": "Invalid"},
            {"rule": "SUM(items) > 0", "message": "Expected positive items"},
        ]
        self.engine.compile({"items": {"value": [1], "validations": rules}, "other": {"value": 4}})
        self.assertTrue(self.engine.validate("items", candidate).valid)
        self.assertEqual(candidate, [])
        paths[0] = "items"
        status = self.engine.validation_status(paths)
        self.assertEqual(paths, ["other"])
        self.assertEqual([item["path"] for item in status["results"]], ["items"])

    def test_mutable_boundaries(self):
        engine = self.engine

        class Mutator(Plugin):
            def derive_commands(self, command, view):
                command["payload"][0].clear()
                return []

            def after_transaction(self, change, view):
                change.changes["items"].clear()

        engine.register_plugin(Mutator())
        engine.compile({"items": {"value": []}})
        data = [[1, 2]]
        observed = []
        with engine.subscribe(lambda c: c.changes["items"][0].clear()), engine.subscribe(observed.append):
            change = engine.set_value("items", data)
        self.assertEqual(data, [[1, 2]])
        self.assertEqual(engine.view.get_value("items"), data)
        self.assertEqual(observed[0].changes["items"], data)
        self.assertEqual(change.changes["items"], data)

    async def test_cleanup_cannot_mask_cancellation(self):
        from unittest.mock import patch

        engine = self.engine
        engine.compile(SCHEMA)
        started = asyncio.Event()

        async def wait(value, context):
            started.set()
            await asyncio.Event().wait()

        engine.register_async_validator("qty", wait)
        task = asyncio.create_task(engine.validate_async("qty", 2))
        await started.wait()
        with patch.object(self.runtime, "_take", return_value=-3):
            task.cancel()
            with self.assertRaises(asyncio.CancelledError) as caught:
                await task
        self.assertIn("Could not cancel validation", caught.exception.__notes__[0])
        self.assertFalse(engine.view.is_compiled)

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

        with self.assertRaisesRegex(WellTautError, "WT_INVALID_VALIDATOR_NAME"):
            engine.register_validator("\u2003\ufeff", check)
        engine.register_validator("\ufeff\u2003 underLimit \u00a0", check)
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

    def test_compact_scalar_edits_preserve_contracts(self):
        with WtEngine(self.runtime) as engine:
            engine.compile(
                {
                    "price": {"value": "12.49", "precision": "DECIMAL"},
                    "qty": {"value": 3},
                    "flag": {"value": True},
                    "note": {"value": 1, "visibility": {"rule": "flag == true", "onHide": "preserve"}},
                    "total": {"rule": "price * qty"},
                }
            )
            dec = engine.set_value("qty", 2)
            self.assertEqual(dec.changes["total"], "24.98")
            self.assertEqual(dec.decimals, ("total",))
            noop = engine.set_value("qty", 2)
            self.assertEqual(noop.changes, {})
            self.assertEqual(noop.revision, dec.revision)
            hidden = engine.set_value("flag", False)
            self.assertEqual(hidden.visibility_changes, {"note": False})
            with self.assertRaisesRegex(WellTautError, "WT_READONLY_COMPUTED_FIELD"):
                engine.set_value("total", 1)
            engine.undo()
            self.assertTrue(engine.view.is_field_visible("note"))
            engine.undo()
            self.assertEqual(engine.view.get_value("total"), "37.47")
            # Values outside IEEE 754 safe integer range fall back cleanly to JSON.
            engine.compile({"n": {"value": 0}})
            big = engine.set_value("n", 2**53)
            self.assertEqual(big.changes["n"], 2**53)


if __name__ == "__main__":
    unittest.main()
