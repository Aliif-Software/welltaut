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
# Simplify duplicate branches and functions while preserving the compiler's
# size tuning. The client and every conformance test load this exact output.
PATH="$PWD/node_modules/.bin:$PATH" wasm-opt --enable-simd --enable-bulk-memory \
    --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int \
    --enable-multivalue --duplicate-function-elimination --merge-similar-functions \
    --remove-unused-module-elements --vacuum --rse --code-folding --merge-blocks \
    --remove-unused-brs --vacuum --optimize-instructions --duplicate-function-elimination \
    --merge-similar-functions --remove-unused-module-elements --vacuum --reorder-locals \
    --merge-blocks --remove-unused-brs --optimize-instructions --vacuum \
    "$out/welltaut.raw.wasm" -o "$out/welltaut.wasm"
# An older build may have left the module executable. npm retains that bit.
chmod 644 "$out/welltaut.wasm"
