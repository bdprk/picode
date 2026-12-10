# picode

An autonomous coding-agent harness for **long-running, large coding tasks**.
No confirmation prompts: actions are allowed by policy or refused in code, and
a run ends with a handoff report instead of a question.

Built on the pi ecosystem, but deliberately **only** on `@earendil-works/pi-ai`
(model calls). The loop, the event log, and compaction belong to this project —
see [docs/adr/0001-pi-integration.md](docs/adr/0001-pi-integration.md). The
compaction design is recorded in
[docs/adr/0002-recoverable-compaction.md](docs/adr/0002-recoverable-compaction.md);
what a fresh run may inherit from earlier ones in
[docs/adr/0003-run-scoped-evidence.md](docs/adr/0003-run-scoped-evidence.md).
A real-provider run is written up in [docs/live-run.md](docs/live-run.md).
Every guarantee the harness makes, mapped to the test that enforces it, is in
[docs/harness-spec.md](docs/harness-spec.md).

## Core idea

Context is a cache. The source of truth is the append-only event log plus the
repository and the test results. Every context view is a projection that can be
rebuilt from those, so compaction evicts cache instead of destroying memory.

## What it enforces

1. **No contract, no code change.** `contract_set` must validate before any
   `edit`/`write`. The contract is sealed; a quiet edit fails the audit until
   `contract_revise` records a reason and re-seals. One seal per run: a second
   `contract_set` would silently replace the acceptance target, so it is refused
   and the sealed contract is shown back; a new run may seal again for its tree.
2. **No proof, no completion.** The checks must fail first (red), then pass
   after the repair, on the *current* tree. A pass on untouched code proves
   nothing and is refused. Evidence recorded before the latest seal — or in an
   earlier run in the same repository — is stale: a fresh run proves the tree
   it actually has, even when it believes the work is already done.
3. **No prompts for safety.** Unknown tools are refused; destructive and
   remote-push commands are pattern-refused before execution; the file tools
   refuse paths escaping the workspace. Tool subprocesses get a minimal
   environment. `bash` itself is not a sandbox — see the limitations.
4. **Work is always recoverable.** A WIP commit after every tool batch; a green
   commit only when acceptance passes. Green is the rollback target, so a
   destructive command cannot destroy what is already proven.
5. **Partial is a legal terminal state.** A run that cannot finish says so and
   lists what is missing and why. Parking is explicit: every remaining subtask
   blocked, a failure retried past its allowance, repeated completion attempts
   blocked without acceptance, or many turns with no passing acceptance. A
   parked run reports `partial` with the reason, never `complete`. Completion
   is tried *before* parking, so a run that does prove itself completes even
   when the ledger still holds a blocked subtask or an old failure.
6. **Anchors survive compaction.** The requirement, user constraints, and every
   acceptance check are collected from the log and verified after assembly; any
   that the summary dropped are forced back in.
7. **Narrative may drift, facts may not.** Summaries are iterative; the fact
   ledger, failure memory, degradation metrics, and cache numbers are computed
   from the log. Conversation is replayed only for the current session: an
   earlier process in the same repository contributes facts (checkpoint, ledger,
   lessons), never its prose, so the model cannot inherit a stale belief like
   "already fixed".

## Architecture

```
app/        composition root (cli, demos, real-model entry)
adapters/   fs, process, pi, fake
runtime/    loop, services, ports
core/       pure domain
```

Enforced by `test/layering.test.ts`: `core` imports no outer layer and no
`node:` builtins, `runtime` imports no adapter, adapters never cross-import.
Details: [docs/architecture.md](docs/architecture.md).

## Commands

