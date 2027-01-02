#!/usr/bin/env bash
# Run the non-publishing jobs locally. Each suite runs in a separate shell
# because pnpm and the consumer scripts resolve node through PATH.
set -euo pipefail
cd "$(dirname "$0")/.."
export CI=true
export PATH="$HOME/.blood/bin:$PATH"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

select_node() {
  local major=$1 setting=WT_NODE$1 executable candidate
  executable=${!setting:-}
  if [[ -z "$executable" ]]; then
    for candidate in "$(command -v node || true)" "/opt/homebrew/opt/node@$major/bin/node" "/opt/homebrew/opt/node/bin/node" "$HOME"/.nvm/versions/node/v"$major".*/bin/node; do
      if [[ -x "$candidate" && "$("$candidate" -p 'process.versions.node.split(".")[0]')" == "$major" ]]; then
        executable=$candidate
        break
      fi
    done
  fi
  if [[ -z "$executable" && "$major" == 22 ]]; then
    executable=$(npm exec --yes --package=node@22.24.0 -- node -p process.execPath)
  fi
  if [[ ! -x "$executable" ]]; then
    echo "Set $setting to the absolute path of a Node $major executable." >&2
    return 1
  fi
  export PATH="$(dirname "$executable"):$PATH"
  node -e "if (+process.versions.node.split('.')[0] !== $major) process.exit(1)"
  node --version
}

workspace() {
  select_node "$1"
  pnpm install --frozen-lockfile
  pnpm --filter @welltaut/core run build
  pnpm run check
  if [[ $1 == 24 ]]; then
    pnpm run docs:test:browser
    bash scripts/check-react18.sh
    mkdir -p "$scratch/consumer"
    pnpm -r --filter './packages/*' pack --pack-destination "$scratch/consumer"
    select_node 22
    npm_config_engine_strict=true node scripts/verify-pack.mjs --consumer "$scratch"/consumer/*.tgz
  fi
}

sdk() {
  select_node 24
  pnpm install --frozen-lockfile
  if [[ -z ${WT_WASMTIME_PYTHON:-} ]]; then
    uv venv --python python3 "$scratch/python"
    export WT_WASMTIME_PYTHON="$scratch/python/bin/python"
    uv pip install --python "$WT_WASMTIME_PYTHON" -r examples/blood/requirements.txt
  fi
  pnpm run check:blood
  pnpm run docs:test:sdk
  python3 -B conformance/verify-wheel.py --test-wasmtime
  python3 -B conformance/blood-release.py --local
  node conformance/demos.mjs
  node conformance/browser.mjs
  if command -v workerd >/dev/null; then
    workerd test conformance/worker.capnp
  else
    npm exec --yes --package=workerd@1.20261127.1 -- workerd test conformance/worker.capnp
  fi
}

invoice() {
  select_node 24
  pnpm install --frozen-lockfile
  pnpm --filter @welltaut/core run build
  pnpm --filter @welltaut/angular run build
  cd apps/angular/invoice-demo
  node_modules/.bin/ng serve --host 127.0.0.1 --port 4200 &
  server=$!
  trap 'kill -TERM "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true' EXIT
  for ((i=0; i<180; i++)); do
    kill -0 "$server"
    if curl -fsS http://127.0.0.1:4200/ >/dev/null 2>&1; then
      node_modules/.bin/cypress run --browser chrome
      return
    fi
    sleep 1
  done
  echo "Invoice demo failed to start" >&2
  return 1
}

if [[ $# == 0 ]]; then set -- node24 node26 sdk invoice benchmarks; fi
echo 'Local verification only. Hosted OS builds, credentials, release approvals and publication stay on GitHub.'
for suite in "$@"; do
  echo "Running $suite"
  case "$suite" in
    node24|node26) (workspace "${suite#node}") ;;
    sdk) (sdk) ;;
    apps) (select_node 24; pnpm install --frozen-lockfile; pnpm run test:blood:apps) ;;
    site)
      (
        select_node 24
        pnpm install --frozen-lockfile
        pnpm run build:blood
        cd apps/site
        node_modules/.bin/vitest run --configLoader native --config ../../conformance/consumer.config.mjs --maxWorkers=4
      )
      ;;
    invoice) (invoice) ;;
    benchmarks) (select_node 24; pnpm install --frozen-lockfile; pnpm run build; pnpm run benchmark; pnpm run benchmark:report; pnpm run verify:release) ;;
    *) echo "Unknown suite $suite. Choose node24, node26, sdk, apps, site, invoice or benchmarks." >&2; exit 2 ;;
  esac
done
