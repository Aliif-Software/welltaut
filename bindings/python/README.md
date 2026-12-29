# WellTaut for Python

Use Python 3.11 or newer. The `welltaut-blood` wheel includes the portable engine and depends on Wasmtime 51.0.0. Run these commands from the extracted SDK.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install python/welltaut_blood-0.0.1-py3-none-any.whl
.venv/bin/python examples/blood/extensions.py
```

## Write an extension

A plugin can read values calculated earlier in the same transaction. Return additional commands from `derive_commands`. A preview runs the same derivations and discards the result.

```python
from welltaut_blood import Plugin, WtEngine, set_value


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

## Compose registrations

`WtEngine` implements the public `FunctionRegistry` and `ValidatorRegistry` protocols. Type an installer against either protocol when it only needs access to registration. A `py.typed` marker ships in the wheel.

- Register a synchronous function before the first successful compilation. An integer specifies the exact argument count. `Arity(1, 3)` allows a range and `Arity(1)` allows any positive count. Python receives one positional argument per evaluated input. Return a value or `FunctionError(code, message)` for a field diagnostic. Raising aborts the operation.
- A named validator takes a value and `ValidatorContext` with `path` and a read-only `engine`. It returns a boolean. Re-registering the same name replaces the predicate. Call `validate(path)` for the stored field or `validate(path, value)` for a candidate, including `None`. `validation_status(["qty"])` also includes pending and resolved remote checks.
- A `Plugin` subclass may override `init`, `on_compile`, `derive_commands`, `after_transaction` and `on_destroy`. The `ReadonlyEngineView` exposes `is_compiled`, `get_value`, `is_field_visible` and `explain`. The explanation distinguishes a missing field from a field with a null value. `get_collection_rows` and `get_presentation_rows` return immutable `CollectionRow` entries with a stable `key` and numeric `index`.
- `execute(commands)` publishes one `ChangeSet`. Derived writes run depth first, up to 10 levels and 256 commands per batch. Use `dispatch(command)` for a single edit. `undo()`, `redo()` and `import_state(snapshot)` can also produce a committed change. `export_state()` returns a V2 snapshot. Keep callbacks in the host and install them on each new engine.
- `subscribe(listener)` returns an `EventSubscription`. Close it explicitly or use `with`. Listeners receive independent copies. Supply `WtEngine(on_error=report)` to handle errors from named validators or notifications. A failed listener cannot roll back a committed edit. `WellTautError` carries the engine's `code` and `path` for rejected operations.

## Run asynchronous checks

```python
import asyncio
from welltaut_blood import WtEngine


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

Register multiple checks on the same path to run them in order. Each returns a sequence of error strings. An empty sequence means success. A hidden field starts no work. Check `accepted` before using a result because a newer request, an edit, teardown or `unregister_async_validator(path)` can invalidate an outstanding check. Cancelling the task also retires its ticket.

## Ownership

Use one owner and event loop for an engine. Close engines when finished. For several independent documents, create a shared `Runtime()` and pass it to `WtEngine(runtime)`. To run from the source tree, set `PYTHONPATH=bindings/python/src` and pass `WtEngine("build/blood/welltaut.wasm")`. `Runtime.calculate` and `Runtime.session` remain available for direct UTF-8 JSON requests.
