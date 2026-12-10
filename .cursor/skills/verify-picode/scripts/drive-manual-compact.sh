#!/bin/bash
# Drive `picode "/compact"` offline: a fixture log reconstructed from the
# compacting golden's first frozen slice, replayed against its recorded
# summaries. Proves the CLI command, the checkpoint commit, and the sidecar
# write without a provider.
#
# The argument is passed exactly as a user would type it. On Git Bash MSYS
# rewrites the leading "/" into a drive path before Node starts; the parser
# accepts that form. On Linux the argument arrives unchanged.
set -eu
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd -P)"
APP="$ROOT/dist/main.js"
GOLDEN="$ROOT/docs/goldens/compacting.jsonl"
SUMMARIES="$GOLDEN.summaries"

[ -f "$APP" ] || { echo "FAIL build artifact missing: $APP (run npm run build)"; exit 1; }
[ -f "$SUMMARIES" ] || { echo "FAIL summaries missing: $SUMMARIES"; exit 1; }

EVIDENCE="$ROOT/verification/evidence/$(date -u +%Y%m%dT%H%M%SZ)-manual"
mkdir -p "$EVIDENCE"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/.agent"
node "$ROOT/.cursor/skills/verify-picode/scripts/manual-compact-fixture.js" "$SUMMARIES" "$WORK/.agent/run.jsonl" > "$EVIDENCE/fixture.txt"
( cd "$WORK" && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -q -m fixture )

set +e
node "$APP" "/compact" --cwd "$WORK" --replay "$GOLDEN" > "$EVIDENCE/output.txt" 2>&1
STATUS=$?
set -e

{
  echo "--- output"
  cat "$EVIDENCE/output.txt"
  echo "--- exit"
  echo "$STATUS"
  echo "--- compaction commits"
  grep -o '"type":"compaction_committed"' "$WORK/.agent/run.jsonl" 2>/dev/null | wc -l || true
  echo "--- .agent/history"
  ls "$WORK/.agent/history" 2>/dev/null || echo "(none)"
} > "$EVIDENCE/compact.txt"
rm -f "$EVIDENCE/output.txt" "$EVIDENCE/fixture.txt"

cat "$EVIDENCE/compact.txt"
echo "evidence: $EVIDENCE/compact.txt"

[ "$STATUS" -eq 0 ] || { echo "FAIL /compact exited $STATUS"; exit 1; }
grep -q "compacted up to seq " "$EVIDENCE/compact.txt" || { echo "FAIL no watermark printed"; exit 1; }
grep -q '"type":"compaction_committed"' "$WORK/.agent/run.jsonl" || { echo "FAIL no checkpoint committed"; exit 1; }
ls "$WORK/.agent/history"/*.jsonl >/dev/null 2>&1 || { echo "FAIL no sidecar written"; exit 1; }
echo "manual /compact drove offline: checkpoint committed, sidecar written"