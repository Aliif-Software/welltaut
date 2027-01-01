#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
out="$PWD/build/blood"
sh scripts/blood-targets.sh "$out"
node scripts/blood-package.mjs
