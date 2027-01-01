# WellTaut SDK compatibility audit

The [reproduction script](sdk-parity-audit.mjs) covers 50 regression scenarios in 57 checks. The tests target public JavaScript behavior, including state changes that can leave a document inconsistent. The tables describe the failures observed at `b58e054` before the fixes. Related symptoms share a row. The previously identified constructor trap is outside the 50 scenarios.

## Run locally

From the repository root with the SDK build prerequisites installed, run

```sh
pnpm run build:blood
node conformance/sdk-parity-audit.mjs
node conformance/sdk-parity-audit.mjs --browser
```

Both commands print one JSON object per check. Add `--check` to exit with status 1 when differences remain. The SDK consumer suite runs both commands with `--check --quiet` to print only mismatches. The browser mode loads the browser distribution under Node. It does not exercise browser networking or rendering. The Node run also injects a synthetic trap into an isolated session to check recovery.

The comparison uses the [0.3.1 TypeScript implementation](../packages/core/src/index.ts) and the built Blood SDK. The [binding guide](../bindings/typescript/README.md) targets that API. Check IDs 56 and 57 use explicit recovery expectations. The other checks follow the TypeScript reference, including cases where the API leaves the choice open.

## State and API regressions

These cases cover the [public API](../API.md), snapshot round trips, transaction consistency and recovery.

| Checks | Failure observed                                                                                                                                                                                                   | Implementation                              |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| 30     | A V1 snapshot contains stale row keys for scalar x. Import succeeds. The V2 export lists x as a container and fails reimport with WT_INVALID_COMMAND. Reject or discard stale keys before publishing the document. | core/import_rows.blood                      |
| 41     | Compile, destroy, inspect the function registry, then compile a new scalar document. Reading the new schema throws WT_ENGINE_NOT_COMPILED.                                                                         | engine.mts, scalar promotion                |
| 54, 55 | Dispatch changes x from 1 to 2. A function reading x through explain still sees 1. The engine reports no active transaction and commits x = 2 alongside y = 1.                                                     | transactions.mts and functions.mts          |
| 19     | A formula introduced by PATCH_METADATA cannot find F in the injected registry. The output is missing instead of 42. The same lookup also affects visibility and validation rules.                                  | engine.mts, FunctionHost.resolve            |
| 16, 46 | A custom lazy callback loses the decimal flag and precision policy. One expression fails instead of returning 2.5. Another returns 3 despite a policy forbidding mixed precisions.                                 | expressions.mts, invokeLazy                 |
| 11     | An explicitly empty registry still allows ABS. A supplied registry should override the default set.                                                                                                                | functions.mts and core/host_functions.blood |
| 20     | A registry view exposes the unwrapped callback. Its direct invocation mutates the caller's array and returns the bare number 2 instead of an EvalResult.                                                           | functions.mts, FunctionHost.register        |
| 49     | A dispatch inside plugin.init reaches that plugin's afterTransaction before init returns. The documented order stores the plugin after init.                                                                       | plugins.mts, register                       |
| 48     | A plugin recompiling from onDestroy leaves isCompiled true as disposal completes.                                                                                                                                  | engine.mts, destroy                         |
| 27     | An array supplied as collection.itemSchema is silently converted to an empty declaration map.                                                                                                                      | schema-input.mts, prepareSchema             |
| 32     | validateField reports a missing field as valid while getFieldSlice reports it as unavailable and invalid.                                                                                                          | validation.mts, readFieldSlice              |
| 1      | The exported WtProtocolError constructor interprets the message as a path and the details object as a string. The reason is lost.                                                                                  | errors.mts and helpers.ts                   |
| 51     | An observer throws without a configured logger. The default console error report never arrives.                                                                                                                    | engine-events.mts, constructor              |
| 53     | Two unchanged getValidationState reads return separate objects despite the per-field caching contract.                                                                                                             | validation.mts, getValidationState          |
| 56     | After a session trap the wrapper reports isCompiled even though further session operations fail.                                                                                                                   | calculate.mts and engine.mts                |
| 57     | After warming lintSchema, a trap on a different session sharing its instance makes the next independent lint call fail. The linter keeps its retired session until that call.                                      | lint.mts, shared session                    |

## Additional parity regressions

