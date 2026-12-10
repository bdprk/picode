# Offline replay

A recorded transcript answers every layer — model decisions, tool
observations, command results, compaction summaries, reviewer verdicts — so a
complete agent journey runs with no provider call. A miss is an error, not a
fallback.

## Sub-features

- Five-layer golden replay (`docs/goldens/example-multiply.jsonl*`).
- Strict `replay_miss` at call N when the assembled context changed.
- Seed tree (`docs/goldens/seed/`) committed into a throwaway git repo.

## How to get to it (user POV)

The user has a recorded transcript and runs the same task offline:

```bash
picode "<task>" --cwd <repo> --replay docs/goldens/example-multiply.jsonl
```

The task text must be the one the transcript was recorded with; replay is
keyed on the assembled messages.

## Driving it with the helper

```bash
npm run build
bash .cursor/skills/verify-picode/scripts/drive-golden.sh
```

Expected evidence (`verification/evidence/<UTC>/replay.txt`): exit 0;
`Status: complete`; `Acceptance: 1/1 passed`; the `--- outcome ---` JSON has
`"iterations": 9`, `"compactions": 0`; no `replay_miss` anywhere. The temp
workspace still shows the seed tree: replay re-appends the recorded tool
observations to `.agent/run.jsonl` instead of re-running edits on disk. The
proof of the edit is the recorded observation and the green acceptance, not a
modified `src/math.cjs`.

## Gotchas

- Adding a word to the task makes the same golden fail at call 1 with
  `replay_miss` — that is the gate proving it is sensitive, not a bug.
- Non-model switches are part of the key: replaying a golden recorded with
  `--context-window 18000 --no-offload` without those flags misses.
- `dist/` must be rebuilt after source changes; the helper drives the binary.
- Replay needs no credentials at all: the CLI builds a model object from the
  built-in catalog and answers every layer from the recording. A machine with
  no keys and an empty home still replays the golden.