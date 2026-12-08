#!/usr/bin/env bash
# Proves the ordered patch stack builds from pristine upstream and equals the live vendor tree.
# Run after adding or editing any patch. Scratch goes in ~/.cache/patch-stack-check and is removed.
set -euo pipefail
ROOT=$(cd -- "$(dirname -- "$0")/.." && pwd)
W="${TMPDIR:-$HOME/.cache}/patch-stack-check"
rm -rf "$W"; trap 'rm -rf "$W"' EXIT
git clone -q --branch v0.30.7 --no-checkout "$ROOT/vendor/hapi-source" "$W"
git -C "$W" checkout -q v0.30.7
PATCHES=()
eval "$(grep -E '^PATCHES' "$ROOT/deploy/build-hapi-web.sh")"
n=0
for p in "${PATCHES[@]}"; do
    n=$((n+1))
    git -C "$W" apply "$ROOT/patches/$p" 2>/dev/null || { echo "FAIL #$n $p does not apply on the stack before it"; exit 1; }
done
echo "all $n patches apply in order"
if diff -rq "$W" "$ROOT/vendor/hapi-source" -x node_modules -x 'dist*' -x dev-dist -x test-results -x .git -x logs -x unpacked -x tunwg-x64-linux -x embeddedAssets.generated.ts -x .cursorrules; then
    echo "rebuilt tree matches vendor/hapi-source"
else
    echo "MISMATCH: vendor/hapi-source differs from the committed stack (uncommitted patch work?)"; exit 1
fi
