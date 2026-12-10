# AGENTS.md

Short map for an agent working in this repository. Read this before scanning the
tree; use `repo_map` for symbols and `grep` for call sites.

## What this project is

`picode` is an autonomous coding-agent harness for long tasks. Context is a
cache; the append-only event log, the repository, and test results are the truth.
Compaction produces a view, never a replacement for history.

## Layout

```
src/core/        pure domain — no node builtins, no imports from runtime/adapters
  compaction/    policy, coordinator (pure decisions), view assembly,
                 fact ledger, retention, phase gating
  acceptance*    contract model, sealing, red-first, tamper detection
  parking.ts     when an unattended run may stop
  metrics.ts     degradation counters
  cache-audit.ts cache miss attribution
  repo-map.ts    symbol/import extraction
  test-selection.ts  targeted tests from the import graph
src/runtime/     orchestration — owns ports.ts; never imports adapters
  loop.ts        model → gates → tool → measure; budgets, retries, run_failed
  compaction-service.ts  effects for compaction
  context-builder.ts     assembles one turn's input (memoized by log length)
  handlers.ts    one handler per tool domain
  session.ts     prompts, /compact, /status, /eval, /handoff, rollback
src/adapters/    implementations of ports — never import each other
  fs/            files, logs, sidecars, repo map, workspace tools
  process/       command runner, git checkpoints, git diff
  pi/            pi-ai model adapter, summarizer, reviewer
  fake/          deterministic test doubles
src/app/         composition roots (cli, demos, real-model entry)
src/main.ts      real-provider entry point: `npm run agent -- "<task>"`
test/            node:test suites; `test/layering.test.ts` enforces the layers
```

## Commands

```bash
npm test              # all tests
npm run typecheck     # tsc --noEmit
npm run verify        # typecheck + tests + demo:pi
npm run demo:pi       # full run on the real pi-ai adapter, faux provider
npm run replay:golden     # offline replay: example golden, no provider
npm run replay:compacting # offline replay: four swaps + recorded overflow refusal
npx tsx src/eval/run.ts --json   # eval baseline, machine-readable
```

For driving the built binary the way a user does, use the project verification
skill at `.cursor/skills/verify-picode/` (doctor, drive, evidence).

## Rules that are enforced, not suggested

- `core` imports no `runtime/`, `adapters/`, or `node:` builtins.
- `runtime` imports no `adapters/`.
- Every tool declared in `MODEL_TOOLS` must be executable by the router or a
  handler, and the default set stays small (≤20, currently 13): a declared schema costs tokens
  on every turn whether or not the model uses it.
- No code edit without a sealed acceptance contract.
- One seal per run: a second `contract_set` is refused and shows the contract
  that stands; only `contract_revise` (written reason, append-only criteria) may
  change it. Criterion ids are unique.
- Acceptance must be red first, green after the last edit.
- Acceptance evidence from before the latest seal or from an earlier run in the
  same repository is stale: a fresh run proves the tree it actually has.
- Raw conversation is replayed only for the current session; earlier runs
  contribute facts (checkpoint, ledger, lessons), never their prose.
- A tool call and its result are never split by a compaction swap.
- Volatile state never precedes the stable head in the request.
- A parked run is `partial`, never `complete`.

## Where to change what

- Compaction timing or budget → `core/compaction/policy.ts` and `coordinator.ts`.
- What the model sees → `core/compaction/view.ts` and `runtime/context-builder.ts`.
- A new tool → `runtime/handlers.ts` + `MODEL_TOOLS` in `adapters/pi/model-port.ts`.
- A provider → `adapters/pi/` behind `runtime/ports.ts`.
- A gate → `core/guard.ts` (pre-tool vs completion).
- Edit matching (exact, whitespace-tolerant, symbol block) → `adapters/fs/tools.ts` + `core/symbol-edit.ts`.
- A new eval task → `src/eval/tasks.ts`.

## Do not

- Add a `compress` tool for the model. Compaction timing belongs to the runtime.
- Summarize a summary as the only source. Facts are re-derived from the full log.
- Put the repo map or the task ledger in the stable prefix; both change and
  would invalidate the provider cache.
- Weaken a test to make acceptance pass. Red-first and tamper detection exist
  specifically to catch that.
