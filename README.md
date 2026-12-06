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

## Determinism and Replay Contract

- `WtEngine` accepts `EngineOptions` (`blackboard`, `registry`, `clock`, `timeZone`, `idGenerator`, `onTrace`, `logger`, `defaultPrecision`).
- `timeZone` defaults to `TimeZone.Utc` (`UTC`) and is validated as an IANA time zone at construction (invalid zones throw `WtProtocolError` with `ErrorCode.InvalidTimeZone`). Browser apps that need local calendar dates can pass `Intl.DateTimeFormat().resolvedOptions().timeZone`.
- Given identical schemas, initial states, command sequences, fixed `clock`, `timeZone`, and `idGenerator`, and custom functions that return identical outputs for identical inputs, two engines produce deeply identical `ChangeSet` values (including `transactionId` and `timestamp`) and `exportState()` snapshots. Injecting `clock` and `idGenerator` does not control external state read by custom `pure: false` functions.
- `TODAY()` reads from the configured `clock` and formats `YYYY-MM-DD` in the configured `timeZone` whenever an expression containing it is evaluated (calculation rules, visibility rules, or validation expressions). It does not subscribe to wall-clock changes; bind an explicit date input field (such as `effectiveDate`) when you want reactive date updates.
- Functions declare optional `pure?: boolean` metadata (default `true`; built-in `TODAY` is `pure: false`). `pure` is an author-declared static-analysis contract; the engine trusts the declaration and does not change runtime scheduling, dependency tracking, or caching based on `pure`.
- Call `lintSchema(schema, { registry })` to detect calls to `TODAY()` or custom `pure: false` functions across rules, visibility expressions, validations, and nested collections (`SchemaLintCode.ImpureFunctionCall`).

## Money and Decimal Precision

JavaScript numbers use IEEE-754 binary floating-point by default (`0.1 + 0.2 === 0.30000000000000004`). For financial, tax, or currency schemas, opt into fixed-point decimal arithmetic:

```typescript
import { WtEngine, PrecisionMode } from '@welltaut/core';

// Apply fixed-point decimal math to every field by default (fields can still override per path)
const engine = new WtEngine({
  defaultPrecision: PrecisionMode.Decimal,
});
engine.compile({
  a: { value: 0.1 },
  b: { value: 0.2 },
  total: { rule: 'a + b' }, // 0.3 (exact)
});
```

- Set `EngineOptions.defaultPrecision: PrecisionMode.Decimal` for whole-schema decimal evaluation, or set `precision: PrecisionMode.Decimal` on individual fields.
- Unannotated rule fields promote automatically to `PrecisionMode.Decimal` when any direct, transitive, or wildcard dependency resolves to `PrecisionMode.Decimal` (set `precision: PrecisionMode.Standard` to opt out). Wildcard aggregates evaluate matching rows independent of declaration order, and empty collections fall back to the nearest concrete collection's `itemSchema` before the normalized root template.
- `lintSchema(schema, { defaultPrecision })` emits a `SchemaLintCode.NonDecimalRound` warning when `ROUND(...)` is called on a non-decimal rule.
- `ScaledBigIntDecimalAdapter` performs six-decimal fixed-point arithmetic in `BigInt` intermediates (`EngineLimit.ScaledDecimalPlaces = 6`) with half-away-from-zero rounding and enforces `EngineLimit.MaxDecimalMagnitude` (`1e9`, `MAX_SCALED_BIGINT = 1_000_000_000n * 1_000_000n`), surfacing `ErrorCode.EvalNumericOverflow` when any input or intermediate exceeds `1e9`.
- Other fields use `Ieee754Adapter`. `ROUND(value, digits)` requires an integer digit count between `-15` and `15` and rounds halves away from zero.
- Computed values are stored and returned as JS `number` values (up to 15 significant digits in total). Because scaled intermediates stay safely below `Number.MAX_SAFE_INTEGER`, returned `number` values remain exact to six decimal places across the entire `[-1e9, 1e9]` range. Store values requiring wider magnitude or arbitrary decimal scale as strings or scaled integers in application storage.

## Benchmarks and Scale

- Keeps single-field updates proportional to affected nodes rather than total schema size through incremental reverse-edge tracking, indexed visibility (`HiddenValueBehavior.Omit` and `Reset`), scoped dependency evaluation, and two-tier transaction savepoints.
- Run `pnpm run benchmark:report` locally to reproduce latency percentiles, evaluated node counts, and heap deltas up to 50,000 fields and 10,000 collection rows.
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
- Visibility rules require an explicit `onHide` policy (`omit`, `preserve`, or `reset`).
- Empty number inputs commit `null`, and arithmetic on `null` fails with `EVAL_NULL_OPERAND` unless you use `COALESCE`.

## API Stability and Compatibility

- Current release line: `0.1.0` (published under the `latest` dist-tag; verified automatically against `package.json` in `scripts/verify-release.mjs`).
- Minor breaking contract refinements may occur before `1.0.0` and are recorded with upgrade notes in [CHANGELOG.md](./CHANGELOG.md).

### API Stability Tiers

| Tier | Surfaces |
|------|----------|
| Stable | `WtEngine` (`compile`, `dispatch`, `batch`, `execute`, `preview`, `subscribe`), `ChangeSet`, `ActionCommand`, `exportState`, `importState`, collection row identity, `ErrorCode`, `PrecisionMode`, `HiddenValueBehavior` |
| Likely stable | `WtValidation`, `AsyncValidationService`, `EngineHistory`, `SchemaTransform`, `applyMigrations`, `lintSchema`, Angular and React adapters |
| Experimental | `WtPlugin` lifecycle hooks, `EngineOptions.onTrace` trace payload details |

### Packaging Note

- `@welltaut/core`, `@welltaut/angular`, and `@welltaut/react` publish dual ESM (`dist/*.mjs`) and CommonJS (`dist/*.js`) bundles via explicit `package.json` `exports` maps.
- `welltaut` provides matching ESM (`index.mjs`) and CommonJS (`index.js`) entrypoints at its package root.
- `@welltaut/core` and `welltaut` declare `"type": "commonjs"` for CommonJS compatibility alongside native ESM imports. `@welltaut/angular` and `@welltaut/react` omit `"type"` and expose explicit `.mjs` and `.js` entrypoints through their `exports` maps.
- Every build checks both ESM and CommonJS formats via `pnpm run verify:pack`.

| Target | Supported Versions |
|--------|--------------------|
| Node.js (`@welltaut/core`, `welltaut`, `@welltaut/angular`, `@welltaut/react`) | `^24.15.0 \|\| ^26.0.0` |
| Edge / Browser Runtimes (`@welltaut/core`) | ES2022 + `Intl.DateTimeFormat` (Cloudflare Workers, Deno, Bun, modern browsers) |
| TypeScript | `5.x` / `6.x` (strict mode) |
| Angular (`@welltaut/angular`) | `^22.0.0` (Signal Forms, partial Ivy) |
| React (`@welltaut/react`) | `^18.0.0 \|\| ^19.0.0` |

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
