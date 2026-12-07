# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0-alpha.2] - 2026-12-07

### Breaking Changes

- Replace error-only draft writes with `setDraft(path, draft)` and read rejected text and its issue
  from `FieldSlice.draft`. Reset bookkeeping stays inside the adapters.
- Angular and React numeric inputs now use text-backed editors with a numeric or decimal input mode.
  Angular exports `createWtNumericEditor()` from `@welltaut/angular/runtime` for custom controls.

### Fixed

- Trim surrounding whitespace after numeric input normalization in `parseNumericDraft()`, publish
  committed draft resets after sync and async validation state is current, and preserve touch-only
  errors, Activity reset tracking, and plugin-clamped numeric values in React.

## [0.2.0-alpha.1] - 2026-12-07

### Breaking Changes

- Decimal fields now accept canonicalizable decimal strings or `null`. Decimal results are canonical strings across Core, Angular, React, and the Edge API.
- Use `migrateLegacyDecimalState(state, schema, options)` for 0.1 snapshots before importing them into an engine compiled with the target schema. Review custom functions, form defaults, and API requests for numeric Decimal inputs. Use `TO_NUMBER` when a consumer explicitly needs a JavaScript number.

### Added

- Added `canonicalDecimal`, `EngineOptions.decimal`, the `DECIMAL` and `TO_NUMBER` built-ins, optional rounding mode in `ROUND`, and `SchemaLintCode.UnroundedDecimalDivision`.
- Added live calculation readiness in Core and both adapters.

### Changed

- Use text-backed numeric drafts for exact Decimal values and integer-only controls.
- Publish this alpha under the `next` npm dist-tag.

### Fixed

- Clear draft errors on conditional unmount under React 18 and prioritize native draft feedback over committed required errors.
- Preserve average headroom when rounding or taking a square root at nonzero scale, and preserve text overrides when a computed value is null.
- Let valid edits recover from native number drafts, clear rejected text on committed replacement, and keep unrelated text errors out of arithmetic readiness.
- Restore Decimal draft errors when React Activity reveals a field. Preserve terminating quotients, bound count and date results, and retain average headroom through explicit rounding.
- Block submit and hide unavailable invoice totals for invalid drafts. Clear drafts on committed reset and restore, and honor engine limits while editing.
- Publish consistent async readiness updates. Refresh and isolate visibility diagnostics for hidden fields.
- Preserve decimal values and calculation types through rollback, metadata edits, and snapshot round trips.
- Round division, averages, and directly rounded square roots once. Accumulate large sums and averages without order-dependent overflow.
- Match concrete nested collection declarations during migration and reuse the aggregate iteration scope.
- Preserve Angular finalized discount display, reject numeric writes to Decimal model fields, and verify exact responses from the built Edge worker.
- Restore React 19 Activity trees with a custom function registry.

## [0.1.0] - 2026-12-06

First stable `0.1.0` release of `@welltaut/core`, `@welltaut/react`, `@welltaut/angular`, and `welltaut` (published under the `latest` dist-tag).

### Breaking Changes

- Visibility rules, validation expression rules, and custom JS validators now enforce strict booleans (`=== true`). Non-boolean truthy values such as `"false"`, `[false]`, or `1` fail validation, and non-boolean visibility results fail closed (`false`) while reporting `ErrorCode.EvalTypeMismatch`.
- Removed unused dead error codes `ErrorCode.CompileUnsupportedOperator` and `ErrorCode.EvalDynamicCycleDetected` ahead of the `0.1.0` API freeze.

### Added

- `@welltaut/core`: Added `group?: boolean` on `WtField` so `type: 'object'` nodes with `visibility` compile to non-editable visibility-only group entries in `coreSchema`. Added `WtPluginFactory` and `WtPluginInput` (`WtPlugin | (() => WtPlugin)`) for per-engine plugin ownership across adapter replacements. Added `registerPlugin()`, `getSchemaRevision()`, and `getCollectionLimits()` to `IWtEngine`. Added optional `destroy?()` cleanup hook to `AsyncValidationSource`.
- `@welltaut/react`: Added headless `'radio'` control support (`WtRadioField`) to `WtFieldType` and `WtField` for parity with `@welltaut/angular`, plus collision-safe typed option encoding across select and radio controls.
- `@welltaut/angular`: Added nested object and collection rendering inside `WtCollectionComponent` with recursive default collection on `addItem()`, and exposed reactive `WtFormService.schemaVersion`.
- Added 4-way CJS and ESM dual-package `WtValidation(WtEngine)` interop verification in `scripts/verify-pack.mjs`.

### Fixed

