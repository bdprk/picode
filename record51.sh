#!/bin/bash
set -u
ROOT="$(cd "$(dirname "$0")" && pwd -P)"
PARENT="$(cd "$ROOT/.." && pwd -P)"
TASK="修复 src/math.cjs 里的 multiply，让 node --test test/math.test.cjs 通过。第一步必须先调用 contract_set 记录验收契约。"
GOLDEN="$PARENT/goldens/realtask51.jsonl"
rm -rf "$PARENT/realtask51"
mkdir -p "$PARENT/realtask51/src" "$PARENT/realtask51/test" "$PARENT/goldens"
rm -f "$GOLDEN" "$GOLDEN.tools" "$GOLDEN.commands" "$GOLDEN.reviews" "$GOLDEN.summaries"
cd "$PARENT/realtask51" || exit 1
git init -q -b main
printf 'exports.multiply = function multiply(a, b) {\n  return a + b; // bug\n};\n' > src/math.cjs
printf 'const test = require("node:test");\nconst assert = require("node:assert");\nconst { multiply } = require("../src/math.cjs");\ntest("multiply", () => assert.equal(multiply(3, 4), 12));\n' > test/math.test.cjs
git add -A
git -c user.name=t -c user.email=t@t commit -q -m seed
cd "$ROOT" || exit 2
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 2>/dev/null || true
export PICODE_REPLAY_DUMP="$PARENT/dump51"
PI_PROVIDER=magpie PI_MODEL=group/baidu-first-rotate node --import tsx src/main.ts "$TASK" \
  --cwd "$PARENT/realtask51" --quiet --timeout-ms 300000 --record "$GOLDEN"
