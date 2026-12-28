#!/bin/sh
set -eu
# Run six portable preview cases verbatim. The seventh inspects scratch
# buffers owned by the TypeScript evaluator. Its cross-target equivalent
# lives beside the original suite and has a companion Blood unit test.
node_modules/.bin/vitest run --configLoader native --config ../../conformance/client.config.mjs \
    tests/validation-preview-isolation.spec.ts blood-tests/preview-isolation.spec.ts \
    -t '^(?!.*preserves snapshots, caches, dirty sets, row keys and observers after success, abort and command failure$)'
