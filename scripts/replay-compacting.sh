#!/bin/bash
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
TASK="先各用一次 read 完整读取 docs/spec1.md（约22KB）和 docs/spec2.md（约16KB），不要分段；然后修复 src/math.cjs 里的 multiply，让 node --test test/math.test.cjs 通过。第一步必须先调用 contract_set 记录验收契约。"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cp -R "$ROOT/docs/goldens/seed/compacting/." "$WORK/"
( cd "$WORK" && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -q -m seed )
cd "$ROOT"
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 2>/dev/null || true
set +e
OUT="$(node --import tsx src/main.ts "$TASK" --cwd "$WORK" --quiet --timeout-ms 300000 \
  --context-window 18000 --no-offload --replay "$ROOT/docs/goldens/compacting.jsonl" 2>&1)"
STATUS=$?
set -e
echo "$OUT"

# This transcript ends in a controlled refusal on purpose: four checkpoints were
# committed, and the newest slice still did not fit the 18K window. The golden
# proves that the swaps replay; exit 1 with that exact reason is the end state.
[ "$STATUS" -eq 1 ] || { echo "expected exit 1 (the recorded context_budget refusal), got $STATUS"; exit 1; }
if ! echo "$OUT" | grep -q "context_budget: still 10904 tokens after compaction, usable is 9000"; then
  echo "expected the recorded context_budget line"
  exit 1
fi
if ! echo "$OUT" | grep -q "Compactions: 4"; then
  echo "expected four committed compactions"
  exit 1
fi
if echo "$OUT" | grep -q "replay_miss"; then
  echo "replay missed: the compacting transcript no longer matches"
  exit 1
fi
echo "compacting golden replayed offline: four swaps, then the recorded overflow refusal"