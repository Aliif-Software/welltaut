#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
config="$PWD/conformance/consumer.config.mjs"
node conformance/distribution.mjs
node conformance/sdk-parity-audit.mjs --check --quiet
node conformance/sdk-parity-audit.mjs --browser --check --quiet
node conformance/sdk-parity-audit-2.mjs --check --quiet
node conformance/sdk-parity-audit-2.mjs --browser --check --quiet
node conformance/sdk-correctness.mjs
node conformance/sdk-correctness.mjs --browser
node conformance/scalar-tier.mjs
node conformance/promotion.mjs
node --expose-gc conformance/lifecycle.mjs
(
    cd packages/core
    node_modules/.bin/vitest run --configLoader native --config ../../conformance/browser-client.config.mjs \
        tests/pattern.spec.ts tests/pattern-integration.spec.ts tests/pattern-model.fast-check.spec.ts \
        tests/exact-decimal.spec.ts tests/exact-decimal-arithmetic.spec.ts
)
node conformance/collection-transactions.mjs
for package in packages/json-schema packages/react packages/angular apps/site apps/react/invoice-demo apps/edge/rules-api; do
    (
        cd "$package"
        node_modules/.bin/vitest run --configLoader native --config "$config" --maxWorkers=4
    )
done
