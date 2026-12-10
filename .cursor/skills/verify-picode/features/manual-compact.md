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

Status: the recognizer and the service path are unit-tested
(`test/command.test.ts`, `test/compaction.test.ts`); an end-to-end drive
through the binary needs a provider and has not been recorded here yet. When
driving it, capture the printed outcome, the exit code, and the new
`compaction_committed`/sidecar entries.

A fresh workspace with no log is the cheap empty-log journey; it needs a
provider because the session is built (and can summarise) even when the answer
is "nothing":

```bash
WORK="$(mktemp -d)"
( cd "$WORK" && git init -q -b main )
node dist/main.js "/compact" --cwd "$WORK"
rm -rf "$WORK"
```

Expected: `nothing to compact (no summarizable events in the frozen slice)`,
exit 0.

With a populated log: `compacted up to seq <N>`, exit 0, a new
`compaction_committed` event in `.agent/run.jsonl`, and a
`history-<digest>.jsonl` sidecar. When every shard fails:
`nothing to compact (every shard failed (<first reason>))`, exit 1.

## Gotchas

- Requires a provider key / provider config (`PI_PROVIDER`, `PI_MODEL`), even
  for the empty-log case; check `doctor.sh` first.
- A prompt that merely contains the word compact is a task; only a prompt
  starting with `/compact` is the command.
- It refuses while another prompt is running (`session_busy`), which the
  one-shot CLI never is.
- The 90s shard deadline applies; a slow provider makes the command slow rather
  than silently empty.