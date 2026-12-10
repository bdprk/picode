---
name: verify-picode
description: Drive the picode coding-agent CLI (installed binary or source) the way a user does — offline replay of the shipped golden transcripts, manual /compact, and real provider runs — and capture terminal evidence. Use when verifying changes to the agent loop, compaction, acceptance gates, tools, or record/replay.
---

# Verify picode

picode is a one-shot autonomous coding agent: `picode "<task>" --cwd <repo>`. It
works inside a git repository, appends every event to `<repo>/.agent/run.jsonl`,
and prints a handoff report. A run either edits real files and runs real
commands (provider required), or replays a recorded transcript offline (no
provider calls). There is no server and no long-lived process: every drive is
one process, so instances cannot collide as long as each gets its own `--cwd`.

Primary surface: the built CLI (`dist/main.js`). Secondary: source runs
(`node --import tsx src/main.ts`, what CI's `replay:golden` uses) and the
fake-model demos (`npm run demo:pi`, `npm run cli`), which need no provider.

## Launch

```bash
npm ci                      # once per checkout
npm run build               # tsc -> dist/
node dist/main.js --version # ready when this prints: picode 0.1.0
```

Rebuild after every source change; the helpers below execute `dist/main.js`.
A missing `dist/` is the usual reason a helper fails before doing anything.

## Doctor

```bash
bash .cursor/skills/verify-picode/scripts/doctor.sh
```

Read-only. Checks: Node is at least 20 (the package engine); the build artifact
answers `--version` with `picode 0.1.0`; the golden transcripts and their seed
trees exist; whether a provider key / `~/.pi` provider config is present
(informational — only real runs and `/compact` need it; replay never contacts a
provider).

## Drive

Helpers live beside this file under `scripts/`. Invoke them from anywhere; they
locate the repo root themselves.

```bash
# The shipped example golden: contract -> failing baseline -> edit -> green -> review.
bash .cursor/skills/verify-picode/scripts/drive-golden.sh

# The compacting golden: two large reads force committed checkpoints, then the
# recorded run ends in a context_budget refusal (expected exit 1).
PICODE_EXPECT_EXIT=1 bash .cursor/skills/verify-picode/scripts/drive-golden.sh \
  docs/goldens/compacting.jsonl \
  "$(cat .cursor/skills/verify-picode/scripts/compacting-task.txt)" \
  --context-window 18000 --no-offload

# The complete compacting golden: five committed swaps, 2/2 acceptance, the
# reviewer verdict, 17 turns.
bash scripts/replay-compacting-complete.sh

# A recorded run on this project's own clone: one seeded bug, one swap, 3/3.
bash scripts/replay-realrepo-debug.sh

# Manual /compact end to end, offline: a log rebuilt from the compacting
# golden's first frozen slice, replayed against its recorded summaries.
bash .cursor/skills/verify-picode/scripts/drive-manual-compact.sh

# Manual compaction on a live workspace (provider required; see features/manual-compact.md).
node dist/main.js "/compact keep the failing parse test" --cwd <repo>
```

`drive-golden.sh` builds an isolated git repo in `mktemp -d`, copies the seed
tree for the chosen golden, runs the replay, and writes evidence. It removes
only the workspace it created. Set `PICODE_EXPECT_EXIT=n` when the recording
ends in a deliberate refusal; the helper then proves the exit code instead of
treating it as a harness failure.

For a real (non-replay) run:

```bash
PI_PROVIDER=<provider> PI_MODEL=<model-id> node dist/main.js "<task>" --cwd <isolated-repo> --quiet
```

Use a throwaway repo seeded with the feature's starting state. The agent edits
real files, so never point it at this checkout unless you mean to.

## Evidence

Each helper run writes `verification/evidence/<UTC-timestamp>/replay.txt`:
the full stdout/stderr, the exit code, the golden and switches used, and a
listing of the files the run left in its workspace (`.agent/run.jsonl`,
`.agent/history/`, edited sources). `verification/` is gitignored; the
evidence survives the helper's cleanup and is the proof to quote.

Proof standards:

- exercise the real user path (the binary with `--replay`, not a unit harness);
- capture the action and the resulting state: exit code, the handoff lines
  (`Status:`, `Acceptance:`, `Compactions:`), the `--- outcome ---` JSON, and
  side effects on disk (sidecar files, `run.jsonl` event types);
- absence of `replay_miss` is part of the proof — a replay that silently fell
  through to a provider is not offline;
- a replay reproduces the trajectory, not the mutations: recorded tool
  observations are re-appended to the log, so the temp workspace still shows
  the seed tree. Judge writes from `run.jsonl`, not from files on disk.

## Cleanup

The helpers trap `rm -rf` on their own `mktemp -d` workspace on any exit path.
They never kill processes by name, and they never touch `verification/`.
A failed drive leaves no process behind (each run is one process, already
exited) — only evidence.

## Feature map

Index: [`features/README.md`](features/README.md). It covers offline replay,
compaction with sidecar history, and the manual `/compact` command; each file
names the exact drive command and the observable end state.

For keeping the map honest as the app changes, use `/maintain-verification-skill`.