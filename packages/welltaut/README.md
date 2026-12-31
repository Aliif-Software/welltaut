# welltaut

WellTaut is a deterministic calculation and rules engine for forms, quotes, pricing tools, and APIs. Define formulas, validation, and visibility once, and the engine tracks dependencies, recalculates only affected fields, preserves exact decimal arithmetic, and supports previews, undo/redo, and atomic rollback without `eval`.

This unscoped package re-exports [`@welltaut/core`](https://www.npmjs.com/package/@welltaut/core) with zero runtime dependencies. Use it when you want the Core runtime in browsers, Node.js, or edge workers without the `@welltaut/*` scope prefix.

[API Reference](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/API.md) | [Design Contract](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/DESIGN.md) | [Known Limitations](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/LIMITATIONS.md)

## Installation

```bash
pnpm add welltaut
```

Upgrading from 0.2? See the [0.3 migration guide](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/MIGRATION-0.3.md). Upgrading from 0.1? See the [0.2.0 migration guide](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/changelog/0.2.0.md#upgrading-from-01).

- Use `welltaut` for the core engine (`WtEngine`, `WtValidation`, `SchemaTransform`, `EngineHistory`, `ErrorCode`, `PrecisionMode`, `lintSchema`) without a `@welltaut/*` scope prefix.
- Use `welltaut/adapter` for adapter helpers including `lookupAdapterField`, `AdapterFieldLookup`, and `AdapterRowAncestor`. `lookupAdapterField(engine, path)` is committed-only and returns `undefined` when uncompiled, destroyed, missing, or inside any active transaction or preview.
- Install [`@welltaut/react`](https://www.npmjs.com/package/@welltaut/react) or [`@welltaut/angular`](https://www.npmjs.com/package/@welltaut/angular) for framework adapters.

`0.3.1` includes `MoveItemCommand`, `EngineStateV1`,
and `EngineStateV2` under both package names. `WtEngine.exportState()` writes
V2 with presentation order. Upgrade readers before sharing new files.

Both package names also export `toStructuredData` and
`importStructuredData`. Pass a concrete `WtEngine`. Use `includeComputed: false`
for input documents and choose `mode: 'replace'` or `mode: 'patch'` explicitly
on import. Supplied lists get fresh keys in both modes. Check the optional
`ChangeSet.presenceChangedPaths` even when no value changed.

Both packages export `checkPattern`, `testPattern`, `PatternCheck`,
and `PatternProblem`. Built-in `MATCH` uses the same bounded search.
Review invalid literals before compilation. Handle `error.patternProblem`
for dynamic pattern failures.

The `compareDecimal(left, right, options?)` helper is available
under both package names. It compares decimal strings exactly and returns
`-1`, `0` or `1`.

## Quick Start

```typescript
import { CommandOrigin, CommandType, WtEngine } from 'welltaut';

const engine = new WtEngine();
engine.compile({
  price: { value: 100 },
  qty: { value: 2 },
  total: { rule: 'price * qty' },
});

engine.dispatch({
  type: CommandType.SetValue,
  path: 'qty',
  payload: 5,
  origin: CommandOrigin.User,
});
// engine.getBlackboard().get('total') returns { kind: 'value', value: 500 }
```

Keep `engine.batch()` callbacks synchronous. Use the dispatcher only inside its
own callback. A failed command or returned promise rolls back the batch.
Each `ChangeSet` is deeply readonly and frozen. Copy values before editing them.

A batch can share one aggregate evaluation across many writes. Use
`engine.explain(path)` for a staged value. A `dispatch()` queued by a subscriber
returns an empty `ChangeSet`. The engine reports failures to the optional
`onQueuedDispatchError(command, error)` callback or the logger and keeps
processing later commands.

Import `lintSchema` from `welltaut` to check a flat schema before compilation. It
reports invalid paths, missing field references and malformed expressions even in
empty collections. Declare `price` in an item schema, address a row with
`items[0].price` and aggregate rows with `SUM(items[*].price)`.

## License

MIT
