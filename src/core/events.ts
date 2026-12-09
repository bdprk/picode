/**
 * Agent events. The append-only log of these events is the source of truth;
 * every context view is derived from it.
 */

export interface EventBase {
  runId: string;
  /** Monotonic per run, assigned by the RunLog on append. */
  seq: number;
  ts: number;
}

export type AgentEvent =
  | (EventBase & { type: "run_started"; taskId: string })
  | (EventBase & { type: "user_message"; text: string })
  | (EventBase & { type: "assistant_message"; text: string })
  | (EventBase & {
      type: "tool_started";
      toolCallId: string;
      name: string;
      input: Record<string, unknown>;
    })
  | (EventBase & {
      type: "tool_completed";
      toolCallId: string;
      name: string;
      status: "success" | "error";
      output: string;
      durationMs: number;
    })
  | (EventBase & { type: "observation_added"; name: string; summary: string })
  /** A large tool body was written to the sidecar; the log still holds the full text. */
  | (EventBase & {
      type: "output_offloaded";
      toolCallId: string;
      path: string;
      omittedChars: number;
      index: string[];
    })
  | (EventBase & { type: "system_note"; text: string })
  | (EventBase & { type: "run_parked"; reason: string; detail: string })
  | (EventBase & { type: "contract_recorded"; contract: unknown })
  | (EventBase & { type: "contract_revised"; reason: string; seal: string })
  | (EventBase & { type: "red_first_checked"; ok: boolean; detail: string })
  | (EventBase & { type: "tamper_detected"; findings: Array<{ path: string; label: string; line: number }> })
  | (EventBase & { type: "task_updated"; ledger: unknown })
  | (EventBase & {
      type: "acceptance_checked";
      results: Array<{ id: string; check: string; ok: boolean; output: string }>;
    })
  /** The contract's own checks run at seal time, before any edit. */
  | (EventBase & {
      type: "baseline_checked";
      results: Array<{ id: string; check: string; ok: boolean; output: string }>;
    })
  | (EventBase & { type: "compaction_precompute_started"; frozenUpTo: number })
  | (EventBase & {
      type: "compaction_committed";
      frozenUpTo: number;
      sidecarPath: string;
      shards: Record<string, "ok" | "failed" | "skipped">;
      summary: string;
      reason: "auto" | "manual";
    })
  | (EventBase & { type: "context_view_swapped"; frozenUpTo: number; tokensBefore: number })
  | (EventBase & { type: "run_completed"; status: "complete" | "partial"; result: string })
  | (EventBase & { type: "run_failed"; code: string; message: string })
  | (EventBase & { type: "rollback_performed"; sha: string });

export type EventType = AgentEvent["type"];

export function eventsOfType<T extends EventType>(
  events: readonly AgentEvent[],
  type: T,
): Extract<AgentEvent, { type: T }>[] {
  return events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);
}

export function maxSeq(events: readonly AgentEvent[]): number {
  let max = 0;
  for (const event of events) if (event.seq > max) max = event.seq;
  return max;
}