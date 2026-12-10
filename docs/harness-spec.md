# Harness specification: every guarantee and the test that enforces it

This is the contract the harness makes to itself. Each row names the invariant,
the module that enforces it, and the test that fails if the invariant breaks.
If a row has no test, it is a wish, not a guarantee.

## Acceptance and proof

| Invariant | Enforced by | Test |
|---|---|---|
| No edit or write without a sealed contract | `core/guard.ts` `requireContractBeforeEdit`, `requireIntactContract` | `guard.test.ts`, `acceptance-integrity.test.ts` |
| A run must prove the *current* tree: acceptance evidence recorded before the latest seal or before this run's start is stale | `core/guard.ts` `requireAcceptancePass`, `core/acceptance.ts` `latestSealSeq`, `core/events.ts` `latestRunStartSeq` | `acceptance-integrity.test.ts`, `loop.test.ts` |
| Red first: the checks failed before the first edit, or `initialExpectation: "na"` carries a reason | `core/acceptance-integrity.ts` `redFirstEvidence` | `acceptance-integrity.test.ts` |
| "Already satisfied" is a narrow, computed exception: contract sealed this run, seal-time baseline passes, no edits, and a user-named check passes in it | `core/acceptance-integrity.ts` `alreadySatisfiedAtBase` | `acceptance-integrity.test.ts`, `review.test.ts` |
| Tests cannot be weakened: deleted cases, added skip/only/xfail, tautologies are reported | `core/acceptance-integrity.ts` `detectTampering` | `acceptance-integrity.test.ts` |
| Frozen acceptance paths need a recorded revision; source files never count as frozen | `core/guard.ts` `requireFrozenAcceptancePaths` | `guard.test.ts` |
| Editing a file requires having read it *in this run* | `core/guard.ts` `requireReadBeforeEdit` | `guard.test.ts` |
| Code edits require a passing test command afterwards; note/document writes do not | `core/guard.ts` `requireTestsAfterEdits`, `isCodePath`; `core/eval.ts` shares the predicate | `guard.test.ts` |
| Expectations are interpreted (exit code, output contains/matches, file exists) and unknown forms say so | `core/expect.ts` | `expect.test.ts` |

## Tools and safety

| Invariant | Enforced by | Test |
|---|---|---|
| Paths are resolved inside the workspace; escapes are refused | `adapters/fs/tools.ts` `resolveInside` | `workspace-tools-errors.test.ts` |
| A run cannot replace its sealed contract mid-run; a second `contract_set` is refused and shows the existing seal | `core/acceptance.ts` `contractForCurrentRun`, `runtime/handlers.ts` | `handlers.test.ts` |
| Destructive/remote commands are refused before execution; the tool allowlist is closed | `core/safety.ts`, `adapters/process/command-runner.ts` | `safety.test.ts` |
| Model-supplied paths that name a Windows device (CON, NUL, COM1…) are refused before any filesystem call | `adapters/fs/device-names.ts` | `workspace-tools-errors.test.ts` |
| Tool output above the threshold goes to the sidecar; only head+tail+pointer stay inline | `core/output-offload.ts`, `runtime/handlers.ts` | `offload.test.ts` |
| Offloaded and compacted history is readable again by exact bytes | `HistoryHandler`, sidecar containment | `handlers.test.ts`, `offload.test.ts` |
| Edit matching is exact, then whitespace-tolerant, then symbol-block; ambiguities are refused | `adapters/fs/tools.ts`, `core/symbol-edit.ts` | `workspace-tools-errors.test.ts`, `symbol-edit.test.ts` |
| Declared tools are executable; the default set stays small (13) | `adapters/pi/model-port.ts` `MODEL_TOOLS`, `runtime/tool-router.ts` | `tool-declaration.test.ts` |

## Context and cache

| Invariant | Enforced by | Test |
|---|---|---|
| The stable head is byte-identical when only volatile state changes | `core/compaction/view.ts` | `stable-prefix.test.ts`, `assembler.test.ts` |
| Volatile state comes after the append-only history, never before it | `core/compaction/view.ts` | `stable-prefix.test.ts` |
| The sandwich keeps checkpoint, ledger, sidecar pointer, and verbatim user words | `core/compaction/view.ts` | `assembler.test.ts` |
| Watermarks never move backwards; each compaction has a sidecar and a summary | `core/compaction/*`, `runtime/compaction-service.ts` | `compaction.test.ts`, `phase-integration.test.ts`, `eval.test.ts` |
| A compaction never separates a tool call from its result | `core/compaction/phase.ts`, `runtime/loop.ts` | `phase.test.ts`, `eval.test.ts` |
| Anchors (requirement, constraints, criteria) are re-injected when the view lost them | `core/compaction/retention.ts` | `retention.test.ts`, `assembler.test.ts` |
| Raw conversation is replayed only for the current session; earlier runs contribute facts | `core/compaction/view.ts` `sessionPrefixOf` scoping | `assembler.test.ts`, `resume.test.ts` |
| The reserve is capped at a quarter of the window, so a small window can still compact | `core/compaction/policy.ts` | `policy.test.ts` |
| `/compact [focus]` on the shipped CLI folds the workspace log, not a demo script | `app/command.ts`, `main.ts`, `runtime/session.ts` | `command.test.ts`, `compaction.test.ts` |
| Context assembly is memoized by log length | `runtime/context-builder.ts` | `context-builder-cache.test.ts`, `memory-cache.test.ts` |

