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

The shipped compacting goldens record three journeys. Refusal (four swaps,
then `context_budget`):

```bash
PICODE_EXPECT_EXIT=1 bash .cursor/skills/verify-picode/scripts/drive-golden.sh \
  docs/goldens/compacting.jsonl \
  "$(cat .cursor/skills/verify-picode/scripts/compacting-task.txt)" \
  --context-window 18000 --no-offload
```

Complete (five swaps, 2/2 acceptance, reviewer verdict, 17 turns):

```bash
bash scripts/replay-compacting-complete.sh
```

Real repository (this project's 91-file clone, one seeded bug, one swap, 3/3):

```bash
bash scripts/replay-realrepo-debug.sh
```

## Driving it with the helper

Refusal evidence (`verification/evidence/<UTC>/replay.txt`): exit 1 by design;
`Status: failed`; `Failure: context_budget`; `Compactions: 4`; four
`compaction_committed` events; four sidecars; no `replay_miss`. Four
checkpoints were committed and the newest slice still did not fit the 18K
window, so the loop refused to send rather than overflow.

Complete evidence: exit 0; `Status: complete`; `Acceptance: 2/2 passed`;
`Compactions: 5`; `"iterations": 17`; five swaps and the reviewer verdict, all
from the recording. The live run behind it also used `history_recover` on the
sidecar name printed by the checkpoint.

## Gotchas

- Without the recorded switches (`--context-window 18000 --no-offload` for the
  refusal and the real-repo run, `--context-window 12000 --no-offload` for the
  complete run) the replay misses at the first decision.
- The real-repo replay depends on the recorded project map: the seed's
  `AGENTS.md` must stay byte-identical (CRLF, kept by `-text` in
  `.gitattributes`); do not reformat it.
- Sidecar names are content hashes, not timestamps. Never assert a literal
  name; assert the file count and the `history-` prefix.
- The compacting transcript replays summaries from the recording; a real
  (non-replay) compaction calls the provider and can take up to the 90s shard
  deadline per attempt.
- A run whose context never crosses the window legitimately reports
  `Compactions: 0`; that is not a compaction bug.