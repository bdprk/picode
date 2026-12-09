#!/bin/bash
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
TASK="修复 src/math.cjs 里的 multiply，让 node --test test/math.test.cjs 通过。第一步必须先调用 contract_set 记录验收契约。"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/src" "$WORK/test"
cp "$ROOT/docs/goldens/seed/math.cjs" "$WORK/src/math.cjs"
cp "$ROOT/docs/goldens/seed/math.test.cjs" "$WORK/test/math.test.cjs"
( cd "$WORK" && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -q -m seed )
cd "$ROOT"
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 2>/dev/null || true
node --import tsx src/main.ts "$TASK" --cwd "$WORK" --quiet --timeout-ms 120000 \
  --replay "$ROOT/docs/goldens/example-multiply.jsonl"
