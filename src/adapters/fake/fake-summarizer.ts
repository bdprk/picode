/**
 * Fake summarizer: deterministic shard text from the frozen events, so the
 * coordinator and watermark logic can be tested without a provider.
 */

import type { AgentEvent } from "../../core/events.js";
import type { ShardKind } from "../../core/compaction/view.js";
import type { SummarizeInput, SummarizerPort } from "../../runtime/ports.js";

export class FakeSummarizer implements SummarizerPort {
  calls: ShardKind[] = [];

  constructor(private readonly failKinds: readonly ShardKind[] = []) {}

  async summarize(
    kind: ShardKind,
    events: readonly AgentEvent[],
    _signal?: AbortSignal,
    input?: SummarizeInput,
  ): Promise<string> {
    this.calls.push(kind);
    if (this.failKinds.includes(kind)) throw new Error(`shard ${kind} failed`);

    const first = events[0]?.seq ?? 0;
    const last = events[events.length - 1]?.seq ?? 0;
    const range = events.length === 0 ? "no events" : `seq ${first}-${last}`;
    const prior = input?.priorSummary ? " Updated prior checkpoint." : "";
    const focus = input?.instructions ? ` Focus: ${input.instructions}.` : "";

    switch (kind) {
      case "intent_progress": {
        const user = events.filter((event) => event.type === "user_message").map((event) => event.text);
        const tools = events.filter((event) => event.type === "tool_completed");
        return [
          `Covered ${range}. User intent: ${user.join(" / ") || "(none)"}.`,
          `Tool calls completed: ${tools.length}.`,
          tools.length > 0 ? `Last tool: ${tools[tools.length - 1]?.name ?? "unknown"}.` : "",
          prior + focus,
        ]
          .filter(Boolean)
          .join(" ");
      }
      case "code_errors": {
        const errors = events.filter(
          (event): event is Extract<AgentEvent, { type: "tool_completed" }> =>
            event.type === "tool_completed" && event.status === "error",
        );
        if (errors.length === 0) return `Covered ${range}. No errors.`;
        return `Covered ${range}. Errors: ${errors.map((event) => event.output.split("\n")[0]).join(" | ")}`;
      }
      case "user_verbatim": {
        const user = events.filter((event) => event.type === "user_message").map((event) => event.text);
        return user.length > 0 ? `Verbatim user statements: ${user.join(" | ")}` : "No user statements in range.";
      }
    }
  }
}