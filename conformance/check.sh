#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
python3 -B conformance/native-assets.py
sh scripts/blood-targets.sh "$out"
packages/core/node_modules/.bin/tsc --ignoreConfig --strict --noEmit --target es2022 \
    --module nodenext --noUnusedLocals --skipLibCheck --allowImportingTsExtensions bindings/typescript/*.mts conformance/protocol-types.mts
packages/core/node_modules/.bin/tsc --ignoreConfig --strict --noEmit --target es2022 \
    --module esnext --moduleResolution bundler --skipLibCheck --allowImportingTsExtensions bindings/typescript/public.ts
(
    cd packages/core
    node_modules/.bin/tsc --ignoreConfig --strict --noEmit --types node --target es2022 \
        --module esnext --moduleResolution bundler --skipLibCheck --allowImportingTsExtensions \
        blood-tests/*.ts blood-benchmarks/*.ts
)
# The JSON Schema work harness imports Core through the public package.
# Generate its declaration entry points even in a source-only checkout.
pnpm --filter @welltaut/core run build:types
(
    cd packages/json-schema
    node_modules/.bin/tsc --ignoreConfig --strict --noEmit --types node --target es2022 \
        --module esnext --moduleResolution bundler --skipLibCheck --allowImportingTsExtensions blood-benchmarks/*.ts
)
node --input-type=module -e "await import('./bindings/typescript/engine.mts')"
node conformance/client-bundle.mjs
# Other Node versions may assign different case properties to new letters.
if [ "$(node -p 'process.versions.unicode')" = '17.0' ]; then
    node scripts/generate-blood-unicode.mjs --check
    node conformance/unicode.mjs "$out/welltaut.wasm"
fi
dotnet build examples/blood/Invoice.csproj --artifacts-path "$out/dotnet" --disable-build-servers -m:1 -p:NuGetAudit=false -v:q
node conformance/hosts.mjs "$out/welltaut.wasm" "$out/welltaut.native" "$out/dotnet/bin/Invoice/debug/Invoice.dll"

# Exercise the application ABI through the same client on both targets.
sh conformance/build-node.sh "$out"
(
    cd packages/core
    set --
    while IFS= read -r suite; do
        set -- "$@" "tests/$suite.spec.ts"
    done < ../../conformance/client-suites.txt
    export WT_NODE="$out/session.node" WT_APPLICATION="$out/welltaut.wasm"
    for target in wasm native; do
        echo "Running public client tests against $target"
        WT_TARGET="$target" node_modules/.bin/vitest run --configLoader native \
            --config ../../conformance/client.config.mjs \
            "$@"
        WT_TARGET="$target" sh ../../conformance/portable-cases.sh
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
    # BLOOD_WASM_LD is read directly by Blood for wasm32-unknown linking.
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
    export WT_NODE="$out/session.node" WT_APPLICATION="$out/welltaut.wasm"
    for target in wasm native; do
        echo "Running reference suites against $target"
        WT_TARGET="$target" node_modules/.bin/vitest run --configLoader native \
            --config ../../conformance/vitest.config.mjs \
            tests/dependency-graph.spec.ts tests/pattern.spec.ts tests/pattern-model.fast-check.spec.ts
    done
    # Keep the independent 16,000 private matcher observations on top of public API checks.
    WT_TARGET=wasm WT_PATTERN_REPLAY="$out/pattern.jsonl" node_modules/.bin/vitest run \
        --configLoader native --config ../../conformance/pattern-replay.config.mjs \
        tests/pattern-model.fast-check.spec.ts
    python3 ../../conformance/native.py "$WT_NATIVE" 256 pattern "$out/pattern.jsonl"
)
