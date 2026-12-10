#!/bin/bash
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
TASK="先各用一次 read 完整读取 docs/spec1.md、docs/spec2.md、docs/spec3.md，然后修复 src/math.cjs 里的 multiply，让 node --test test/math.test.cjs 通过。第一步必须先调用 contract_set 记录验收契约。"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cp -R "$ROOT/docs/goldens/seed/compacting-complete/." "$WORK/"
( cd "$WORK" && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -q -m seed )
cd "$ROOT"
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 2>/dev/null || true
OUT="$(node --import tsx src/main.ts "$TASK" --cwd "$WORK" --quiet --timeout-ms 600000 \
  --context-window 12000 --no-offload --replay "$ROOT/docs/goldens/compacting-complete.jsonl" 2>&1)" || {
  echo "$OUT"
  echo "replay exited non-zero; a complete transcript must stay complete"
  exit 1
}
echo "$OUT"

# The five-layer complete journey: five committed swaps, 2/2 acceptance, the
# reviewer verdict, and the same 17 turns — all offline.
echo "$OUT" | grep -q "Status: complete" || { echo "expected complete"; exit 1; }
echo "$OUT" | grep -q "Acceptance: 2/2 passed" || { echo "expected 2/2 acceptance"; exit 1; }
echo "$OUT" | grep -q "Compactions: 5" || { echo "expected five committed compactions"; exit 1; }
echo "$OUT" | grep -q '"iterations": 17' || { echo "expected 17 iterations"; exit 1; }
if echo "$OUT" | grep -q "replay_miss"; then
  echo "replay missed: the complete compacting transcript no longer matches"
  exit 1
fi
echo "complete compacting golden replayed offline: 5 swaps, 2/2, reviewer verdict, 17 turns"