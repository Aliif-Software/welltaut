# WellTaut SDK compatibility audit, second pass

At `361400f`, all 50 selected probes produced different observations in the [TypeScript reference](../packages/core/src/index.ts) and the built Blood SDK. The Node and browser bundles produced identical results under Node 24.22.1. The [first audit](sdk-parity-audit.md) still passed all 57 Node checks and 55 browser bundle checks.

The tables below preserve the observations **before the fixes**. The 50 probes now run in the SDK consumer suite alongside [direct correctness assertions](sdk-correctness.mjs). The direct checks cover decimal projections over sparse rows, rollback after a partial blackboard write, import with and without tracing, preview isolation, validation cache invalidation, nested command limits and independent lint errors.

## Behavior after the fixes

- Lazy functions receive row-local names, position aliases and projected values with their decimal metadata. Eager callbacks receive decimal arguments rounded using the configured policy.
- Each evaluated `TODAY()` call requests a date. Unused branches, string literals, dormant templates and constant validation rules do not sample the date.
- Command transactions stage writes to an injected blackboard before committing native state. If a write fails, the binding restores affected entries and discards the stage. A board that rejects restoration as well raises an aggregate error. Direct external board edits can be read through `explain` and `getBlackboard`. Use engine commands to trigger dependency updates.
- Trace collection preserves computed values on snapshot import. Nested commands in derivation use savepoints and share the transaction's derivation limits.
- Field validation reuses committed pure results, excludes staged reads from the cache and distinguishes callback failures from rule rejections.
- The linter retains valid dependencies when a sibling is missing and reports independent cycles even when another rule fails to parse.

## Reproduce

From the repository root, run the [second audit](sdk-parity-audit-2.mjs) after building the SDK.

```sh
pnpm run build:blood
node conformance/sdk-parity-audit-2.mjs
node conformance/sdk-parity-audit-2.mjs --browser
node conformance/sdk-correctness.mjs
node conformance/sdk-correctness.mjs --browser
```

The parity audit prints one JSON record per probe. Add `--quiet` to show only mismatches and `--check` to exit with status 1 while any remain. Browser mode loads the distribution under Node without exercising a browser.

## Observations

Quoted numbers are strings. Case 20 shows [write rejected, board value, engine value], case 24 shows [trace off, trace on], and case 33 shows [calls, valid]. In case 3, −1 marks an absent index. Clock probes 16–18 and cache probe 34 count calls.

### Functions and values

| ID  | Reference behavior                                                  | TypeScript           | Blood SDK                                |
| --- | ------------------------------------------------------------------- | -------------------- | ---------------------------------------- |
| 1   | Wildcard values passed through a lazy identity reach SUM            | `1`                  | `0`                                      |
| 2   | A row argument can be evaluated in a replacement scope              | `4`                  | `"EVAL_UNDEFINED_RUNTIME_VALUE"`         |
| 3   | Row callbacks see the item index alias                              | `0`                  | `-1`                                     |
| 4   | Position binding keeps its identifier node in a lazy call           | `"Identifier"`       | `"Literal"`                              |
| 5   | Supplying scale alone keeps lazy standard arithmetic numeric        | `0.3333333333333333` | `"0.33"`                                 |
| 6   | Lazy arguments inherit decimal field precision with default options | `"1"`                | `1`                                      |
| 7   | Eager arguments respect division scale in decimal fields            | `"0.33"`             | `"0.3333333333333333333333333333333333"` |
| 8   | An ABS descriptor registered as DECIMAL keeps ABS semantics         | `1`                  | `"EVAL_TYPE_MISMATCH"`                   |
| 9   | A COALESCE alias can reach a nested custom function                 | `42`                 | `"EVAL_UNKNOWN_FUNCTION"`                |
| 10  | Reading one identifier bypasses binary precision negotiation        | `1`                  | throws `Error`                           |
| 11  | TEXT keeps the sign of a positive exponent                          | `"1e+21"`            | `"1e21"`                                 |
| 12  | Numeric scope entries with a decimal flag stay readable             | `1`                  | `"EVAL_TYPE_MISMATCH"`                   |
| 13  | Unknown function diagnostics identify the missing function          | `"ABS"`              | `undefined`                              |
| 14  | Callback errors retain origin and dependency chain                  | `["mine", ["a"]]`    | `<undefined>`, `<undefined>`             |

### Clock

| ID  | Reference behavior                                            | TypeScript | Blood SDK |
| --- | ------------------------------------------------------------- | ---------- | --------- |
| 15  | Two TODAY calls can observe a date rollover                   | `false`    | `true`    |
| 16  | A quoted TODAY string needs no clock read                     | `0`        | `1`       |
| 17  | An empty collection with a dated template needs no clock read | `0`        | `1`       |
| 18  | Constant validation needs no clock read                       | `0`        | `1`       |

### State and commands

