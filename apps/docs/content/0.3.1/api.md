# API reference

The classes, functions, and entry points you will use most.

## Core exports

| Export                                           | Responsibility                                                                                                                                                                                                                                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| WtEngine                                         | Compile schemas, run transactional dispatch/batch/execute/preview/withPreview with nested savepoints and incremental visibilityChanges, manage row-keyed collections, and inspect state                                                                                                    |
| WtValidation                                     | Register rules with registerValidators(), record rejected edits with setDraft(), check indexed ValidationQuery scopes, project staged validation with withPreview(), and read merged results via getFieldSlice(), getValidationStatus(), getValidationSummary() or withValidationSummary() |
| toStructuredData / importStructuredData          | Project committed values as frozen domain JSON and import replace or patch documents atomically                                                                                                                                                                                            |
| checkPattern / testPattern                       | Validate and execute bounded Thompson NFA patterns shared with MATCH                                                                                                                                                                                                                       |
| WtProtocolError                                  | Typed protocol error thrown with a documented ErrorCode                                                                                                                                                                                                                                    |
| Evaluator / PrecisionPolicy                      | Evaluate parsed expressions with Standard or exact Decimal arithmetic and check precision across arithmetic chains                                                                                                                                                                         |
| canonicalDecimal / DecimalOptions / DecimalError | Normalize decimal strings, configure arithmetic limits and identify failures                                                                                                                                                                                                               |
| parseNumericDraft / normalizeNumericText         | Classify draft edits and normalize localized digits and separators                                                                                                                                                                                                                         |
| migrateLegacyDecimalState                        | Upgrade numeric Decimal inputs in a copied snapshot before import                                                                                                                                                                                                                          |
| @welltaut/core/adapter                           | Committed AdapterSnapshot subscriptions (getAdapterSnapshot, subscribeAdapter), draft/reset hooks, rule membership, and history helpers for framework integrations                                                                                                                         |
| roundFixed / roundSignificant / RoundingMode     | Deterministic BigInt decimal and significant-figure rounding helpers                                                                                                                                                                                                                       |
| SchemaTransform                                  | Convert an authoring schema into core and UI schemas                                                                                                                                                                                                                                       |
| EngineHistory                                    | Undo and redo compact value deltas and runtime declarations, preserve row keys and upgrade history with migrate(policy, recompile?)                                                                                                                                                        |
| AsyncValidationService                           | Auto-registered debounced async validators with AbortController cancellation and epoch invalidation                                                                                                                                                                                        |
| lintSchema                                       | Static schema analysis with a list of issues                                                                                                                                                                                                                                               |
| applyMigrations / renamePath / ensureDefault     | State migration helpers                                                                                                                                                                                                                                                                    |

## Angular entry points

- Services: WtEngineService, WtFormService, WtHistoryService (supports headless new WtHistoryService(engineService)), WtFieldRegistryService.
- Use WtHistoryService.migrate(policy, recompile?) to upgrade checkpoints. Read visibility failures through WtFormService.hasError() and getErrors().
- Engine helpers: withPreview(), moveItemByKey(), registerFunction(), getUiSchema(), resolveUiField(), selectBoolean(), selectFieldSlice(), selectValidationStatus(), getValidationSummary(), withValidationSummary(), collectionRowKeys(path, order?), rowKeyAt(), fieldPathForRowKey(), removeByKey(), clearCollection().
- Components and directives: WtFormComponent, WtNodeComponent, WtFieldComponent, WtFieldShellComponent, WtCollectionComponent, WtVisibilityDirective.
- Providers and tokens: provideWtForm(), provideWtEngine(schema, options), provideWtEngineOptions(engineOptions), provideWtHistory(), provideWtFunctions(), provideWtValidators(), provideWtPlugins(), provideWtTextResolver(), WT_SCHEMA, WT_COMPILE_OPTIONS, WT_ENGINE_OPTIONS, WT_FUNCTIONS, WT_VALIDATORS, WT_PLUGINS, WT_TEXT_RESOLVER, provideWtFieldRenderers().

| Entry point                        | Contents                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| @welltaut/angular                  | Schema transform types and re-exports                                            |
| @welltaut/angular/runtime          | Services, createWtNumericEditor(), history, components, directives and providers |
| @welltaut/angular/schema-transform | SchemaTransform on its own                                                       |

## React exports

- Hooks: useWtEngine, useWtField, useWtCollection, useWtHistory, useWtValidationStatus, useEngineVersion, subscribeEngine, getEngineSnapshot.
- Components and contexts: WtForm, WtField, WtCollection, WtNode, WtEngineContext, useWtEngineContext, WtTextResolverContext, useWtTextResolver, WtFormContext, useWtFormContext.
- Types: WtFunctionRegistration, WtPluginFactory, WtPluginInput, WtTextResolver, UseWtEngineOptions, WtEngineContextValue, UseWtEngineResult, UseWtFieldResult, UseWtCollectionResult, WtCollectionRow, UseWtHistoryResult, WtFieldProps, WtCollectionProps, WtCollectionRenderProps, WtNodeProps, WtNodeLabels, WtCustomFieldRendererProps.

## Built-in functions

