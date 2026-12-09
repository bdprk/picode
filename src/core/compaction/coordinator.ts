/**
 * Pure compaction decisions. No I/O, no promises, no log writes.
 *
 * Keeping these as pure functions means the timing policy is unit-testable
 * without a coordinator, a summarizer, or a filesystem.
 */

import type { BudgetAllocation } from "./policy.js";
import type { CompactedPrefix, ShardKind, ShardStatus } from "./view.js";

export type CompactionPhase = "idle" | "precomputing" | "ready" | "committed";

export type CompactionIntent =
  /** Below the lead threshold: nothing to do. */
  | { action: "none" }
  /** In the lead window: start a background precompute, do not block. */
  | { action: "precompute" }
  /** Ready at the trigger: swap now. */
  | { action: "commit" }
  /** Precompute is in flight and the trigger was reached: await it, then swap. */
  | { action: "await-then-commit" }
  /** Trigger reached with nothing prepared (burst, resumed session): block, then swap. */
  | { action: "precompute-then-commit" };

export interface CompactionSignals {
  tokens: number;
  phase: CompactionPhase;
  /** Growth since the last checkpoint exceeded the growth step. */
  growthDue?: boolean;
}

export function decideCompaction(input: CompactionSignals, budget: BudgetAllocation): CompactionIntent {
  const overTrigger = input.tokens >= budget.triggerAtTokens || input.growthDue === true;
  const overLead = input.tokens >= budget.precomputeAtTokens;

  if (overTrigger) {
    switch (input.phase) {
      case "ready":
        return { action: "commit" };
      case "precomputing":
        return { action: "await-then-commit" };
      case "idle":
      case "committed":
        // `committed` means the previous checkpoint exists but nothing is
        // pending: a new cycle must be able to start, or a long session would
        // compact exactly once.
        return { action: "precompute-then-commit" };
    }
  }

  if (overLead && (input.phase === "idle" || input.phase === "committed")) {
    return { action: "precompute" };
  }
  return { action: "none" };
}

export const SHARD_SECTIONS: ReadonlyArray<{ kind: ShardKind; heading: string }> = [
  { kind: "intent_progress", heading: "## Intent & Progress" },
  { kind: "code_errors", heading: "## Code & Errors" },
  { kind: "user_verbatim", heading: "## User Words" },
];

/**
 * Assemble the shard text into the summary that gets injected at the fold
 * point. Missing shards are explicit rather than silently empty.
 */
export function composeSummary(
  texts: Record<ShardKind, string>,
  statuses: Record<ShardKind, ShardStatus>,
): string {
  const lines: string[] = [];
  for (const section of SHARD_SECTIONS) {
    lines.push(section.heading, texts[section.kind] || "(not captured)", "");
  }
  const missing = (Object.keys(statuses) as ShardKind[]).filter((kind) => statuses[kind] !== "ok");
  if (missing.length > 0) {
    lines.push(`> Note: these shards failed and may be incomplete: ${missing.join(", ")}`);
  }
  return lines.join("\n").trim();
}

export function makePrefix(input: {
  frozenUpTo: number;
  summary: string;
  sidecarPath: string;
  shards: Record<ShardKind, ShardStatus>;
  tokensBefore: number;
}): CompactedPrefix {
  return {
    frozenUpTo: input.frozenUpTo,
    summary: input.summary,
    sidecarPath: input.sidecarPath,
    shards: input.shards,
    tokensBefore: input.tokensBefore,
  };
}

/** Summarize only content events; compaction bookkeeping is not conversation. */
export function isSummarizable(eventType: string): boolean {
  return (
    eventType === "user_message" ||
    eventType === "assistant_message" ||
    eventType === "tool_started" ||
    eventType === "tool_completed" ||
    eventType === "system_note"
  );
}