| ID  | Reference behavior                                                 | TypeScript                  | Blood SDK                      |
| --- | ------------------------------------------------------------------ | --------------------------- | ------------------------------ |
| 19  | Explanation reflects writes to the injected blackboard             | `42`                        | `1`                            |
| 20  | A rejected blackboard write leaves the engine and board consistent | `[true, 1, 1]`              | `[false, 1, 2]`                |
| 21  | Destroy preserves the compiled function registration lock          | throws `WT_REGISTRY_FROZEN` | `true`                         |
| 22  | execute inside command derivation applies the nested edit          | `3`                         | throws `REENTRANT_TRANSACTION` |
| 23  | Patching the existing default reevaluates impure dependents        | `2`                         | `1`                            |
| 24  | Enabling trace leaves imported computed values unchanged           | `[1, 1]`                    | `[1, 2]`                       |
| 25  | Append trace includes the initialized row field                    | `xs`, `xs[0].x`             | `xs`                           |
| 26  | Implicit row creation and metadata edit each advance revision      | `2`                         | `1`                            |
| 27  | Replacement import reports deleted rows from last to first         | `xs[1].x`, `xs[0].x`        | `xs[0].x`, `xs[1].x`           |
| 28  | Adding a rule preserves the normalized decimal default             | `"1.2"`                     | `"1.20"`                       |

### Validation

| ID  | Reference behavior                                          | TypeScript                                             | Blood SDK                       |
| --- | ----------------------------------------------------------- | ------------------------------------------------------ | ------------------------------- |
| 29  | Precompile field validation returns a neutral result        | `true`                                                 | throws `WT_ENGINE_NOT_COMPILED` |
| 30  | Destroyed validation service returns no requested results   | `0`                                                    | `1`                             |
| 31  | Preview projection permits validation of the staged field   | `true`                                                 | throws `WT_INVALID_COMMAND`     |
| 32  | Later destroy hooks observe validation teardown             | `false`                                                | `true`                          |
| 33  | validateAll runs an impure rule once per field              | `[1, true]`                                            | `[2, false]`                    |
| 34  | Status uses the cached pure field validation                | `0`                                                    | `1`                             |
| 35  | A throwing validation function reports an execution failure | `"Validation rule \"F(x)\" threw an unexpected error"` | `"bad"`                         |
| 36  | Status reflects a completed async rejection before compile  | `false`                                                | `true`                          |
| 37  | Field slices omit validation until compile                  | `false`                                                | `true`                          |

### Linting

| ID  | Reference behavior                                           | TypeScript                                                          | Blood SDK                                                    |
| --- | ------------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------ |
| 38  | Both missing operands receive diagnostics                    | `UNDEFINED_DEPENDENCY`, `UNDEFINED_DEPENDENCY`, `UNUSED_COMPUTED`   | `UNDEFINED_DEPENDENCY`, `UNUSED_COMPUTED`                    |
| 39  | A missing operand does not hide usage of its sibling         | `UNDEFINED_DEPENDENCY`, `UNUSED_COMPUTED`                           | `UNDEFINED_DEPENDENCY`, `UNUSED_COMPUTED`, `UNUSED_COMPUTED` |
| 40  | Disjoint self cycles are both reported                       | `CYCLE_DETECTED`, `CYCLE_DETECTED`                                  | `CYCLE_DETECTED`                                             |
| 41  | A syntax error leaves an unrelated cycle visible             | `CYCLE_DETECTED`, `INVALID_RULE_SYNTAX`, `UNUSED_COMPUTED`          | `INVALID_RULE_SYNTAX`, `UNUSED_COMPUTED`                     |
| 42  | An empty rule is excluded from unused computations           | `EMPTY_RULE`                                                        | `EMPTY_RULE`, `UNUSED_COMPUTED`                              |
| 43  | Invalid precision leaves a sibling syntax diagnostic visible | `INVALID_PRECISION`, `INVALID_RULE_SYNTAX`, `UNUSED_COMPUTED`       | `INVALID_PRECISION`                                          |
| 44  | An invalid default can still be redundant                    | `INVALID_DEFAULT_VALUE`, `REDUNDANT_FIELD_VALUE`, `UNUSED_COMPUTED` | `INVALID_DEFAULT_VALUE`, `UNUSED_COMPUTED`                   |
| 45  | A null item schema gets a collection diagnostic              | `INVALID_COLLECTION_FIELD`                                          | `INVALID_FIELD_METADATA`                                     |
| 46  | Invalid visibility reports the rule problem                  | `EMPTY_VISIBILITY`                                                  | `INVALID_VISIBILITY_BEHAVIOR`                                |

### Schema and dependencies

| ID  | Reference behavior                                             | TypeScript                            | Blood SDK                        |
| --- | -------------------------------------------------------------- | ------------------------------------- | -------------------------------- |
| 47  | Group paths cannot be indexed as collections                   | throws `COMPILE_UNDEFINED_IDENTIFIER` | `true`                           |
| 48  | An indexed dependency retains its collection root after append | `xs[0].x`, `xs`                       | `xs[0].x`                        |
| 49  | Member access on a scalar array element reports null access    | `"EVAL_NULL_ACCESS"`                  | `"EVAL_UNDEFINED_RUNTIME_VALUE"` |
| 50  | Unresolved indexed dependencies include the exact path         | `x[0]`, `x`                           | `x`                              |