- **Core graph, transactions, and safety:** Wired incoming and outgoing dynamic wildcard edges across `AppendItem`, `recompileField()`, `detectCycles()`, and 3-pass `RemoveItem` rollback. Evaluated newly materialized collection computed fields in topological order, prevented duplicate row keys and `rowKeySeq` overflow, handled `AppendItem` rollback for empty `itemSchema`, and removed ad-hoc `PATCH_METADATA` row fields on `RemoveItem` (preserving `adHocRowPrefixes` across backup and rollback). Moved post-commit observer notification outside rollback handling, cleared `deletedPaths` on `PATCH_METADATA` value staging, enforced collection bounds on `PATCH_METADATA`, registered plugins only after `plugin.init()` succeeds, isolated `plugin.onCompile()`, `compileListeners`, and `plugin.onDestroy()` errors with non-throwing logger helpers, and short-circuited derivation when no plugins are registered.
- **Prototype safety, DoS guards, and interop:** Shared `ENGINE_INTERNAL_HOST` via `Symbol.for('welltaut.internalHost.v1')` for CJS/ESM dual-package safety. Rejected `__proto__` path segments and keys across schema validation, `SchemaTransform`, state import/export, migrations, and the Edge rules API; used null-prototype maps and `Object.hasOwn` guards; added circular array and recursive `itemSchema` / `schemaRegistry` cycle guards; enforced finite positive integer `ParserOptions.maxDepth` and bounded flat binary and postfix chains; added linear-time `MATCH` regex safety and `email` validation checks; fixed `AsyncValidationService` abort/timeout handling and manual abort fallback when `AbortSignal.any` is absent.
- **Edge rules API (`apps/edge/rules-api`):** Required `application/json` `Content-Type` (`415 Unsupported Media Type` otherwise), rejected `__proto__` payloads, tightened plain-object checks, and accepted `null` for `number` fields.
- **Path resolution, caches, precision, built-ins, and linter:** Fixed nested wildcard (`items[*].tax.amount`, `order.items[*].price`) and indexed (`items[0].price`, `groups[0].items[1].price`, `$parent.items[0].price`) path resolution, parenthesized equality (`(a == b) == true`), literal root `value` field preservation, and sibling short-name shadowing. Tracked dynamic `context.engine` reads so cross-field custom validators bypass stale cache while self-only custom validators stay cached. Made decimal `SUM` order-independent with a bounded intermediate `BigInt` accumulator (`10n ** 30n`) while preserving the `1e9` total bound on `SUM` and `AVG`. Clamped `TODAY()` to ISO years `[0, 9999]` (with non-UTC era handling for year `0`) and prevented `$item.index` leaks inside `ANY`, `ALL`, `SUM_IF`, and `COUNT_IF`. Extended `lintSchema()` to check `itemSchema` references, wildcard cycles, and normalized `UNUSED_COMPUTED` entries.
- **React adapter (`@welltaut/react`):** Guarded numeric `WtInputField` against `Infinity`, partial/invalid strings, whitespace-to-zero coercion, and native `badInput`, and cleared `rawDraft` on blur, external value divergence, path switch, or visibility change. Added microtask-deferred teardown of owned `WtEngine` and `WtValidation` via `useSyncExternalStore` and commit-phase `useEffect` synchronization for prop-driven `schema`, `options`, and `engineOptions` updates (requiring `WtPluginFactory` functions when replacing `engineOptions` so each engine owns fresh plugin state). Unified adapter-managed functions, trimmed-name validators, and plugin inputs into one persistent owner-level extension registry replayed once across atomic `engineOptions` replacements and React 19 `<Activity mode="hidden">` restorations (leaving direct calls on raw `wt.engine` or `wt.validation` outside adapter-managed replay). Registered `validators` and `plugins` before compile inside `api.compile()`, prevented failed initial compiles from poisoning retries, set `uiSchema` before synchronous `subscribeToCompiles` listeners, guarded `<WtForm>` async submit callbacks against unmount and reset `submitted` on recompile, rendered rule-bearing non-`computed` fields as read-only `<output>`, forwarded `...rest` and `ui.placeholder`, shared `useWtHistory` per engine with detached checkpoint sync, included compile notifications in `useEngineVersion`, deduplicated `subscribeEngineField` listeners, and read live rows inside `WtCollection.clear()`.
- **Angular adapter (`@welltaut/angular`):** Made `WtFormComponent.rootEntries` and child `resolvedField` react to `[schema]` changes and direct `engineService.compile()` calls. Accepted `WtPluginInput` (`WtPlugin | (() => WtPlugin)`) in `WT_PLUGINS`, `provideWtPlugins()`, and `WtEngineService.registerPlugin()`, preserving live `WtPlugin` instances across same-option recompiles, rejecting `engineOptions` replacement when raw `WtPlugin` instances are present (`ErrorCode.InvalidCommand`), compiling candidate replacement engines losslessly before disposing the live engine, and completing RxJS subjects in `ngOnDestroy()`. Guarded `toNumberOrNull()` with `Number.isFinite`, reverted `modelSignal` if `syncToEngine()` throws, surfaced async and computed-field validation and evaluation errors in `WtFormService`, guarded `onSubmit()` against native parse errors and post-`await` disabled/readonly/recompile transitions, skipped redundant recompiles in `createForm()`, preserved typed and colliding select/radio values, scoped radio `name` with `fieldIdPrefix`, rendered rule-bearing non-`computed` fields as computed controls, removed dangling `<label for>` on radio and computed shells and linked radio groups via `aria-labelledby`, and guarded `WtHistoryService` after destroy.
- **Core hardening additions:** Closed nested alternation, non-repeating wrapper, and optional quantifier ReDoS bypasses in `MATCH()` (while skipping group header modifiers cleanly). Stripped outer `$item.index` in `PrecisionMode.Decimal` `SUM_IF()`. Aliased `$parent*.` wildcards and canonicalized relative nested `itemSchema` wildcards in evaluation context and dependencies. Isolated throwing custom functions in expression validation, `WtEngine` lifecycle observers, `WtValidation.destroy()` async cleanup, and `AsyncValidationService` failure outcomes (requiring strict boolean `valid === true`). Made `WtEngine.destroy()` safe across reentrant calls and active transactions, prevented frame leaks when `idGenerator()` or `clock()` throws, rejected `AppendItem` scalar overrides on `group: true` fields (and skipped `group: true` in subtree resets), and marked throwing cross-field custom validators impure inside `finally`.
- **React persistence and validator reactivity:** Separated observed declarative `schema` prop tracking from the active compiled schema so unchanged or structurally equivalent declarative `schema` props never override an imperatively compiled schema on rerender or `engineOptions` replacement (leaving both untouched on failed compiles). Persisted the last successful compilation configuration (`schemaVersion`, `schemaRegistry`) separately from `engineOptions` across initial props, imperative `api.compile()`, atomic `engineOptions` replacements, and React 19 `<Activity mode="hidden">` restorations (leaving prior state untouched on failed compiles). Decoupled `options.validators` from recompilation so prop and imperative validator updates apply in place by collapsed normalized trimmed name, notifying subscribers only when observable `ValidationResult` entries change while preserving engine identity, edits, history, row keys, and `PATCH_METADATA` rules. Enforced `WtPluginFactory` on `<Activity>` restoration and cleaned up listener state when restoration throws.
- **Angular adapter and release fixes:** Normalized trimmed validator names in `WtEngineService` (rejecting blank pre-compile names), copied `arity` before storing functions, enforced `RecompileInsideBatch` and `ReentrantTransaction` on live `engineOptions` replacement, rejected `compile()` after `ngOnDestroy()`, installed replacement engines before disposing prior instances, notified `compileListeners` before state sync with snapshot and error isolation, prevented double-encoding of colliding `select`/`radio` options (preserving `null`), delegated `required`/`requiredTrue`/`email` in `WtFormValidation` directly to Core (fixing boolean radio/select `requiredTrue` submission), respected programmatic `setReadonly()`/`setDisabled()` in `WtFormComponent.onSubmit()`, included `collection` and `group` validations in `WtFormService` validity, and re-exported `WtFormModel`, `WtFormStatus`, `WtFormValue`, `WtSignalField`, and `WtSignalForm` from `@welltaut/angular/runtime`. Removed stale `@rc` install commands from `apps/shared/docs-content.ts`, enabled `check-latest: true` in `.github/workflows/release.yml`, included `LICENSE` in all four published npm packages, and made `scripts/verify-pack.mjs` validate nested `exports` targets recursively.
- **Additional Core, adapter, and demo edge-case fixes:** Isolated throwing `EngineHistory` listeners with snapshot iteration and `safeLogError`, stopped `validateField()` from caching uncommitted results while inside an active transaction, tracked undeclared nested bracket `PATCH_METADATA` paths under `adHocRowPrefixes`, forwarded materialized paths on `importState()` so 3-level partial wildcards recompute schema defaults, recorded per-key row baselines on `restoreCollectionRows()` so net no-op `AppendItem`/`PatchMetadata`/`RemoveItem` batches emit no empty `ChangeSet`, wired indexed scalar-array base dependencies in `DependencyGraph`, preserved sibling `value` fields inside `itemSchema` validations, recursed into non-path bases inside `extractDependencies()`, and passed resolved ancestor schemas to `lintSchema()` for materialized nested collections. Rejected live `engineOptions` swaps reusing the same custom `blackboard` or `registry` instance (`ErrorCode.InvalidCommand`) in React and Angular, rejected duplicate pre-compile function registrations (`ErrorCode.DuplicateFunction`) and destroyed raw plugins in `WtEngineService`, restricted `WtFieldComponent.labelledBy` to non-labelable header controls with `PATCH_METADATA` reactivity and wired `WtComputedControlComponent` localized labels and ARIA links, switched React invoice demo seeding to a pure commit-phase ref callback, and aligned remaining snippets and copy in `apps/shared/docs-content.ts`.
- **Demo apps and release tooling:** Removed `useEffect` (including the conditional hook in `DocsPanel.tsx`) from the React invoice demo, added a catch-all redirect route, fixed fractional discount percentage formatting in both demos, updated code snippets and missing `ErrorCode` rows in `apps/shared/docs-content.ts`, fixed `applyMigrations()` documentation across `API.md` and READMEs, removed unused `@angular/platform-browser` from `@welltaut/angular` `peerDependencies`, and hardened `scripts/verify-release.mjs` export recursion and top changelog heading verification.

### Changed

- Updated `@welltaut/core`, `@welltaut/angular`, `@welltaut/react`, and `welltaut` to `0.1.0` (`publishConfig.tag: "latest"`).
- Relabeled the legacy pre-beta `0.1.0` changelog entry (`2026-07-30`) to `0.1.0-alpha.0` so `0.1.0` is unique.

## [0.1.0-rc.8] - 2026-12-05

### Changed

- Updated `@welltaut/core`, `@welltaut/angular`, `@welltaut/react`, and `welltaut` to `0.1.0-rc.8` (`publishConfig.tag: "rc"`) to exercise the automated release CI workflow.

## [0.1.0-rc.7] - 2026-12-05

### Upgrading from `@aliifsoftware/eav-*` (`0.1.0-rc.6`)

