# Security Policy

Use GitHub Security Advisories to report a vulnerability privately. Do not open a public issue for
an unpatched security problem.

Include the affected package and version, reproduction steps, impact, and any suggested mitigation.
You should receive an acknowledgement after triage.

The supported stable version is `0.2.0`.
We release fixes in a new version and record them in `CHANGELOG.md`.

## Parser Limits and Untrusted Schemas

`@welltaut/core` parses expressions into an AST without `eval` or the `Function`
constructor, and evaluates only registered built-in or user-supplied functions against blackboard
values.

When accepting expressions or schemas from untrusted or partially trusted authors, keep the default
runtime guards enabled:

- **Expression nesting depth:** `Parser` enforces `EngineLimit.MaxExpressionDepth` (`100` by
  default) and fails with `ErrorCode.ParseMaxDepthExceeded` when exceeded. Raise
  `ParserOptions.maxDepth` only for trusted schemas.
- **Expression size and schema size:** Validate maximum expression byte length and field count at
  your application boundary before passing untrusted schemas to `compile()` or `lintSchema()`.
- Include nested item schemas in those limits. Core checks collection templates even when
  a collection has no rows. It rejects `__proto__` path segments and ambiguous bracketed
  field names. Keep `allowUnresolvedDependencies` disabled unless you deliberately supply
  missing fields later.
- **Bounded loops and re-entrancy:** `WtEngine` caps plugin derivation passes
  (`maxDerivationPasses`, default `10`), hidden reset cascades (`maxHiddenResetPasses`, default
  `10`), and re-entrant queued dispatches during `emit()` (`maxReentrantQueueDepth`, default `64`).
  If you configure `onQueuedDispatchError`, avoid recording raw command payloads
  in logs. They may contain user input.

## Bounded patterns

The unreleased 0.3 matcher implements the [pattern grammar](./API.md#bounded-patterns)
with an iterative Thompson machine. It never gives input patterns to a
native regex engine. Literal patterns are checked at compile, patch, lint
and schema restore time, even inside dead branches and empty templates.
An invalid dynamic pattern or exhausted budget fails with
`EVAL_INVALID_ARGUMENT` and `patternProblem`. Handle the error explicitly.

| Per invocation | Maximum |
| --- | --- |
| Source, nesting, finite repeat bound | 200 UTF-16 units, 16 groups deep, 100 |
| Expanded nodes, instructions, merged intervals per class | 1,024, 512, 256 |
| Encoded program, transient typed array workspace | 32 KiB, 128 KiB |
| Subject and execution | 16,384 UTF-16 units and 1,048,576 work units |

The work and workspace ceilings apply per invocation. A transaction or
HTTP request can trigger many calls, including on cache hits. Independently
cap total rule evaluations, collection rows, request volume and concurrency
for untrusted workloads. Bound the size of the enclosing expression and
document before decoding. Custom functions and validators are application
code and require separate controls.

Each engine can retain a 512 KiB encoded arena with at most 128 positive
and negative records combined, including staged records. Oversized keys,
subject failures and execution failures never populate it. A key may
contain sensitive input. Destroy unused engines. The encoded limits
exclude JavaScript object overhead and the caller's strings. See the
[execution bound](./DESIGN.md#bounded-pattern-execution) and
[migration M4](./docs/MIGRATION-0.3.md#m4-audit-patterns).

General bugs that are not security issues belong in the public issue tracker.