```bash
npm install
npm run build             # produces dist/main.js
npm test                  # 384 tests
npm run typecheck         # tsc --noEmit
npm run demo              # auto compaction mid-run, real files, red->green
npm run demo:long-task    # contract -> ledger -> red -> repair -> green -> handoff
npm run demo:repo         # same, inside a real git repo, with checkpoints
npm run demo:pi           # full run through the real pi-ai adapter (faux provider, no key)
npx tsx src/eval/run.ts   # eval baseline over 6 real tasks (scripted model)
npx tsx src/eval/run.ts --real   # same tasks against a real provider
npm run cli               # <text> | /compact | /status | /eval | /handoff | /rollback | /quit
npm run verify            # typecheck + tests + the pi-adapter demo
npm run replay:golden     # replay the shipped five-layer golden: no provider, no tools, no shell
npm run replay:compacting # replay four committed swaps + the recorded overflow refusal
npm run replay:compacting-complete # five swaps, 2/2 acceptance, reviewer verdict, 17 turns
npm run replay:realrepo   # this repo's 91-file clone: one seeded bug, one swap, 3/3
bash .cursor/skills/verify-picode/scripts/drive-golden.sh  # drive the built binary; evidence under verification/
npm run agent -- "<task>" [--cwd dir] [--max-tool-calls N] [--timeout-ms N]

# or install the CLI and use it directly:
npm pack && npm install -g ./picode-0.1.0.tgz
picode "<task>" --cwd <repo> --timeout-ms 600000   # streams tool calls and guard notes
picode "<task>" --quiet                          # only the final handoff (30 min budget by default)
picode "<task>" --record goldens/run.jsonl       # record every model decision
picode "<task>" --replay goldens/run.jsonl       # replay offline; a miss is an error
picode "/compact [focus]" --cwd <repo>           # fold the repo log into a checkpoint now and exit
```

Windows (cmd), same product:

```bat
npm install -g .\picode-0.1.0.tgz
picode "fix the failing test" --cwd D:\path\to\repo --timeout-ms 600000
picode "/compact" --cwd D:\path\to\repo
```

`/compact` also works in Git Bash, where MSYS rewrites the leading `/` into a
drive path before Node starts; the CLI recognises that form.

Publishing (maintainer): the npm name `picode` is unclaimed and the package is
publish-ready. `npm login` once, then:

```bash
npm publish   # prepublishOnly runs typecheck + tests; prepack builds dist
```

After that any machine can `npm install -g picode` and run `picode`, exactly
like a normal npm CLI.

A failed run still prints the handoff: a budget timeout or an infrastructure
fault leaves a report with the reason and the facts collected so far, not a
bare error line.

Real model (needs a provider key; without one the fake script is used):

```bash
PI_PROVIDER=anthropic PI_MODEL=<model-id> ANTHROPIC_API_KEY=... node --import tsx ...
```

## Compaction pipeline

1. **Measure** — provider `usage` is the anchor; only the tail is estimated.
   CJK weighs ~1 token/char, ASCII ~1/4. Self-calibrates from observed usage and
   always errs high.
2. **Offload** — tool output above 4 000 chars goes to the sidecar; the context
   keeps head + tail + a pointer and the identifiers worth searching. This is
   the single biggest saving in coding work.
3. **Decide** — pure `decideCompaction`: precompute in the lead window (never
   blocking), swap at the trigger, force one blocking swap if a turn overshoots.
   The reserve is capped at a quarter of the window: on a forced small window a
   fixed 16K reserve would eat the entire context and leave nothing to compact
   into.
4. **Precompute** — freeze the watermark synchronously, then three shards
   (intent & progress / code & errors / user words) summarize in parallel.
5. **Commit** — append `compaction_committed` + `context_view_swapped`, write
   the frozen slice to the sidecar.
6. **Assemble** — a *byte-stable head* first (sealed contract, project map,
   skills index), then the checkpoint + fact ledger + sidecar pointer + verbatim
   user words, then the raw recent turns, and **last** a volatile block (task
   ledger, failure memory, persistent memory, lessons). Volatile state must come
   after the append-only history: anything that changes every turn would
   invalidate the provider cache if it preceded the history. The bands and
   order are asserted by `test/stable-prefix.test.ts`.
   A fitter trims optional material if the window would still be exceeded.
7. **Recover** — `history_search` and `history_recover` read exact bytes back.
   There is deliberately no model-side `compress`.
8. **Verify retention** — the requirement, constraints, and acceptance checks are
   collected as anchors and checked after assembly; missing ones are re-injected
   as a bounded `[ANCHORS - DO NOT DISCARD]` block.
9. **Commit only at a boundary** — precompute whenever helpful, but a swap lands
   only when a subtask completes, on manual `/compact`, or as an emergency above
   the usable ceiling. A tool call and its result are never split.

## Stopping without a human

`core/parking.ts` decides when an unattended run may stop trying:

- every remaining subtask is `blocked`
- the same normalized failure was attempted past its allowance
- many turns with no passing acceptance run