- Packages are renamed from `@aliifsoftware/eav-core`, `@aliifsoftware/eav-react`, and `@aliifsoftware/eav-angular` to `@welltaut/core`, `@welltaut/react`, and `@welltaut/angular`, with a new unscoped `welltaut` package re-exporting `@welltaut/core`. Update package dependencies, imports, and CSS imports (`@welltaut/angular/styles.css` and `@welltaut/react/styles.css`).
- Exported TypeScript symbols and DI tokens are renamed from `Eav*`, `IEav*`, `NgEav*`, `UseEav*`, `provideEav*`, `useEav*`, and `EAV_*` to `Wt*`, `IWt*`, `NgWt*`, `UseWt*`, `provideWt*`, `useWt*`, and `WT_*` (for example `WtEngine`, `WtValidation`, `WtProtocolError`, `WtForm`, `WtField`, `useWtEngine`, `WtEngineService`, `provideWtForm`, `WT_SCHEMA`, and `WT_TEXT_RESOLVER`).
- Angular selectors, directives, CSS tokens, classes, and DOM attributes are renamed from `<eav-*>`, `[eavVisibility]`, `--eav-*`, `.eav-*`, and `data-eav-*` to `<wt-*>`, `[wtVisibility]`, `--wt-*`, `.wt-*`, and `data-wt-*`, and SSR form ID prefixes change from `eav-form-` to `wt-form-`.
- **BREAKING:** Protocol `ErrorCode` string values prefixed with `EAV_` are renamed to `WT_` (including `WT_SCHEMA_VERSION_MISMATCH`, `WT_COLLECTION_LIMIT_EXCEEDED`, `WT_MAX_DERIVED_COMMANDS_EXCEEDED`, `WT_REGISTRY_FROZEN`, `WT_UNDO_INSIDE_BATCH`, `WT_REDO_INSIDE_BATCH`, `WT_RECOMPILE_INSIDE_BATCH`, `WT_ENGINE_NOT_COMPILED`, `WT_UNSUPPORTED_STATE_VERSION`, `WT_TRANSACTION_ALREADY_ACTIVE`, `WT_NO_ACTIVE_TRANSACTION`, `WT_READONLY_BLACKBOARD`, `WT_DUPLICATE_FUNCTION`, `WT_INVALID_VALIDATOR_NAME`, `WT_MIGRATION_ERROR`, `WT_INVALID_SCHEMA_VERSION`, `WT_INVALID_TIME_ZONE`, `WT_INVALID_COMMAND`, and `WT_READONLY_COMPUTED_FIELD`).

### Added

- Unscoped `welltaut` package (`packages/welltaut`) re-exporting `@welltaut/core`.

### Changed

- Rebranded the repository, GitHub links (`https://github.com/Aliif-Software/welltaut`), and tooling to WellTaut across packages, workflows (`ci.yml`, `release.yml`), verification scripts (`verify-pack.mjs`, `verify-release.mjs`), TLA+ specs (`WtTransactionProtocol.tla`), demo apps, and documentation.
- Updated `@welltaut/core`, `@welltaut/angular`, `@welltaut/react`, and `welltaut` to `0.1.0-rc.7` (`publishConfig.tag: "rc"`).

## [0.1.0-rc.6] - 2026-12-05

### Upgrading from 0.1.0-rc.5

- `EngineLimit.MaxDecimalMagnitude` in `@aliifsoftware/eav-core` is lowered from `1e15` to `1e9`, so inputs or decimal intermediates above `1e9` now fail with `ErrorCode.EvalNumericOverflow`.
- `importState()` now rejects snapshots whose defined `schemaVersion` differs from the compiled schema with `ErrorCode.SchemaVersionMismatch` unless `{ allowSchemaVersionMismatch: true }` is passed.
- `<EavForm>` now gates `onValidSubmit` on `ValidationSummary.ready` (`valid` with zero active visible `ValidationSummary.evaluationErrors`), routing visible blackboard calculation errors to `onInvalidSubmit`.
- `@aliifsoftware/eav-angular` components replace demo Tailwind utility classes and `data-cy` attributes with `.eav-*` classes backed by `--eav-color-*` CSS variables and `data-eav-field` / `data-eav-action` attributes.
- Supported Node.js `engines.node` requirement is updated to `^24.15.0 || ^26.0.0` (dropping Node 20 and 22), and internal runtime helpers are removed from the public `@aliifsoftware/eav-core` barrel.

### Added

- `ErrorCode.SchemaVersionMismatch` (`EAV_SCHEMA_VERSION_MISMATCH`) and `ImportStateOptions` (`allowSchemaVersionMismatch`) in `@aliifsoftware/eav-core`, `useEavEngine()`, and `EavEngineService`, plus `ValidationSummary.evaluationErrors` and `ValidationSummary.ready` (`valid` with zero active visible blackboard evaluation errors).
- `ErrorCode.CollectionLimitExceeded` (`EAV_COLLECTION_LIMIT_EXCEEDED`) and `ErrorCode.MaxDerivedCommandsExceeded` (`EAV_MAX_DERIVED_COMMANDS_EXCEEDED`) with compatibility ceilings in `EngineLimit` (`MaxCollectionRows: 100_000`, `MaxTotalCollectionRows: 100_000`, `MaxCollectionIndex: 1_000_000`, `MaxDerivedCommands: 256`) and corresponding `EngineOptions` overrides enforced across `compile()`, `AppendItem`, `importState()` (after post-prune target validation), and plugin derivation loops (including `preview()`).
- Service-level `timeoutMs` execution timeout on `AsyncValidationService` (default `EngineLimit.AsyncValidationTimeoutMs` = `5000`, `0` to disable) routed through a single request-finalization path that aborts hung validators, settles pending promises and `getValidationSummary()` with `'Async validation timed out'`, and discards late completions.
- `ReadonlyBlackboard` interface (`get`, `snapshot`) exported from `@aliifsoftware/eav-core`, typed as the return value of `IEavEngine.getBlackboard()`, `EavEngine.getBlackboard()`, `EngineStateIoHost.getBlackboard()`, and `EavEngineService.getBlackboard()` while preserving node cloning and runtime mutation guards.
- Optional `@aliifsoftware/eav-angular/styles.css` stylesheet export, `IFunctionRegistryView` read-only registry facade in `@aliifsoftware/eav-core`, sanitized JSON `500` error handling (`ApiErrorCode.InternalError`) in `apps/edge/rules-api`, shared `deriveValidationBannerError()` helper in `apps/shared/invoice-validation.ts`, and a Vitest plus Testing Library integration suite under `apps/react/invoice-demo`.
- Root-scoped `EavFormIdSequence` service in `@aliifsoftware/eav-angular` (`providedIn: 'root'`) so SSR requests start deterministically at `eav-form-1` while multiple forms within the same application still receive unique DOM ID prefixes.
- `ApiErrorCode.EvaluationFailed` (`EVALUATION_FAILED`) HTTP `400` response in `apps/edge/rules-api` when `!summary.ready`.

### Changed

