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

## Repeated runs in the same repository (the stale-green bug)

Two consecutive invocations in one repository exposed a class of bug that a
single clean run cannot: the log is append-only and per repository, so the
second run sees the first run's events. Three separate leaks were found and
fixed, each with a regression test:

- **Stale green.** Completion accepted an `acceptance_checked` recorded before
  the current seal or before the current run started. A fresh run could claim
  done without touching the tree. Evidence now has to be recorded after
  `max(latest seal, run start)`.
- **Replayed prose.** The recent-turns band replayed the earlier process's
  conversation verbatim. The model read "already fixed" in old prose and
  answered without reading the file, while the tree had actually moved. Raw
  turns are now scoped to the current session (run-id prefix); continuity comes
  from the checkpoint, fact ledger, and lessons, which are derived facts.
- **Unbounded untested edit.** An edit without acceptance disabled the stall
  detector forever, so such a run spun to the iteration cap (40). The edit
  still gets a full allowance, but a model that keeps answering without
  checking its own edit now parks `no_progress` (observed: 27 iterations).

After the fixes, the same scenario — a repository with four earlier runs, a
tree reset to the buggy seed — completed again:

```
Status: complete
Acceptance: 1/1 passed
Cache: cache hit 89.0% over 17 responses
Iterations: 17
```

Fresh repository, same task, same provider: complete, 1/1, 94.1% cache.

## Forced 12K window (current code)

The same spec-plus-bug repository, with the window forced to 12 000 tokens and
tool-output offload left on, triggered real compaction on the current code:

```
compactions: 4 across runs
last run:    frozenUpTo 72, 77, 82  tokensBefore 14.7K, 17.4K, 19.6K
sidecars:    .agent/history/*.jsonl written (up to 266 frozen events)
```

This run then hit its 480-second wall clock on a slow rotating gateway with 43
tool calls. The failure is a speed limit, not a compaction fault: each swap
froze a prefix, wrote the sidecar, and continued from the summary.

Two bugs surfaced while forcing it, both fixed:

- a 12K window had usable = 0, because the default reserve is 16K. The reserve
  is now capped at a quarter of the window; a run can compact into it.
- with offload explicitly disabled, a single 28 KB read can exceed the whole
  usable context. That is now refused with the actual numbers and the remedy
  (raise the window, or let offload turn the read into a pointer) instead of a
  bare "compaction produced nothing".

## Tool-output offload and green-beats-park (real run)

A 58 KB data file with the searched value at line 900 (far past any head/tail).
The read was offloaded (`offloads=2`), the model recovered the exact line,
wrote only the value into `answer.txt`, and acceptance passed 1/1.

The first time this scenario ran, the model completed and acceptance passed,
yet the run parked `failure_exhausted` for a command it had retried three times
on the way. Completion is now tried before parking, and the acceptance gate no
longer escapes when a park is "justified"; the re-run completes:

```
Status: complete
Acceptance: 1/1 passed
Cache: 90.6% over 15 responses
offloads: 2
```

## Golden transcript: record once, replay offline (real provider)

Date: 2026-12-09. Same rotation model and gateway as above.

```
record: complete, 1/1 acceptance, 13 iterations, 81.4% cache
golden: goldens/realtask24.jsonl, 13 decisions, 4.7 KB
replay: fresh repository, --replay, zero provider calls
        complete, 1/1 acceptance, 13 iterations, same usage numbers
```

The replay proves the harness itself is deterministic for this task: the
recorded decisions, applied to an identically seeded repository, reproduce the
outcome. The example is checked in at docs/goldens/example-multiply.jsonl.

The same golden replayed through the **installed global binary** (`picode
--replay`, the `dist/` build rather than the source), in another fresh
repository: complete, 1/1 acceptance, 13 iterations, still no provider call.

## Self-contained golden: three files, no environment

```
record:  complete, 1/1 acceptance, 8 iterations, 82.1% cache
golden:  decisions 2.9 KB, tools 3.7 KB (with handler events), commands 9.0 KB
replay:  fresh repo, no provider call, no tool execution, no shell
         complete, 1/1 acceptance, 8 iterations
```

The tool entries carry the events their handlers appended (contract record,
baseline, acceptance), so the log reconstructs identically on replay. The
replay answers tools from the file, so it does not mutate the workspace: it
proves the harness trajectory, which is what you want to compare across
harness changes.

The layered golden also replays through the **installed binary** (the shipped
`docs/goldens/example-multiply.jsonl*`): complete, 1/1 acceptance, 8 iterations,
exit 0, no provider, no tool execution, no shell.

## Clean-clone CI simulation

A fresh `git clone` of the repository (depth 1), then the workflow's exact steps:

```
npm ci
npm run typecheck
npm test          -> 355 pass, 0 fail
npm run build
npm run replay:golden -> complete, 1/1 acceptance, 8 iterations
```