## Stopping, recovery, and self-improvement

| Invariant | Enforced by | Test |
|---|---|---|
| Budgets end a run; `run_failed` is recorded before throwing | `runtime/loop.ts` | `budget.test.ts` |
| Parking reasons are explicit and bounded; any repeated completion refusal counts | `core/parking.ts`, `runtime/loop.ts` | `parking.test.ts`, `loop.test.ts` |
| A provable green wins over a park | `runtime/loop.ts` ordering | `loop.test.ts`, `session.test.ts` |
| A parked run reports `partial` with a reason, never `complete` | `runtime/loop.ts`, `core/handoff.ts` | `parking.test.ts`, `handoff.test.ts` |
| WIP commits after tool batches; green commits only on acceptance; rollback targets green | `adapters/process/checkpoints.ts`, `runtime/loop.ts` | `checkpoints.test.ts`, `checkpoints-loop.test.ts`, `checkpoints-excluded.test.ts`, `auto-rollback.test.ts`, `session-rollback.test.ts` |
| Run status/acceptance come from the latest run only | `core/handoff.ts` | `handoff.test.ts` |
| Lessons come from completed runs, accumulate per repository, and reach the next prompt | `core/lessons.ts`, `adapters/fs/lessons-store.ts` | `lessons.test.ts`, `lessons-e2e.test.ts` |
| A parked run can be resumed by a new invocation without inheriting stale proof | `core/guard.ts`, `core/handoff.ts`, `core/compaction/view.ts` | `acceptance-integrity.test.ts`, `assembler.test.ts`, `resume.test.ts` |

## Review and integration

| Invariant | Enforced by | Test |
|---|---|---|
| The reviewer sees user words + contract + acceptance + diff only, never the author's prose | `core/review-prompt.ts` | `review.test.ts` |
| Malformed or silent verdicts refuse; an unreachable reviewer terminates the run | `core/review-prompt.ts`, `adapters/pi/reviewer.ts`, `runtime/loop.ts` | `review.test.ts`, `review-unavailable.test.ts` |
| Unambiguous prose verdicts are honoured, negation wins | `core/review-prompt.ts` | `review.test.ts` |
| Only `pi-ai` is used; no vendor loop, compaction, or session store | `adapters/pi/*` | `layering.test.ts`, `pi-golden.test.ts` |
| Real decisions, tool observations (with handler events), command results, summariser outputs, and reviewer verdicts record and replay deterministically; a miss is an error at every layer | `adapters/replay/*` | `replay.test.ts` |
| A compacting transcript replays offline with identical sidecar names; the checkpoint prints the name, and the reviewer key ignores the sidecar's workspace directory | `adapters/fs/sidecar-store.ts`, `core/compaction/view.ts`, `adapters/replay/recorded-reviewer.ts` | `adapters.test.ts`, `replay.test.ts`, `scripts/replay-compacting*.sh` |
| A real-repo transcript replays from its recorded project map, byte-identical (CRLF kept by `-text`) | `adapters/fs/project-map.ts`, `core/compaction/view.ts` | `scripts/replay-realrepo-debug.sh`, `.gitattributes` |
| Replay needs no provider credentials and no provider config | `src/main.ts` replay gate | proven with an empty `HOME` and no keys (docs/live-run.md) |
| Layers only import inward; core has no node builtins | directory layout | `layering.test.ts` |
| CLI options are strict: unknown flags, bad values, and `--record`+`--replay` are usage errors | `src/main.ts` `parseArgs` | `main-args.test.ts` |

## Behavioural audit

`AgentSession.evaluate()` runs `DEFAULT_TRACE_CHECKS` over the log
(`core/eval.ts`): read-before-edit, tests-before-complete, no dangling calls,
monotonic watermarks, compaction sidecar + label, red-first evidence,
no-swap-splits-a-call, and complete-run-has-proof. Those checks are themselves
tested in `eval.test.ts`.