- Froze `FunctionDefinition` entries and `ReadonlyBlackboard` `ValueNode` snapshots in `@aliifsoftware/eav-core`, deferred function registry freezing in `compile()` until limit checks succeed, extracted duplicated inline CSS out of `@aliifsoftware/eav-angular/runtime`, and added per-path `FieldSubscriptionHub` subscriptions in `@aliifsoftware/eav-react`.
- Made wildcard decimal promotion deterministic and order-independent in `@aliifsoftware/eav-core`: unannotated rule and overridden columns scan all matching concrete rows (short-circuiting on the first decimal match) with `effectiveDecimalCache` memoization and per-wildcard `overriddenWildcardPaths` tracking restored across rollback and `preview()`, empty collections resolve the nearest concrete nested collection's `itemSchema` before falling back to the normalized root template, concrete rows are checked against every matching concrete ancestor template, and `initializePrecision()` inspects nested `collection.itemSchema` definitions recursively.
- Gated Angular `<eav-form>` submission on `ValidationSummary.ready` with destroy guards, `novalidate`, `ngOnInit`/`ngOnChanges` compilation, post-sync `valueChange`/`statusChange` via `EavFormService.onModelSync()`, and aligned `EavFieldComponent.isRequired()`; fixed React stale `EngineStoreSnapshot` deduplication, `EavCustomFieldBridge` subscriptions, boolean `<EavField type="select"/>` option preservation, and `EavCollection.clear()` notification; switched both invoice demos to derive multi-error summary banners synchronously from already-published reactive snapshots via `deriveValidationBannerError()` without extra `getValidationSummary()` calls or validation-banner `useEffect` / `onStateChange` wiring.
- Made `ValidationResult`, `ValidationMessage`, `ValidationSummary`, `FieldSlice`, and `AsyncValidationService.getResolvedResults()` deeply frozen with `readonly` public types so caller mutations cannot corrupt cached validation state or form readiness.
- Enforced strict string domain checks (`LEN(TRIM(value)) > 0`) on `customerName` and `items[*].description` in `apps/shared/invoice-schema.ts`, added schema-derived input type validation and streaming byte-limit enforcement (`RequestLimit.MaxBodyBytes`) in `apps/edge/rules-api`, and adopted explicit 2-decimal half-away-from-zero monetary rounding (`ROUND(..., 2)`) on `lineTotal`, `discountAmount`, and `taxAmount`.
- Made `verify:release` (`node scripts/verify-release.mjs`) a mandatory gate in `pnpm run check`, CI, and release workflows, and aligned React 18/19 peer documentation across docs.
- Updated supported Node.js `engines.node` requirement to `^24.15.0 || ^26.0.0` across the workspace root and all published packages (dropping Node 20 and 22).
- Centralized synchronous custom validator exception handling in `EavValidation` so thrown exceptions are logged and converted into blocking validation errors consistently across `validateField()`, `validateFieldValue()`, `validateAll()`, and `getValidationSummary()`.
- Aligned ternary expressions (`cond ? a : b`) with `IF(cond, a, b)` so non-boolean conditions fail with `ErrorCode.EvalTypeMismatch`.
- Removed internal runtime helpers (`getNextCollectionIndex`, `listCollectionIndices`, `syncCollectionWildcards`, `buildExportedState`, `buildFieldExplanation`, `existingCollectionIndices`, `findDependents`, `neededCollectionMaxIndex`, `presentCollectionIndices`, `evaluateAllVisibility`, `evaluateFieldVisibility`, `VisibilityEvaluatorResolver`, and `CompiledField`) from the public `packages/core/src/core/index.ts` barrel.
- Made `EavEngine.compile()` and Angular `EavEngineService.compile()` atomic so invalid schemas or compile-time cycle errors leave prior compiled state, blackboard values, visibility snapshots, and `schemaVersion` intact.
- Added calendar-aware `invoiceDate` validation (`DATE_DIFF(value, value) == 0`), `itemCount >= 1`, and `PrecisionMode.Decimal` plus `0..1` bounds on `taxRate` and `discountRate` in `apps/shared/invoice-schema.ts`, and aligned root and core README decimal magnitude limits (`1e9`).
- Scoped generated field DOM IDs per form instance in `@aliifsoftware/eav-react` (`useId()`) and `@aliifsoftware/eav-angular` (`EavFormService.getFieldIdPrefix()` via root-scoped `EavFormIdSequence`).
- Lowered `EngineLimit.MaxDecimalMagnitude` in `@aliifsoftware/eav-core` from `1e15` to `1e9` (`MAX_SCALED_BIGINT = 1_000_000_000n * 1_000_000n`) and enforced that bound across `ScaledBigIntDecimalAdapter.toScaled()`, `fromScaled()`, and `sumScaled()` so overflowing inputs, multiplications, divisions, sums, and averages return `NaN` and surface `ErrorCode.EvalNumericOverflow` instead of truncating IEEE-754 mantissa bits.
- Separated `useEavEngineLifecycle()` from whole-store `useSyncExternalStore` subscriptions in `@aliifsoftware/eav-react` so `<EavForm>` with static JSX children does not subscribe or re-render on ordinary field edits, converted `snapshot` and `visibility` on `UseEavEngineResult` into version-cached lazy getters, added standard CSS system-color fallbacks (`ButtonBorder`, `Field`, `FieldText`, `GrayText`, `ButtonFace`, `currentColor`) to UI token styles, and added a 1,000 / 10,000 / 50,000 field render-count and latency benchmark.
- Replaced demo-only Tailwind utility classes and `data-cy` attributes in `@aliifsoftware/eav-angular` components with component-owned `.eav-*` CSS rules using `--eav-color-*` variables backed by standard CSS system-color fallbacks and semantic `data-eav-field` / `data-eav-action` attributes.
- Enabled `PrecisionMode.Decimal` on shared invoice monetary fields and across the Edge API (`defaultPrecision: PrecisionMode.Decimal`), React demo, and Angular demo; attached `EavValidation`, request size/array/key limits (`413` / `400`), and cached `SchemaTransform` output with dynamic per-request `invoiceDate` injection in `apps/edge/rules-api`.
- Removed the `window.Cypress` branch and wired real form submit and full field reset flows across the React and Angular invoice demos.

### Fixed

- Moved `useId()` in `@aliifsoftware/eav-react` `EavField` unconditionally before early visibility and custom renderer returns so toggling field visibility preserves hook order and `input.id`, and updated `useEavEngineLifecycle()` so `uiSchemas` is updated only after `engine.compile()` succeeds.
- Ensured `ValidationSummary.ready` returns `false` on an uncompiled engine and made `importState()` async validation cancellation transactional via `TransactionFrameSavepoint.importedState` and `onAfterImportCommit()`, so pre-batch rejections, mid-batch failures, and outer rollbacks never cancel in-flight async checks.
- Added `EngineLifecycleObserver.onAfterSilentCommit()` in `@aliifsoftware/eav-core` so validation-only `PatchMetadata` commits notify `EavValidation.subscribeToValidations()` once with updated results without emitting fake state `ChangeSet`s or duplicating notifications on value-plus-validation patches.
- Fixed `EavCollectionComponent` in `@aliifsoftware/eav-angular` by adding `type="button"` to the empty-state add button, skipping nested `collection` fields inside `addItem()` / `defaultItemValue()`, and computing `currentPage` reactively so Undo, Redo, and `importState()` never leave pagination on an empty out-of-range page.
- Fixed the React invoice demo to display dynamic `taxRate`, submit via `<EavForm>` (`type="submit"` + `onValidSubmit` / `onInvalidSubmit`), and reset customer fields and `discountRate` on `+ New Invoice`; removed non-null assertions in `@aliifsoftware/eav-react`, `DocsPanel.tsx`, and `docs-panel.component.ts`.
- Gated submission and invoice finalization on `ValidationSummary.ready` and active visible blackboard error checks in React `<EavForm>`, `apps/react/invoice-demo`, `apps/angular/invoice-demo`, and `apps/edge/rules-api`.

## [0.1.0-rc.5] - 2026-12-04

### Upgrading from `0.1.0-rc.4`

- `EavEngine` now takes a single `new EavEngine(options?: EngineOptions)` signature. Replace `new EavEngine(undefined, undefined, options)` with `new EavEngine(options)`, and pass custom `blackboard` or `registry` instances inside `EngineOptions`.
- Schemas can no longer define `value` or `rule` on a `collection` field (including inside nested `itemSchema` definitions), and runtime `SetValue`, `Delete`, path-scoped `Reset`, and collection-root `PatchMetadata` with `value` or `rule` require declared non-collection schema paths (`ErrorCode.InvalidCommand`).

### Added

- `TEXT`, `UPPER`, `LOWER`, and `DATE_ADD` built-in functions in `@aliifsoftware/eav-core`, keeping `CONCAT` strictly string-only.
- `EngineLogger` interface and `EngineOptions.logger` (defaulting to `console`, shared with `EavValidation` via `ENGINE_INTERNAL_HOST.getLogger()`), plus `SchemaLintCode.InvalidCollectionField` and `SchemaLintCode.RedundantFieldValue` lint diagnostics.

### Changed

- **BREAKING:** Folded optional `blackboard` and `registry` into `EngineOptions` so `EavEngine` uses a single `new EavEngine(options?: EngineOptions)` constructor across `@aliifsoftware/eav-core`, `@aliifsoftware/eav-angular`, and `@aliifsoftware/eav-react`.
- **BREAKING:** `validateSchemaDefinition()` now rejects `collection` fields (including nested `itemSchema` fields) that also define `value` or `rule` (`ErrorCode.CompileInvalidMetadata`), and `validateCommand()` rejects `SetValue`, `Delete`, and path-scoped `Reset` on undeclared paths and collection roots plus `PatchMetadata` adding `value` or `rule` to a collection root (`ErrorCode.InvalidCommand`).
- Replaced the long command `if/else` chain in `EavEngine.applyCommandWithRecomputation()` with a typed `CommandType` handler table guarded by `Object.hasOwn`, and removed the redundant `switch` wrapper around `Evaluator.nodeEvaluators` with an `Object.hasOwn` guard.
- Added `pnpm run docs:check` to the `test` job in `.github/workflows/ci.yml` and removed all remaining `any` annotations across `packages/*/tests/` and `apps/`.
- `EavValidation` now caches synchronous per-path outcomes in `syncResultCache` with reverse dependency edges across rule dependencies, visibility dependencies, and wildcard collection prefixes so `onBeforeEmit()` recomputes only affected validated paths while bypassing the cache for `pure: false` functions such as `TODAY()`.

