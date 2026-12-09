# pi-context-agent-压缩

An autonomous coding-agent harness for **long-running, large coding tasks**.
No confirmation prompts: actions are allowed by policy or refused in code, and
a run ends with a handoff report instead of a question.

Built on the pi ecosystem, but deliberately **only** on `@earendil-works/pi-ai`
(model calls). The loop, the event log, and compaction belong to this project —
see [docs/adr/0001-pi-integration.md](docs/adr/0001-pi-integration.md).

## Core idea

Context is a cache. The source of truth is the append-only event log plus the
repository and the test results. Every context view is a projection that can be
rebuilt from those, so compaction evicts cache instead of destroying memory.

## What it enforces

1. **No contract, no code change.** `contract_set` must validate before any
   `edit`/`write`. The contract is sealed; a quiet edit fails the audit until
   `contract_revise` records a reason and re-seals.
2. **No proof, no completion.** The checks must fail first (red), then pass
   after the repair, on the *current* tree. A pass on untouched code proves
   nothing and is refused.
3. **No prompts for safety.** Unknown tools, destructive commands, and paths
   escaping the workspace are refused before execution. Tool subprocesses get a
   minimal environment.
4. **Work is always recoverable.** A WIP commit after every tool batch; a green
   commit only when acceptance passes. Green is the rollback target.
5. **Partial is a legal terminal state.** A run that cannot finish parks with a
   recorded reason. Parking is explicit: every remaining subtask blocked, a
   failure retried past its allowance, or many turns with no passing acceptance.
   A parked run is `partial`, never `complete`.
6. **Anchors survive compaction.** The requirement, user constraints, and every
   acceptance check are collected after assembly; any the summary dropped are
   forced back in as a bounded `[ANCHORS - DO NOT DISCARD]` block.
7. **Narrative may drift, facts may not.** Summaries are iterative; the fact
   ledger, failure memory, degradation metrics, and cache numbers come from the
   log.

## Architecture

```
app/        composition root (cli, demos, real-model entry)
adapters/   fs, process, pi, fake
runtime/    loop, services, ports
core/       pure domain
```

Enforced by `test/layering.test.ts`: `core` imports no outer layer and no
`node:` builtins, `runtime` imports no adapter, adapters never cross-import.

## Commands

```bash
npm install
npm test                  # 169 tests
npm run typecheck         # tsc --noEmit
npm run demo              # auto compaction mid-run, real files, red->green
npm run demo:long-task    # contract -> ledger -> red -> repair -> green -> handoff
npm run demo:repo         # same, inside a real git repo, with checkpoints
npx tsx src/eval/run.ts   # eval baseline (scripted model, no network)
npx tsx src/eval/run.ts --real   # same tasks against a real provider
npm run cli               # <text> | /compact | /status | /eval | /handoff | /quit
```

## Compaction pipeline

1. **Measure** — provider `usage` is the anchor; only the tail is estimated.
   CJK weighs ~1 token/char, ASCII ~1/4. Self-calibrates from observed usage and
   always errs high.
2. **Offload** — tool output above 4 000 chars goes to the sidecar; the context
   keeps head + tail + a pointer and the identifiers worth searching.
3. **Decide** — pure `decideCompaction`: precompute in the lead window (never
   blocking), swap at the trigger, force one blocking swap if a turn overshoots.
4. **Precompute** — freeze the watermark synchronously, then three shards
   (intent & progress / code & errors / user words) summarize in parallel.
5. **Commit** — append `compaction_committed` + `context_view_swapped`, write
   the frozen slice to the sidecar.
6. **Assemble** — a *byte-stable head* first (sealed contract, project map,
   skills index), then the checkpoint + fact ledger + sidecar pointer + verbatim
   user words, then a *volatile block* (task ledger, failure memory, persistent
   memory) immediately before the recent turns, then the raw recent turns.
   `test/stable-prefix.test.ts` asserts head equality.
7. **Verify retention** — anchors are collected and checked after assembly;
   missing ones are re-injected.
8. **Commit only at a boundary** — precompute whenever helpful, but a swap
   lands only when a subtask completes, on manual `/compact`, or as an emergency
   above the usable ceiling. A tool call and its result are never split.
9. **Recover** — `history_search` and `history_recover` read exact bytes back.
   There is deliberately no model-side `compress`.

## Stopping without a human

`core/parking.ts` decides when an unattended run may stop trying: every remaining
subtask blocked, a failure retried past its allowance, or many turns with no
passing acceptance. A parked run is `partial` with a recorded reason.

## Measuring degradation

`core/metrics.ts` computes from the log alone: repeated reads, repeated
unresolved errors, identical repeated observations, guard refusals, blocked
completions, compactions, offloads.

## Acceptance integrity

- **Sealed** — digest over requirement + criteria at Gate 0.
- **Red-first** — the first run must fail, or `initialExpectation: "na"` with a
  written reason.
- **Frozen paths** — `frozenPaths` need a revision event.
- **Tamper detection** — deleted tests, added `skip`/`only`/`xfail`, tautologies.

## Independent review

`core/review-prompt.ts` + `adapters/pi/reviewer.ts`. The reviewer gets a fresh
context and reads only: the user's own words, the sealed contract, the
acceptance results, and the git diff (untracked files included). The author's
own summary is deliberately excluded, and a test asserts that assistant prose
never reaches it.

A malformed verdict counts as a refusal, never an approval. An *unreachable*
reviewer is an infrastructure fault: the run stops with `reviewer_unavailable`
instead of retrying the same completion until the cap.

## Status

- 169 tests pass; `tsc --noEmit` clean.
- `demo:repo` runs the full loop in a real git repository: red, repair, green,
  WIP + green checkpoints, and a correct source file on disk.
- The pi-ai adapter compiles and its encode/decode path is covered by golden
  transcripts. **It has not been run against a live provider here**: this
  machine has no API key, so real-call behaviour is unverified.

## Known limitations

- No live-model run yet (no key). Token calibration and cache metering are
  implemented but only exercised with synthetic usage.
- Cache metering reports hit ratio and swap count; it does not yet attribute
  misses (TTL expiry vs swap vs model switch).
- Acceptance `expect` is treated as exit code only; output matching and file
  existence assertions are not parsed.
- Tamper detection is textual; a determined agent could restructure a test
  file. Red-first is the stronger defence.
- No repo map yet; tools are path-based exact replacements.
- Eval tasks are scripted; a real-provider baseline is not yet recorded.

## Next steps

1. Run the real-model path with a provider key; record golden transcripts and a
   behavioural eval baseline on 5–10 real long tasks.
2. Repo map (symbols/imports) and targeted test selection.
3. Cache miss attribution (TTL vs swap vs model switch).
