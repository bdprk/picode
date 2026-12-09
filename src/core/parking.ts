/**
 * Parking: how an unattended run stops trying.
 *
 * Without a human, "give up" has to be a legal, recorded outcome. Otherwise the
 * loop either spins until the iteration cap or claims success it cannot prove.
 *
 * Parking is allowed when the work that remains is provably not actionable by
 * the agent:
 *   - every open subtask is blocked, or
 *   - the same unresolved failure has been attempted beyond its allowance, or
 *   - no test/green progress happened for N turns.
 *
 * Parked is NOT complete: it is `partial` with a reason, and the handoff must
 * say what is missing.
 */

import type { AgentEvent } from "./events.js";
import { scopeToCurrentRun } from "./events.js";
import { latestLedger } from "./task-ledger.js";
import { latestContract } from "./acceptance.js";
import { collectFailures } from "./failure-memory.js";

export type ParkReason = "all_blocked" | "failure_exhausted" | "review_exhausted" | "no_progress";

/** Thrown inside the loop when the reviewer has rejected too many attempts. */
export class ParkedError extends Error {
  constructor(
    readonly reason: Exclude<ParkReason, "all_blocked" | "failure_exhausted" | "no_progress"> | ParkReason,
    readonly detail: string,
  ) {
    super(`parked (${reason}): ${detail}`);
    this.name = "ParkedError";
  }
}

export interface ParkDecision {
  park: boolean;
  reason?: ParkReason;
  detail?: string;
}

export interface ParkPolicy {
  /** Unresolved duplicate failures tolerated before parking. */
  failureAllowance: number;
  /** Turns without a passing acceptance run, and without new files, before parking. */
  staleTurns: number;
  /** Review rejections tolerated before the run parks. */
  reviewAttempts: number;
}

export const DEFAULT_PARK_POLICY: ParkPolicy = {
  failureAllowance: 2,
  staleTurns: 10,
  reviewAttempts: 3,
};

/**
 * Decide whether the run should stop trying.
 *
 * Checked only when the model wants to finish: parking never interrupts useful
 * work, it only stops a run that cannot prove itself.
 */
export function decideParking(
  events: readonly AgentEvent[],
  policy: ParkPolicy = DEFAULT_PARK_POLICY,
): ParkDecision {
  // 1. Everything left is explicitly blocked: the agent said it cannot proceed.
  const ledger = latestLedger(events);
  if (ledger) {
    const open = ledger.subtasks.filter((subtask) => subtask.status !== "done");
    const blocked = open.filter((subtask) => subtask.status === "blocked");
    if (open.length > 0 && open.length === blocked.length) {
      return {
        park: true,
        reason: "all_blocked",
        detail: blocked.map((subtask) => `${subtask.id}: ${subtask.blockedReason ?? "no reason"}`).join(" | "),
      };
    }
  }

  // 2. A failure was retried past its allowance and is still unresolved.
  const exhausted = collectFailures(events).filter(
    (record) => !record.resolved && record.attempts > policy.failureAllowance,
  );
  if (exhausted.length > 0) {
    return {
      park: true,
      reason: "failure_exhausted",
      detail: exhausted
        .map((record) => `${record.code} via ${record.toolName} x${record.attempts}`)
        .join(" | "),
    };
  }

  // 3. No progress: no acceptance pass in the last N turns. Only meaningful
  // when a contract exists — an investigative task with no acceptance checks is
  // allowed to take as long as it needs.
  if (!latestContract(events)) return { park: false };

  // The log is shared across runs in one repository. Progress is a property of
  // the *current* run, so every turn counter starts at its run_started event:
  // an earlier run's edits, checks, and green results must not park a fresh run.
  const scoped = scopeToCurrentRun(events);

  // Completion was attempted many times and refused every time. Edits keep
  // resetting the stall counter, so this needs its own limit: a run that will
  // not prove itself must park, not burn the iteration cap. Any completion
  // refusal counts, not only acceptance: `red_first_missing` blocks as hard.
  const completionRefusals = scoped.filter(
    (event) => event.type === "system_note" && event.text.startsWith("[GUARD"),
  ).length;
  if (completionRefusals >= policy.staleTurns) {
    return {
      park: true,
      reason: "no_progress",
      detail: `${completionRefusals} completion attempts were refused`,
    };
  }

  // An untested edit is unverified work, not a stall — but only while the agent
  // is still working on it. A model that keeps answering without ever checking
  // its own edit is stalling, not progressing.
  const lastEdit = lastEditSeq(scoped);
  const lastCheck = lastAcceptanceSeq(scoped);
  if (lastEdit > lastCheck && countTurnsAfter(scoped, lastEdit) < policy.staleTurns) {
    return { park: false };
  }

  const lastPass = findLastPassingAcceptance(scoped);
  const turnsSince = countTurnsAfter(scoped, lastPass);
  // Before any edit the agent may still be exploring. That is not a stall; give
  // it a longer leash than a fix that has already been attempted.
  const allowance = lastEdit === 0 ? policy.staleTurns * 3 : policy.staleTurns;
  if (turnsSince >= allowance) {
    return {
      park: true,
      reason: "no_progress",
      detail: `${turnsSince} turns without a passing acceptance run`,
    };
  }

  return { park: false };
}

function lastEditSeq(events: readonly AgentEvent[]): number {
  let last = 0;
  for (const event of events) {
    if (
      event.type === "tool_completed" &&
      event.status === "success" &&
      (event.name === "edit" || event.name === "write")
    ) {
      last = Math.max(last, event.seq);
    }
  }
  return last;
}

function lastAcceptanceSeq(events: readonly AgentEvent[]): number {
  let last = 0;
  for (const event of events) {
    if (event.type === "acceptance_checked") last = Math.max(last, event.seq);
    if (event.type === "baseline_checked") last = Math.max(last, event.seq);
  }
  return last;
}

function findLastPassingAcceptance(events: readonly AgentEvent[]): number {
  let last = 0;
  for (const event of events) {
    if (event.type !== "acceptance_checked") continue;
    if (event.results.length > 0 && event.results.every((result) => result.ok)) {
      last = event.seq;
    }
  }
  return last;
}

function countTurnsAfter(events: readonly AgentEvent[], seq: number): number {
  let count = 0;
  for (const event of events) {
    if (event.seq <= seq) continue;
    // A refused attempt is still an attempt: notes count toward the stall.
    if (event.type === "assistant_message" || event.type === "tool_started" || event.type === "system_note") {
      count += 1;
    }
  }
  return count;
}

/** Count reviewer rejections in the current run. */
export function countReviewRejections(events: readonly AgentEvent[]): number {
  return scopeToCurrentRun(events).filter(
    (event) => event.type === "system_note" && event.text.startsWith("[REVIEW]"),
  ).length;
}

export function renderParking(decision: ParkDecision): string {
  if (!decision.park) return "";
  return `parked (${decision.reason}): ${decision.detail ?? ""}`.trim();
}