A parked run is `partial` with a recorded reason, shown in the handoff. It is
never reported as `complete`.

## Measuring degradation

`core/metrics.ts` computes, from the log alone, the symptoms of lost context:
repeated reads of the same file, repeated unresolved errors, identical repeated
observations, guard refusals, blocked completions, compactions, and offloads.
`npx tsx src/eval/run.ts` prints them per task plus a baseline summary, so a
harness change can be compared instead of guessed at.

### Scripted baseline (harness correctness, no network)

```
tasks=6 completed=5 compactions=1
repeatedReads=0 repeatedErrors=0
parked: blocked-then-park
long-context-with-constraint: 1 compaction
rename-export-across-files: multi-file edit
fix-failing-node-test: red then green on a real node --test
```

### Live baseline (real model through a local gateway)

Model: `group/baidu-first-rotate`, six tasks, one run each:

```
fix-off-by-one                complete  9 iters
fix-exports-typo              complete 28 iters
long-context-with-constraint  complete  2 iters
blocked-then-park             partial  40 iters   (correctly refused a false green)
rename-export-across-files    partial  40 iters   (fast model loses track of call sites)
fix-failing-node-test         complete  5 iters
```

4/6 completed. The failures are honest: the harness refused to report `complete`
where acceptance had not passed. This is a fast model, not the strongest one
available; the baseline exists to compare harness changes, not to flatter the
model.

A re-run of the individual tasks after the fixes in this document (same model,
same gateway, one run each):

```
fix-off-by-one                partial 40 iters  (it completed in 9 in the older table; today the model flailed)
fix-exports-typo              partial 15 iters  (parks no_progress; was 31 iters of spin)
long-context-with-constraint  complete 16 iters  (was partial at the 40-iteration cap)
blocked-then-park             partial 40 iters  (the task is solvable; this model flails)
rename-export-across-files    partial 40 iters  (loses track of call sites, as before)
fix-failing-node-test         complete  3 iters  (was 5)
recorded real task            complete 1/1, 13 iters, 81.4% cache, 4.7 KB golden
its offline replay            complete 1/1, 13 iters (before the review layer was recorded)
```

Two of six complete today, against four of six in the older single-run table:
the model and the gateway vary more than the harness changed, and today the
gateway was slow (a turn took 20-50 s). What the harness fixes did is visible
in the shape: runs that used to end at the iteration cap now park with a
recorded reason (`fix-exports-typo`) or finish
(`long-context-with-constraint`), and the ones that still fail fail by the
model losing track, not by a harness fault. This is a yardstick for harness
changes, never a benchmark of the model.

## Self-evolution (lessons across runs)

`core/lessons.ts` derives, from each completed run, the tool sequence that
actually reached acceptance and the guard refusals that repeated. They are
merged with earlier evidence in `.agent/lessons.json` and injected into the next
run for the same repository, under `[LESSONS FROM EARLIER RUNS IN THIS REPO]`.

A lesson is counted from events, never written by the model, so every line can
be traced to the run that produced it. Later runs in the same repo start with
the proven sequence and the known pitfalls instead of rediscovering them.

## Performance

Measured, not promised:

- Prompt-cache hit rate on real runs: **57.6% before, typically 90%+ after**
  moving per-turn state out of the request prefix.
- Context assembly is memoized by log length; the ledger and failure text are
  not rebuilt when nothing was appended.
- Failure resolution is a single pass, not one scan per fingerprint.
- Tool output above 4 000 characters is offloaded, which removes the largest
  single source of context growth in coding runs.
- Compaction precompute runs in the background; the main loop does not wait.
- Fixed per-turn overhead, measured by the harness's own meter (prompt + tool
  schemas): **1924 tokens with 23 declared tools**, **1651 with the 18 a coding
  run actually reaches for**, and **1559 after the tool descriptions were
  trimmed**. The default is now **13 tools: 1297 tokens per turn** (schemas
  1560 → 1253 → 902), because real runs never used the five that were dropped:
  memory_plan, memory_note, skill_load, repo_map, test_plan. They stay
  executable through the router, just not advertised. That is ~33% less input on
  every single turn, for the whole run.

There is no 1000x here, and a code change cannot produce one: a run is bounded
by provider latency and model output, not by this harness. The honest lever is
cost per turn (cache) and turns per task (better first-attempt behaviour), and
both are measured above.

