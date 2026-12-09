/**
 * Cache bookkeeping that is not attribution.
 *
 * The audit lives in cache-audit.ts; this module only counts prefix rewrites,
 * because each one is what makes the next request pay for the head again.
 */

import type { AgentEvent } from "./events.js";

/** Count swaps in the log, so a report can say how often the prefix was rewritten. */
export function countSwaps(events: readonly AgentEvent[]): number {
  return events.filter((event) => event.type === "context_view_swapped").length;
}
