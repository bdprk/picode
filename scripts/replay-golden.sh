#!/bin/bash
# Replay the shipped golden in a fresh workspace: no provider, no tool execution.
# A replay_miss means the harness (prompt, tools, assembly) changed in a way that
# invalidates the golden; re-record it with --record and commit the three files.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TASK="修复 src/math.cjs 里的 multiply，让 node --test test/math.test.cjs 通过。第一步必须先调用 contract_set 记录验收契约。"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/src" "$WORK/test"
printf 'exports.multiply = function multiply(a, b) {\n  return a + b; // bug\n};\n' > "$WORK/src/math.cjs"
printf 'const test = require("node:test");\nconst assert = require("node:assert");\nconst { multiply } = require("../src/math.cjs");\ntest("multiply", () => assert.equal(multiply(3, 4), 12));\n' > "$WORK/test/math.test.cjs"
( cd "$WORK" && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -q -m seed )

unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 2>/dev/null || true

cd "$ROOT"
node --import tsx src/main.ts "$TASK" \
  --cwd "$WORK" --quiet --timeout-ms 120000 \
  --replay "$ROOT/docs/goldens/example-multiply.jsonl"