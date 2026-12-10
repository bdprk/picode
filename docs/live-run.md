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

## Real-repository debugging run (the packaged CLI)

Date: 2026-12-10. A disposable clone of this repository (91 files, 384 tests)
was seeded with one regression: `compareCodeUnits` reversed, so the non-ASCII
key-order test fails. The task was "find and fix the source bug without
changing any test file; first call `contract_set`". Running the globally
installed `picode` (the npm tarball) in cmd's companion Git Bash:

```
Status: complete
Acceptance: 3/3 passed
iterations: 21
tool calls: 20 (8 offloaded)
compactions: 0
```

The diff against the seed commit is exactly `src/core/replay-key.ts`, one line;
no test file changed; the targeted test is 12/12 again. The agent spent most
turns reading (repo map, handler, acceptance, replay key) and used
`history_recover` on an offloaded observation. This is the product path a user
takes, not a fixture: npm-installed binary, real TypeScript repo, real test
suite, independent reviewer.

The same seeded clone was run again with pressure: `--context-window 18000
--no-offload`, recording every layer. This time:

```
Status: complete
Acceptance: 3/3 passed
iterations: 17
compactions: 1
diff: src/core/replay-key.ts, 1 line
```

A real-repository journey that compacts and still finishes. The recording
replays offline (`scripts/replay-realrepo-debug.sh`) and ships as
`docs/goldens/realrepo-debug.jsonl`. The replay workspace is not the original
checkout: recorded tool observations and commands are re-appended, and the
only live dependency is the project map. It must be the exact recorded bytes —
`AGENTS.md`'s first 2500 chars with CRLF — which the `-text` attribute keeps in
the seed.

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

Correction (2026-12-10): those clean-clone runs were on Windows/Git Bash, so
they did not exercise GitHub's Linux runner. Actions had actually been red: the
sidecar escape test used a literal `C:/Windows/...` path, which is absolute on
Windows but relative on Linux, so it resolved inside the store and surfaced
ENOENT instead of the refusal under test. The test now builds the escaping
absolute path from the temp root (`cd835fa`). The GitHub Actions run on that
commit is green: npm ci, typecheck, 370 tests, build, `replay:golden`, and
`replay:compacting`.

The workflow now has a second `windows-latest` job that runs the same suite,
both replays, and the offline manual `/compact` drive under Git Bash. Both
jobs were green on `0158e50`; the Windows job is the one that exercises CRLF,
path separators, and MSYS argument rewriting.

Both compacting shapes are now captured and replay: the overflow refusal and a
*complete* run with the reviewer verdict in the same transcript (below).

The installed `dist/` binary replays the same shipped golden as well:
complete, 1/1 acceptance, 9 iterations, no provider call. Re-verified after the
record/replay and CLI changes with a freshly packed tarball (`npm pack`,
`npm install -g`): `picode --version` reports 0.1.0, and the installed command
replays the golden with no provider keys and an empty home — complete, 1/1, 9
turns, exit 0. CI packs the tarball, installs it globally, and runs that same
drive (`scripts/replay-installed.sh`) on Linux and Windows, so the artifact a
user actually gets is exercised, not just the source.

Replay also needs no credentials: with an empty `HOME`/`USERPROFILE` and every
provider key unset, both `replay:golden` and `replay:compacting` exit 0
(verified 2026-12-10). The CLI builds a model object from the built-in catalog;
the recorded model, tools, commands, summaries, and reviewer answer instead.
The same two journeys are driven through `dist/main.js` by the project
verification skill, with evidence under `verification/`.

The manual `/compact` command is also driven end to end offline: the skill
rebuilds a log from the compacting golden's first frozen slice and replays its
recorded summaries through the binary. The log is a fixture, the command path,
summary lookup, checkpoint commit, and sidecar write are real. CI runs it. On
Git Bash the argument arrives path-mangled (`D:/.../Git/compact`); the
recognizer accepts that form, which is what makes the command usable in the
shell most Windows users have.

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

