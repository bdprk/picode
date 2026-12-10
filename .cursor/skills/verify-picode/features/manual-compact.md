# Manual `/compact`

The operator can fold the workspace's log into a checkpoint without waiting for
thresholds or a task turn: `picode "/compact [focus]"`. It prints the new
watermark, or the reason there was nothing to compact.

## Sub-features

- `/compact` — fold everything summarisable that is not already frozen.
- `/compact <focus>` — same, with instructions passed to the summariser.
- Honest outcomes: `nothing to compact (<reason>)`, exit 1 only when
  summarisation itself failed.

## How to get to it (user POV)

From a workspace that already has a `.agent/run.jsonl` with unsummarised
events:

```bash
picode "/compact keep the API notes" --cwd <repo>
```

(or `node dist/main.js "/compact …" --cwd <repo>` in this checkout).

## Driving it

Offline proof through the binary:

```bash
bash .cursor/skills/verify-picode/scripts/drive-manual-compact.sh
```

It rebuilds a log from the first frozen slice of the shipped compacting golden,
replays that golden's recorded summaries, and runs `"/compact"` exactly as a
user would. Expected evidence: `compacted up to seq 11`, exit 0, one
`compaction_committed`, one `history-<digest>.jsonl` sidecar. The log is a
fixture derived from the recording, not a live workspace; the command path,
replay lookup, checkpoint commit, and sidecar write are the real ones.

A live workspace works the same way but needs a provider (the summariser is a
real call):

- Fresh log: `nothing to compact (no summarizable events in the frozen slice)`,
  exit 0.
- Populated log: `compacted up to seq <N>`, exit 0, a new
  `compaction_committed` event in `.agent/run.jsonl`, and a
  `history-<digest>.jsonl` sidecar.
- Every shard failed: `nothing to compact (every shard failed (<first reason>))`,
  exit 1.

## Gotchas

- **Git Bash rewrites the argument**: `picode "/compact"` arrives as
  `D:/DevTools/Git/compact` (MSYS path conversion). The parser accepts that
  drive-letter form with trailing words as the focus, so the command still
  works; `MSYS_NO_PATHCONV=1` also prevents the rewrite.
- A live `/compact` needs a provider key / provider config (`PI_PROVIDER`,
  `PI_MODEL`), even for the empty-log case; check `doctor.sh` first. The
  replay-driven helper needs no credentials.
- A prompt that merely contains the word compact is a task; only a prompt
  starting with `/compact` (or the MSYS drive-path form) is the command.
- It refuses while another prompt is running (`session_busy`), which the
  one-shot CLI never is.
- The 90s shard deadline applies; a slow provider makes the command slow rather
  than silently empty.