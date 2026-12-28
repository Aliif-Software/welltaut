#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
out="$PWD/build/blood"
mkdir -p "$out"
(
    cd core
    blood check
    blood lint
    blood test
    blood build welltaut --emit cdylib --emit-header "$out/welltaut.h" -o "$out/welltaut.native"
    if [ -n "${WASM_CC:-}" ]; then export BLOOD_CC="$WASM_CC"; fi
    blood build welltaut --target wasm32-unknown --emit cdylib -o "$out/welltaut.wasm"
)
node scripts/blood-package.mjs
