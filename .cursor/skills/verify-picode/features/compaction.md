# Compaction and history

When the measured context approaches the window, picode freezes older events,
summarises them in three parallel shards, and commits a checkpoint at a phase
boundary. The raw events stay recoverable through a content-addressed sidecar
file; the sandwich context carries the summary, the fact ledger, the sidecar
name, and the newest turns.

## Sub-features

- Automatic precompute at the lead threshold; commit at a boundary or on
  emergency.
- Three-shard summarisation (intent/progress, code/errors, user verbatim);
  failed shards are marked, never silently filled.
- Sidecar written as `.agent/history/history-<content-digest>.jsonl`; the name
  is deterministic across a recording and its replay.
- `history_search` / `history_recover` read the sidecar back.
- Watermarks never move backwards; a tool call is never split from its result.

## How to get to it (user POV)

A long task over two large files, with a small window so the budget forces
compaction:

```bash
picode "<task>" --cwd <repo> --context-window 18000 --no-offload
```

The shipped compacting golden records exactly this journey:

```bash
PICODE_EXPECT_EXIT=1 bash .cursor/skills/verify-picode/scripts/drive-golden.sh \
  docs/goldens/compacting.jsonl \
  "$(cat .cursor/skills/verify-picode/scripts/compacting-task.txt)" \
  --context-window 18000 --no-offload
```

## Driving it with the helper

Expected evidence (`verification/evidence/<UTC>/replay.txt`): exit 1 by design;
`Status: failed`; `Failure: context_budget`; `Compactions: 4`; the
`--- outcome ---` JSON reports `"compactions": 4`; the run's
`.agent/run.jsonl` has four `compaction_committed` events; the evidence's
`.agent/history` listing shows four `history-<digest>.jsonl` files; no
`replay_miss`. The refusal is the recorded end state: four checkpoints were
committed and the newest slice still did not fit the 18K window, so the loop
refused to send rather than overflow.

## Gotchas

- Without `--context-window 18000 --no-offload` the run takes a different path
  and the replay misses at the first decision.
- Sidecar names are content hashes, not timestamps. Never assert a literal
  name; assert the file count and the `history-` prefix.
- The compacting transcript replays summaries from the recording; a real
  (non-replay) compaction calls the provider and can take up to the 90s shard
  deadline per attempt.
- A run whose context never crosses the window legitimately reports
  `Compactions: 0`; that is not a compaction bug.