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
(
    cd scalar_core
    if [ -n "${WASM_CC:-}" ]; then export BLOOD_CC="$WASM_CC"; fi
    blood build welltaut_scalar --release --opt z --lto full --target wasm32-unknown --emit cdylib -o "$out/welltaut-scalar.raw.wasm"
)
# The browser's standalone pattern helpers use exactly the parser and
# bounded search from Core, with a UTF-16 interface and no session machinery.
(
    src=$(mktemp -d)
    trap 'rm -rf -- "$src"' EXIT
    cp pattern_core/*.blood core/text_units.blood core/pattern_machine.blood \
        core/pattern_parser.blood core/pattern_units.blood "$src/"
    cd "$src"
    if [ -n "${WASM_CC:-}" ]; then export BLOOD_CC="$WASM_CC"; fi
    blood build welltaut --release --opt z --lto full --target wasm32-unknown --emit cdylib -o "$out/welltaut-pattern.raw.wasm"
)
# Fold duplicate branches first. Removing unused function arguments then
# exposes equivalent functions for the last merge. All consumers use this file.
node scripts/blood-growth.mjs "$out/welltaut.raw.wasm" "$out/welltaut.grown.wasm"
PATH="$PWD/node_modules/.bin:$PATH"
for name in welltaut welltaut-scalar welltaut-pattern; do
    input="$out/$name.raw.wasm"
    if [ "$name" = welltaut ]; then input="$out/welltaut.grown.wasm"; fi
    wasm-opt --enable-simd --enable-bulk-memory \
        --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int \
        --enable-multivalue --duplicate-function-elimination --merge-similar-functions \
        --remove-unused-module-elements --vacuum --rse --code-folding --merge-blocks \
        --remove-unused-brs --vacuum --optimize-instructions --duplicate-function-elimination \
        --merge-similar-functions --remove-unused-module-elements --vacuum --reorder-locals \
        --merge-blocks --remove-unused-brs --optimize-instructions --vacuum \
        --dae-optimizing --vacuum --dce --duplicate-function-elimination \
        --merge-similar-functions --remove-unused-module-elements --vacuum \
        "$input" -o "$out/$name.optimized.wasm"
    node scripts/blood-layout.mjs "$out/$name.optimized.wasm" "$out/$name.named.wasm"
    wasm-opt --enable-simd --enable-bulk-memory --enable-sign-ext --enable-mutable-globals \
        --enable-nontrapping-float-to-int --enable-multivalue --reorder-functions-by-name --strip-debug \
        "$out/$name.named.wasm" -o "$out/$name.wasm"
    if [ "$name" != welltaut ]; then
        wasm-opt --enable-simd --enable-bulk-memory --enable-sign-ext --enable-mutable-globals \
            --enable-nontrapping-float-to-int --enable-multivalue -Oz --converge --strip-debug \
            "$out/$name.wasm" -o "$out/$name.oz.wasm"
        mv "$out/$name.oz.wasm" "$out/$name.wasm"
    fi
    # An older build may have left the module executable. npm retains that bit.
    chmod 644 "$out/$name.wasm"
done
