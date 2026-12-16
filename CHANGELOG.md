# Changelog

Notable changes to WellTaut, with upgrade notes for breaking changes.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Breaking changes and upgrade notes

- Removed the 0.1 `NumericAdapter`, `ScaledBigIntDecimalAdapter`, `Ieee754Adapter` and
  `NumericMode` exports. Use `new Evaluator(registry, precisionContext?, runtime?, decimal?)`.
  Omit the fourth argument for Standard arithmetic or pass `DecimalOptions` for exact
  Decimal results as canonical strings. Use `ROUND` for an explicit scale.
- Removed `EngineLimit.ScaledDecimalPlaces` and `EngineLimit.MaxDecimalMagnitude`.
  Configure the exact arithmetic limits and division scale through `DecimalOptions`.
- Removed `MemberExpressionNode.optional`. Member access has no optional chaining flag.
  Parser and schema transform errors for negative or dynamic indices and invalid authoring
  keys no longer include the phrase `in v0.1`. Match error codes where possible.
- Import `FieldDraftChange`, `subscribeToDraftChanges`, `subscribeToEditReset` and
  `hasValidationRule` from `@welltaut/core/adapter`. Pass the validation instance first.
  Replace `history.rebindOwnedEngine` and `history.migrateToEngine` with `rebindOwnedHistory`
  and `migrateHistoryToEngine` from that entry point, passing history first.
  Validation status notification and Angular edit reset observation are private.
- Custom `IWtEngine` implementations must implement `isComputedField` and
  `updateRuntimeCallbacks`. Use `WtValidation.registerValidators(entries)` to install
  multiple callbacks atomically.

### Fixed

- Strict precision checks now reject mixed numeric operands through chained arithmetic,
  unary negation and ternary branches. `WtEngine` still promotes by default.
- History migrations preserve undo and redo when a framework replaces its engine and
  resubscribes during recompilation. If the callback throws after the swap, adapters
  can retry the migration before the next recorded edit.

## Releases

- [0.2.0-beta.2](docs/changelog/0.2.0-beta.2.md) (2026-12-15). History recovery, sparse row validation, Decimal migration, and MATCH hardening.
- [0.2.0-beta.1](docs/changelog/0.2.0-beta.1.md) (2026-12-11). Snapshot migration, undo and redo, indexed rules, and React form restoration.
- [0.2.0-alpha.3](docs/changelog/0.2.0-alpha.3.md) (2026-12-09). Submit correctness, compact history, and resumable releases.
- [0.2.0-alpha.2](docs/changelog/0.2.0-alpha.2.md) (2026-12-07). Numeric draft API and text-backed editors.
- [0.2.0-alpha.1](docs/changelog/0.2.0-alpha.1.md) (2026-12-07). Exact decimal strings and snapshot migration.
- [0.1.0](docs/changelog/0.1.0.md) (2026-12-06). First stable release.
- [0.1.0-rc.8](docs/changelog/0.1.0-rc.8.md) (2026-12-05)
- [0.1.0-rc.7](docs/changelog/0.1.0-rc.7.md) (2026-12-05). Package rename from `@aliifsoftware/eav-*` to WellTaut.
- [0.1.0-rc.6](docs/changelog/0.1.0-rc.6.md) (2026-12-05)
- [0.1.0-rc.5](docs/changelog/0.1.0-rc.5.md) (2026-12-04)
- [0.1.0-rc.4](docs/changelog/0.1.0-rc.4.md) (2026-12-03)
- [0.1.0-rc.3](docs/changelog/0.1.0-rc.3.md) (2026-12-03)
- [0.1.0-rc.2](docs/changelog/0.1.0-rc.2.md) (2026-12-03)
- [0.1.0-rc.1](docs/changelog/0.1.0-rc.1.md) (2026-12-02)
- [0.1.0-beta.5](docs/changelog/0.1.0-beta.5.md) (2026-12-01)
- [0.1.0-beta.4](docs/changelog/0.1.0-beta.4.md) (2026-12-01)
- [0.1.0-beta.3](docs/changelog/0.1.0-beta.3.md) (2026-11-29)
- [0.1.0-beta.2](docs/changelog/0.1.0-beta.2.md) (2026-11-29)
- [0.1.0-alpha.0](docs/changelog/0.1.0-alpha.0.md) (2026-07-30)
- [0.0.1](docs/changelog/0.0.1.md) (2026-04-12)
