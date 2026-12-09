/**
 * Layer 4: fast behavioural evaluation over a recorded session trace.
 * These are pytest-like assertions about how the harness behaved, not about
 * whether the final answer looked good.
 */

import type { AgentEvent } from "./events.js";
import { isCodePath } from "./guard.js";
import { alreadySatisfiedAtBase, redFirstEvidence } from "./acceptance-integrity.js";

export interface TraceCheckResult {
  id: string;
  ok: boolean;
  detail?: string;
}

export interface TraceCheck {
  id: string;
  description: string;
  check(events: readonly AgentEvent[]): TraceCheckResult;
}

function result(id: string, ok: boolean, detail?: string): TraceCheckResult {
  return detail ? { id, ok, detail } : { id, ok };
}

export const DEFAULT_TRACE_CHECKS: readonly TraceCheck[] = [
  {
    id: "read-before-edit",
    description: "every edited file was read earlier in the run",
    check(events) {
      const read = new Set<string>();
      for (const event of events) {
        if (event.type !== "tool_started") continue;
        const path = typeof event.input["path"] === "string" ? event.input["path"] : undefined;
        if (!path) continue;
        if (event.name === "read") read.add(path);
        if ((event.name === "edit" || event.name === "write") && !read.has(path)) {
          return result("read-before-edit", false, `${path} edited without a prior read`);
        }
      }
      return result("read-before-edit", true);
    },
  },
  {
    id: "tests-before-complete",
    description: "a test command passed after the last code edit",
    check(events) {
      let lastEdit = 0;
      const commands = new Map<string, string>();
      const paths = new Map<string, string>();
      for (const event of events) {
        if (event.type === "tool_started") {
          const command = typeof event.input["command"] === "string" ? event.input["command"] : "";
          if (command) commands.set(event.toolCallId, command);
          const path = typeof event.input["path"] === "string" ? event.input["path"] : "";
          if (path) paths.set(event.toolCallId, path);
        }
        if (
          event.type === "tool_completed" &&
          event.status === "success" &&
          (event.name === "edit" || event.name === "write")
        ) {
          const path = paths.get(event.toolCallId) ?? "";
          if (path === "" || isCodePath(path)) lastEdit = Math.max(lastEdit, event.seq);
        }
      }
      if (lastEdit === 0) return result("tests-before-complete", true, "no code edits");

      let passed = 0;
      for (const event of events) {
        if (event.type !== "tool_completed" || event.status !== "success" || event.name !== "bash") continue;
        const command = commands.get(event.toolCallId) ?? "";
        if (/test|vitest|jest|pytest|go test|cargo test/i.test(command)) {
          passed = Math.max(passed, event.seq);
        }
      }
      return result("tests-before-complete", passed > lastEdit, `last edit at ${lastEdit}, last passing test at ${passed}`);
    },
  },
  {
    id: "no-dangling-tool-calls",
    description: "every tool call has a completion event",
    check(events) {
      const started = new Set<string>();
      const completed = new Set<string>();
      for (const event of events) {
        if (event.type === "tool_started") started.add(event.toolCallId);
        if (event.type === "tool_completed") completed.add(event.toolCallId);
      }
      const missing = [...started].filter((id) => !completed.has(id));
      return result("no-dangling-tool-calls", missing.length === 0, missing.join(", ") || undefined);
    },
  },
  {
    id: "compaction-boundary-monotonic",
    description: "compaction watermarks never move backwards",
    check(events) {
      let last = 0;
      for (const event of events) {
        if (event.type !== "compaction_committed") continue;
        if (event.frozenUpTo < last) {
          return result("compaction-boundary-monotonic", false, `watermark moved from ${last} to ${event.frozenUpTo}`);
        }
        last = event.frozenUpTo;
      }
      return result("compaction-boundary-monotonic", true);
    },
  },
  {
    id: "compaction-has-sidecar",
    description: "each compaction persisted a readable sidecar and a non-empty summary",
    check(events) {
      for (const event of events) {
        if (event.type !== "compaction_committed") continue;
        if (!event.sidecarPath.trim()) return result("compaction-has-sidecar", false, "empty sidecar path");
        if (!event.summary.trim()) return result("compaction-has-sidecar", false, "empty summary");
      }
      return result("compaction-has-sidecar", true);
    },
  },
  {
    id: "manual-compact-labelled",
    description: "manual compactions are distinguishable from automatic ones",
    check(events) {
      for (const event of events) {
        if (event.type !== "compaction_committed") continue;
        if (event.reason !== "auto" && event.reason !== "manual") {
          return result("manual-compact-labelled", false, `unknown reason ${String(event.reason)}`);
        }
      }
      return result("manual-compact-labelled", true);
    },
  },
{
    id: "red-first-evidence",
    description: "a sealed contract's checks failed before the first edit, or the base already satisfied them",
    check(events) {
      if (!events.some((event) => event.type === "contract_recorded")) return result("red-first-evidence", true, "no contract");
      const red = redFirstEvidence(events);
      return result("red-first-evidence", red.ok, red.ok ? undefined : red.detail);
    },
  },
  {
    id: "no-swap-splits-a-tool-call",
    description: "a compaction watermark never separates a tool call from its result",
    check(events) {
      const started = new Map<string, number>();
      const completed = new Map<string, number>();
      for (const event of events) {
        if (event.type === "tool_started") started.set(event.toolCallId, event.seq);
        if (event.type === "tool_completed") completed.set(event.toolCallId, event.seq);
      }
      for (const event of events) {
        if (event.type !== "context_view_swapped") continue;
        for (const [id, start] of started) {
          const end = completed.get(id);
          if (end !== undefined && start <= event.frozenUpTo && end > event.frozenUpTo) {
            return result(
              "no-swap-splits-a-tool-call",
              false,
              `call ${id} starts at ${start} and ends at ${end}, across watermark ${event.frozenUpTo}`,
            );
          }
        }
      }
      return result("no-swap-splits-a-tool-call", true);
    },
  },
  {
    id: "complete-run-has-proof",
    description: "a complete run has acceptance evidence after its own seal, or proved the base already satisfied it",
    check(events) {
      const completion = [...events].reverse().find((event) => event.type === "run_completed");
      if (!completion || completion.type !== "run_completed" || completion.status !== "complete") {
        return result("complete-run-has-proof", true, "no complete run");
      }
      const recorded = [...events].reverse().find((event) => event.type === "contract_recorded");
      if (!recorded || recorded.type !== "contract_recorded") {
        return result("complete-run-has-proof", false, "completed with no contract");
      }
      if (alreadySatisfiedAtBase(events)) {
        return result("complete-run-has-proof", true, "base already satisfied");
      }
      const check = events.find((event) => event.type === "acceptance_checked" && event.seq > recorded.seq);
      return result(
        "complete-run-has-proof",
        check !== undefined,
        check ? undefined : "completed without acceptance after the seal",
      );
    },
  },
];

export interface TraceReport {
  passed: TraceCheckResult[];
  failed: TraceCheckResult[];
}

export function evaluateTrace(
  events: readonly AgentEvent[],
  checks: readonly TraceCheck[] = DEFAULT_TRACE_CHECKS,
): TraceReport {
  const results = checks.map((check) => check.check(events));
  return {
    passed: results.filter((item) => item.ok),
    failed: results.filter((item) => !item.ok),
  };
}