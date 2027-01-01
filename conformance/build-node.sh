#!/bin/sh
set -eu
out=$1
root=$(dirname "$0")
headers=${NODE_INCLUDE_DIR:-$(node -p 'require("node:path").resolve(process.execPath, "../../include/node")')}
case "$(uname -s)" in
  Darwin) set -- -bundle -undefined dynamic_lookup -Wl,-rpath,@loader_path ;;
  Linux) set -- -shared -fPIC '-Wl,-rpath,$ORIGIN' ;;
  *) echo "No native Node test adapter for this host" >&2; exit 1 ;;
esac
"${CC:-cc}" -std=c11 -Wall -Wextra -Werror "$@" -I"$headers" -I"$out" "$root/session-node.c" \
  "$out/welltaut.native" -o "$out/session.node"
