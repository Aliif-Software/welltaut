# @welltaut/react

WellTaut is a deterministic calculation and rules engine for forms, quotes, pricing tools, and APIs. Define formulas, validation, and visibility once, and the engine tracks dependencies, recalculates only affected fields, preserves exact decimal arithmetic, and supports previews, undo/redo, and atomic rollback without `eval`.

`@welltaut/react` connects `@welltaut/core` to React 18 and 19 with hooks, form context, a pluggable field renderer registry, and headless collection primitives. Core owns all calculations, visibility, and validation rules; components render Core state directly.

[API Reference](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/API.md) | [Known Limitations](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/LIMITATIONS.md) | [Invoice Demo](https://github.com/Aliif-Software/welltaut/tree/v0.3.1/apps/react/invoice-demo)

## Installation

```bash
pnpm add @welltaut/react @welltaut/core
# peerDependencies: react (^18.0.0 || ^19.0.0)
```

Upgrading from 0.2? See the [0.3 migration guide](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/MIGRATION-0.3.md). Upgrading from 0.1? See the [0.2.0 migration guide](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/docs/changelog/0.2.0.md#upgrading-from-01).

## Hooks (`useWtEngine`, `useWtField`, `useWtCollection`, `useWtHistory`)

```tsx
import { useWtCollection, useWtEngine, useWtField, useWtHistory } from '@welltaut/react';

export function PriceCalculator() {
  const wt = useWtEngine({
    price: { value: 100 },
    qty: { value: 1 },
    total: { rule: 'price * qty' },
    items: { collection: { itemSchema: { name: { value: '' } } } },
  });
  const price = useWtField(wt.engine, 'price');
  const items = useWtCollection(wt.engine, 'items');
  const history = useWtHistory(wt.engine);

  return (
    <div>
      <input
        type="number"
        value={Number(price.value ?? 0)}
        onChange={(e) => price.setValue(Number(e.target.value))}
      />
      <button type="button" onClick={() => items.append({ name: 'Line' })}>
        Add item ({items.count})
      </button>
      <button type="button" disabled={!history.canUndo} onClick={() => history.undo()}>
        Undo
      </button>
    </div>
  );
}
```

- `useWtEngine(initialSchema?, options?)` and `<WtForm options={...}>` accept `UseWtEngineOptions` (`engineOptions`, `functions`, `validators`, `plugins`, compile, and transform options) and expose both `engine` (`WtEngine`) and `validation` (`WtValidation`).
- `wt.batch(callback)` is strictly synchronous. Await external work before calling it.
  Use the supplied dispatcher only inside its own callback. A failed dispatch rolls
  back that batch and rethrows the original error even if the callback catches it.
  Returning a promise also rolls back the batch.
- `wt.batch()` returns a deeply frozen `ChangeSet`. Treat `wt.changeSet` and all
  nested values, paths and diagnostics as readonly.
- `plugins` and `registerPlugin()` accept `WtPluginInput` (`WtPlugin | (() => WtPlugin)`). Pass plugin factories (`() => WtPlugin`) whenever `engineOptions` may change at runtime or when rendering inside React 19 `<Activity mode="hidden">` so each engine owns isolated plugin state; replacing `engineOptions` or restoring after `<Activity>` teardown with raw `WtPlugin` instances (or reusing the exact same custom `blackboard` / `registry` instance on live replacement) throws `WtProtocolError` (`ErrorCode.InvalidCommand`).
- `useWtEngine()` tracks successful adapter-managed extensions (`UseWtEngineOptions`, `registerFunction()`, `registerValidator()`, `registerPlugin()`, and imperative `compile(schema, options)`) in one persistent owner-level registry and replays them across atomic `engineOptions` replacements and React 19 `<Activity mode="hidden">` restorations.
- `useWtEngine()` tracks the last observed declarative `schema` prop separately from the active compiled schema so unchanged or structurally equivalent `schema` props do not override an imperatively compiled `api.compile()` schema (including across `engineOptions` replacement).
- `useWtEngine()` applies `schemaVersion`, `schemaRegistry`, `positionBindings` and `allowUnresolvedDependencies` from initial props and imperative `api.compile()`. Explicit declarative prop changes override active values. Removing a prop restores its default. Failed compilations leave the prior schema and compilation configuration intact.
- When `engineOptions` requires a replacement, React checks the schema and validator names before calling plugin factories. A schema error or blank validator name leaves the current engine and plugins intact.
- If `api.compile()` fails, the existing validators stay active and Core disposes any plugins initialized for that attempt. Pass plugin factories for retries. The built-in function registry supports retries with the same function names. Custom registries can supply `captureRegistrationRollback()` for the same behavior.
- Registered functions and plugins stay persistent for the hook lifetime; omitting `functions` or `plugins` from later `options` renders does not unregister them or bypass the `WtPluginFactory` guard.
- Prop-driven `options.validators` updates and imperative `api.registerValidator()` apply in place by normalized trimmed name without recompiling or losing edits, history, row keys, or `PATCH_METADATA` rules, notifying subscribers only when observable `ValidationResult` entries change (omitting a key does not unregister it; memoize prop validator callbacks when mixing with imperative `registerValidator()` on the same key). On `engineOptions` swaps, changed prop validators are staged until compilation succeeds.
- Direct registrations against raw `wt.engine` or `wt.validation` bypass adapter-managed replay.
- `EngineOptions` (`defaultPrecision`, `clock`, `timeZone`, `idGenerator`, `onTrace`, `onQueuedDispatchError`) and custom extensions apply before `compile()` freezes the function registry. Imperative `wt.registerFunction()` is also available before `compile()`.
- Use `wt.engine.withPreview(commands, project)` to read projected values and rows
  without publishing a React update. Return data from the synchronous callback.
  The view expires when the callback finishes.
- A queued `wt.dispatch()` returns an empty `ChangeSet`. Pass
  `engineOptions.onQueuedDispatchError(command, error)` to handle failures.
  The engine logs failures by default and continues with later commands.
- Changes to `engineOptions.clock`, `idGenerator`, `onTrace` and `onQueuedDispatchError` update callbacks on the current engine. React 19 Activity restoration preserves runtime metadata patches, committed values, row identities, rejected drafts and both `useWtHistory()` stacks. Revealing the form adds no extra undo step.
- `useWtEngine()` makes the initial schema readable during render and SSR. Initial and restored
  plugins start on the first visible layout commit. A hidden Activity that never becomes
  visible acquires no plugin resources. After engine replacement, use the current API object
  for compilation and registration. Calls through a stale owner throw `ErrorCode.InvalidCommand`.
- Decimal text and textarea fields use the numeric draft editor. Clearing a value commits
  `null`. Incomplete input blocks submission until corrected or discarded.
- Owned instances are destroyed on real unmount (`plugin.onDestroy()` and attached `AsyncValidationSource.destroy()`), while preserving state across React `<StrictMode>` and React 19 `<Activity mode="hidden">`.
- `useWtField(engineOrValidationOrApi, path, validation?)` subscribes to a field-scoped cached slice (`value`, `visible`, `validation`, `error`), so unrelated field edits produce zero extra renders in memoized consumers when passed the stable `wt.engine` or `wt.validation` instance.
- `useWtCollection(engineOrApi, path, order?)` exposes `{ rows, count, resolveFieldPath, append, removeAt, removeByKey }`.
  It defaults to `'numeric'`. For a sortable list use
  `useWtCollection(wt.engine, 'items', 'presentation')` and
  `wt.engine.moveItemByKey('items', key, 0)`. Track by `row.key`. The
  index in `row.path` and `removeAt(row.index)` stays numeric. Pass
  `positionBindings: true` to `useWtEngine` when rules read `$position`.
- Built-in `<WtField>` controls stamp `data-wt-path` and register with the enclosing `<WtForm>` focus controller (one `WtFocusController` per engine generation). Call `requestFocus(path)` (returning `'focused' | 'pending' | 'unavailable'`) or `cancelFocusRequest()` from `useWtFormContext()`. Custom renderers receive `registerFocusTarget` in props; mounted fields without a registered focus target return `'unavailable'`. Foreign-engine `<WtField engine={otherEngine} />` instances do not register with an enclosing form. `WtFocusController` is also exported for headless owners.
- `useWtHistory(engine?)` wraps `EngineHistory` through `useSyncExternalStore` with `canUndo`, `canRedo`, `depth`, `undo`, `redo`, `clear`, and `migrate`, with automatic subscription cleanup under React `<StrictMode>`.
- `useEngineVersion(engine)`, `getEngineSnapshot(engine)` and
  `subscribeEngine(engine, listener)` observe committed state and schema
  for any engine. A silent metadata patch now refreshes bare engines too.
  The number starts at zero before compile and catches up on remount.
  Draft and validation changes alone leave it intact. Use `engine.subscribe`
  and filter the changed inputs for autosave.

For custom stores, `getAdapterSnapshot(engine, validation)` and
`subscribeAdapter(engine, listener, validation)` from `@welltaut/core/adapter`
also observe validation and drafts. Read again after subscribing and rebind
on owner replacement. `useSyncExternalStore` handles that check for the hooks.
An open batch or preview retains the committed snapshot. A hidden React 19
Activity restores its values and drafts before the child reconnects.

## Components & Pluggable Renderers

```tsx
import { WtCollection, WtField, WtForm } from '@welltaut/react';

export function App() {
  return (
    <WtForm
      schema={{ price: { value: 10 }, qty: { value: 1 }, total: { rule: 'price * qty' } }}
      onValidSubmit={(wt) => console.log(wt.exportState())}
    >
      <WtField path="price" label="Price" type="number" />
      <WtField path="qty" label="Qty" type="number" />
      <WtField path="total" label="Total" type="computed" />
      <button type="submit">Save</button>
    </WtForm>
  );
}
```

- `<WtForm>` accepts either a flat `WtSchema` or a versioned `AuthoringSchema` (`{ version, fields }`).
- Declare `price` once in the collection item schema. Use `resolveFieldPath(row.key, 'price')`
  to bind a row and `SUM(items[*].price)` in a rule. Core checks template expressions
  before the first row renders.
- `<WtForm>` requires `onValidSubmit`. Use optional `onInvalidSubmit` to inspect `{ valid, ready, results, errorsByPath, evaluationErrors }` after a failed submit.
- Both submit callbacks read the latest `snapshot` and `visibility` after history replay, even when a multi-step form has unmounted all its fields.
- `<WtField>` and `<WtCollection>` automatically consume the nearest `<WtForm>` context (or an explicit `engine` prop).
- `<WtField>` supports `text`, `number`, `email`, `date`, `checkbox`, `select`, `radio`, `textarea`, and `computed` controls, and renders rule-bearing fields as read-only `<output>` elements automatically.
- Pass `renderers={{ number: MyNumberInput }}` to `<WtForm>` to override built-in field inputs with your own design-system components.
- Pass `textResolver` (`WtTextResolver`) to `<WtForm>` (or `<WtField>`) for reactive localized labels, hints, validation messages, and option labels via `WtTextResolverContext` (`useWtTextResolver()`).
- Use `import '@welltaut/react/styles.css'` in a CSS-aware bundler to load the `--wt-*`
  tokens. The package includes a TypeScript declaration for this side-effect import.
- Cleared number inputs commit `null`. Add `COALESCE(field, 0)` in formulas that need a numeric fallback.
- `<WtForm>` publishes one immutable snapshot per committed transaction through `useSyncExternalStore` without mutating React context internals during render.
- `<WtNode path="group" />` renders a schema subtree recursively.
- `useWtHistory()` wraps `EngineHistory` with `undo`, `redo`, `clear`, and `migrate`.
- Component contract tests live in `tests/components*.spec.tsx` and use jsdom with `@testing-library/react`.

### Compact built-in fields

Set these CSS variables on a form or a surrounding container to adjust
spacing without replacing the renderer. Each field supplies its own defaults,
so these overrides also work without the optional stylesheet.

```css
.quote-lines {
  --wt-field-gap: 2px;
  --wt-field-margin-bottom: 0;
  --wt-input-padding: 4px 6px;
  --wt-input-radius: 3px;
  --wt-checkbox-gap: 4px;
}
```

The input variables apply to text and numeric inputs, textareas, selects
and computed outputs. A `style` prop can override individual control styles.

### Testing required fields

The required asterisk sits inside the label and is hidden from assistive
technology. An exact label-text query can include the asterisk. Use the
accessible name instead. For example, a numeric field renders a text input
so it can preserve unfinished numeric drafts.

```ts
const budget = screen.getByRole('textbox', { name: 'Target budget ($)' });
expect(budget).toBeRequired();
```

## Calculation Readiness

Use `useWtValidationStatus(wt.validation, paths?)` for reactive readiness and pending work. Field hooks expose `evaluationError` for calculation and visibility failures. Decimal inputs are text-backed. Write strings or `null` and use `WtTextResolver.numericInput` to normalize locale-specific input.

An inline scope such as `useWtValidationStatus(wt, ['subtotal', 'total'])` keeps the same status
object when the validation source, revision and ordered paths stay the same. Recreating an inline
validator advances the status revision only when its result changes.

`WtField` reads the current required rules after `PATCH_METADATA`, undo and redo. An explicit
`required` prop still takes precedence. Cancelling or retrying an async check clears its previous
error immediately.

Use `history.migrate(policy, () => wt.compile(nextSchema))` with `useWtHistory(wt.engine)`
for a synchronous schema upgrade that preserves undo and redo. A plain `wt.compile()` clears
the shared history. If the transform fails after compilation, retry with
`history.migrate(correctedPolicy)` before the first new edit. That edit starts fresh history
and can be undone. An ordinary `engineOptions` replacement rebinds shared history to the
new engine with empty stacks. A replacement completed synchronously inside `migrate()`
uses the supplied policy.

A batch of changed validator props publishes one results update before status listeners run.
Registering a validator inside `wt.batch()` defers notifications until the batch ends.
After rollback the callback stays registered and subscribers see only changes to validation
of the restored values.
When a numeric field changes path or its draft clears, a new incomplete draft stays quiet
until blur, even if the previous field used the same text.

## License

MIT