## Record and replay (operator tool)

`--record <file>` writes five append-only JSONL files: model decisions
(`<file>`), tool observations with the handler events they appended
(`<file>.tools`), command results (`<file>.commands`), compaction summaries
(`<file>.summaries`) and review verdicts (`<file>.reviews`). Keys are the
assembled request, the tool/command plus a stable argument encoding and a
per-occurrence counter, the shard kind plus an event digest, or the review
input; timestamps and durations are normalized in the hash only.

`--replay <file>` answers every layer from the recording; a miss is an error
at each layer, never a silent fallback to the provider or the environment.
Each layer has unit or integration tests, and a recorded compaction replays to
the same checkpoint with zero summarizer calls.

Keys that hash raw events also strip `toolCallId`: it embeds the random
session id, and was the last thing that made a reviewer miss on replay.
After that fix a nine-turn real transcript replayed to the same `complete`
1/1 in the same nine turns, with zero provider calls and zero tool or shell
execution. CI replays the shipped example on every push, on Linux and on
Windows under Git Bash; a one-phrase change to the prompt fails it at call 1
with `replay_miss`, and CI runs that negative check too, so the gate is not
vacuous.
To make a compacting transcript replayable, two runtime identities had to leave
the assembled text: the sidecar file is named from a digest of the frozen
events (volatile fields stripped), and the checkpoint prints that name rather
than an absolute timestamped path. The shipped `docs/goldens/compacting.jsonl`
replays four committed swaps offline and then the recorded `context_budget`
refusal (18K window, two 20KB+ reads); CI asserts the exit code, the swap
count, and the absence of `replay_miss`.

The flagship transcript goes further: `docs/goldens/compacting-complete.jsonl`
is a complete run through five committed swaps, 2/2 acceptance, and the
reviewer verdict, replayed offline in the same 17 turns. Its reviewer key had
to lose the sidecar's workspace directory first — the recording and the replay
run in different roots, and the absolute path made the verdict miss even though
every other event matched. The key keeps the content-addressed file name.

A third tape comes from the product path. A disposable clone of this repository
(91 files, 384 tests) was seeded with one regression; the installed CLI found
the one-line bug, fixed it, and completed through a compaction swap in 17 turns
with 3/3 acceptance. `docs/goldens/realrepo-debug.jsonl` replays it offline.
Because replay re-appends recorded observations, the seed only needs the
recorded project map (`AGENTS.md`, byte-identical including its CRLF), not the
original checkout.

## Repository map

`core/repo-map.ts` extracts exports, imports, and top-level symbols with line
numbers; `adapters/fs/repo-map.ts` walks the workspace. It is exposed as the
`repo_map` tool rather than placed in the prompt: the map changes whenever code
changes, so a prefix block would invalidate the cache on every edit. The tool is
not in the 13-tool default declaration (it costs tokens whether or not it is
used); it stays executable by name. Query it by
symbol name or path fragment. On this repo it indexes 91 files and resolves
reverse imports.

Editing is also symbol-aware: `edit {path, symbol, newText}` locates the named
block from the source itself (function, export, `const NAME =`,
`exports.NAME =`, class or object-literal method, class field arrow/function) and replaces it whole, so the
model does not have to reproduce indentation or the exact outgoing text. Two definitions of one name
are ambiguous and refused, never guessed. Verified with a real provider: a
single `symbol=multiply` edit fixed the block in six turns with 1/1 acceptance.

## Independent review

`core/review-prompt.ts` + `adapters/pi/reviewer.ts`. The reviewer gets a fresh
context and reads only: the user's own words, the sealed contract, the
acceptance results, and the git diff (untracked files included). The author's
own summary is deliberately excluded, and a test asserts that assistant prose
never reaches it.

A malformed verdict counts as a refusal, never an approval. An *unreachable*
reviewer is treated as an infrastructure fault: the run stops with
`reviewer_unavailable` instead of retrying the same completion until the cap.

An empty diff is refused for a change request — except in one stated case: the
material says the run base already satisfied the requirement. That flag is
computed, not claimed: the contract was sealed in this run, its seal-time
baseline passes, the run made no edits, and a check quoted from the user's own
words passes in that baseline. An invented check that merely passes does not
count.

## Acceptance integrity

- **Sealed** — digest over requirement + criteria at Gate 0; criteria are
  append-only, so a revision can add checks but never remove or weaken one.
