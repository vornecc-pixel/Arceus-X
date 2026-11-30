#!/usr/bin/env bash
# Obfuscate every .lua file in a directory, verifying each one.
#
#   ./scripts/obfuscate-all.sh [src-dir] [out-dir] [seed]
#
# Exits non-zero as soon as a file fails to parse or its behaviour changes.
set -euo pipefail

SRC_DIR="${1:-.}"
OUT_DIR="${2:-build}"
SEED="${3:-release-1}"

mkdir -p "$OUT_DIR"
count=0
failed=0

while IFS= read -r -d '' file; do
  rel="${file#"$SRC_DIR"/}"
  out="$OUT_DIR/$rel"
  mkdir -p "$(dirname "$out")"
  if node src/cli.js "$file" -o "$out" --verify --seed "$SEED" 2>/tmp/obf-err.log; then
    echo "ok    $rel"
    count=$((count + 1))
  else
    echo "FAIL  $rel"
    sed 's/^/      /' /tmp/obf-err.log
    failed=$((failed + 1))
  fi
done < <(find "$SRC_DIR" -name '*.lua' -not -path './node_modules/*' -not -path "./$OUT_DIR/*" -print0)

echo
echo "$count file(s) obfuscated, $failed failed"
[ "$failed" -eq 0 ] || exit 1
