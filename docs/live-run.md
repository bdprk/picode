# Live run evidence

A real model, a real repository, a real fix. This is not a scripted demo.

## Setup

- Provider: a local OpenAI-compatible gateway (`magpie`, `http://127.0.0.1:3425/v1`), model `group/baidu-first-rotate`.
- Task repo: a fresh git repository with a buggy `src/math.cjs` (`multiply` added instead of multiplying) and a failing `test/math.test.cjs`.
- Command: `PI_PROVIDER=magpie PI_MODEL=group/baidu-first-rotate npm run agent -- "<task>" --cwd <repo> --timeout-ms 300000`

## Trace (24 events)

```
1  run_started
2  user_message
3  tool_started   read  test/math.test.cjs
4  tool_completed success
6  tool_started   read  src/math.cjs
7  tool_completed success
9  tool_started   contract_set  criteria: node --test test/math.test.cjs
10 contract_recorded
11 baseline_checked          <- the runtime runs the checks before any edit
14 tool_started   edit  src/math.cjs  (a + b -> a * b)
15 tool_completed success
17 system_note    [GUARD acceptance_not_run]
19 tool_started   acceptance_run
20 acceptance_checked
23 assistant_message
24 run_completed
```

The `baseline_checked` event is the key difference from a scripted run: the
red state was captured by the runtime at seal time, before the model could
touch the file. The model did not have to remember to test first.

## Result

```
Status: complete
Acceptance: 1/1 passed
Checkpoints: 2 total, 1 green (tag pi-green-22)
Cache: cache hit 94.1% over 8 responses
Usage: 1145 in / 912 out / 18176 cache-read
Iterations: 8
```

The file on disk was verified independently:

```js
exports.multiply = function multiply(a, b) {
  return a * b;
};
```

`node --test test/math.test.cjs` passes.

## Why the cache rate matters

An earlier live run reported **57.6%**. The cause was structural: the task
ledger and failure memory were rendered *before* the recent messages, so every
ledger change invalidated the whole conversation prefix.

Moving per-turn state to the very end of the request, after the append-only
history, raised the measured hit rate to **93–96%** on subsequent live runs.
The rule is recorded as an invariant and enforced by `test/stable-prefix.test.ts`:
nothing volatile may precede the append-only region.

## Second live run (different task)

A separate run on the same setup completed in 16 iterations with 93.7% cache
hit rate and 1/1 acceptance, including a live reviewer approval and a green
checkpoint. Two consecutive live runs completing with different prompt
phrasings is the current evidence base; a larger corpus is still pending.

## Live compaction run (forced small window)

To prove compaction works with a real model rather than a script, the same
provider was run against a repository with a 28 KB spec plus a failing test,
with the window forced to 40 000 tokens and tool-output offload disabled.

```
Status: complete
Acceptance: 1/1 passed
Compactions: 1
Cache: cache hit 84.5% over 16 responses
Checkpoints: 2 total, 1 green
Iterations: 16
```

The model read the spec, crossed the trigger, the runtime summarized the
frozen prefix in the background, swapped the view, and continued to a green
acceptance run. The sidecar holds the exact pre-compaction events, and the
model finished the task without losing the requirement.

This run also surfaced a Windows-specific bug: a CRLF file could not be
exact-match edited with the LF text the model sends. The edit tool now retries
with both sides normalized; a regression test covers it.