### Fixed

- `useEavEngine()` in `@aliifsoftware/eav-react` keeps `useState` pure and guards one-time extension registration and `initialSchema` compilation with a module-level `WeakSet<EavEngine>`, preventing double `plugin.init()` and `plugin.onCompile()` calls under React `<StrictMode>` without adding `useEffect` disposal.
- `EavEngine.preview()` now snapshots and restores `schemaRevision` across structural rollbacks alongside `rowKeySeq`.
- Guarded `importEngineState()` with `Object.hasOwn` and skipped collection roots and prototype keys in `state.values`.
- Isolated `EavValidation` lifecycle observer notifications (`onFieldCompiled`, `onFieldRemoved`, `onSchemaRestored`) from `EavEngine.preview()` and cleared pending validation dirty sets on outermost real transaction rollbacks via `onRollback`.
- Hardened `validatePatchMetadataCommand()` runtime type validation (`rule`, `visibility`, `precision`, `validations`), guarded `applyPatchMetadataCommand()` with `Object.hasOwn`, and deep-cloned `field.value` in `cloneField()`.
- Fixed `ResetScope.Subtree` to match `${path}.` and `${path}[` prefixes while skipping collection roots and absent blackboard entries so container prefixes no longer produce phantom `deletedPaths`.
- Guarded `EavValidation.registerValidator()` against writing `pure: false` validation paths into `syncResultCache`, and switched `useEavHistory()` in `@aliifsoftware/eav-react` from `useMemo` to `useState`.

### Tests

- Added unit tests covering `TEXT`, `UPPER`, `LOWER`, `DATE_ADD`, strict `CONCAT`, collection `value`/`rule` rejection, `RedundantFieldValue` lint warnings, undeclared-path and collection-root `PatchMetadata` command rejections across `dispatch()`, `execute()`, `batch()`, and `preview()`, `preview()` `schemaRevision` preservation, `TODAY()` cache bypass in `EavValidation`, `Object.hasOwn` evaluator node guards, and custom/silent `EngineLogger` behavior.
- Added `fast-check` property invariants for nested parent and child collection `AppendItem`, `RemoveItem`, `SetValue`, forced batch rollbacks, and `exportState()` / `importState()` round-trips in `packages/core/tests/protocol.fast-check.spec.ts`, plus randomized malformed and read-only command boundary checks across `dispatch()`, `execute()`, `batch()`, and `preview()` in `packages/core/tests/protocol-errors.spec.ts`.

## [0.1.0-rc.4] - 2026-12-03

### Added

- `EavEngine.getSchemaRevision()` and `IEavEngine.exportCollectionRows()` in `@aliifsoftware/eav-core`, plus `EavEngineService.getCachedSchema()` in `@aliifsoftware/eav-angular`.
- Scientific notation number literal support (`1e6`, `1E-3`, `2.5e+4`) in `Parser.parseNumberLiteral()` with explicit rejection of malformed exponents (`1e`, `1e+`, `1e2.5`).
- Shared `isRuntimeScopedBinding()` check across `validateSchemaDefinition()` and `lintSchema()` so runtime-only bindings (`$index`, `$item`, `$item.*`, `$parent*.index`) and pre-materialized collection item formulas compile cleanly while unknown `$`-prefixed identifiers and missing `$parent.*` fields are rejected at both compile and lint time.

### Changed

- **BREAKING:** Removed dead `PrecisionMode.Scientific` and `PrecisionEvaluator` from `@aliifsoftware/eav-core`; `PrecisionMode` now consists of `PrecisionMode.Standard` and `PrecisionMode.Decimal`.
- `evaluateWildcardPath()` now propagates the first errored item node (`EvalError` with `dependencyPath` and `dependencyChain`), matching direct identifier lookups rather than silently dropping errored rows from wildcard aggregates.
- Removed the duplicate `hasChanges` check inside `EavEngine.emit()` so `runTransaction()` is the single source of truth for `plugin.afterTransaction` (including value-less `collectionRowsChanged` edits).
- `EavFormService` and `EavFormValidation` in `@aliifsoftware/eav-angular` now reuse `EavEngineService.getCachedSchema()` instead of cloning the full schema on keystrokes and field lookups, and invoke `validateFieldValue()` at most once per field across all expression/custom rules.
- Removed remaining non-null assertions across `state-io.ts`, `parser.ts`, `precision-policy.ts`, `eav-field.component.ts`, and `eav-node.component.ts`, and replaced raw precision string literals with `PrecisionMode`.

### Fixed

- Recursive nested-collection row removal (`collectCollectionRowPaths()` + two-pass `RemoveItem` rollback) now removes and restores materialized descendant fields and nested row keys while preserving `O(|itemSchema|)` performance for flat collections and dynamic wildcard edges for parent-row dependents.
- `EngineHistory` now compares `exportCollectionRows()` against the previous snapshot's `rowKeys` when value, deletion, and error deltas are empty, capturing value-less collection edits without recording duplicate snapshots on metadata-only visibility flips, and `CollectionRowRegistry` preserves/clears empty-`itemSchema` rows across `importState()` and `undo()`.
- `importEngineState()` now prunes excess collections first and resets or deletes non-rule surviving collection row fields absent from `state.values`, while `executeAppendCollectionItem()` preserves schema defaults separately from append overrides.
- Documented `useEavEngine()` subscription cleanup via `useSyncExternalStore` and `WeakMap` storage in `@aliifsoftware/eav-react` (free of `useEffect` disposal so `<StrictMode>` and React 19 `<Activity mode="hidden">` stay safe; callers with `AsyncValidationService` or external-resource plugins dispose them in their own lifecycle hook).

## [0.1.0-rc.3] - 2026-12-03

### Upgrading from `0.1.0-rc.2`

Validation now uses composition instead of subclassing `EavEngine`:

- Replace `const engine = new EavEngineWithValidation(bb, reg, opts)` with `const engine = new EavEngine(bb, reg, opts); const validation = new EavValidation(engine);`.
- Call validation methods (`registerValidator`, `validateField`, `validateAll`, `validatePaths`, `validateSubtree`, `getValidationResults`, `getValidationSummary`, `getFieldSlice`, `subscribeToValidations`) on `validation` instead of `engine`.
- Pass `validation` to `new AsyncValidationService(validation, opts)`.
- In `@aliifsoftware/eav-angular`, `EavEngineService.getEngine()` now returns `EavEngine | null`, and `EavEngineService.getValidation()` returns `EavValidation | null`.
- In `@aliifsoftware/eav-react`, `useEavEngine()` and `EavEngineContext` now expose both `engine` (`EavEngine`) and `validation` (`EavValidation`). Call `api.validation.getValidationSummary()` instead of `api.engine.getValidationSummary()`.
- Direct `SET_VALUE`, `DELETE`, and path-scoped `RESET` commands targeting a computed (rule-bearing) field now throw `EavProtocolError` with `ErrorCode.ReadOnlyComputedField`. Update its inputs or use `PATCH_METADATA` to change or clear the rule.
- Unknown or malformed runtime commands now throw `EavProtocolError` with `ErrorCode.InvalidCommand` instead of being ignored or throwing untyped errors.

### Added

- Composed `EavValidation(engine)` runtime replacing `EavEngineWithValidation`, backed by an internal lifecycle and read-only query seam (`ENGINE_INTERNAL_HOST`) with zero `protected` members on `EavEngine`.
- Opt-in `EngineOptions.defaultPrecision?: PrecisionMode` so financial and currency engines can default every field to `PrecisionMode.Decimal` while allowing per-field overrides.
- Runtime command validation (`ErrorCode.InvalidCommand`) and read-only computed-field write protection (`ErrorCode.ReadOnlyComputedField`) across `dispatch()`, `execute()`, `batch()`, `preview()`, plugin `deriveCommands`, and `TransactionCoordinator.applyCommand()`.
- `EngineOptions` forwarding in both UI adapters: `EAV_ENGINE_OPTIONS`, `provideEavEngineOptions()`, and `EavCompileOptions.engineOptions` in `@aliifsoftware/eav-angular`, plus `UseEavEngineOptions.engineOptions` in `@aliifsoftware/eav-react`.
- `SchemaLintCode.NonDecimalRound` (`NON_DECIMAL_ROUND`) lint warning in `lintSchema(schema, { defaultPrecision })` when `ROUND(...)` is called on a non-decimal rule.
- Randomized `fast-check` property invariants for `exportState()` / `importState()` round-trip idempotence and `preview()` zero-mutation equivalence.
- Public comparison guide (`docs/COMPARISON.md`), `ROADMAP.md`, Linux CI benchmark workflow (`.github/workflows/benchmarks.yml`), automated doc-version sync checks, and minified/gzipped bundle-size reporting in `scripts/verify-release.mjs`.