- Attempt 8 (30K window, 480s budget): the model chose 200-line chunked reads,
  so the context never approached the usable line; the run hit its wall-clock
  budget with 0 compactions. The chunking was the model's reading strategy,
  not a harness fault.
- Attempt 9 (30K window, 20 min budget, long-line specs so any read returns
  the whole file): the model read 24.2 KB + 13.5 KB in two calls and completed
  2/2 with zero compactions. The peak stayed just under usable 15000, and the
  only completed-subtask boundary arrived at the end without a commit. The
  precompute did run and recorded real shard text, so summarisation works —
  but one of the three shards came back empty, which is why an empty answer
  is now retried once before that shard is dropped.

- Attempt 10 (18K window, long-line specs, 20 min): three checkpoints committed
  (frozen up to 12/17/34), the run completed with 2/2 acceptance in 14
  iterations. This is the run that proved the emergency path works. Its
  recording predates deterministic sidecar names, so replaying it missed at
  call 4 — the checkpoint's absolute timestamped path is part of the messages.
- Attempt 11 (same settings): the model repeated work, hit 40 iterations with 0
  compactions and no acceptance — a gateway outlier, not a harness regression.
- Attempt 12 (same settings, deterministic sidecar names): four checkpoints
  committed, then the loop refused: `still 10904 tokens after compaction, usable
  is 9000`. The recording replays offline to exactly the same four swaps and the
  same refusal, with the same sidecar names — this is the shipped
  `docs/goldens/compacting.jsonl`, and CI asserts it.
- Attempt 13 (same settings): 40 iterations, six repeated contract_set calls, 0
  compactions — another outlier.
- Attempt 14 (20K window): after 19 tool calls and four repeated contract_set
  calls with no compaction, the recording was stopped. The gateway was in the
  same flailing mode as attempts 11 and 13; more spend would not have produced
  a transcript worth keeping.

Those repeated contract_set calls exposed a hole rather than being merely
wasteful: every call re-sealed a fresh contract and re-ran the baseline, so a
struggling model could replace the acceptance target mid-run. The handler now
refuses a second seal inside one run, shows the contract that stands, and lets
a new run seal again (`handlers.test.ts`).

- Attempt 15 (20K window, one-seal guard active): the guard did its job — one
  contract_recorded, no re-seal loop. The model then re-read `docs/spec1.md`
  after every swap; eight checkpoints in about 19 tool calls with no
  convergence, so the recording was stopped. The window was too small for a
  task that demands two full reads: each fold drops text the model insists on
  re-reading.

- Attempt 16 (three 12 KB specs, 12K window): the run completed with 2/2
  acceptance, five committed swaps, the reviewer verdict, and 17 iterations.
  It also called `history_recover` on the deterministic sidecar name — the
  first live run to read a checkpoint back through the sandwich pointer. The
  replay reproduced all five swaps and acceptance, then missed at the review:
  the reviewer key hashed the compaction event's *absolute* sidecar path, and
  the replay runs under a different workspace root.
- Attempt 17 (same): the gateway produced a different trajectory and the run
  failed `context_budget` after six swaps; not used.

The reviewer key now keeps only the sidecar file name (content-addressed),
dropping the workspace directory. Migrating attempt 16's stored verdict to the
corrected key — same verdict, same events, recomputed key — made the recording
replay exactly: complete, 2/2, five swaps, reviewer verdict, 17 turns, no
`replay_miss`. It ships as `docs/goldens/compacting-complete.jsonl`; CI replays
it on Linux and Windows beside the overflow golden.

Seventeen attempts now, two stopped early. The gateway rotates backends, and a
run can also flail for its whole budget; the compacting goldens are the two
shapes that replay: the overflow refusal and the complete journey with review.

Negative check: adding a phrase to the task prompt makes the golden fail at
call 1 with `replay_miss` — verified for the example golden, the overflow
golden (16 recorded decisions), and the complete golden (17). CI now runs the
negative check on every push, on Linux and Windows: a modified prompt that
still replayed would fail the build rather than quietly weaken the gate.
