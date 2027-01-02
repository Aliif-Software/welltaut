# WellTaut

WellTaut is a deterministic calculation and rules engine for forms and APIs.
Define calculations, validation and visibility once and run them in a browser,
a service or an edge worker.

[![CI](https://github.com/aliif-software/welltaut/actions/workflows/ci.yml/badge.svg)](https://github.com/aliif-software/welltaut/actions/workflows/ci.yml)
[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.25613563.svg)](https://doi.org/10.5281/zenodo.25613563)

WellTaut tracks which rules depend on each input. Edit a line item and the
engine recalculates its subtotal and the invoice total. You can preview a
different quantity without changing the saved order. Core has no runtime
dependencies and parses expressions without `eval` or the `Function` constructor.

## Try the cross-language SDK

The `main` branch builds the **0.0.2 SDK preview** for WebAssembly and native hosts. The SDK uses local packages and implements the 0.3.1 behavior described below. Use the [build guide](./docs/BLOOD.md#build-and-verify-the-sdk) to create an archive.

Start with the same invoice in [TypeScript](./bindings/typescript/README.md), [Python](./bindings/python/README.md), [.NET](./bindings/dotnet/README.md) or [C](./bindings/c/README.md). Each program calculates two units at 12.49, then changes the quantity to three. See the [SDK guide](./bindings/SDK.md) for extracted archives, the [ABI reference](./docs/BLOOD-ABI.md) for direct JSON calls, the [NuGet release guide](./docs/BLOOD-NUGET.md) for .NET packaging, and the [SDK release guide](./docs/BLOOD-RELEASE.md) for publishing steps.

To read the [documentation site](./apps/docs/README.md) locally, run the following from the repository root with Node 24.15+ or 26 and pnpm 11.0.9.

```sh
pnpm install --frozen-lockfile
pnpm run docs:dev
```

Open [the first calculation](http://127.0.0.1:4300/docs) or [the 0.3.1 npm guide](http://127.0.0.1:4300/docs/0.3.1). The site and playground work without the Blood toolchain.

[API reference](./API.md) | [0.3 migration guide](./docs/MIGRATION-0.3.md) | [Benchmarks](./docs/BENCHMARKS.md) | [Comparison with alternatives](./docs/COMPARISON.md)

## What's new in `0.3.0`

Reorder invoice lines without changing field paths, exchange nested JSON
with a service and validate one row or section at a time. The new
`@welltaut/json-schema` package compiles closed record schemas into Core
declarations and checks input and output documents.

Read the [release notes](./docs/changelog/0.3.0.md) and
[upgrade guide](./docs/MIGRATION-0.3.md) before writing V2 snapshots.

## Collection ordering

Move a stable row key with `moveItemByKey` and render `getPresentationRows`. Numeric field
paths and wildcard order stay fixed. Enable `positionBindings` for rank-based
rules. Core writes V2 snapshots. Read the
[0.3 migration guide](./docs/MIGRATION-0.3.md) before sharing data with a 0.2
client.

## Structured data

Exchange [domain JSON](./API.md#structured-domain-data) with a compiled engine.
A patch keeps omitted fields and replaces every collection it supplies.

```ts
import { WtEngine, importStructuredData, toStructuredData } from '@welltaut/core';

const engine = new WtEngine();
engine.compile({ 'quote.qty': {}, 'quote.total': { rule: 'quote.qty * 5' } });
importStructuredData(engine, { quote: { qty: 3 } }, { mode: 'replace' });

const display = toStructuredData(engine); // { quote: { qty: 3, total: 15 } }
const inputs = toStructuredData(engine, { includeComputed: false });
```

Send `inputs` to a matching schema. A document lists live rows in display
order and discards their keys and slots. Use `exportState()` for a saved
session. Watch `presenceChangedPaths` to distinguish a missing container
from an empty one.

## Bounded patterns

Check a pattern with `checkPattern(source)` and search with
`testPattern(text, source)`. Both use the same [bounded language](./API.md#bounded-patterns)
as `MATCH`. Invalid literal patterns now fail compilation or metadata
patching. Review [migration M4](./docs/MIGRATION-0.3.md#m4-audit-patterns)
before upgrading saved expressions.

## JSON Schema compiler

The [standalone compiler](./packages/json-schema/README.md) accepts a
closed subset of Draft 2020-12. Call `compileJsonSchema(schema)` and check
the complete inputs before import. Check the calculated output again
before saving. The original schema retains presence, numeric and length
constraints that a Core declaration alone cannot express.

## Packages

| Package                                           | Description                                                                                                                                                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@welltaut/core`](./packages/core)               | Zero-dependency computation and rules runtime: AST parser, incremental DAG, transactional state updates, schema transform, validation, tracing, static schema linter, undo/redo history, and state migrations |
| [`welltaut`](./packages/welltaut)                 | Unscoped convenience package re-exporting `@welltaut/core`                                                                                                                                                    |
| [`@welltaut/json-schema`](./packages/json-schema) | Compiler for closed JSON Schema records with separate instance checks and annotations                                                                                                                         |
| [`@welltaut/angular`](./packages/angular)         | Angular 22 Signal Forms (`@angular/forms/signals`) adapter, SSR-safe form-scoped DI (`provideWtForm`, `provideWtEngine`), and custom field renderer registry (`provideWtFieldRenderers`)                      |
| [`@welltaut/react`](./packages/react)             | React 18/19 hooks (`useWtEngine`, `useWtField`, `useWtCollection`, `useWtHistory`), `<WtForm>` context, recursive `<WtNode>`, pluggable field `renderers`, and headless `<WtCollection>`                      |

## Quick Start (`@welltaut/core`)

Install Core and any companion packages from the same release.

```bash
npm install @welltaut/core
```

This quote starts with two units at 19.95 each. Preview a larger order,
then commit the change.

```typescript
import { CommandType, PrecisionMode, WtEngine } from '@welltaut/core';

const engine = new WtEngine();
engine.compile({
  price: { precision: PrecisionMode.Decimal, value: '19.95' },
  qty: { value: 2 },
  total: { rule: 'price * qty' },
});

const edit = { type: CommandType.SetValue, path: 'qty', payload: 3 } as const;
const quote = engine.withPreview([edit], (view) => view.explain('total').value);

console.log(quote); // '59.85'
console.log(engine.explain('total').value); // '39.9'
console.log(engine.dispatch(edit).changes.total); // '59.85'
```

Decimal results are canonical strings. Format `'39.9'` as `39.90` when displaying
the total.

## Check a schema before use

Run `lintSchema(schema)` on a flat `WtSchema` to see errors and warnings together.
`compile()` stops at the first error. Both check paths, expression syntax, field
references and calculation and visibility cycles, even in collections with no rows.
Register custom functions before calling `compile()`. Named validators can
still be registered after compilation.

Use `items[0].price` for a concrete field and `SUM(items[*].price)` for a total.
Inside `itemSchema`, declare `price` once. If you used literal brackets in field
names, rename those keys in the schema and saved data before importing. See the
[migration guidance](./docs/LIMITATIONS.md#state-export-import-and-history).
When migrating undo and redo history across compilations, set each transformed
checkpoint's `schemaVersion` to the target schema version. Pass the compile
callback to `history.migrate(policy, recompile)` to preserve both stacks.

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
- The [`compareDecimal()`](./API.md#comparedecimal) helper compares
  decimal strings directly. For example, `compareDecimal('0.17996', '0.18')` returns `-1`.
- Use `EngineOptions.decimal` to configure arithmetic limits and division behavior.
  Use `migrateLegacyDecimalState()` to upgrade persisted decimal inputs from 0.1.

## Benchmarks and Scale

- A single-field edit reevaluates affected rules. Collection aggregates such
  as `SUM`, `COUNT` and `AVG` scan their contributing rows on each unbatched
  edit that affects them. Group edits in `batch()` or `execute()` and read the
  total after commit to share one evaluation.
- Run `pnpm run benchmark:report` to measure edits on graphs up to 50,000 fields,
  compare 4,000 price updates with and without a sum, and measure appends and
  state imports at 4,000 and 16,000 rows.
- See the [TypeScript benchmark history](./docs/BENCHMARKS.md) and the
  [Blood and TypeScript comparison](./docs/BLOOD-BENCHMARKS.md). On an Apple
  M3 Pro, Blood had lower medians in all nine JSON Schema compilation cases
  across 12 runs per build. Compiling 64 nested collections took 1.38 ms
  with Blood and 1.78 ms with TypeScript. In an earlier five-run Core
  comparison, a 10,000-row decimal invoice edit took 0.170 ms with Blood
  and 3.264 ms with TypeScript.
  In Node, import through the first invoice took 6.316 ms
  with Blood and 11.129 ms with TypeScript. Median resident memory grew by
  5.797 MiB and 5.984 MiB respectively in nine fresh processes per engine.
- Compare [Node, Python, C and C#](./docs/BLOOD-BENCHMARKS.md#sdk-language-comparison)
  on numeric and decimal invoices and documents up to 50,000 fields. The
  report separates the first 100 edits from the next 1,000 on each document.

## Edge, Server, and UI Reference Apps

All three invoice reference apps execute the same authoring schema from [`apps/shared/invoice-schema.ts`](./apps/shared/invoice-schema.ts):

- **Cloudflare Workers + Hono (`apps/edge/rules-api`)**: stateless `POST /evaluate` and `POST /explain` JSON API running `@welltaut/core` on Workers with no `nodejs_compat` flag. See [`apps/edge/rules-api/README.md`](./apps/edge/rules-api/README.md).
- **Angular 22 Demo (`apps/angular/invoice-demo`)**: start with `pnpm run demo:angular` on `http://localhost:4200`. Non-DOM Angular SSR compatibility is verified in [`packages/angular/tests/ssr.spec.ts`](./packages/angular/tests/ssr.spec.ts).
- **React 19 Demo (`apps/react/invoice-demo`)**: start with `pnpm run demo:react` on `http://localhost:4202`.
- **WellTaut Site (`apps/site`)**: start with `pnpm run site` on `http://localhost:4201`.

### Angular Usage

```typescript
import { Component } from '@angular/core';
import { WtFormComponent, WtNodeComponent, provideWtForm } from '@welltaut/angular/runtime';

@Component({
  standalone: true,
  imports: [WtFormComponent, WtNodeComponent],
  providers: provideWtForm(),
  template: ` <wt-form [schema]="schema" /> `,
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

- All five packages use the `latest` npm tag for [`0.3.1`](./docs/changelog/0.3.1.md). Review the [0.3 migration guide](./docs/MIGRATION-0.3.md) before upgrading from 0.2, or the [0.2 upgrade guide](./docs/changelog/0.2.0.md#upgrading-from-01) before loading 0.1 snapshots.
- We aim to keep the documented contracts below through `1.0.0`.
  The [changelog](./CHANGELOG.md) records breaking changes and migration steps.

### API Stability Tiers

| Tier                   | Surfaces                                                                                                                                                                                                                                                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stable application API | `WtEngine`, `IWtEngine`, commands, `ChangeSet`, state import and export, collection row identity, `ErrorCode`, `PrecisionMode`, `HiddenValueBehavior`, Decimal helpers, `WtValidation`, `AsyncValidationService`, `EngineHistory`, `SchemaTransform`, `applyMigrations`, `migrateLegacyDecimalState` and `lintSchema` |
| Stable extension API   | `WtPlugin` lifecycle, `EngineOptions.onTrace` and the typed [`@welltaut/core/adapter` contract](./API.md#welltautcoreadapter) for third-party framework integrations                                                                                                                                                  |
| Stable framework APIs  | `@welltaut/react` and `@welltaut/angular`. Angular tracks Angular 22's `@angular/forms/signals` API.                                                                                                                                                                                                                  |

Use the documented package entry points. Internal symbols, generated chunks and private
implementation files can change independently of these contracts.

### Packaging Note

- `@welltaut/core`, `@welltaut/json-schema`, `@welltaut/angular` and `@welltaut/react` provide dual ESM (`dist/*.mjs`) and CommonJS (`dist/*.js`) bundles via explicit `package.json` `exports` maps.
- `welltaut` provides matching ESM (`index.mjs`) and CommonJS (`index.js`) entrypoints at its package root.
- `@welltaut/core` and `welltaut` declare `"type": "commonjs"` for CommonJS compatibility alongside native ESM imports. `@welltaut/json-schema`, `@welltaut/angular` and `@welltaut/react` omit `"type"` and expose explicit `.mjs` and `.js` entrypoints through their `exports` maps.
- After building, `pnpm run verify:pack` checks all five tarballs with `publint` and
  `attw` in strict mode. An isolated TypeScript consumer emits declarations with
  bundler and NodeNext resolution and runs ESM and CommonJS smoke tests.

| Target                                                                             | Supported Versions                                                              |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Node.js (`@welltaut/core`, `welltaut`, `@welltaut/json-schema`, `@welltaut/react`) | `^22.12.0 \|\| ^24.15.0 \|\| ^26.0.0`                                           |
| Node.js (`@welltaut/angular`)                                                      | `^22.22.3 \|\| ^24.15.0 \|\| ^26.0.0`                                           |
| Node.js (workspace development)                                                    | `^24.15.0 \|\| ^26.0.0`                                                         |
| Edge / Browser Runtimes (`@welltaut/core`)                                         | ES2022 + `Intl.DateTimeFormat` (Cloudflare Workers, Deno, Bun, modern browsers) |
| TypeScript                                                                         | `5.x` / `6.x` (strict mode)                                                     |
| Angular (`@welltaut/angular`)                                                      | `^22.0.0` (Signal Forms, partial Ivy)                                           |
| React (`@welltaut/react`)                                                          | `^18.0.0 \|\| ^19.0.0`                                                          |

CI also installs the packed packages under the latest Node 22 patch and checks
both module formats. Node 22 is in maintenance until
[April 30, 2027](https://github.com/nodejs/Release/blob/main/schedule.json).

## Workspace Scripts

```bash
pnpm run docs:dev          # Preview the documentation and playground on :4300
pnpm run docs:build        # Build the static documentation site
pnpm run docs:test         # Run documentation site tests
pnpm run docs:test:sdk     # Verify documentation examples against the extracted SDK
pnpm run site              # Start WellTaut site (landing, demo, playground) on :4201
pnpm run demo:angular      # Start Angular invoice demo on :4200
pnpm run demo:react        # Start React invoice demo on :4202
pnpm run demo:ai-by-hand   # Start LLM by Hand workbook on :4203
pnpm run check             # Run typecheck, lint, format:check, tests, benchmarks, build, verify:pack, docs:check, and verify:release
pnpm run test              # Run unit and integration tests across packages, edge API, and React invoice demo
pnpm run benchmark         # Enforce Core, React and JSON Schema benchmark budgets
pnpm run benchmark:report  # Measure the TypeScript reference
pnpm run benchmark:blood          # Check Blood operation counts and scaling
pnpm run benchmark:blood:report   # Measure the packaged WebAssembly engine
pnpm run benchmark:blood:startup  # Compare first use, repeated invoices and memory
pnpm run build             # Build all packages and apps
pnpm run build:blood       # Build the Blood WebAssembly and native artifacts
pnpm run ci:local         # Run the local pre-push matrix described in CONTRIBUTING.md
pnpm run check:blood       # Run Blood lint, conformance tests, and SDK verification
pnpm run sdk:blood         # Pack and check the cross-language SDK archive
pnpm run verify:blood      # Verify the SDK archive and consumer packages
```

## Repository Layout

```
apps/shared/invoice-schema.ts      Shared invoice schema executed across edge, Angular, and React
apps/shared/invoice-validation.ts  Shared deriveValidationBannerError() helper used by Angular and React demos
apps/edge/rules-api                Cloudflare Workers + Hono stateless rules API reference app
apps/docs                          Static documentation and published example checks
apps/angular/invoice-demo          Angular 22 invoice demo application
apps/react/invoice-demo            React 19 invoice demo application
apps/react/ai-by-hand              Interactive LLM by Hand workbook demo
apps/site                          WellTaut landing page, demos gallery, docs shell, and playground
core                               Blood implementation of the WellTaut engine and ABI
bindings                           TypeScript, Python, .NET, and C SDK bindings
conformance                        Cross-language conformance tests and SDK checks
examples/blood                     Cross-language invoice and extension examples
packages/core                      Zero-dependency deterministic computation and rules runtime
packages/json-schema               Closed JSON Schema compiler and instance checks
packages/welltaut                  Unscoped convenience package re-exporting @welltaut/core
packages/angular                   Angular Signal Forms adapter and field registry
packages/react                     React hooks, form context, and headless primitives
```

## Documentation

- [API Reference](./API.md)
- [SDK Guide](./bindings/SDK.md)
- [Blood SDK Guide](./docs/BLOOD.md)
- [Blood and TypeScript Benchmarks](./docs/BLOOD-BENCHMARKS.md)
- [Blood ABI Reference](./docs/BLOOD-ABI.md)
- [NuGet Release Guide](./docs/BLOOD-NUGET.md)
- [SDK Release Guide](./docs/BLOOD-RELEASE.md)
- [Design Contract](./DESIGN.md)
- [Comparison with Alternatives](./docs/COMPARISON.md)
- [Benchmarks](./docs/BENCHMARKS.md)
- [Known Limitations](./docs/LIMITATIONS.md)
- [Roadmap](./ROADMAP.md)
- [Security Policy](./SECURITY.md)
- [Changelog](./CHANGELOG.md)
- [Style Guide](./STYLE_GUIDE.md)

## Citation

If you use WellTaut in your work, see [CITATION.cff](./CITATION.cff). To cite all versions, use the concept DOI `10.5281/zenodo.25613563`. For `v0.3.0`:

```text
Beketa, A. (2026). WellTaut (Version v0.3.0) [Computer software]. Zenodo. https://doi.org/10.5281/zenodo.25613564
```

## License

MIT - see [LICENSE](./LICENSE).
