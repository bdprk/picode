#!/bin/bash
# A recorded run on a real repository: this project's own clone (91 files, 384
# tests) with one seeded regression. The agent found the one-line bug, fixed
# it, and completed through a compaction swap. Replay needs the recorded
# project map (AGENTS.md, first 2500 chars, byte-identical including CRLF) and
# a git repo; tool observations and commands come from the recording.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
TASK="The test suite has a failing test. Find and fix the source bug without changing any test file. First call contract_set to record the acceptance contract."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cp "$ROOT/docs/goldens/seed/realrepo-debug/AGENTS.md" "$WORK/AGENTS.md"
( cd "$WORK" && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -q -m seed )
cd "$ROOT"
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 2>/dev/null || true
set +e
OUT="$(node --import tsx src/main.ts "$TASK" --cwd "$WORK" --quiet --timeout-ms 300000 \
  --context-window 18000 --no-offload --replay "$ROOT/docs/goldens/realrepo-debug.jsonl" 2>&1)"
STATUS=$?
set -e
echo "$OUT" | tail -10

[ "$STATUS" -eq 0 ] || { echo "FAIL replay exited $STATUS; a complete transcript must stay complete"; exit 1; }
echo "$OUT" | grep -q "Status: complete" || { echo "FAIL no completion"; exit 1; }
echo "$OUT" | grep -q "Acceptance: 3/3 passed" || { echo "FAIL acceptance changed"; exit 1; }
echo "$OUT" | grep -q "Compactions: 1" || { echo "FAIL expected one committed swap"; exit 1; }
echo "$OUT" | grep -q '"iterations": 17' || { echo "FAIL unexpected turn count"; exit 1; }
if echo "$OUT" | grep -q "replay_miss"; then
  echo "FAIL replay missed the recording"
  exit 1
fi
echo "real-repo golden replayed offline: complete, 3/3, one swap, 17 turns"