| Checks  | Observed difference from the reference                                                                                                                                                                |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2       | TEXT formats 0.000001 as 1e-6. This changes text comparisons and exports.                                                                                                                             |
| 3, 4, 6 | Reconstructing expressions from copied or manually built syntax trees changes a NUL to the five characters u0000, resolves a variable named true as a boolean, or loses the original depth allowance. |
| 5       | Changing the parsed operator in 1+2 to multiplication still returns 3. Check whether cached source overrides the edited tree.                                                                         |
| 10      | Propagating an error cell loses its dependency path and original chain.                                                                                                                               |
| 12      | A skipped IF branch containing TODAY still calls the supplied clock.                                                                                                                                  |
| 13      | Calling TODAY directly ignores the supplied date formatter.                                                                                                                                           |
| 14      | An eager callback cannot read the supplied UTC runtime setting.                                                                                                                                       |
| 15      | Returning a custom diagnostic from a callback drops its dependencyPath.                                                                                                                               |
| 17      | A lazy engine callback can see x in scope even though it has no dependency on x.                                                                                                                      |
| 18      | A direct IF call returns 1 despite a supplied evaluator returning 42.                                                                                                                                 |
| 21, 22  | Destroy leaves schema version v1 visible and fails to invalidate the schema revision.                                                                                                                 |
| 23      | Recompiling after destroy loses a previously registered function. Its result disappears.                                                                                                              |
| 24      | The initial empty blackboard snapshot is mutable.                                                                                                                                                     |
| 29      | Evaluating x.y on a scalar with unresolved dependencies enabled blames x as undefined. The reference identifies y as the failed member.                                                               |
| 36      | An invalid default suppresses independent rule syntax and unused calculation diagnostics.                                                                                                             |
| 37      | An invalid MATCH pattern hides the missing dependency in the same expression.                                                                                                                         |
| 38      | An unknown dependency prevents reporting that the calculated field is unused.                                                                                                                         |
| 42      | Removing a nonexistent row advances the schema revision by one.                                                                                                                                       |
| 45      | Evaluating one literal calls the mixed precision policy twice. The reference never calls it.                                                                                                          |
| 52      | Before compilation, both the validation status and its results array are mutable.                                                                                                                     |

## Compatibility decisions

For these 14 cases the SDK follows the reference within the limits below.

| Checks | Behavior covered                                                                                                                          |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 7      | A positive integer above 512 is accepted. Actual recursive parsing retains the portable depth limit of 512.                               |
| 8      | Fractional operator precedence is supported.                                                                                              |
| 9      | A numeric keyword literal has no raw numeric token.                                                                                       |
| 25     | A decimal default reads back in canonical form.                                                                                           |
| 26     | An explicit false group flag survives schema reads.                                                                                       |
| 28     | Additional authoring properties such as label are ignored at the portable boundary. They are not persisted in the returned engine schema. |
| 31     | Appending to a row path reports COMPILE_INVALID_METADATA.                                                                                 |
| 33     | Field slices read the committed value during a batch.                                                                                     |
| 34, 35 | Before compilation, candidate validation returns an empty valid result and requested paths appear in status. The status remains unready.  |
| 39, 40 | Invalid precision and non-string rules produce INVALID_PRECISION and EMPTY_RULE respectively.                                             |
| 43     | Resetting a field at its default refreshes dependent calculations.                                                                        |
| 44     | Importing an unchanged snapshot reuses unaffected calculations.                                                                           |
| 47     | Plugin teardown sees the last compiled document after batch dispatchers expire.                                                           |
| 50     | An imperative dispatch during derivation uses a nested savepoint with depth and command limits.                                           |

## Upgrade comparison

I ran the same Node script against commit `4e578df` built with Blood 0.0.25 and `b58e054` built with Blood 0.0.30. Checks 1–56 produced identical observations on both builds. Check 57 passed on the earlier build and failed on the upgraded one. The browser distribution on the upgraded build matched the Node distribution on all 55 reference comparisons.

Check 57 warms the lint cache, injects a WebAssembly.RuntimeError during another session's explain call, disables injection and calls lintSchema again. The original upgraded host retired the shared instance while leaving a cached lint session attached. The linter now replaces that session before the next call. The earlier host did not retire the instance on this injected error. The comparison isolates a change in host recovery behavior and does not establish a compiler defect or how often real traps occur.

The cases were selected after exploratory testing. Their counts describe only these reproductions. A passing row reports `"differs":false`.
