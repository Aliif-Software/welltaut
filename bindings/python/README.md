# WellTaut for Python

WellTaut is a deterministic calculation and rules engine for forms, quotes, and APIs. Define calculations, validation, and field visibility once, and the engine tracks dependencies, recalculates only affected rules, preserves exact decimal arithmetic, and supports previews, undo/redo, and atomic rollback without `eval`.

This package embeds the Blood WebAssembly engine through Wasmtime so Python services can run the same rules as browser and .NET apps without a separate JavaScript runtime or server API. Open a `WtEngine` in a `with` block to edit one document. The `welltaut` wheel includes the WebAssembly engine. Python 3.11 or newer and `wasmtime>=49,<52` are supported.

## Install from the SDK

Run these commands from the extracted SDK. On Windows use `.venv\Scripts\python.exe` in place of `.venv/bin/python`.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install python/welltaut-0.0.2-py3-none-any.whl
```

## Calculate an invoice

Save the program as `invoice.py` in the SDK directory. The price is a string so the decimal reaches the engine unchanged.

```python
from welltaut import WtEngine

with WtEngine() as engine:
    engine.compile({
        "price": {"value": "12.49", "precision": "DECIMAL"},
        "qty": {"value": 2},
        "total": {"rule": "price * qty"},
    })
    print(engine.view.get_value("total"))

    engine.set_value("qty", 3)
    print(engine.view.get_value("total"))
```

Run `.venv/bin/python invoice.py`. The program prints `24.98` and `37.47`. The two totals are decimal strings. Use `decimal.Decimal` if you need to do more arithmetic in Python.

## Write an extension

A plugin can read values calculated earlier in the same transaction. Return additional commands from `derive_commands`. A preview runs the same derivations and discards the result.

```python
from welltaut import Plugin, WtEngine, set_value


class HandlingFee(Plugin):
    def derive_commands(self, command, view):
        if command["path"] == "qty":
            return [set_value("fee", view.get_value("line") + 1)]
        return []


with WtEngine() as engine:
    engine.register_function("TWICE", 1, lambda n: 2 * n)
    engine.register_validator("small", lambda value, ctx: value <= 3)
    engine.register_plugin(HandlingFee())
    engine.compile({
        "qty": {"value": 2, "validations": [{"rule": "small", "message": "At most three"}]},
        "line": {"rule": "TWICE(qty)"},
        "fee": {"value": 0},
        "total": {"rule": "line + fee"},
    })
    events = []
    with engine.subscribe(lambda change: events.append(change.changes["total"])):
        assert engine.preview([set_value("qty", 5)]).changes["total"] == 21
        assert engine.view.get_value("total") == 4
        engine.set_value("qty", 4)
    assert events == [17]
    assert not engine.validate("qty").valid
    assert engine.undo().changes["total"] == 4
```

From the SDK directory, run `.venv/bin/python examples/blood/extensions.py` for the full pricing example, including asynchronous checks.

## Compose registrations

`WtEngine` implements the public `FunctionRegistry` and `ValidatorRegistry` protocols. Type an installer against either protocol when it only needs access to registration. A `py.typed` marker ships in the wheel.

- Register a synchronous function before the first successful compilation. An integer specifies the exact argument count. `Arity(1, 3)` allows a range and `Arity(1)` allows any positive count. Python receives one positional argument per evaluated input. Return a value or `FunctionError(code, message)` for a field diagnostic. Raising aborts the operation.
- A named validator takes a value and `ValidatorContext` with `path` and a read-only `engine`. It returns a boolean. Re-registering the same name replaces the predicate. Call `validate(path)` for the stored field or `validate(path, value)` for a candidate, including `None`. `validation_status(["qty"])` also includes pending and resolved remote checks.
- A `Plugin` subclass may override `init`, `on_compile`, `derive_commands`, `after_transaction` and `on_destroy`. Use `ReadonlyEngineView.get_cell(path)` for values, errors and visibility. See below for field states. `get_collection_rows` and `get_presentation_rows` return immutable `CollectionRow` entries with a stable `key` and numeric `index`.
- `execute(commands)` publishes one `ChangeSet`. Derived writes run depth first, up to 10 levels and 256 commands per batch. Use `dispatch(command)` for a single edit. `undo()`, `redo()` and `import_state(snapshot)` can also produce a committed change. `export_state()` returns a V2 snapshot. Keep callbacks in the host and install them on each new engine.
- `subscribe(listener)` returns an `EventSubscription`. Close it explicitly or use `with`. Listeners receive independent copies. Supply `WtEngine(on_error=report)` to handle errors from named validators or notifications. A failed listener cannot roll back a committed edit. `WellTautError` carries the engine's `code` and `path` for rejected operations.

## Inspect and exchange data

`view.get_cell(path)` reads a single cell without enumerating its graph. Check `view.is_compiled` before using the view. A missing path has `exists=False`. Visibility defaults to true for unknown paths, matching WellTaut 0.3.1. An explicit null has `has_value=True` and `value=None`. An unset field has no value or error, and a failed field carries an `error`. For simple reads use `view.get_value(path)`. For dependencies and rules use `view.explain(path)`.

The package exports `set_value`, `delete`, `reset`, `patch_metadata`, `append_item`, `remove_item` and `move_item`. Remove a row by its stable key or numeric index. `patch_metadata("qty", {"value": 3})` leaves other keys alone. Pass `unset=["value"]` to remove a key. The helper copies nonempty removal lists and omits `unset` when empty. `with_preview` passes a temporary view and proposed changes to a synchronous callback. Capture the result before the callback returns. The regular view continues to show the committed state.

```python
from welltaut import Runtime, WtEngine, set_value