### Changed

- **BREAKING:** Removed `EavEngineWithValidation` in favor of composing `new EavValidation(engine)`. Updated `AsyncValidationService`, `@aliifsoftware/eav-angular`, `@aliifsoftware/eav-react`, reference apps, and documentation.
- Modularized `packages/core/src/core/engine.ts` by extracting `TransactionFrameManager` (`transaction.ts`), `CollectionRowRegistry` (`collection-runtime.ts`), `VisibilityStateStore` (`visibility-runtime.ts`), scoped context helpers, and state backup helpers (`engine-state-io.ts`).
- Parser EOF errors (such as `a +`) now report `Unexpected end of expression` instead of `Unexpected character: \u0000`.
- Updated `README.md` (fixed version line, added "What this is not", Money and Decimal Precision, Stability Tiers, and dual CJS/ESM packaging notes), `SECURITY.md` (parser depth and untrusted-schema limits), and npm discoverability keywords across all packages.

### Fixed

- `EavValidation` now clones array values before passing them to custom validators and keeps `getFieldSlice()` references stable across `preview()` rollbacks of `PatchMetadata`.
- Fixed lazy `decimalEvaluator` initialization so `PrecisionMode.Decimal` fields declared only inside collection `itemSchema` definitions or added via `AppendItem` / `PatchMetadata` always use `ScaledBigIntDecimalAdapter`.

## [0.1.0-rc.2] - 2026-12-03

### Added

- Incremental `visibilityChanges: Record<string, boolean>` on `ChangeSet` backed by a committed `visibilityCache` and per-transaction `txVisibilityCache` in `@aliifsoftware/eav-core`, evaluating only affected visibility rules in `O(|affected|)` time and notifying subscribers when `HiddenValueBehavior.Preserve` fields toggle visibility without changing stored values.
- Transactional dry-run `EavEngine.preview(commands)` (on `IEavEngine` and `EavEngine`) plus `TransactionConstant.PreviewId`, returning the full projected `ChangeSet` (including `deriveCommands`, `HiddenValueBehavior.Reset` cascades, structural collection commands, and `visibilityChanges`) and rolling back without side effects.
- Scoped validation helpers `validatePaths(paths)` and `validateSubtree(prefix)` on `EavEngineWithValidation`.

### Changed

- Logical `&&` and `||` now short-circuit lazily in `Evaluator` while preserving strict boolean type checks and full static dependency tracking on both operands.
- `EavEngine.applyHiddenResets()` now checks only affected or staged `HiddenValueBehavior.Reset` candidates instead of scanning all reset paths on every transaction.
- `EavEngineWithValidation` now caches parsed validation rule dependencies at compile time and selects `decimalEvaluator` when validating fields or dependencies with `PrecisionMode.Decimal`.
- `AsyncValidationService.invalidateForChangeSet()` cancels pending async checks when a field transitions to hidden in `ChangeSet.visibilityChanges`, and `@aliifsoftware/eav-react` treats non-empty `visibilityChanges` as a store update.

### Fixed

- Fixed `==` and `!=` with `null` in `Evaluator` so comparing `null` against any value returns `true` or `false` as documented instead of failing with `ErrorCode.EvalTypeMismatch`, while keeping non-null cross-type comparisons strict.

## [0.1.0-rc.1] - 2026-12-02

### Added

- Injectable runtime determinism options on `EngineOptions` (`clock`, `timeZone`, `idGenerator`) in `@aliifsoftware/eav-core`, validated at construction with `ErrorCode.InvalidTimeZone` (`EAV_INVALID_TIME_ZONE`), plus exported `TimeZone` (`TimeZone.Utc`) and `DateConstant` constants.
- Optional static purity metadata `pure?: boolean` on `FunctionDefinition`, `EavFunctionRegistration`, and `FunctionRegistrationOptions` (default `true`; built-in `TODAY` marked `pure: false`), wired through `EavEngine.registerFunction()`, `EavEngineService.registerFunction()`, and `useEavEngine()`.
- Static purity inspection in `lintSchema(schema, options?: SchemaLintOptions)` emitting `SchemaLintCode.ImpureFunctionCall` (`IMPURE_FUNCTION_CALL`) warnings across rules, visibility expressions, validations, and nested `collection.itemSchema` definitions (including lazy branches), using `options.registry` or `FunctionRegistry.createWithBuiltins()`.
- Required `IDependencyGraph.getDependents(path)` method backed by incremental static and ref-counted dynamic reverse edges in `DependencyGraph`, and `extractCalledFunctions(ast)` helper.
- Reproducible scale benchmark suite (`packages/core/benchmarks/run-benchmarks.mjs`, `pnpm run benchmark:report`) and measured results in `docs/BENCHMARKS.md` covering 1k to 50k flat graphs, 100 to 5,000 deep chains, 100 to 10,000 collection rows, nested collections, batch vs individual dispatches, and `EngineHistory` checkpoints.
- Structured evaluation diagnostics on `EvalError` (`EvalPhase`, `dependencyPath`, `rowKey`, `dependencyChain`) and zero-overhead opt-in `EngineOptions.onTrace` emitting `EvaluationTraceEvent` (including `visibilityErrors` and wall-clock `durationMs`).
- Shared invoice schema `apps/shared/invoice-schema.ts` consumed by the Angular demo, React demo, and the new Cloudflare Workers + Hono stateless reference API (`apps/edge/rules-api`) with `POST /evaluate`, `POST /explain`, and automated neutral ESM bundle portability tests.
- Non-DOM Angular SSR smoke test (`packages/angular/tests/ssr.spec.ts`) verifying `provideEavEngine()`, `provideEavHistory()`, visibility policies, and undo/redo without browser globals.

### Changed

- `DependencyGraph.getExecutionPlan()` traverses only affected nodes via incremental reverse edges and replaces `queue.shift()` with an index pointer (`O(|affected| + |affectedEdges|)`). `EavEngine.explain()` now queries `dependencyGraph.getDependents(path)` directly instead of scanning all `compiledFields`.
- `EavEngine` pre-indexes `HiddenValueBehavior.Omit` and `HiddenValueBehavior.Reset` paths during `compile()` (kept current across `PatchMetadata`, `AppendItem`, `RemoveItem`), builds scoped dependency evaluation contexts instead of full-blackboard clones per recomputed field, and caches `Omit` visibility checks per evaluation pass.
- Transaction rollback uses two-tier savepoints: touched blackboard value deltas for value-only commands (`SetValue`, `Delete`, `Reset`), lightweight LIFO structural undo deltas for `AppendItem` and `RemoveItem`, and lazy full structural backups for `PatchMetadata` and `restoreCollectionRows()`.
- `extractDependencies()` now traverses `UnaryExpression` nodes cleanly.
- Repositioned `@aliifsoftware/eav-core` documentation (`README.md`, `packages/core/README.md`, `packages/core/package.json`, `API.md`, `DESIGN.md`, `llms.txt`) as a framework-independent, deterministic computation and rules runtime with documented determinism guarantees, numeric precision boundaries, and runtime compatibility matrix.

### Breaking

- `TODAY()` now defaults to `TimeZone.Utc` (`UTC`) instead of the host local time zone so it aligns with `DATE_DIFF()` and never drifts across environments. Browser callers needing local calendar dates should pass `timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone` in `EngineOptions`.
- `EvalError.path` now consistently holds the owning field path matching `ChangeSet.errors[path]`; failing identifier, property, index, or callee references produced by `Evaluator` moved to `EvalError.dependencyPath`.
- `IDependencyGraph` now requires `getDependents(path: string): string[]`.

## [0.1.0-beta.5] - 2026-12-01

### Added

