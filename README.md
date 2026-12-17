# WellTaut

Deterministic calculation, validation, and visibility for schema-driven forms and APIs.

[![CI](https://github.com/aliif-software/welltaut/actions/workflows/ci.yml/badge.svg)](https://github.com/aliif-software/welltaut/actions/workflows/ci.yml)

- Evaluates cascading calculations, collection aggregates, conditional visibility, and validation rules through an incremental dependency graph and an AST expression parser (no `eval` or `Function` constructor).
- Runs with zero runtime dependencies in browsers, Node.js, and edge runtimes such as Cloudflare Workers without `nodejs_compat` (`@welltaut/core` and `welltaut`).
- Uses uniform `Wt*`, `wt-*`, and `WT_*` naming across code symbols, component selectors, CSS custom properties, DOM attributes, and protocol error codes in `@welltaut/core`, `welltaut`, `@welltaut/react`, and `@welltaut/angular`.
- Compares against `json-logic-js`, `expr-eval`, `HyperFormula`, and plain form libraries in [Comparison with Alternatives](./docs/COMPARISON.md).

## Packages

| Package | Description |
|---------|-------------|
| [`@welltaut/core`](./packages/core) | Zero-dependency computation and rules runtime: AST parser, incremental DAG, transactional state updates, schema transform, validation, tracing, static schema linter, undo/redo history, and state migrations |
| [`welltaut`](./packages/welltaut) | Unscoped convenience package re-exporting `@welltaut/core` |
| [`@welltaut/angular`](./packages/angular) | Angular 22 Signal Forms (`@angular/forms/signals`) adapter, SSR-safe form-scoped DI (`provideWtForm`, `provideWtEngine`), and custom field renderer registry (`provideWtFieldRenderers`) |
| [`@welltaut/react`](./packages/react) | React 18/19 hooks (`useWtEngine`, `useWtField`, `useWtCollection`, `useWtHistory`), `<WtForm>` context, recursive `<WtNode>`, pluggable field `renderers`, and headless `<WtCollection>` |

## Quick Start (`@welltaut/core`)

To try the release candidate, install Core with the `rc` tag. Use the same
tag for the React or Angular adapter.

```bash
npm install @welltaut/core@rc
```

```typescript
import { CommandOrigin, CommandType, WtEngine, TimeZone } from '@welltaut/core';

const engine = new WtEngine({
  clock: () => Date.UTC(2026, 2, 15, 12, 0, 0),
  timeZone: TimeZone.Utc,
  idGenerator: () => 'tx-1',
});

engine.compile({
  price: { value: 100 },
  qty: { value: 2 },
  total: { rule: 'price * qty' },
});

engine.subscribe((cs) => console.log(cs.changes));
engine.dispatch({
  type: CommandType.SetValue,
  path: 'qty',
  payload: 5,
  origin: CommandOrigin.User,
});
// cs.changes.total === 500
```

Custom functions must be registered before calling `compile()`.

## Check a schema before use

Run `lintSchema(schema)` on a flat `WtSchema` to see errors and warnings together.
`compile()` stops at the first error. Both check paths, expression syntax, field
references and calculation and visibility cycles, even in collections with no rows.
Named validators can still be registered after compilation.

Use `items[0].price` for a concrete field and `SUM(items[*].price)` for a total.
Inside `itemSchema`, declare `price` once. If you used literal brackets in field
names, rename those keys in the schema and saved data before importing. See the
[migration guidance](./docs/LIMITATIONS.md#state-export-import-and-history).

## Transactions

Group related writes in `engine.execute(commands)` or a synchronous `engine.batch()`.
If you update 100 prices, the engine can calculate the total once at commit. To read
the staged total inside a batch, use `engine.explain('total').value`. Each read after
a new write can trigger another calculation.

To try a change without committing it, use
[`engine.withPreview(commands, project)`](./API.md#projecting-a-scenario).
The synchronous callback can read projected totals, unchanged fields and
new rows. Return the data you need before the view expires.

Calling `engine.dispatch()` from a commit subscriber queues a separate transaction
and returns an empty `ChangeSet`. Set `onQueuedDispatchError(command, error)` to
handle a rejected command. By default, the engine logs the error. The remaining
commands run in order. See the [transaction API](./API.md#synchronous-batches).

## Determinism and Replay Contract

- `WtEngine` accepts `EngineOptions` (`blackboard`, `registry`, `clock`, `timeZone`, `idGenerator`, `onTrace`, `onQueuedDispatchError`, `logger`, `defaultPrecision`).
- `timeZone` defaults to `TimeZone.Utc` (`UTC`) and is validated as an IANA time zone at construction (invalid zones throw `WtProtocolError` with `ErrorCode.InvalidTimeZone`). Browser apps that need local calendar dates can pass `Intl.DateTimeFormat().resolvedOptions().timeZone`.
- Given identical schemas, initial states, command sequences, fixed `clock`, `timeZone`, and `idGenerator`, and custom functions that return identical outputs for identical inputs, two engines produce deeply identical `ChangeSet` values (including `transactionId` and `timestamp`) and `exportState()` snapshots. Injecting `clock` and `idGenerator` does not control external state read by custom `pure: false` functions.
- `TODAY()` reads from the configured `clock` and formats `YYYY-MM-DD` in the configured `timeZone` whenever an expression containing it is evaluated (calculation rules, visibility rules, or validation expressions). It does not subscribe to wall-clock changes; bind an explicit date input field (such as `effectiveDate`) when you want reactive date updates.
- Functions declare optional `pure?: boolean` metadata (default `true`; built-in `TODAY` is `pure: false`). `pure` is an author-declared static-analysis contract; the engine trusts the declaration and does not change runtime scheduling, dependency tracking, or caching based on `pure`.
- Call `lintSchema(schema, { registry })` to detect calls to `TODAY()` or custom `pure: false` functions across rules, visibility expressions, validations, and nested collections (`SchemaLintCode.ImpureFunctionCall`).

## Money and Decimal Precision

JavaScript numbers use IEEE-754 binary floating-point by default (`0.1 + 0.2 === 0.30000000000000004`).
For money and tax calculations, declare Decimal inputs and supply their digits as strings.

```typescript
import { WtEngine, PrecisionMode } from '@welltaut/core';

const engine = new WtEngine();
engine.compile({
  a: { precision: PrecisionMode.Decimal, value: '0.1' },
  b: { precision: PrecisionMode.Decimal, value: '0.2' },
  total: { rule: 'a + b' },
});
engine.exportState().values.total; // '0.3'
```

- Use `EngineOptions.defaultPrecision` to set the default for calculations. In a raw `WtSchema`,
  declare Decimal inputs explicitly. The authoring transform identifies numeric fields for you.
- Rules inherit Decimal precision through direct, transitive and wildcard dependencies. When no
  rows match, Core follows the rules in the collection's `itemSchema`. An empty invoice and one
  with a zero-priced line use the same precision. Set `precision: PrecisionMode.Standard` to opt out.
- `lintSchema(schema, { defaultPrecision })` emits a `SchemaLintCode.NonDecimalRound` warning when `ROUND(...)` is called on a non-decimal rule.
- Decimal fields use canonical strings for input and output. Intermediate arithmetic uses
  bounded integers and decimal scales. Formula literals keep their original digits.
- Use `EngineOptions.decimal` to configure arithmetic limits and division behavior.
  Use `migrateLegacyDecimalState()` to upgrade persisted decimal inputs from 0.1.

## Benchmarks and Scale

- Keeps single-field updates proportional to affected nodes rather than total schema size through incremental reverse-edge tracking, indexed visibility (`HiddenValueBehavior.Omit` and `Reset`), scoped dependency evaluation, and two-tier transaction savepoints.
- Run `pnpm run benchmark:report` to measure edits on graphs up to 50,000 fields,
  compare 4,000 price updates with and without a sum, and measure appends and
  state imports at 4,000 and 16,000 rows.
- See [Benchmarks](./docs/BENCHMARKS.md) for measured results.

## Edge, Server, and UI Reference Apps

All three invoice reference apps execute the same authoring schema from [`apps/shared/invoice-schema.ts`](./apps/shared/invoice-schema.ts):

- **Cloudflare Workers + Hono (`apps/edge/rules-api`)**: stateless `POST /evaluate` and `POST /explain` JSON API running `@welltaut/core` on Workers with no `nodejs_compat` flag. See [`apps/edge/rules-api/README.md`](./apps/edge/rules-api/README.md).
- **Angular 22 Demo (`apps/angular/invoice-demo`)**: start with `pnpm run demo:angular` on `http://localhost:4200`. Non-DOM Angular SSR compatibility is verified in [`packages/angular/tests/ssr.spec.ts`](./packages/angular/tests/ssr.spec.ts).
- **React 19 Demo (`apps/react/invoice-demo`)**: start with `pnpm run demo:react` on `http://localhost:4201`.

### Angular Usage

```typescript
import { Component } from '@angular/core';
import { WtFormComponent, WtNodeComponent, provideWtForm } from '@welltaut/angular/runtime';

@Component({
  standalone: true,
  imports: [WtFormComponent, WtNodeComponent],
  providers: provideWtForm(),
  template: `
    <wt-form [schema]="schema" />
  `,
})
export class InvoiceComponent {
  schema = {
    version: '1.0',
    fields: {
      price: { type: 'number' as const, value: 100, ui: { label: 'Price' } },
      total: { type: 'computed' as const, rule: 'price * 2', ui: { label: 'Total' } },
    },
  };
}
```

See [`packages/angular/README.md`](./packages/angular/README.md) for signal selectors, DI providers, and custom renderers.

### React Usage

```tsx
import { WtField, WtForm } from '@welltaut/react';

export function PriceForm() {
  return (
    <WtForm
      schema={{ price: { value: 10 }, total: { rule: 'price * 2' } }}
      onValidSubmit={(wt) => console.log(wt.exportState())}
    >
      <WtField path="price" type="number" label="Price" />
      <WtField path="total" type="computed" label="Total" />
    </WtForm>
  );
}
```

- See [`packages/react/README.md`](./packages/react/README.md) for hooks, `<WtCollection>`, custom `renderers`, and `@welltaut/react/styles.css`.
- After a failed `api.compile()`, correct the schema and retry with the same functions and validators. Use plugin factories so each attempt receives a fresh instance. See the [adapter contract](./API.md#welltautcoreadapter) for custom registries.
- Visibility rules require an explicit `onHide` policy (`omit`, `preserve`, or `reset`).
- Empty number inputs commit `null`, and arithmetic on `null` fails with `EVAL_NULL_OPERAND` unless you use `COALESCE`.

## API Stability and Compatibility

- The [`0.2.0-rc.2` release candidate](./docs/changelog/0.2.0-rc.2.md) uses the `rc` npm dist-tag. The stable `0.1.0` packages use `latest`.
- The compatibility target for `0.2.0` is to keep the documented contracts below through
  production use and graduation to `1.0.0`. See [upgrade notes](./CHANGELOG.md) for changes
  from earlier versions and prereleases.

### API Stability Tiers

| Tier | Surfaces |
|------|----------|
| Stable application API | `WtEngine`, `IWtEngine`, commands, `ChangeSet`, state import and export, collection row identity, `ErrorCode`, `PrecisionMode`, `HiddenValueBehavior`, Decimal helpers, `WtValidation`, `AsyncValidationService`, `EngineHistory`, `SchemaTransform`, `applyMigrations`, `migrateLegacyDecimalState` and `lintSchema` |
| Stable extension API | `WtPlugin` lifecycle, `EngineOptions.onTrace` and the typed [`@welltaut/core/adapter` contract](./API.md#welltautcoreadapter) for third-party framework integrations |
| Stable framework APIs | `@welltaut/react` and `@welltaut/angular`. Angular tracks Angular 22's `@angular/forms/signals` API. |

Use the documented package entry points. Internal symbols, generated chunks and private
implementation files can change independently of these contracts.

### Packaging Note

- `@welltaut/core`, `@welltaut/angular`, and `@welltaut/react` publish dual ESM (`dist/*.mjs`) and CommonJS (`dist/*.js`) bundles via explicit `package.json` `exports` maps.
- `welltaut` provides matching ESM (`index.mjs`) and CommonJS (`index.js`) entrypoints at its package root.
- `@welltaut/core` and `welltaut` declare `"type": "commonjs"` for CommonJS compatibility alongside native ESM imports. `@welltaut/angular` and `@welltaut/react` omit `"type"` and expose explicit `.mjs` and `.js` entrypoints through their `exports` maps.
- After building, `pnpm run verify:pack` checks all four tarballs with `publint` and
  `attw` in strict mode. An isolated TypeScript consumer emits declarations with
  bundler and NodeNext resolution and runs ESM and CommonJS smoke tests.

| Target | Supported Versions |
|--------|--------------------|
| Node.js (`@welltaut/core`, `welltaut`, `@welltaut/react`) | `^22.12.0 \|\| ^24.15.0 \|\| ^26.0.0` |
| Node.js (`@welltaut/angular`) | `^22.22.3 \|\| ^24.15.0 \|\| ^26.0.0` |
| Node.js (workspace development) | `^24.15.0 \|\| ^26.0.0` |
| Edge / Browser Runtimes (`@welltaut/core`) | ES2022 + `Intl.DateTimeFormat` (Cloudflare Workers, Deno, Bun, modern browsers) |
| TypeScript | `5.x` / `6.x` (strict mode) |
| Angular (`@welltaut/angular`) | `^22.0.0` (Signal Forms, partial Ivy) |
| React (`@welltaut/react`) | `^18.0.0 \|\| ^19.0.0` |

CI also installs the packed packages under the latest Node 22 patch and checks
both module formats. Node 22 is in maintenance until
[April 30, 2027](https://github.com/nodejs/Release/blob/main/schedule.json).

## Workspace Scripts

```bash
pnpm run demo:angular      # Start Angular invoice demo on :4200
pnpm run demo:react        # Start React invoice demo on :4201
pnpm run check             # Run typecheck, lint, format:check, tests, benchmarks, build, verify:pack, docs:check, and verify:release
pnpm run test              # Run unit and integration tests across packages, edge API, and React invoice demo
pnpm run benchmark         # Run @welltaut/core and @welltaut/react smoke benchmarks
pnpm run benchmark:report  # Run scale benchmark suite and print measured tables
pnpm run build             # Build all packages and apps
```

## Repository Layout

```
apps/shared/invoice-schema.ts      Shared invoice schema executed across edge, Angular, and React
apps/shared/invoice-validation.ts  Shared deriveValidationBannerError() helper used by Angular and React demos
apps/edge/rules-api                Cloudflare Workers + Hono stateless rules API reference app
apps/angular/invoice-demo          Angular 22 invoice demo application
apps/react/invoice-demo            React 19 invoice demo application
packages/core                      Zero-dependency deterministic computation and rules runtime
packages/welltaut                  Unscoped convenience package re-exporting @welltaut/core
packages/angular                   Angular Signal Forms adapter and field registry
packages/react                     React hooks, form context, and headless primitives
```

## Documentation

- [API Reference](./API.md)
- [Design Contract](./DESIGN.md)
- [Comparison with Alternatives](./docs/COMPARISON.md)
- [Benchmarks](./docs/BENCHMARKS.md)
- [Known Limitations](./docs/LIMITATIONS.md)
- [Roadmap](./ROADMAP.md)
- [Security Policy](./SECURITY.md)
- [Changelog](./CHANGELOG.md)
- [Style Guide](./STYLE_GUIDE.md)

## License

MIT - see [LICENSE](./LICENSE).