Exit 0 end to end. The shipped golden replays on a clean checkout with no
provider key and no network beyond `npm install`.

## Compacting goldens: what is and is not captured yet

Five layers are recorded: model decisions, tool observations (with handler
events), command results, compaction summaries, and review verdicts. The
first three replay live end to end. The compaction layer has partial evidence:

- 20K window / 28 KB spec: completed 1/1, precompute summaries recorded
  (97 KB), no commit - the inline read fitted under usable.
- 14K window: completed 2/2, no commit - a 28 KB read is ~7K tokens and
  usable was 7K, so it fits exactly.
- 12K window, offload on: committed 3 compactions, but the model ran 43
  tool calls into the wall clock; no replayable complete transcript.
- 34K window, 3 specs (~48 KB): committed a real compaction (frozenUpTo 15,
  tokensBefore 15672, shards ok/ok/failed) and parked no_progress; the
  recording predates the reviewer layer, so it cannot be fully replayed.
- 34K window, 4 specs (~76 KB): wall-clock timeout, no commit.
- 34K window, 3 specs, reviewer layer on: completed 1/1 but no commit - the
  model did not read enough for cumulative growth, so nothing to replay.

What this means: with a real provider, a commit is model-behaviour dependent,
and forcing it with a tiny window makes this rotating model flail. The summary
and review layers are covered by unit and integration tests (a recorded
compaction replays to the same checkpoint with zero summarizer calls). A single
transcript that commits a compaction AND carries review verdicts is still to
be captured - a recorded next step, not a claimed result.

## Correction: the golden replay is not green after the review layer

The sections above record what happened when they happened. After the review
verdicts became a recorded layer, a fresh recording (19 decisions) replayed
15 of 19 model calls and then missed; the shipped example and the CI replay
step were removed rather than shipping a misleading fixture. The five layers,
their unit/integration tests, and the strict miss behaviour remain. Closing
this determinism gap is the next step for the golden work.

## Fixed: the toolCallId in replay keys

The miss at call 16 was not model behaviour: the model-key hashes rendered
messages (no ids), but the reviewer and summarizer keys hash raw events, and
every `toolCallId` embeds the random session id. A recorded-vs-replay event
diff found it at the first `tool_started`. After stripping it, a fresh real
recording replayed end to end:

```
record: complete, 1/1 acceptance, 9 iterations, 4 golden files (25 KB)
replay: complete, 1/1 acceptance, 9 iterations, zero provider/tool/shell
```

### Update: restored and verified from a clean clone

After the toolCallId fix the example and the CI step were restored. A clean
`git clone` (depth 1) then ran the workflow end to end:

```
npm ci
npm run typecheck
npm test          -> 360 pass, 0 fail
npm run build
npm run replay:golden -> complete, 1/1 acceptance, 9 iterations
```

Exit 0. The first clean-clone attempt also caught a flaky wall-clock test
(40 ms of tool time against a 10 ms budget); the margins were widened to
250 ms / 1 ms so the assertion is not sensitive to timer noise.

The one case still uncaptured is a transcript that commits a compaction
(see the section above): a five-layer recording of a compacting run.

The installed `dist/` binary replays the same shipped golden as well:
complete, 1/1 acceptance, 9 iterations, no provider call.

- 30K window, 27.2 KB + 18.5 KB specs, offload off: the second read needed
  17822 tokens against usable 15000. The emergency summariser returned nothing,
  so the loop refused to send the request. That refusal used to say only
  "nothing old enough to compact away", which misdiagnosed this case (content
  was there; the summarisation yielded nothing). The service now records which
  empty state it hit — an empty frozen slice, shards that returned no text, or
  every shard failing with the first error — and the loop reports it, so the
  same refusal reads e.g. `... produced nothing (all shards produced no
  output)` instead of guessing.

  Probing the configured provider directly found the real cause: slicing
  repetitive filler of 0.5K / 5K / 20K / 78K chars took 3.4s / 24.3s / 40.6s /
  5.2s and every call returned text ("none" for the filler, a real section for
  the largest slice). The service's shard deadline was 30s, so the 5K- and
  20K-char calls were aborted and the compaction reported every shard failed.
  The deadline is now 90s — still a bound on a hung provider, no longer a
  bound on merely slow summarisation. The trigger works; the summarisation
  was being cut off.

Seven real attempts now. A committed compaction has been observed once (34K window,
three specs; frozenUpTo 15, tokensBefore 15672) but that recording predates the
review layer. A compacting transcript that also replays remains open; the
summary and review layers are covered by unit and integration tests.

Negative check: adding a phrase to the task prompt makes the same golden fail at
call 1 with `replay_miss`, so the CI gate is sensitive rather than vacuous.
