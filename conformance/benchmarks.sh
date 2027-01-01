#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
config="$PWD/conformance/bench.config.mjs"

# The replaced measurements observe actual Blood replies and work. The
# language tests cover rank-tree invariants, pattern costs and lint edges.
suite() {
  node_modules/.bin/vitest run --configLoader native --config "$config" "$@"
}
(
  cd packages/core
  suite benchmarks/blackboard.bench.spec.ts benchmarks/cause-paths-work.bench.spec.ts \
    benchmarks/collection-scaling.bench.spec.ts benchmarks/collection-work.bench.spec.ts benchmarks/engine.bench.spec.ts \
    blood-benchmarks
  suite benchmarks/adapter-work.bench.spec.ts -t 'routes a bare|releases all'
)
(
  cd packages/json-schema
  suite benchmarks/json-schema-work.bench.spec.ts -t '^(?!.*isolates path, expression and expansion costs with nested collections)'
  suite blood-benchmarks
)
(cd packages/react && suite)
