# Comparison with Alternatives

WellTaut is a deterministic, incremental computation and rules runtime for schema-driven applications.
It sits between stateless single-expression evaluators and full spreadsheet engines.

## Summary Matrix

| Capability | `@welltaut/core` | `json-logic-js` | `expr-eval` | `HyperFormula` | Form libraries (RHF, Formik, Angular Forms) |
| --- | --- | --- | --- | --- | --- |
| Primary model | Named field graph and collections | Stateless JSON AST rules | Single-expression evaluator | Cell-grid spreadsheet (A1) | UI control state and submit lifecycle |
| Incremental dependency graph | Yes (O(\|affected\|) reverse-edge DAG) | No (caller orchestrates) | No (caller orchestrates) | Yes (cell dependency graph) | Manual watch/effect wiring |
| Transactional rollback and `preview()` | Yes (nested savepoints and dry-run) | No | No | Undo/redo stack | No |
| Conditional visibility (`omit` / `preserve` / `reset`) | Built-in with incremental diffs | No | No | No | Manual UI code |
| Exact decimal mode | Yes (bounded decimal arithmetic and canonical strings) | IEEE-754 only | IEEE-754 only | IEEE-754 | IEEE-754 |
| Injectable `clock`, `timeZone`, `idGenerator` | Yes (replay deterministic) | No | No | Limited | No |
| Runtime dependencies | Zero | Zero | Zero | Multiple | Framework-bound |
| Runs on edge workers without Node polyfills | Yes | Yes | Yes | Heavy footprint | Browser/SSR UI only |

## When to Choose WellTaut

- You author schemas as data with cascading rules, dynamic visibility (`omit`, `preserve`, `reset`),
  collection aggregates (`SUM(items[*].lineTotal)`), and cross-field validations.
- You want the exact same rules runtime across browsers, Node.js APIs, and edge workers with
  reproducible replay (`clock`, `timeZone`, `idGenerator`).
- You need atomic transactions, nested `batch()` savepoints, `preview()` dry-runs for confirmation
  flows, and versioned state migrations (`applyMigrations`).
- You edit many rows together and want one aggregate calculation at commit.
  Reading an intermediate total can trigger an extra scan. See the
  [bulk collection benchmarks](./BENCHMARKS.md#9-bulk-collection-operations).
- You want O(|affected|) updates on large schemas (1,000 to 50,000 fields) without pulling in a
  spreadsheet runtime.

## When to Choose Something Else

- **Choose `json-logic-js`** if you only evaluate small standalone boolean predicates serialized as
  JSON arrays and do not need a dependency graph, transactions, or collections.
- **Choose `expr-eval`** if you only need a lightweight one-shot math parser with no state
  management, visibility rules, or validation lifecycle.
- **Choose `HyperFormula`** if your domain is a 2D spreadsheet grid with A1 cell coordinates, range
  references (`A1:D50`), and hundreds of Excel-compatible functions.
- **Choose plain React Hook Form, Formik, or Angular Forms** if your form has simple independent
  inputs with minimal derived math and no shared server/edge rule evaluation.
