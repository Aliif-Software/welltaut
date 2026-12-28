#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
(
    cd core
    blood check
    blood lint
    blood test
    blood build welltaut --emit cdylib --emit-header "$out/welltaut.h" -o "$out/welltaut.native"
    if [ -n "${WASM_CC:-}" ]; then export BLOOD_CC="$WASM_CC"; fi
    blood build welltaut --target wasm32-unknown --emit cdylib -o "$out/welltaut.wasm"
)
packages/core/node_modules/.bin/tsc --ignoreConfig --strict --noEmit --target es2022 \
    --module nodenext --skipLibCheck --allowImportingTsExtensions bindings/typescript/*.mts
packages/core/node_modules/.bin/tsc --ignoreConfig --strict --noEmit --target es2022 \
    --module esnext --moduleResolution bundler --skipLibCheck --allowImportingTsExtensions bindings/typescript/client.ts
node conformance/client-bundle.mjs
dotnet build examples/blood/Invoice.csproj --artifacts-path "$out/dotnet" --disable-build-servers -m:1 -p:NuGetAudit=false -v:q
node conformance/hosts.mjs "$out/welltaut.wasm" "$out/welltaut.native" "$out/dotnet/bin/Invoice/debug/Invoice.dll"

# Exercise the application ABI through the same client on both targets.
sh conformance/build-node.sh "$out"
(
    cd packages/core
    export WT_NODE="$out/session.node" WT_APPLICATION="$out/welltaut.wasm"
    for target in wasm native; do
        echo "Running public client tests against $target"
        WT_TARGET="$target" node_modules/.bin/vitest run --configLoader native \
            --config ../../conformance/client.config.mjs \
            tests/engine-commands.spec.ts tests/validation-async.spec.ts \
            tests/validation-rules.spec.ts tests/validation-visibility.spec.ts \
            tests/visibility-runtime.spec.ts tests/structural-edits.spec.ts \
            tests/validation-dependencies.spec.ts tests/validation-requests.spec.ts \
            tests/validation-async-recovery.spec.ts tests/wildcard-dependencies.spec.ts \
            tests/engine-plugins.spec.ts tests/queued-dispatch.spec.ts tests/protocol-errors-limits.spec.ts \
            tests/boolean-rules.spec.ts tests/async-validation-failures.spec.ts \
            tests/transaction-evaluation.spec.ts tests/transaction-preview.spec.ts \
            tests/batch-contract.spec.ts tests/history-committed-state.spec.ts \
            tests/history-failures.spec.ts tests/change-set.spec.ts \
            tests/validation-async-batch.spec.ts tests/adapter-lookup.spec.ts
    done
)

# Private probes need access to package internals. Compile them only in the
# temporary test package, keeping application binaries free of test exports.
mkdir "$out/probes"
cp core/*.blood "$out/probes/"
cp conformance/probes/*.blood "$out/probes/"
(
    cd "$out/probes"
    blood check
    blood lint
    blood build welltaut --emit cdylib -o "$out/engine.native"
    if [ -n "${WASM_CC:-}" ]; then export BLOOD_CC="$WASM_CC"; fi
    blood build welltaut --target wasm32-unknown --emit cdylib -o "$out/engine.wasm"
)
node conformance/path-prefix.mjs "$out/engine.wasm"
python3 conformance/path-prefix.py "$out/engine.native"
node conformance/graph.mjs "$out/engine.wasm" "$out/engine.native"
node conformance/parser.mjs "$out/engine.wasm" "$out/engine.native"
node conformance/session.mjs "$out/engine.wasm" "$out/engine.native"
(
    cd packages/core
    export WT_WASM="$out/engine.wasm" WT_NATIVE="$out/engine.native"
    for target in wasm native; do
        echo "Running reference suites against $target"
        WT_TARGET="$target" node_modules/.bin/vitest run --configLoader native \
            --config ../../conformance/vitest.config.mjs \
            tests/dependency-graph.spec.ts tests/parser.spec.ts tests/parser-expressions.spec.ts tests/evaluator-functions.spec.ts tests/evaluator-strict.spec.ts tests/pattern.spec.ts
    done
    WT_TARGET=wasm WT_PATTERN_REPLAY="$out/pattern.jsonl" node_modules/.bin/vitest run \
        --configLoader native --config ../../conformance/vitest.config.mjs \
        tests/pattern-model.fast-check.spec.ts
    python3 ../../conformance/native.py "$WT_NATIVE" 256 pattern "$out/pattern.jsonl"
)
