#!/bin/bash
# Drive the installed CLI (the artifact a user gets) against the shipped
# golden. CI packs the tarball and installs it first; this proves the shebang,
# dist build, package file list, and global bin shim all work together.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
command -v picode >/dev/null 2>&1 || { echo "FAIL picode is not on PATH"; exit 1; }
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/src" "$WORK/test"
cp "$ROOT/docs/goldens/seed/math.cjs" "$WORK/src/math.cjs"
cp "$ROOT/docs/goldens/seed/math.test.cjs" "$WORK/test/math.test.cjs"
( cd "$WORK" && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -q -m seed )
TASK="修复 src/math.cjs 里的 multiply，让 node --test test/math.test.cjs 通过。第一步必须先调用 contract_set 记录验收契约。"
set +e
OUT="$(picode "$TASK" --cwd "$WORK" --quiet --timeout-ms 120000 \
  --replay "$ROOT/docs/goldens/example-multiply.jsonl" 2>&1)"
STATUS=$?
set -e
echo "$OUT" | tail -8

[ "$STATUS" -eq 0 ] || { echo "FAIL installed picode exited $STATUS"; exit 1; }
echo "$OUT" | grep -q "Status: complete" || { echo "FAIL no completion"; exit 1; }
echo "$OUT" | grep -q "Acceptance: 1/1 passed" || { echo "FAIL no acceptance"; exit 1; }
echo "$OUT" | grep -q '"iterations": 9' || { echo "FAIL unexpected turn count"; exit 1; }
if echo "$OUT" | grep -q "replay_miss"; then
  echo "FAIL installed binary missed the recording"
  exit 1
fi
echo "installed picode replayed the golden offline: complete, 1/1, 9 turns"