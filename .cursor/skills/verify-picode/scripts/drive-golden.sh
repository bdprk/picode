#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd -P)"
APP="$ROOT/dist/main.js"

GOLDEN_REL="${1:-docs/goldens/example-multiply.jsonl}"
TASK="${2:-修复 src/math.cjs 里的 multiply，让 node --test test/math.test.cjs 通过。第一步必须先调用 contract_set 记录验收契约。}"
if [ "$#" -ge 2 ]; then
  shift 2
else
  shift "$#"
fi
EXTRA=("$@")

GOLDEN="$ROOT/$GOLDEN_REL"
if [ ! -f "$APP" ]; then
  echo "FAIL build artifact missing: $APP (run npm run build)"
  exit 1
fi
if [ ! -f "$GOLDEN" ]; then
  echo "FAIL golden missing: $GOLDEN"
  exit 1
fi

SEED="$ROOT/docs/goldens/seed"
case "$GOLDEN_REL" in
  *compacting-complete*) SEED="$ROOT/docs/goldens/seed/compacting-complete" ;;
  *compacting*) SEED="$ROOT/docs/goldens/seed/compacting" ;;
esac
if [ ! -d "$SEED" ]; then
  echo "FAIL seed tree missing: $SEED"
  exit 1
fi

EVIDENCE="$ROOT/verification/evidence/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$EVIDENCE"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

if [ "$SEED" = "$ROOT/docs/goldens/seed" ]; then
  mkdir -p "$WORK/src" "$WORK/test"
  cp "$SEED/math.cjs" "$WORK/src/math.cjs"
  cp "$SEED/math.test.cjs" "$WORK/test/math.test.cjs"
else
  cp -R "$SEED/." "$WORK/"
fi
( cd "$WORK" && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -q -m seed )

cd "$ROOT"
{
  echo "golden: $GOLDEN_REL"
  echo "task: $TASK"
  echo "switches: ${EXTRA[*]:-}"
  echo "---"
} > "$EVIDENCE/replay.txt"

set +e
node "$APP" "$TASK" --cwd "$WORK" --quiet --timeout-ms 300000 --replay "$GOLDEN" "${EXTRA[@]}" >> "$EVIDENCE/replay.txt" 2>&1
STATUS=$?
set -e

EXPECTED="${PICODE_EXPECT_EXIT:-0}"

{
  echo "--- workspace files"
  ( cd "$WORK" && find . -path ./.git -prune -o -path ./.agent/history -prune -o -type f -print | sort )
  echo "--- .agent/history"
  ls "$WORK/.agent/history" 2>/dev/null || echo "(none)"
  echo "--- compaction commits"
  grep -o '"type":"compaction_committed"' "$WORK/.agent/run.jsonl" 2>/dev/null | wc -l || true
  echo "--- exit"
  echo "$STATUS (expected $EXPECTED)"
} >> "$EVIDENCE/replay.txt"

cat "$EVIDENCE/replay.txt"
echo
echo "evidence: $EVIDENCE/replay.txt"
if [ "$STATUS" -ne "$EXPECTED" ]; then
  echo "FAIL exit $STATUS, expected $EXPECTED"
  exit 1
fi
echo "ok exit $STATUS (expected)"