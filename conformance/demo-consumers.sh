#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
config="$PWD/conformance/consumer.config.mjs"
for app in apps/site apps/react/ai-by-hand apps/react/invoice-demo apps/edge/rules-api; do
    (
        cd "$app"
        node_modules/.bin/vitest run --configLoader native --config "$config" --maxWorkers=4
    )
done