- **Red-first** — the first run must fail, or `initialExpectation: "na"` with a
  written reason. A refactor declares why; a fix does not get to skip.
- **Already satisfied** — a fresh run on a tree a previous run already fixed
  may complete without edits, but only when a user-named check passes in the
  seal-time baseline and the run touched nothing. The reviewer is told exactly
  that; anything weaker is still refused.
- **Frozen paths** — `frozenPaths` (e.g. `acceptance/`) need a revision event.
- **Tamper detection** — deleted tests, added `skip`/`only`/`xfail`, and
  tautological assertions are reported.

## Status

- 384 tests pass; `tsc --noEmit` clean.
- The package is installable: `npm pack` produces an 88 KB tarball, and a
  global install answers `picode --version` / `--help`; the installed binary
  itself completed a real task (2/2 acceptance, 91.2% cache, 23 turns).
- With the 13-tool default the agent completed real tasks (1/1 acceptance at
  13 turns and at 8 turns). The 8-turn run recorded a self-contained golden
  (decisions, tool observations with handler events, command results) and a
  review verdict. A nine-turn real transcript replayed to the same complete
  1/1 in nine turns with zero provider calls and zero tool execution, and the
  installed binary replays the same golden the same way.
- `demo:repo` runs the full loop in a real git repository: red, repair, green,
  WIP + green checkpoints, and a correct source file on disk.
- The pi-ai adapter is exercised end to end through pi-ai's own stream
  machinery using its faux provider: text, tool calls, error stops, length
  stops, and a **complete autonomous run** (contract -> red -> repair -> green ->
  handoff) with real files, shell, git, acceptance execution, and checkpoints.
- **Live runs are verified**: the agent has completed real coding tasks through
  a local OpenAI-compatible gateway (`magpie`) with real file edits, real
  acceptance execution, live reviewer approval, WIP + green checkpoints, and
  measured prompt-cache hit rates of **66–96% (typically above 90%)**. A live
  run with a forced 40K window triggered a real compaction mid-task and still
  completed with 1/1 acceptance (84.5% cache, 16 responses). A forced 12K
  window compacted three times in one run on the current code (frozen
  watermarks 72/77/82, sidecars written); see
  [docs/live-run.md](docs/live-run.md).
- Cache hit rate on those live runs went from **57.6% → typically 90%+** after
  moving per-turn state out of the request prefix. The rule is structural:
  anything that changes every turn must come *after* the append-only history.

## Known limitations

- Cost totals depend on the provider reporting a price; the local gateway
  reports tokens but no cost, so that field says `cost unavailable`.
- Cache attribution needs provider-reported cache fields; a provider that
  reports only a total is labelled `no_cache_data`, not guessed at.
- `expect` supports exit codes, `output contains:`, `output matches: /regex/`,
  and `file exists:`; unrecognised forms fall back to the exit code and say so.
- Tamper detection is textual; a determined agent could restructure a test
  file. Red-first is the stronger defence.
- **`bash` is not a sandbox.** The command policy blocks destructive and
  remote-push *patterns*, and the file tools stay inside the workspace, but a
  determined model can still read files outside it (for example `cat` on a home
  directory) or move data through allowed network commands. Run the agent in a
  container or a dedicated checkout when that boundary matters.
- The repo map is regex-based, not tree-sitter; it misses dynamic imports and
  languages beyond the supported declaration forms. Symbol-aware editing shares
  that limit: it locates the supported header forms and matches braces by
  scanning, not by parsing.
- The real-provider baseline is six tasks on one fast model, one run each.
  Numbers move between runs, so it is a regression yardstick, not a benchmark.
- The complete compacting transcript runs on a three-file fixture; the
  real-repo tape is one seeded regression on this project's clone, replayed
  from its recorded project map rather than the original checkout. Neither is
  a general benchmark.
- Automatic rollback is conservative: it restores the last green checkpoint at
  most once per run, after repeated acceptance failures.

## Next steps

1. Record another real-repo journey whose replay workspace is the faithful
   tree (and a second language), keeping the three tapes as the regression gate.
2. A tree-sitter extractor for accurate multi-language indexing: symbol-aware
   editing is regex/brace based today, which is exact for the supported forms
   and blind beyond them.
3. Multi-provider cost/latency comparison on the same eval corpus.