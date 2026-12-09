# ADR 0002: Recoverable compaction

Status: accepted
Date: 2026-12-09

## Context

Long coding sessions exceed any context window. The obvious response — summarize
the oldest half and drop it — has three failure modes that only appear on long
tasks:

1. the summary silently loses a constraint the user stated once, hours earlier;
2. a summary of a summary compounds error until the agent believes things that
   never happened;
3. every compaction rewrites the request prefix, so the provider's prompt cache
   goes cold and the next request pays full price for the whole context.

A fourth problem is specific to coding: most of the context is not conversation
but test logs and build output, which are expensive to carry and rarely worth
summarizing.

## Decision

Treat the event log as the single source of truth and compaction as a *derived
view*. Nothing is deleted; a view is rebuilt from the log for each request.

Six rules follow:

### 1. Watermarks, not truncation

A checkpoint records `frozenUpTo` = the last content event it summarizes. The
view is `[checkpoint] + [events after frozenUpTo]`. Events appended while the
summary is being computed are never claimed by it, because the watermark is
frozen synchronously before the first await. Watermarks only increase.

### 2. Facts are extracted, not written

`core/compaction/ledger.ts` derives files, error codes, user constraints,
decisions, and commit SHAs from the log with regexes. This ledger is re-derived
from the *entire* log on every assembly, so identifiers cannot drift no matter
how many compactions happened. The model writes narrative; the runtime writes
facts.

### 3. Anchors are re-injected, not trusted

`core/compaction/retention.ts` collects the requirement, every user constraint,
and every acceptance check. After assembly it verifies they are present. Any
that the summary dropped are appended as a bounded `[ANCHORS - DO NOT DISCARD]`
block. Losing an anchor is treated as a bug, not a quality issue.

### 4. Offload first, summarize last

Tool output above 4 000 characters is written to a sidecar; the context keeps
head, tail, and a pointer plus machine-extracted identifiers. This is the
cheapest compaction available and is tried before any summary is generated.
`history_recover` reads the exact bytes back.

### 5. Commit at boundaries only

Precompute is free to run in the background at any time. A swap commits only:

- when a subtask completes,
- when growth since the last checkpoint exceeds `growthStepTokens`,
- on a manual `/compact`,
- or when the measured context would exceed the usable window.

A tool call and its tool result are never split by a swap. A swap invalidates
the prompt cache, so doing it mid-batch buys nothing and costs a full re-read.

### 6. The stable head stays byte-identical

The first message contains only the sealed contract, the project map, and the
skills index. Volatile state — task ledger, failure memory, persistent memory —
is emitted after the recent turns, at the very end of the request, so a
per-turn change cannot invalidate the history before it. A test asserts that two
assemblies differing only in ledger content produce an identical head.

## Consequences

Positive:

- any view is reproducible from the log; a corrupt sidecar cannot lose history;
- constraints survive an arbitrary number of compactions;
- most coding context never needs summarizing;
- swap frequency is bounded by work structure, not by a timer.

Negative:

- the log grows without bound; a very long session eventually needs archival;
- three shard calls per compaction cost tokens even when all three succeed;
- phase gating means a read-only stretch may not compact until growth forces it
  (mitigated by `growthStepTokens`);
- the ledger's regex extraction misses constraints phrased unusually, which is
  why the verbatim user-message band exists as a second line of defence.

## Rejected alternatives

- **One-shot summarization of the whole history.** Simple, but loses anchors and
  makes every swap maximally expensive.
- **Multi-generation summary trees.** Compounding error, and a summary of a
  summary cannot be audited. Replaced by full-log fact extraction.
- **Sliding-window truncation.** Cheapest, and the worst outcome: the agent
  silently forgets the requirement.
- **Model-driven compression.** Flexible, but unreliable for unattended runs:
  the model may never choose to compress, and it cannot be trusted to preserve
  what it does not consider important.