| Function                          | Arity   | Purpose                                                                                              |
| --------------------------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| ABS                               | 1       | Absolute value                                                                                       |
| MIN / MAX                         | 1+      | Minimum or maximum, including collection wildcards                                                   |
| ROUND                             | 2 to 3  | Round at an explicit scale. Decimal rules accept an optional rounding mode                           |
| DECIMAL                           | 1       | Interpret decimal text within an exact rule                                                          |
| TO_NUMBER                         | 1       | Explicitly convert an exact decimal value to a JavaScript number                                     |
| SUM / COUNT / AVG                 | 1+      | Aggregate arguments or a collection wildcard                                                         |
| IF                                | 3       | Lazy conditional branch                                                                              |
| COALESCE / IS_NULL                | 1+ / 1  | First non-null value and null check                                                                  |
| SUM_IF / COUNT_IF / ANY / ALL     | 2 or 3  | Filtered aggregates binding $item over arrays                                                        |
| TEXT / UPPER / LOWER              | 1       | Explicit scalar-to-string conversion and case mapping                                                |
| LEN / TRIM / MATCH                | 1, 1, 2 | String length, trimming, and regular expression match                                                |
| DATE_DIFF / DATE_ADD / TODAY      | 2, 2, 0 | UTC ISO date difference, day addition, and ISO date for today from the configured clock and timeZone |
| SQRT / POWER / MOD / CEIL / FLOOR | 1 or 2  | Standard math operations                                                                             |
| CONCAT / CONTAINS                 | 1+ / 2  | String concatenation and substring or array membership                                               |

## Error codes

| Code                             | Meaning                                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| COMPILE_INVALID_SYNTAX           | Expression syntax error during compilation                                                     |
| COMPILE_CYCLE_DETECTED           | Circular dependency between rules                                                              |
| COMPILE_UNDEFINED_IDENTIFIER     | Rule references an unknown field path                                                          |
| COMPILE_INVALID_METADATA         | Invalid collection metadata, schema reference, field key, or PATCH_METADATA payload            |
| EVAL_UNDEFINED_RUNTIME_VALUE     | Referenced path has no value at evaluation time                                                |
| EVAL_TYPE_MISMATCH               | Operand or argument type mismatch                                                              |
| EVAL_DIVISION_BY_ZERO            | Division or modulo by zero                                                                     |
| EVAL_NULL_ACCESS                 | Member or index access attempted on null                                                       |
| EVAL_OUT_OF_BOUNDS               | Array index is outside collection or array bounds                                              |
| EVAL_UNKNOWN_FUNCTION            | Function not found in the registry                                                             |
| EVAL_INVALID_ARGUMENTS           | Invalid argument count passed to a function                                                    |
| EVAL_INVALID_ARGUMENT            | Built-in received a domain-invalid value                                                       |
| EVAL_NULL_OPERAND                | Numeric operator or ordered comparison received null                                           |
| EVAL_NUMERIC_OVERFLOW            | Evaluation produced NaN or Infinity                                                            |
| PARSE_MAX_DEPTH_EXCEEDED         | Expression nesting exceeded MAX_EXPRESSION_DEPTH                                               |
| MAX_DERIVATION_PASSES_EXCEEDED   | Plugin deriveCommands exceeded 10 passes                                                       |
| REENTRANT_TRANSACTION            | Forbidden mutation during emit(), or re-entrant dispatch() exceeded max queue depth            |
| HISTORY_SCHEMA_VERSION_MISMATCH  | Undo or redo hit a snapshot from another schema version                                        |
| WT_UNDO_INSIDE_BATCH             | EngineHistory.undo() called while a batch() was open                                           |
| WT_REDO_INSIDE_BATCH             | EngineHistory.redo() called while a batch() was open                                           |
| WT_RECOMPILE_INSIDE_BATCH        | WtEngine.compile() called while a batch() was open                                             |
| WT_ENGINE_NOT_COMPILED           | Engine or history operation called before compile()                                            |
| WT_UNSUPPORTED_STATE_VERSION     | importState() received an unsupported snapshot version                                         |
| WT_SCHEMA_VERSION_MISMATCH       | importState() received a mismatched defined schemaVersion without allowSchemaVersionMismatch   |
| WT_TRANSACTION_ALREADY_ACTIVE    | Transaction begin() called while already active                                                |
| WT_NO_ACTIVE_TRANSACTION         | Transaction operation called without an active transaction                                     |
| WT_READONLY_BLACKBOARD           | Direct mutation attempted on read-only public blackboard                                       |
| WT_COLLECTION_LIMIT_EXCEEDED     | Collection row count or sparse index exceeded EngineLimit / EngineOptions bounds               |
| WT_MAX_DERIVED_COMMANDS_EXCEEDED | Cumulative plugin deriveCommands() emissions exceeded maxDerivedCommands in one transaction    |
| WT_REGISTRY_FROZEN               | Function registration attempted after compile()                                                |
| WT_DUPLICATE_FUNCTION            | Function name was registered more than once                                                    |
| WT_INVALID_VALIDATOR_NAME        | Validator registered with an empty name                                                        |
| WT_MIGRATION_ERROR               | Invalid migration steps, target field path or legacy Decimal input                             |
| WT_INVALID_SCHEMA_VERSION        | Authoring schema version is missing or blank                                                   |
| WT_INVALID_TIME_ZONE             | Invalid IANA time zone passed in EngineOptions.timeZone                                        |
| WT_INVALID_COMMAND               | Invalid command path, payload, value or imported state structure                               |
| WT_PREVIEW_VALIDATOR             | Staged custom validator threw, returned a thenable, or accessed the live engine during preview |
| WT_READONLY_COMPUTED_FIELD       | Attempted to write or mutate a rule-bearing computed field                                     |

## Full reference

The repository API document is the source of truth for every signature and type. It is updated with each release.

- [API.md on GitHub](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/API.md) Complete signatures, types, and error codes.
- [Changelog](https://github.com/Aliif-Software/welltaut/blob/v0.3.1/CHANGELOG.md) Changes in each published version.
