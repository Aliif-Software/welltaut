#!/bin/sh
set -eu
# The two excluded cases inspect private TypeScript data structures.
# Their cross-target equivalents use actual staged replies and traces.
node_modules/.bin/vitest run --configLoader native --config ../../conformance/client.config.mjs \
    tests/compiled-dependencies.spec.ts blood-tests/compiled-dependencies.spec.ts \
    tests/validation-preview-isolation.spec.ts blood-tests/preview-isolation.spec.ts \
    -t '^(?!.*traverses the dependents once per dirty path while the visibility cache is empty$)(?!.*preserves snapshots, caches, dirty sets, row keys and observers after success, abort and command failure$)'
