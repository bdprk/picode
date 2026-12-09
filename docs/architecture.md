# Architecture

## Layers

```
app/         composition root: cli, demo (the only place that knows implementations)
  |
adapters/    fs, process, fake, (later) pi — each implements one port
  |
runtime/     orchestration: loop, services, ports (interfaces live here)
  |
core/        pure domain: types, policies, projections, pure guards
```

The dependency direction is enforced by `test/layering.test.ts`, not by
convention:

- `core/**` imports no `runtime/`, no `adapters/`, no `node:` builtins
- `runtime/**` imports no `adapters/`; it depends only on its own `ports.ts`
- `core/expect.ts` is pure: path existence is injected by the adapter
- `adapters/**` never cross-import each other

## Why core must be node-free

A pure core can be replayed, fuzz-tested, and diff-tested without a filesystem
or a clock. It also makes the "is this a policy or an effect?" question have one
answer. Effects live behind ports; policies are functions.

## Module map

| Module | Owns |
|---|---|
| `core/token-meter.ts` | Estimate with provider anchor, CJK weighting, EWMA calibration |
| `core/compaction/policy.ts` | Budget bands, thresholds |
| `core/compaction/coordinator.ts` | Pure `decideCompaction`, summary composition, prefix shape |
| `core/compaction/view.ts` | Sandwich assembly, middle-band fitting, truncation |
| `core/compaction/ledger.ts` | Machine-extracted facts (files, errors, constraints, SHAs) |
| `core/acceptance.ts` | Contract model + validation |
| `core/acceptance-integrity.ts` | Sealing, red-first evidence, tamper detection |
| `core/expect.ts` | Interpreted acceptance expectations (exit/output/file) |
| `core/parking.ts` | When an unattended run may stop trying |
| `core/metrics.ts` | Degradation counters from the log |
| `core/cache-audit.ts` | Miss attribution: model switch, swap, TTL, new content |
| `core/repo-map.ts` | Symbol/import index extraction (pure) |
| `core/test-selection.ts` | Targeted tests from the import graph |
| `core/task-ledger.ts` | Subtask model + projection from events |
| `core/guard.ts` | Pre-tool refusals and completion gates |
| `core/safety.ts` | Tool allowlist, destructive-command denylist |
| `core/handoff.ts` | Final report |
| `core/eval.ts` | Behavioural trace checks |
| `runtime/ports.ts` | Every boundary interface, in one file |
| `runtime/compaction-service.ts` | Effects for compaction: summarize, sidecar, append |
| `runtime/context-builder.ts` | Assemble one turn's input |
| `runtime/tool-router.ts` | Dispatch by name only |
| `runtime/handlers.ts` | One handler per tool domain |
| `runtime/handlers.ts (RepoMapHandler, TestPlanHandler)` | On-demand repository index and test plan |
| `runtime/loop.ts` | Orchestration: model → gates → tool → measure; budgets, retries, `run_failed` |
| `core/cache-audit.ts` | Cache miss attribution (model switch / swap / TTL / new content) |
| `core/parking.ts` | When an unattended run may stop trying |
| `core/metrics.ts` | Degradation counters from the log |
| `core/repo-map.ts` | Symbol and import index, queried on demand |
| `core/test-selection.ts` | Targeted tests from the import graph |
| `core/expect.ts` | Interpreted acceptance expectations |
| `runtime/session.ts` | Multi-prompt conversation over one log |
| `app/compose.ts` | Wiring: real fs + real process, or in-memory for tests |

## Data flow of one turn

```
loop
  -> contextBuilder.build(events, prefix)
       -> assembleContext (pure): boot prefix | checkpoint | recent
  -> modelPort.decide(context)
  -> preToolGuards (refuse in code, no prompt)
  -> toolPort.execute(intent)
  -> log.append(tool_started, tool_completed, observation_added)
  -> coordinator.onContextMeasured(tokens)
       -> decideCompaction (pure)
       -> if precompute: freeze watermark, fire background shards
       -> if trigger: await ready, commit, append swap events
```

## Failure handling

- The runtime always owns a signal: the caller's, optionally composed with a
  wall-clock budget.
- Provider calls retry transient errors with bounded backoff; deterministic
  errors fail immediately.
- Any thrown failure is written to the log as `run_failed` before it
  propagates, so a crash still has a terminal event and a handoff that says why.
- A run that cannot continue parks: all subtasks blocked, a failure beyond its
  allowance, or repeated review rejections. Parking is `partial`, never
  `complete`.

## Invariants

1. The log is append-only; views are derived, never substituted for it.
2. A watermark never regresses; a summary never claims events after it.
3. Events appended during precompute stay raw in the bottom band.
4. Compaction bookkeeping events are never summarized as conversation.
5. The middle band is capped and fitted before the window is exceeded.
6. Facts come from code, narrative comes from the model.
7. A session resumes from the last committed checkpoint, not from seq 0.
8. A truncated log line is skipped; earlier events remain replayable.
9. Only one prompt or compaction runs per session at a time.