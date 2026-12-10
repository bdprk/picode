#!/bin/bash
set -eu
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd -P)"
APP="$ROOT/dist/main.js"

echo "repo: $ROOT"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -ge 20 ]; then
  echo "ok   node: $(node --version) (package requires >=20)"
else
  echo "FAIL node $(node --version) is below the package's >=20 engine"
  exit 1
fi
if [ ! -f "$APP" ]; then
  echo "FAIL build artifact missing: $APP (run npm run build)"
  exit 1
fi
VERSION="$(node "$APP" --version 2>&1 || true)"
if [ "$VERSION" != "picode 0.1.0" ]; then
  echo "FAIL unexpected version: $VERSION"
  exit 1
fi
echo "ok   build artifact: $VERSION"

for golden in docs/goldens/example-multiply.jsonl; do
  if [ -f "$ROOT/$golden" ]; then
    echo "ok   golden: $golden"
  else
    echo "FAIL golden missing: $ROOT/$golden"
    exit 1
  fi
done
for seed in docs/goldens/seed/math.cjs docs/goldens/seed/math.test.cjs; do
  if [ -f "$ROOT/$seed" ]; then
    echo "ok   seed: $seed"
  else
    echo "FAIL seed missing: $ROOT/$seed"
    exit 1
  fi
done
for optional in docs/goldens/compacting.jsonl docs/goldens/seed/compacting/docs/spec1.md docs/goldens/compacting-complete.jsonl docs/goldens/seed/compacting-complete/docs/spec1.md docs/goldens/realrepo-debug.jsonl docs/goldens/seed/realrepo-debug/AGENTS.md; do
  if [ -f "$ROOT/$optional" ]; then
    echo "ok   compacting asset: $optional"
  else
    echo "note compacting asset missing: $optional (the compaction journey cannot be driven here)"
  fi
done

if [ -n "${PI_API_KEY:-}" ] || [ -n "${ANTHROPIC_API_KEY:-}" ] || [ -n "${OPENAI_API_KEY:-}" ] || [ -n "${DEEPSEEK_API_KEY:-}" ]; then
  echo "ok   provider key present (real runs and /compact available)"
elif [ -f "${HOME:-/nonexistent}/.pi/agent/models.json" ] || [ -f "${HOME:-/nonexistent}/.pi/models.json" ] || [ -f "${USERPROFILE:-/nonexistent}/.pi/agent/models.json" ]; then
  echo "ok   ~/.pi provider config present (real runs and /compact available)"
else
  echo "note no provider key or ~/.pi provider config; replay works offline, real runs and /compact do not"
fi
echo "doctor: this instance is worth driving"