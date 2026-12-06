# Security Policy

Use GitHub Security Advisories to report a vulnerability privately. Do not open a public issue for
an unpatched security problem.

Include the affected package and version, reproduction steps, impact, and any suggested mitigation.
You should receive an acknowledgement after triage.

Supported versions are the current published `0.1.0` packages. The development prerelease is `0.2.0-alpha.1`. Fixes are released as a new
version and recorded in `CHANGELOG.md`.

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
- **Bounded loops and re-entrancy:** `WtEngine` caps plugin derivation passes
  (`maxDerivationPasses`, default `10`), hidden reset cascades (`maxHiddenResetPasses`, default
  `10`), and re-entrant queued dispatches during `emit()` (`maxReentrantQueueDepth`, default `64`).
- **Regular expressions (`MATCH`):** Rejects patterns longer than `200` characters, brace quantifier bounds above `100`, backreferences (`\1` through `\9`, `\k`), quantified lookarounds, and nested or repeated groups containing quantifiers or alternations (`EVAL_INVALID_ARGUMENT`). Still audit untrusted patterns at your application boundary.

General bugs that are not security issues belong in the public issue tracker.
