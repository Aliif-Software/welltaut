#!/bin/sh
set -eu
out=${1:?Expected an output directory}
mkdir -p "$out"
out=$(cd "$out" && pwd)
cd "$(dirname "$0")/.."
(
    cd core
    blood check
    blood lint
    blood test
    blood build welltaut --release --emit cdylib --emit-header "$out/welltaut.h" -o "$out/welltaut.native"
    if [ -n "${WASM_CC:-}" ]; then export BLOOD_CC="$WASM_CC"; fi
    blood build welltaut --release --opt z --target wasm32-unknown --emit cdylib -o "$out/welltaut.raw.wasm"
)
# Keep the compiler's size tuning. Only fold duplicate and near-identical
# functions, then discard their unused sections. Test this exact artifact.
PATH="$PWD/node_modules/.bin:$PATH" wasm-opt --enable-simd --enable-bulk-memory \
    --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int \
    --enable-multivalue --duplicate-function-elimination --merge-similar-functions \
    --remove-unused-module-elements --vacuum "$out/welltaut.raw.wasm" -o "$out/welltaut.wasm"