with Runtime() as runtime, WtEngine(runtime) as engine:
    schema = {"qty": {"value": 2}, "line": {"rule": "qty * 3"}}
    assert engine.lint(schema)["ok"]
    engine.compile(schema)
    proposed = engine.with_preview(
        [set_value("qty", 4)], lambda view, changes: view.get_cell("line").value
    )
    assert proposed == 12 and engine.view.get_value("line") == 6
    snapshot = engine.export_state()
    engine.import_structured_data({"qty": 5}, mode="patch")
    assert engine.export_structured_data(include_computed=False) == {"qty": 5}
    engine.import_state(snapshot, options={"applyDefaults": True})
```

Use `mode="replace"` for a full replacement and `apply_defaults=True` to fill defaults. Structured imports run the same derivations as edits and commit once. Use `export_structured_data(leaf_paths=True)` to map the leaves back to field paths. `migrate(snapshot, steps)` returns a transformed snapshot without changing the engine. For a deliberate restore across schema versions, pass `allowSchemaVersionMismatch` in the import options.

## Run asynchronous checks

```python
import asyncio
from welltaut import WtEngine


async def available(value, context):
    return ["In use"] if value == "taken" else []


async def main():
    with WtEngine() as engine:
        engine.register_async_validator("code", available)
        engine.compile({"code": {"value": "new"}})
        result = await engine.validate_async("code", "taken")
        assert result.accepted and not result.valid


asyncio.run(main())
```

Register multiple checks on the same path to run them in order. Each returns a sequence of error strings. An empty sequence means success. A hidden field starts no work. Check `accepted` before using a result because a newer request, an edit, teardown or `unregister_async_validator(path)` can invalidate an outstanding check. Cancelling the task requests ticket retirement. A cleanup failure is attached to the original exception as a note, so the caller still receives `CancelledError`.

## Ownership

Each `on_compile` observer receives its own copy of the submitted schema. A host function that changes the original input cannot change what observers see. Named validators use a stable candidate and path selection throughout each check. Plugins and listeners may retain their detached changes.

Use one owner and event loop for an engine. Close engines when finished. For several independent documents, use `with Runtime() as runtime` and pass it to `WtEngine(runtime)`. Each engine closes its own session. Only the owner closes a shared runtime. `Runtime.close()` releases the store and invalidates all its sessions. A transport failure closes the affected session because the write may already have committed. To run from the source tree, set `PYTHONPATH=bindings/python/src` and pass `WtEngine("build/blood/welltaut.wasm")`. `Runtime.calculate` and `Runtime.session` remain available for direct UTF-8 JSON requests.

## State transitions

Use a `StateTransition` dictionary such as `plan = {"updates": {"count": "next"}, "condition": "can"}`. With `next` defined as `count + 1`, `engine.preview_transition(plan)` previews the increment and `engine.transition(plan)` commits it. Both return a `ChangeSet` or `None` for a false guard. `engine.repeat(plan, 5)` returns the number of completed steps. On failure, inspect `TransitionRepeatError.executed_count` and `__cause__`.

Each update maps a destination input to a source field. The engine reads all sources before writing, then validates destinations and any extra paths in `validate`. A rejected step leaves earlier commits intact.
