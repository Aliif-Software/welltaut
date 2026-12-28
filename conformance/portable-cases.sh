#!/bin/sh
set -eu
# The excluded cases inspect private TypeScript data structures.
# Their cross-target equivalents use actual staged replies and traces.
omitted='counts exact validation and calculation patterns and drops resolved concrete readers$
restores divergent column membership and decimal cache after preview
traverses the dependents once per dirty path while the visibility cache is empty$
preserves snapshots, caches, dirty sets, row keys and observers after success, abort and command failure$
preserves builtin identity through engine and adapter callback registration$
shares a registry without sharing positive, negative or speculative entries$
rolls back initial and replacement compilation after matching, including negative writes$
discards only the suffix owned by a failed savepoint, or the entire suffix on abort$
never commits previews or failed patches even when calculations have run$
checks source and input before lookup and recharges cached programs on every call$
reuses programs across edits and evicts in FIFO order without native compilation$
unsubscribe removes listener reference$
destroy clears all listeners$
recompile clears previous compiled fields$
destroy clears all internal state$
multiple compile/destroy cycles do not accumulate state$
transaction coordinator cleanup after commit$
transaction rollback clears staged changes$
pending context cleared after transaction$
unregister removes edges from graph$
bounds Decimal comparisons across a whole CONTAINS call$'
filter=$(printf '%s\n' "$omitted" | sed '/^$/d' | paste -sd '|' -)
node_modules/.bin/vitest run --configLoader native --config ../../conformance/client.config.mjs \
    tests/indexed-precision.spec.ts tests/decimal-precision-collections.spec.ts blood-tests/precision.spec.ts \
    tests/compiled-dependencies.spec.ts blood-tests/compiled-dependencies.spec.ts \
    tests/validation-preview-isolation.spec.ts blood-tests/preview-isolation.spec.ts \
    tests/shared-array-work.spec.ts blood-tests/arrays.spec.ts blood-tests/row-replacement.spec.ts blood-tests/command-boundary.spec.ts blood-tests/text.spec.ts \
    tests/memory-leak.spec.ts blood-tests/lifetime.spec.ts \
    tests/pattern-cache.spec.ts tests/match-patterns.spec.ts blood-tests/pattern-cache.spec.ts \
    -t "^(?!.*($filter))"
