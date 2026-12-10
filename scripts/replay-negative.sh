#!/bin/bash
# Negative check for the golden gate: a one-phrase change to the recorded task
# must miss at the first decision. If a changed prompt still replays, the gate
# is vacuous — this fails the build instead.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/src" "$WORK/test"
cp "$ROOT/docs/goldens/seed/math.cjs" "$WORK/src/math.cjs"
cp "$ROOT/docs/goldens/seed/math.test.cjs" "$WORK/test/math.test.cjs"
( cd "$WORK" && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -q -m seed )
TASK="修复 src/math.cjs 里的 multiply，让 node --test test/math.test.cjs 通过。第一步必须先调用 contract_set 记录验收契约。多一个变体。"
cd "$ROOT"
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 2>/dev/null || true
set +e
OUT="$(node --import tsx src/main.ts "$TASK" --cwd "$WORK" --quiet --timeout-ms 120000 \
  --replay "$ROOT/docs/goldens/example-multiply.jsonl" 2>&1)"
STATUS=$?
set -e
echo "$OUT" | tail -6

[ "$STATUS" -ne 0 ] || { echo "FAIL a changed prompt still exited 0"; exit 1; }
echo "$OUT" | grep -q "replay_miss" || { echo "FAIL no replay_miss in the output"; exit 1; }
echo "$OUT" | grep -q "call #1" || { echo "FAIL the miss is not at the first decision"; exit 1; }
if echo "$OUT" | grep -q "Status: complete"; then
  echo "FAIL a changed prompt completed by replaying stale decisions"
  exit 1
fi
echo "negative check: a one-phrase change misses at call 1; the gate is sensitive"