- `provideEavHistory()` in `@aliifsoftware/eav-angular/runtime` for composing form-scoped `EavHistoryService` alongside `provideEavEngine()` and `provideEavFunctions()`.
- Partial Ivy AOT compilation (`ngc` with `compilationMode: "partial"` and `strictTemplates: true`) for `@aliifsoftware/eav-angular` so `dist/runtime.{mjs,js}` emit standard `ɵɵngDeclare*` metadata and `.d.ts` files emit `ɵfac`, `ɵprov`, `ɵcmp`, and `ɵdir` declarations for external Angular 22 AOT consumers.
- Version-agnostic release gate `scripts/verify-release.mjs` (replacing `scripts/verify-beta4-release.mjs`) with lockstep version and dist-tag validation, partial Ivy declaration and linker checks, and framework-light entrypoint checks.

### Changed

- `provideEavEngine()`, `provideEavForm()`, `provideEavHistory()`, and `provideEavFieldRenderers()` use `useFactory` providers so they work in both Angular 22 AOT apps and plain Vitest or Node environments without the Angular Linker plugin.
- `EavFormService.compileSchemaIfChanged()` passes the authoring schema directly to `EavEngineService.compile()` so `engineService.getUiSchema()` and `engineService.resolveUiField()` are populated after `formService.createForm()` without running `SchemaTransform` twice.

### Fixed

- `cloneState()` and `renamePath()` in `@aliifsoftware/eav-core` now preserve and deep-clone `ExportedEngineState.rowKeys` across `applyMigrations()` and move the `rowKeys` bucket when renaming a collection root path.

## [0.1.0-beta.4] - 2026-12-01

### Added

- Nested `batch()` savepoints in `TransactionCoordinator` and `EavEngine` so inner failures roll back only their own savepoint and only the outermost frame commits and emits one `ChangeSet`.
- Core-owned transactional collection row identity (`getCollectionRows()`, `getCollectionRowKey()`, `resolveCollectionPath()`, `removeItemByKey()`) preserved in `EngineStateBackup` and `ExportedEngineState` across rollback, undo, redo, and `importState()`.
- `EavEngine.isEmitting()` and unified `EavProtocolError` throws with canonical `ErrorCode` values across public core lifecycle, compile, transaction, registry, validator, schema transform, state I/O, and migration errors, plus re-entrant and mid-batch guards.
- `roundFixed()` and `roundSignificant()` BigInt-backed decimal precision helpers in `@aliifsoftware/eav-core`.
- Shared `EavFunctionRegistration` and `EavTextResolver` types in `@aliifsoftware/eav-core`, re-exported by `@aliifsoftware/eav-angular/runtime` and `@aliifsoftware/eav-react`.
- Typed `EAV_SCHEMA` (`EavSchema | AuthoringSchema | null`), `EAV_COMPILE_OPTIONS`, and composable Angular DI multi-providers (`provideEavFunctions()`, `provideEavValidators()`, `provideEavPlugins()`, `EAV_FUNCTIONS`, `EAV_VALIDATORS`, `EAV_PLUGINS`) wired before compile in `EavEngineService` / `provideEavEngine()`, plus `registerFunction()`, retained `AuthoringSchema` UI metadata (`getUiSchema()`, `resolveUiField()`), `selectBoolean()`, `selectFieldSlice()`, `getValidationResults()`, `getValidationSummary()`, `collectionRowKeys()` (cached per path with structural equality), `rowKeyAt()`, `fieldPathForRowKey()`, `removeByKey()`, and reactive `EAV_TEXT_RESOLVER` / `provideEavTextResolver()` wired into built-in Angular field and control components.
- `UseEavEngineOptions` (`functions`, `validators`, `plugins`) on React `useEavEngine()` and `<EavForm options={...}>`, `registerFunction()` on `UseEavEngineResult`, and optional `textResolver` (`EavTextResolverContext` / `useEavTextResolver()`) + `hint` rendering across React `<EavForm>`, `<EavField>`, `<EavNode>`, and built-in field primitives.
- `useEavCollection()` hook (with `removeByKey()`), row-keyed `<EavCollection>` with atomic batched `clear()`, stable `EavEngineContext` / `useEavEngineContext()` split from volatile `EavFormContext` for O(1) sibling field isolation inside `<EavForm>`, and field-scoped `getFieldSlice()` subscriptions in `useEavField()`.
- Release hygiene verification script `scripts/verify-beta4-release.mjs`.

### Changed

- `SetValue` and net-unchanged batches suppress no-op emissions and duplicate history checkpoints using structural equality.
- `EngineHistory` clears stacks atomically on schema recompile and updates stacks before `importState()` with full restore on failure.
- `AsyncValidationService` automatically registers with `EavEngineWithValidation`, tracks monotonic per-path epochs, cancels stale checks on commits, undo, redo, compile, and destroy, and notifies validation listeners without emitting state `ChangeSet`s or mutating history.
- `tryInjectOptional()` checks specifically for Angular `NG0203` and rethrows unrelated provider errors.
- `EavHistoryService` uses `computed()` signals, `@Optional()` DI compatibility for Angular AOT, and supports headless construction without an injection context.
- React `useEavEngine()`, `useEavHistory()`, and `useEngineVersion()` remove render-time `ref.current` mutations and redundant detach effects for React 19, React Compiler, and `<StrictMode>` compliance.
- Package manifests adopt `"sideEffects": false` (`["*.css"]` in React), `"publishConfig": { "access": "public", "tag": "beta" }`, `"workspace:^"` core dependency resolution, and Angular 22 `engines.node` alignment (`>=22.22.3`).

### Removed

- `AsyncValidationService.createRaceSafeDispatch()` (superseded by automatic epoch-based invalidation in `EavEngineWithValidation` and `AsyncValidationService`).

## [0.1.0-beta.3] - 2026-11-29

### Added

- `EavEngineService.onCompile(listener)` for observing completed compiles. `EavHistoryService` uses it to reattach and refresh history signals after a recompile.
- `precision/decimal.ts` with shared string and `BigInt` rounding helpers used by both numeric adapters and `ROUND`.
- An `onHide: 'omit'` engine benchmark for measuring recomputation cost with masked fields.
- Exported `MigrationPolicy` and `MigrationPolicyKind` so history migration policies use named constants in Core, React, Angular, and tests.
- `getValidationResults()` for synchronous access to merged synchronous and resolved async validation results.
- Optional `labels` prop on `<EavNode>` for localizing the collection add and remove buttons.
- An isolated temporary directory install check for the packed core tarball in `verify-pack.mjs`.

### Changed

- Decimal arithmetic uses the full `BigInt` range up to `MAX_DECIMAL_MAGNITUDE` of `1e15`. `toScaled()` parses the decimal string instead of multiplying by a float scale, and `fromScaled()` formats before parsing to avoid double rounding.
- `ROUND` uses exact half-away-from-zero string math. `SUM`, `AVG`, and `SUM_IF` accumulate through the active `NumericAdapter` in fixed decimal mode.
- `MIN` and `MAX` accept collection wildcards, skip `null`, and return `null` for all-null sets. `CONTAINS` accepts string haystacks for substring checks.
- Collection item dependencies resolve root scalars only when no sibling or nested item field shadows the name. Append inserts every sibling into the schema before compiling any field.
- `TODAY()` builds the date from local parts instead of UTC.
- Visibility rules use `decimalEvaluator` when the field or a rule dependency has `precision: DECIMAL`.
- `AsyncValidationSource` requires `getResolvedResults()` so adapters can surface cached async failures synchronously.

### Fixed

- Editing a root scalar now recomputes collection item rules and visibility that reference it.
- Decimal values above roughly nine billion no longer raise `EVAL_NUMERIC_OVERFLOW`.
- `ROUND(1.005, 2)` returns `1.01` and `ROUND(35.855, 2)` returns `35.86`.
- `EngineHistory.undo()` and `redo()` no longer corrupt their stacks when a snapshot version mismatch throws.
- Deleting a hidden field with `onHide: 'reset'` inside a transaction no longer resurrects it as `null`.
- Editing a path cancels its in-flight async validation so stale failures do not reach the submit summary.
- `<EavForm>` ignores a second submit while validation or `onValidSubmit` is pending.
- `roundDigits` no longer rounds values below half a scaled unit up, so `ROUND(5, -2)` returns `0`.
- Decimal `SUM`, `AVG`, and `SUM_IF` accumulate in `BigInt` and convert once at the end, so many small values no longer drift on a large base.
- Decimal `SUM_IF` error messages report `array` and `boolean` for non-array sources and non-boolean predicates.

