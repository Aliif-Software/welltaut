#!/bin/sh
set -eu
# The excluded cases inspect private TypeScript data structures.
# Their cross-target equivalents use actual staged replies and traces.
node_modules/.bin/vitest run --configLoader native --config ../../conformance/client.config.mjs \
    tests/indexed-precision.spec.ts tests/decimal-precision-collections.spec.ts blood-tests/precision.spec.ts \
    tests/compiled-dependencies.spec.ts blood-tests/compiled-dependencies.spec.ts \
    tests/validation-preview-isolation.spec.ts blood-tests/preview-isolation.spec.ts \
    -t '^(?!.*counts exact validation and calculation patterns and drops resolved concrete readers$)(?!.*restores divergent column membership and decimal cache after preview)(?!.*traverses the dependents once per dirty path while the visibility cache is empty$)(?!.*preserves snapshots, caches, dirty sets, row keys and observers after success, abort and command failure$)'
