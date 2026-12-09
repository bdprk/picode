# ADR 0001: Use pi-ai only, keep the loop and compaction ours

Status: accepted
Date: 2026-12-08

## Context

`@earendil-works/pi-coding-agent` ships an `AgentSession` that already owns the
agent loop, automatic compaction, and a session JSONL store. That overlaps
directly with three things this project owns:

- the append-only event log (`run_log`), which is our source of truth;
- the compaction coordinator (watermark, sidecar, manual `/compact`);
- the completion gates, which must run inside the loop.

Evidence from the SDK itself: pi's own compaction module imports only the
model-facing surface (`completeSimple`, `retryAssistantCall`, `normalizeContext`,
content types from `@earendil-works/pi-ai`). It does not go through
`AgentSession` to summarize. That thin seam is the one the vendor uses
internally.

Additional constraint discovered during review: on some provider paths
(`deepseek`), `agent_end` carries no usage field, so a token meter anchored on
`AgentSession` events would silently degrade to heuristics.

## Decision

We depend on `@earendil-works/pi-ai` (and `pi-agent-core` for low-level tool
call shapes if needed) and nothing else from pi.

Not used: `AgentSession`, its loop, its auto-compaction, its session store.

Consequences by port:

| Port | Implementation |
|---|---|
| `ModelPort` | pi-ai `completeSimple` / streaming, mapped to a `Decision` |
| `SummarizerPort` | a separate pi-ai call per shard, cache writes disabled |
| `TokenMeter` anchor | provider `Usage` from our own adapter, with the CJK-aware heuristic tail |
| `RunLog` | our JSONL append-only log |
| `CompactionPort` | our `CompactionService` + pure `decideCompaction` |

## Consequences

Positive:

- one source of truth for history; no second JSONL to reconcile;
- compaction timing is guaranteed by the runtime, not by a model's tool choice;
- the event log can be replayed to rebuild every view (needed by the eval suite);
- provider swapping stays behind one adapter.

Negative:

- we maintain the loop, retries, and overflow recovery ourselves;
- provider quirks (missing usage, cache semantics) are our mapping problem;
- pi SDK upgrades can change `pi-ai` signatures, so the adapter needs golden
  transcript tests before any version bump.

## Revisit when

- pi-ai exposes a stable context-assembly hook, or
- `AgentSession` gains an injectable loop that accepts an external log and
  compaction port.