/**
 * Degradation metrics.
 *
 * The question a long-task harness must answer is not "did it finish" but
 * "did compaction make it worse". These are the observable symptoms of context
 * loss, each computed from the event log with no model involved:
 *
 *   repeated-read   - the same file read again after it was already read
 *   repeated-error  - the same error fingerprint attempted twice
 *   constraint-drop - a user constraint missing from a recent view
 *   late-acceptance - a completion attempt refused because evidence was stale
 *
 * They are cheap, deterministic, and comparable across runs, which is what
 * makes them usable as a baseline.
 */

import type { AgentEvent } from "./events.js";
import { collectFailures } from "./failure-memory.js";

export interface DegradationMetrics {
  /** Files read more than once: a sign the agent lost track of what it saw. */
  repeatedReads: number;
  /** Distinct unresolved failures attempted more than once. */
  repeatedErrors: number;
  /** Pre-tool refusals, by code. */
  refusals: Record<string, number>;
  /** Completion attempts blocked by a guard. */
  blockedCompletions: number;
  /** Tool calls that produced no progress (same output as the previous call). */
  stalledObservations: number;
  /** Compactions performed. */
  compactions: number;
  /** Large bodies offloaded instead of kept inline. */
  offloads: number;
  /** Total events, as a size proxy. */
  events: number;
}

export function measureDegradation(events: readonly AgentEvent[]): DegradationMetrics {
  const readCounts = new Map<string, number>();
  const observationCounts = new Map<string, number>();
  const refusals: Record<string, number> = {};
  let blockedCompletions = 0;
  let compactions = 0;
  let offloads = 0;

  for (const event of events) {
    switch (event.type) {
      case "tool_started": {
        if (event.name !== "read") break;
        const path = typeof event.input["path"] === "string" ? event.input["path"] : "";
        if (path) readCounts.set(path, (readCounts.get(path) ?? 0) + 1);
        break;
      }
      case "tool_completed": {
        // Only count substantive output: an empty result repeating is not a stall.
        if (event.output.length > 20) {
          observationCounts.set(event.output, (observationCounts.get(event.output) ?? 0) + 1);
        }
        break;
      }
      case "system_note": {
        const guard = /^\[GUARD ([a-z_]+)\]/.exec(event.text);
        if (guard?.[1]) {
          blockedCompletions += 1;
          refusals[guard[1]] = (refusals[guard[1]] ?? 0) + 1;
        }
        const refused = /^\[REFUSED ([a-z_]+)\]/.exec(event.text);
        if (refused?.[1]) refusals[refused[1]] = (refusals[refused[1]] ?? 0) + 1;
        break;
      }
      case "compaction_committed":
        compactions += 1;
        break;
      case "output_offloaded":
        offloads += 1;
        break;
      default:
        break;
    }
  }

  const repeatedReads = [...readCounts.values()].filter((count) => count > 1).length;
  const repeatedErrors = collectFailures(events).filter(
    (record) => !record.resolved && record.attempts > 1,
  ).length;
  const stalledObservations = [...observationCounts.values()].filter((count) => count > 1).length;

  return {
    repeatedReads,
    repeatedErrors,
    refusals,
    blockedCompletions,
    stalledObservations,
    compactions,
    offloads,
    events: events.length,
  };
}

export function renderMetrics(metrics: DegradationMetrics): string {
  const refusals = Object.entries(metrics.refusals)
    .map(([code, count]) => `${code}x${count}`)
    .join(" ");
  return [
    `events=${metrics.events}`,
    `compactions=${metrics.compactions}`,
    `offloads=${metrics.offloads}`,
    `repeatedReads=${metrics.repeatedReads}`,
    `repeatedErrors=${metrics.repeatedErrors}`,
    `stalledObservations=${metrics.stalledObservations}`,
    `blockedCompletions=${metrics.blockedCompletions}`,
    `refusals=${refusals || "none"}`,
  ].join(" ");
}