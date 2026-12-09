/**
 * Phase-aware compaction.
 *
 * A swap rewrites the request prefix, so it invalidates the provider's prompt
 * cache and the next request pays full price for everything after the change.
 * Swapping in the middle of a tool batch is the worst case: the batch is
 * incomplete, the model is about to act again immediately, and the cache hit
 * built up over the previous turns is thrown away for no benefit.
 *
 * So: precompute whenever it helps, but only *commit* at a boundary.
 *
 * Boundaries are:
 *   - a subtask was just completed (the natural place for a checkpoint)
 *   - the run is about to exceed the window (emergency overrides the rule)
 *   - a manual /compact (the operator asked for it)
 *
 * One hard rule survives every case: a tool call and its result are never
 * separated. Half a tool pair in context is worse than no compaction at all.
 */

import type { AgentEvent } from "../events.js";

export type Phase = "idle" | "mid-batch" | "boundary" | "completed";

export interface PhaseSignals {
  /** True when a tool call is open (started, not yet completed). */
  openToolCall: boolean;
  /** True when the newest event is a completed subtask. */
  justCompletedSubtask: boolean;
  /** True when the run has already reached a terminal event. */
  runFinished: boolean;
}

export function detectPhase(events: readonly AgentEvent[]): PhaseSignals {
  let openToolCall = false;
  let justCompletedSubtask = false;
  let runFinished = false;

  for (const event of events) {
    if (event.type === "tool_started") openToolCall = true;
    if (event.type === "tool_completed") openToolCall = false;
    if (event.type === "run_completed" || event.type === "run_parked") runFinished = true;
    if (event.type === "task_updated") {
      const ledger = event.ledger as { subtasks?: Array<{ status: string }> } | undefined;
      justCompletedSubtask = Boolean(ledger?.subtasks?.some((subtask) => subtask.status === "done"));
    }
    // A new user message or an assistant turn starts fresh work: no longer a boundary.
    if (event.type === "assistant_message") justCompletedSubtask = false;
  }

  return { openToolCall, justCompletedSubtask, runFinished };
}

export type CommitDecision =
  | { commit: true; reason: "boundary" | "emergency" | "manual" | "growth" }
  | { commit: false; reason: string };

export interface CommitContext {
  phase: PhaseSignals;
  /** Measured tokens, to decide whether waiting is affordable. */
  tokens: number;
  /** Hard ceiling: above this, waiting can overflow the window. */
  usableTokens: number;
  /** The caller explicitly asked for compaction. */
  manual?: boolean;
  /** Growth since the last checkpoint exceeded the growth step. */
  growthDue?: boolean;
}

export function decideCommit(input: CommitContext): CommitDecision {
  // Never split a tool call from its result, under any circumstance.
  if (input.phase.openToolCall) {
    return { commit: false, reason: "tool call is still open; splitting it would corrupt the transcript" };
  }

  if (input.manual) return { commit: true, reason: "manual" };

  // Above the ceiling there is no choice: overflow is fatal, a cache miss is not.
  if (input.tokens >= input.usableTokens) return { commit: true, reason: "emergency" };

  // A large growth step is a deliberate cadence: fold at a closed tool batch
  // rather than waiting for a subtask boundary that may be hours away.
  if (input.growthDue) return { commit: true, reason: "growth" };

  if (input.phase.justCompletedSubtask) return { commit: true, reason: "boundary" };

  return {
    commit: false,
    reason: "mid-work: a swap now would invalidate the prefix cache without a phase change to show for it",
  };
}

/** Estimated tokens re-billed when the prefix changes: the stable head. */
export function prefixCost(stableHeadTokens: number): number {
  return Math.max(0, stableHeadTokens);
}