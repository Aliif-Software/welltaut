# WellTaut release notes

## 0.0.2

- Adds `EngineTransitions` and `TransitionRepeatError`. Blood snapshots the sources for each guarded step. Preview checks the resulting schema after plugin derivation.

- Closes round 2 audit findings across Core, bindings, adapters, and apps.
  Preserves decimal default normalization when adding rules, skips candidate
  validation on hidden fields, deduplicates template-cycle diagnostics, fixes
  signed `POWER` precision lint checks, and preserves retired pooled session
  errors.
- Restores `computed_candidate` handling for computed `DECIMAL` fields.

- Blood SDK callbacks preserve row bindings, wildcard values and decimal
  precision. Only evaluated `TODAY()` calls request a date.
- Command transactions roll back when an injected blackboard rejects a write.
  Tracing a snapshot import preserves computed values and callback counts.
- Validation reuses pure results and runs impure rules once per field in
  `validateAll()`. The schema linter reports multiple missing dependencies
  and independent cycles in one pass.

- Cancels pending async validation on engine teardown without sending commands to the closed session.
- Reuses scalar edit buffers and frozen built-in definitions while keeping custom registrations local to each registry.
- Reduces lint work for plain inputs and independent rules in nested collection templates.
- Lets browser bundlers omit unused pattern and migration helpers.

- Keeps host function reads consistent with staged edits and resolves functions introduced by metadata patches.
- Fixes schema, expression, validation and plugin lifecycle differences from the TypeScript API. Legacy snapshots with stale collection keys on scalars can be exported and reimported.
- Reports retired engine sessions as uncompiled and replaces retired lint sessions on the next call.

- Adds `@welltaut/core/lazy` and `preloadEngine()` for browser bundlers with code splitting.
- Reduces the default browser download by replacing the embedded WebAssembly decoder with a smaller JavaScript decoder. The first operation requiring the full engine may take longer.

- Shares additional WebAssembly instances across large numbers of live documents and releases oversized idle instances.
- Adds `preloadWasm(url)` to `@welltaut/core/external` for shared, retryable loading of the full engine.
- Keeps eligible decimal invoices and integer quantity edits on the small module in Node and browsers. Wider values, repeating quotients and custom decimal policies use the full engine.
- Reduces Node startup memory by escaping Unicode literals in the JavaScript bundle. Keep both `welltaut-scalar.wasm` and `welltaut.wasm` beside the entry if copying files manually. The default browser entry embeds the compressed full engine and starts simple documents on a smaller scalar module. The optional `@welltaut/core/external` entry lets the application supply the full engine separately.
- Speeds up `lintSchema` for schemas without rules by skipping dependency analysis after declaration checks.
- Builds large schema dictionaries directly and avoids inspecting commands for host calls when there are no extensions or calendar dependencies.
- Reduces the work of publishing scalar changes. History, adapter updates and queued dispatches retain their delivery order.
- Reduces startup work in Node, reuses captured actions for individual writes and avoids redundant schema copies when restoring history without rows.
- Speeds up short numeric expressions and visibility toggles. Previews and writes that reset a hidden field still follow the configured visibility policy.
- Speeds up appends and staged subtotal reads. Eligible callback batches can now use compact replies at the start and finish of a transaction. Earlier modules keep working over JSON.
- Uses optional compact session calls for eligible edits, numeric batches and staged row changes. The existing JSON protocol remains supported.
- Reuses compiled expressions when restoring eligible numeric history checkpoints and prepares independent numeric batch results before commit.

- Sums eligible numeric columns directly, checks the next cell by path when rows have a regular layout and reuses the evaluation order of linear dependency chains.
- Avoids extra session reads when recording changed values in `EngineHistory`. Decimal tags survive undo and redo.
- Reserves WebAssembly memory for large schemas to reduce repeated growth during compilation. The instance can reuse these pages for later documents.

## 0.0.1

- Introduces the Blood calculation engine with a versioned native and WebAssembly session ABI.
- Provides the WellTaut 0.3.0 package interfaces in ESM and CommonJS. The worker entry uses a static WebAssembly import.
- Preserves the state V2 format and includes the later graph prefix, legacy migration and hidden async validation fixes from 0.3.1.
- Visits derived commands depth first, so descendants observe the same staged values and order as the reference engine.
- Adds a compact `cell` query for direct and staged reads, with separate states for absent, unset, null and failed fields.
- Exposes the shared command limit, validator-name normalization and single-ticket validation queries to callback hosts.
