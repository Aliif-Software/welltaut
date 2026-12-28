#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
config="$PWD/conformance/consumer.config.mjs"
node conformance/distribution.mjs
node conformance/collection-transactions.mjs
for package in packages/json-schema packages/react packages/angular apps/react/invoice-demo apps/edge/rules-api; do
    (
        cd "$package"
        node_modules/.bin/vitest run --configLoader native --config "$config" --maxWorkers=4
    )
done