## [0.1.0-beta.2] - 2026-11-29

### Changed

- Packages now publish under the `@aliifsoftware` scope as `@aliifsoftware/eav-core`, `@aliifsoftware/eav-angular`, and `@aliifsoftware/eav-react`.
- `EngineHistory` exposes `subscribe()` and a cached `getSnapshot()`. `EavEngine` exposes `subscribeToCompiles()`.
- React hooks use `useSyncExternalStore` with no leftover fallback effects.

### Added

- Discriminated `FunctionArity` and `FunctionDefinition` types with exported const objects for names, modes, arity kinds, command types, origins, reset modes, and metadata keys.
- Lazy `IF`, `COALESCE`, `SUM_IF`, `COUNT_IF`, `ANY`, and `ALL`. String and date helpers `LEN`, `TRIM`, `MATCH`, `DATE_DIFF`, and `TODAY`.
- Fixed point arithmetic for `DECIMAL` fields through `ScaledBigIntDecimalAdapter`.
- Explicit `onHide` policies, hidden field validation skip, and visibility dependencies in the engine graph.
- `getValidationSummary()` with async validation support, and `onValidSubmit` and `onInvalidSubmit` on `<EavForm>`.
- Ancestor row scopes with `$parent` and `$index` bindings.
- Recursive `<EavNode>`, `useEavHistory`, and Angular `EavHistoryService`.
- Exported `@aliifsoftware/eav-react/styles.css` with `--eav-*` design tokens.
- Machine readable discovery files: `llms.txt`, generated `llms-full.txt`, committed `DESIGN.md`, `CITATION.cff`, `CONTRIBUTING.md`, and `SECURITY.md`. Both demo entry points now carry SEO metadata, canonical URLs, `robots.txt`, and `sitemap.xml`.

### Fixed

- Wildcard edges no longer leak between sibling groups or collection levels.
- Hidden value policies no longer leak through row aliases, compile time resets, or stale visibility state.
- Async validation retains resolved failures until the path is edited and no longer duplicates errors during submit.
- Decimal arithmetic, `ROUND`, `DATE_DIFF`, and precision checks handle edge cases consistently.
- `$parent`, `$parent2`, and nested object dependencies recompute correctly.
- Plugin derivation is bounded and read only observers see pending transaction state.
- Deferred compilation captures the correct history baseline and recompiles preserve history until an explicit migration policy.

### Breaking

- `registerFunction` now takes `(name, arity, evaluate)` only.
- `ROUND` requires two arguments.
- `EavPlugin` uses `ReadonlyEngineView`, `deriveCommands`, and a required `name`. `beforeCommand` and `EngineContext` are removed.
- `<EavForm>` no longer accepts `onSubmit`. Use `onValidSubmit` and optional `onInvalidSubmit`.
- `visibility` rules require `onHide`.
- Numeric inputs commit `null` when cleared. Arithmetic on `null` uses `EVAL_NULL_OPERAND` instead of implicit conversion.

---

## [0.1.0-alpha.0] - 2026-07-30

### Added

#### `@aliifsoftware/eav-core`
- Ternary (`?:`), unary (`-`, `!`), logical (`&&`, `||`), and non-associative comparison (`>`, `<`, `>=`, `<=`, `==`, `!=`) operators in the expression parser and evaluator.
- Built-in functions: `SQRT`, `POWER`, `MOD`, `CEIL`, `FLOOR`, `CONCAT`, `CONTAINS`, and variadic `MIN` / `MAX`.
- `SchemaTransform` and `AuthoringSchema` in `@aliifsoftware/eav-core` so versioned authoring schemas (`{ version, fields }` with `ui` metadata and collection `schemaRef` entries) work across all framework adapters.
- `EavPlugin` lifecycle hooks (`onCompile`, `beforeCommand`, `afterTransaction`) for middleware, logging, and command interception.
- Pluggable named validators on `EavEngineWithValidation` via `registerValidator(name, fn)` alongside built-in `required` and `email` validators and the `value` expression alias.
- Compiled visibility AST evaluation (`evaluateVisibility()`, `isFieldVisible(path)`).
- `explain(path)` diagnostic inspection for field values, rules, dependencies, dependents, visibility, and validations.
- `exportState()` and `importState()` with `schemaVersion` stamping and automatic collection index rehydration.
- `EngineHistory` undo/redo snapshot manager.
- `applyMigrations`, `renamePath`, and `ensureDefault` schema state migration helpers with automatic schema `defaultValue` seeding for newly added fields.
- `lintSchema` static schema analysis.

#### `@aliifsoftware/eav-angular`
- Built on Angular 22 Signal Forms (`@angular/forms/signals`: `form()`, `FieldTree`, `FormRoot`, `FormField`) with standalone components (`EavFormComponent`, `EavNodeComponent`, `EavFieldComponent`, `EavFieldShellComponent`, `EavCollectionComponent`) and declarative `EavVisibilityDirective`.
- Recursive `<eav-node>` renderer and automatic full-schema rendering on `<eav-form [schema]="schema" />` based on node nesting `level`, `type` (`object`, `collection`, leaf controls, `computed`), and visibility rules.
- `EavControlBase` and strongly typed default control components pre-seeded in `EavFieldRegistryService`, extensible or overridable via `provideEavFieldRenderers()`.
- Reactive signal selectors and collection helpers on `EavEngineService` (`selectValue`, `selectNumber`, `selectString`, `collectionIndices`, `clearCollection`, `onStateChange`) and optional `[field]` schema auto-resolution on `<eav-field>` and `<eav-collection>`.
- `provideEavForm()` form-scoped dependency injection factory for multi-form isolation.
- Engine-backed Signal Form `validate()`, `hidden()`, `readonly()`, and `disabled()` rules that re-evaluate cross-field dependencies reactively on every engine state emission.

#### `@aliifsoftware/eav-react`
- `useEavEngine` and `useEavField` hooks with `<StrictMode>`-safe listener retention and validation state exposure.
- `<EavForm>` context provider supporting both flat `EavSchema` and versioned `AuthoringSchema` inputs.
- Pluggable `renderers` map on `<EavForm>` and headless `<EavCollection>` render-prop component.
- React 19 invoice demo application (`apps/react/invoice-demo`) sharing the same authoring schema as the Angular invoice demo (`apps/angular/invoice-demo`).

#### Tooling & CI
- Dual CJS (`.js`) and ESM (`.mjs`) bundle output across `@aliifsoftware/eav-core`, `@aliifsoftware/eav-angular`, and `@aliifsoftware/eav-react`, verified by `scripts/verify-pack.mjs`.
- GitHub Actions CI workflow enforcing typecheck, lint, formatting, unit tests, benchmarks, package builds, tarball verification, and Cypress E2E tests.
- Tag-triggered release workflow for automated npm publishing.

### Fixed
- Preserved field `visibility` rules and named collection `schemaRef` definitions during `SchemaTransform`.
- Removed unused inclusive-min fallback in Angular validation in favor of direct engine validation evaluation.
- Removed orphaned collection item validation states when items are removed via `removeItem`.
- Ensured `EavEngineWithValidation` updates validation state before notifying state subscribers.

---

## [0.0.1] - 2026-04-12

### Added
- Initial `@aliifsoftware/eav-core` computation engine (`EavEngine`), `InMemoryBlackboard`, `TransactionCoordinator`, and `FunctionRegistry` (`ABS`, `MIN`, `MAX`, `ROUND`, `SUM`, `COUNT`, `AVG`, `IF`).
- Recursive descent expression parser and AST evaluator with strict runtime type checking.
- Dependency graph compiler with Tarjan strongly connected components cycle detection, topological execution ordering, and collection wildcard (`[*]`) expansion.
- Transactional command execution (`dispatch`, `batch`, `execute`, `subscribe`) with `STANDARD`, `DECIMAL`, and `SCIENTIFIC` precision modes.
- `EavEngineWithValidation` and `AsyncValidationService` with `AbortController` cancellation and debounce support.
- Initial `@aliifsoftware/eav-angular` schema transformation and path mapping helpers.
- Core unit test and 1,000-field benchmark suite.
