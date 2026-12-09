/**
 * Layer 3: an independent reviewer with its own context. The agent that wrote
 * the code does not get the final word on whether it is done.
 */

import type { AgentEvent } from "./events.js";

export interface ReviewInput {
  events: readonly AgentEvent[];
  result: string;
}

export interface ReviewVerdict {
  approved: boolean;
  issues: string[];
  /**
   * The reviewer could not run at all (no key, timeout, malformed protocol).
   * That is an infrastructure fault, not a rejected change: retrying the same
   * completion will fail the same way, so the run must stop and say so.
   */
  unavailable?: boolean;
}

export interface ReviewerPort {
  review(input: ReviewInput, signal: AbortSignal): Promise<ReviewVerdict>;
}