# Security Policy

Use GitHub Security Advisories to report a vulnerability privately. Do not open a public issue for
an unpatched security problem.

Include the affected package and version, reproduction steps, impact, and any suggested mitigation.
You should receive an acknowledgement after triage.

Supported versions are the current published `0.1.0` packages. The development prerelease is `0.2.0-beta.4`. Fixes are released as a new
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
- Include nested item schemas in those limits. Core checks collection templates even when
  a collection has no rows. It rejects `__proto__` path segments and ambiguous bracketed
  field names. Keep `allowUnresolvedDependencies` disabled unless you deliberately supply
  missing fields later.
- **Bounded loops and re-entrancy:** `WtEngine` caps plugin derivation passes
  (`maxDerivationPasses`, default `10`), hidden reset cascades (`maxHiddenResetPasses`, default
  `10`), and re-entrant queued dispatches during `emit()` (`maxReentrantQueueDepth`, default `64`).
  If you configure `onQueuedDispatchError`, avoid recording raw command payloads
  in logs. They may contain user input.
- `MATCH` limits patterns to 200 characters, brace bounds to 100 and each branch to three
  variable repetitions with a maximum above one. It rejects backreferences, quantified
  lookarounds and repeating groups that contain quantifiers or alternatives. Within a branch,
  optional atoms (`?` and `{0,1}`) and grouped alternatives may produce at most 256 combinations,
  including choices inside lookarounds. Eight independent binary choices reach this limit.
  Optional separators, empty alternatives and assertions can leave two repeats adjacent.
  The guard checks optional atoms for overlap and requires disjoint character sets
  at those boundaries, including literals, classes, negated classes and shorthands such as
  `\d` and `\w`. It treats repeated groups conservatively. A rejected pattern returns
  `EVAL_INVALID_ARGUMENT`. A FIFO cache stores up to 256 compiled patterns or rejections per
  module instance. Oversized patterns bypass the cache. These checks provide no general runtime bound for JavaScript
  regular expressions. Review patterns from untrusted sources and limit input length.

General bugs that are not security issues belong in the public issue tracker.
