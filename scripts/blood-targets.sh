#!/bin/sh
set -eu
out=${1:?Expected an output directory}
mkdir -p "$out"
out=$(cd "$out" && pwd)
cd "$(dirname "$0")/.."
python3 scripts/blood-native.py "$out"
(
    cd core
    # BLOOD_WASM_LD is read directly by Blood for wasm32-unknown linking.
    if [ -n "${WASM_CC:-}" ]; then export BLOOD_CC="$WASM_CC"; fi
    blood build welltaut --release --opt z --target wasm32-unknown --emit cdylib -o "$out/welltaut.raw.wasm"
)
# Fold duplicate branches first. Removing unused function arguments then
# exposes equivalent functions for the last merge. All consumers use this file.
PATH="$PWD/node_modules/.bin:$PATH"
wasm-opt --enable-simd --enable-bulk-memory \
    --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int \
    --enable-multivalue --duplicate-function-elimination --merge-similar-functions \
    --remove-unused-module-elements --vacuum --rse --code-folding --merge-blocks \
    --remove-unused-brs --vacuum --optimize-instructions --duplicate-function-elimination \
    --merge-similar-functions --remove-unused-module-elements --vacuum --reorder-locals \
    --merge-blocks --remove-unused-brs --optimize-instructions --vacuum \
    --dae-optimizing --vacuum --dce --duplicate-function-elimination \
    --merge-similar-functions --remove-unused-module-elements --vacuum \
    "$out/welltaut.raw.wasm" -o "$out/welltaut.optimized.wasm"
node scripts/blood-layout.mjs "$out/welltaut.optimized.wasm" "$out/welltaut.named.wasm"
wasm-opt --enable-simd --enable-bulk-memory --enable-sign-ext --enable-mutable-globals \
    --enable-nontrapping-float-to-int --enable-multivalue --reorder-functions-by-name --strip-debug \
    "$out/welltaut.named.wasm" -o "$out/welltaut.wasm"
# An older build may have left the module executable. npm retains that bit.
chmod 644 "$out/welltaut.wasm"
