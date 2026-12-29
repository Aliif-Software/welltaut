#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

set -- bindings/typescript bindings/dotnet/README.md bindings/SDK.md bindings/python/README.md bindings/c/README.md docs/BLOOD.md docs/BLOOD-ABI.md docs/BLOOD-NUGET.md docs/BLOOD-RELEASE.md .github/workflows/blood-native.yml .github/actions/setup-sdk/action.yml conformance examples/blood packages/core/blood-benchmarks \
    packages/core/blood-tests packages/json-schema/blood-benchmarks scripts/*blood*.mjs
packages/core/node_modules/.bin/oxlint --deny-warnings --import-plugin --node-plugin "$@"
node_modules/.bin/oxfmt --check "$@"
node scripts/check-file-length.mjs
