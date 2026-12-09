/**
 * The loop: orchestration only.
 *
 * Everything it needs is a port. It builds context, asks the model, runs
 * gates, executes a tool, records events, and asks the compactor whether to
 * swap. It owns no storage, no summarizer, and no filesystem.
 */

import type { AgentEvent } from "../core/events.js";
import { allocateBudget, DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from "../core/compaction/policy.js";
import type { Guard, PreToolGuard } from "../core/guard.js";
import { countReviewRejections, decideParking, ParkedError } from "../core/parking.js";
import { DEFAULT_OFFLOAD_POLICY, offloadIndex, shouldOffload, type OffloadPolicy } from "../core/output-offload.js";
import type { ReviewerPort } from "../core/review.js";
import { TokenMeter } from "../core/token-meter.js";
import type { Decision, ModelInfo, Task } from "../core/types.js";
import type { ContextBuilder } from "./context-builder.js";
import type { Clock, CompactionPort, ModelPort, RunLog, SidecarStore, ToolPort } from "./ports.js";

export interface RunOptions {
  runId: string;
  task: Task;
  model: ModelInfo;
  log: RunLog;
  coordinator: CompactionPort;
  contextBuilder: ContextBuilder;
  modelPort: ModelPort;
  toolPort: ToolPort;
  /** When present, large tool bodies are written here and referenced inline. */
  sidecar?: SidecarStore;
  offloadPolicy?: OffloadPolicy;
  policy?: CompactionPolicy;
  meter?: TokenMeter;
  guards?: readonly Guard[];
  preToolGuards?: readonly PreToolGuard[];
  reviewer?: ReviewerPort;
  maxIterations?: number;
  /** Hard ceiling on tool executions for one run. */
  maxToolCalls?: number;
  /** Wall-clock ceiling for one run, composed with the caller's signal. */
  timeoutMs?: number;
  signal?: AbortSignal;
  clock?: Clock;
  onContext?: (event: "assembled" | "swapped") => void;
  /** Observed provider usage per turn, for cache metering. */
  onUsage?: (seq: number, usage: import("../core/types.js").Usage) => void;
  /** Progress callback; a throwing listener must never break the run. */
  onEvent?: (event: AgentEvent) => void;
  /** Evidence from earlier runs in this repository. */
  lessons?: string;
  /** Restore the last green checkpoint after this many failed acceptance runs. */
  autoRollbackThreshold?: number;
  /** Recoverability: a cheap snapshot after every tool batch. */
  checkpoints?: import("../runtime/ports.js").CheckpointPort;
}

export interface RunOutcome {
  status: "complete" | "partial";
  result: string;
  iterations: number;
  compactions: number;
}

/** Map a thrown error to the run error taxonomy, for the log and the handoff. */
export function errorCodeOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("budget_tools")) return "budget_tools";
  if (message.startsWith("budget_timeout") || message.includes("TimeoutError")) return "budget_timeout";
  if (message.startsWith("no_progress")) return "no_progress";
  if (message.startsWith("context_budget")) return "context_budget";
  if (message.startsWith("reviewer_unavailable")) return "reviewer_unavailable";
  return "runtime_error";
}

async function appendEvent(
  options: RunOptions,
  draft: import("./ports.js").AgentEventDraft,
): Promise<AgentEvent> {
  const event = await options.log.append(draft);
  try {
    options.onEvent?.(event);
  } catch {
    // A progress listener is not allowed to affect execution.
  }
  return event;
}

async function runAgentBody(options: RunOptions): Promise<RunOutcome> {
  const policy = options.policy ?? DEFAULT_COMPACTION_POLICY;
  const clock = options.clock ?? Date.now;
  const meter = options.meter ?? new TokenMeter(options.model, { safetyFactor: policy.safetyFactor });
  const callerSignal = options.signal ?? new AbortController().signal;
  // The runtime always owns a signal: composed with the caller's and, when set,
  // with a wall-clock budget. An unattended run must not hang forever.
  const signal = options.timeoutMs
    ? AbortSignal.any([callerSignal, AbortSignal.timeout(options.timeoutMs)])
    : callerSignal;
  const maxIterations = options.maxIterations ?? 40;
  const maxToolCalls = options.maxToolCalls ?? Number.POSITIVE_INFINITY;
  const budget = allocateBudget(options.model, policy);
  const offloadPolicy = options.offloadPolicy ?? DEFAULT_OFFLOAD_POLICY;

  await appendEvent(options, { type: "run_started", runId: options.runId, ts: clock(), taskId: options.task.id });
  await appendEvent(options, {
    type: "user_message",
    runId: options.runId,
    ts: clock(),
    text: options.task.prompt,
  });

  let compactions = 0;
  let toolCalls = 0;
  let lastObservation = "";
  let repetitions = 0;

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    if (signal.aborted) {
      throw new Error(signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "budget_timeout: run exceeded its wall-clock budget" : "run aborted");
    }

    const context = await options.contextBuilder.build({
      events: options.log.all(),
      prefix: options.coordinator.activePrefix,
      ...(options.lessons ? { lessons: options.lessons } : {}),
    });
    options.onContext?.("assembled");

    const { decision, usage } = await options.modelPort.decide(context, signal);
    if (usage) {
      meter.observe(usage, context.messages);
      options.onUsage?.(options.log.size, usage);
    }

    if (decision.kind === "respond") {
      // Completion first, parking second. A run that reached green must not be
      // parked for old failures it worked around: parking exists for a run that
      // *cannot* prove itself, and proving it is tried here first.
      const done = await tryComplete(options, decision, signal, clock);
      if (done) return { status: "complete", result: decision.content, iterations: iteration, compactions };

      const parking = decideParking(options.log.all());
      if (parking.park) {
        await appendEvent(options, {
          type: "run_parked",
          runId: options.runId,
          ts: clock(),
          reason: parking.reason ?? "unknown",
          detail: parking.detail ?? "",
        });
        await appendEvent(options, { type: "assistant_message", runId: options.runId, ts: clock(), text: decision.content });
        await appendEvent(options, {
          type: "run_completed",
          runId: options.runId,
          ts: clock(),
          status: "partial",
          result: `parked (${parking.reason}): ${parking.detail ?? ""}`.trim(),
        });
        return {
          status: "partial",
          result: `parked (${parking.reason})`,
          iterations: iteration,
          compactions,
        };
      }
      continue;
    }

    const refused = (options.preToolGuards ?? [])
      .map((guard) => guard(options.log.all(), decision.intent))
      .find((result) => result !== null);
    if (refused) {
      await appendEvent(options, {
        type: "system_note",
        runId: options.runId,
        ts: clock(),
        text: `[REFUSED ${refused.code}] ${refused.message}`,
      });
      continue;
    }

    const toolCallId = `${options.runId}-${iteration}`;
    await appendEvent(options, {
      type: "tool_started",
      runId: options.runId,
      ts: clock(),
      toolCallId,
      name: decision.intent.name,
      input: decision.intent.arguments,
    });

    toolCalls += 1;
    if (toolCalls > maxToolCalls) {
      throw new Error(`budget_tools: exceeded ${maxToolCalls} tool calls`);
    }

    const started = clock();
    const observation = await options.toolPort.execute(decision.intent, signal);
    await appendEvent(options, {
      type: "tool_completed",
      runId: options.runId,
      ts: clock(),
      toolCallId,
      name: decision.intent.name,
      status: observation.ok ? "success" : "error",
      output: observation.output,
      durationMs: Math.max(0, clock() - started),
    });

    // Long coding tasks are dominated by test and build logs. Offload the body
    // and keep head + tail + a pointer inline, so compaction runs less often.
    if (options.sidecar && shouldOffload(observation.output, offloadPolicy)) {
      const path = await options.sidecar.write(observation.output);
      await appendEvent(options, {
        type: "output_offloaded",
        runId: options.runId,
        ts: clock(),
        toolCallId,
        path,
        omittedChars: Math.max(0, observation.output.length - offloadPolicy.keepChars * 2),
        index: offloadIndex(observation.output),
      });
    }

    await appendEvent(options, {
      type: "observation_added",
      runId: options.runId,
      ts: clock(),
      name: observation.name,
      summary: observation.output.slice(0, 200),
    });

    if (observation.output === lastObservation) {
      repetitions += 1;
      if (repetitions >= 3) throw new Error("no_progress: the same observation repeated three times");
    } else {
      repetitions = 0;
      lastObservation = observation.output;
    }

    // Recoverability first: if the process dies here, this work survives.
    if (options.checkpoints) {
      await options.checkpoints.wip(`${decision.intent.name} at seq ${options.log.size}`, options.log.size);
    }

    const swapped = await checkCompaction(options, meter, policy, budget);
    if (swapped) compactions += 1;
  }

  const result = `stopped after ${maxIterations} iterations`;
  await appendEvent(options, { type: "run_completed", runId: options.runId, ts: clock(), status: "partial", result });
  return { status: "partial", result, iterations: maxIterations, compactions };
}

/** Completion gates and review, in one place. Returns true when the run may end. */
async function tryComplete(
  options: RunOptions,
  decision: Extract<Decision, { kind: "respond" }>,
  signal: AbortSignal,
  clock: Clock,
): Promise<boolean> {
  const violation = (options.guards ?? [])
    .map((guard) => guard(options.log.all()))
    .find((result) => result !== null);
  if (violation) {
    await appendEvent(options, {
      type: "system_note",
      runId: options.runId,
      ts: clock(),
      text: `[GUARD ${violation.code}] ${violation.message}`,
    });

    // A tree that keeps failing acceptance is a candidate for restore: the
    // operator's last green state is a better base than a half-broken one.
    const threshold = options.autoRollbackThreshold ?? 3;
    if (violation.code === "acceptance_failed" && threshold > 0 && options.checkpoints) {
      const all = options.log.all();
      // Restore at most once per run: a second restore to the same state would
      // just repeat the cycle.
      const alreadyRolledBack = all.some((event) => event.type === "rollback_performed");
      const failures = all.filter(
        (event) => event.type === "system_note" && event.text.startsWith("[GUARD acceptance_failed]"),
      ).length;
      if (alreadyRolledBack) return false;
      if (failures >= threshold) {
        const green = [...options.checkpoints.history()].reverse().find((record) => record.kind === "green");
        const restored = await options.checkpoints.rollbackToGreen();
        if (restored) {
          await appendEvent(options, {
            type: "rollback_performed",
            runId: options.runId,
            ts: clock(),
            sha: green?.sha ?? "",
          });
          await appendEvent(options, {
            type: "system_note",
            runId: options.runId,
            ts: clock(),
            text: `[ROLLBACK] Restored the last green checkpoint ${green?.sha.slice(0, 8) ?? ""}. Re-apply the change from that state.`,
          });
        }
      }
    }
    return false;
  }

  if (options.reviewer) {
    const verdict = await options.reviewer.review({ events: options.log.all(), result: decision.content }, signal);
    if (verdict.unavailable) {
      // An unreachable reviewer is an infrastructure fault. Retrying the same
      // completion would fail identically, so stop and report instead of
      // burning the iteration budget on a dead dependency.
      throw new Error(`reviewer_unavailable: ${verdict.issues.join(" | ")}`);
    }
    if (!verdict.approved) {
      await appendEvent(options, {
        type: "system_note",
        runId: options.runId,
        ts: clock(),
        text: `[REVIEW] Changes requested: ${verdict.issues.join(" | ") || "unspecified issues"}`,
      });
      // Judge exhaustion *after* a rejection, so the model's newest answer is
      // always reviewed before the run gives up.
      const rejections = countReviewRejections(options.log.all());
      if (rejections >= 3) {
        throw new ParkedError("review_exhausted", `${rejections} review rejections without approval`);
      }
      return false;
    }
  }

  // Green checkpoint: this exact tree is known good and is the rollback target.
  if (options.checkpoints) {
    await options.checkpoints.green(`acceptance passed at seq ${options.log.size}`, options.log.size);
  }

  await appendEvent(options, {
    type: "assistant_message",
    runId: options.runId,
    ts: clock(),
    text: decision.content,
  });
  await appendEvent(options, {
    type: "run_completed",
    runId: options.runId,
    ts: clock(),
    status: "complete",
    result: decision.content,
  });
  return true;
}

/** Automatic compaction: measured after each turn, no user action. */
async function checkCompaction(
  options: RunOptions,
  meter: TokenMeter,
  policy: CompactionPolicy,
  budget: ReturnType<typeof allocateBudget>,
): Promise<boolean> {
  void meter;
  void policy;

  const measure = async (): Promise<number> => {
    const context = await options.contextBuilder.build({
      events: options.log.all(),
      prefix: options.coordinator.activePrefix,
    });
    return context.estimate.tokens;
  };

  const before = await measure();
  let swapped = await options.coordinator.onContextMeasured(before);
  if (swapped) {
    options.onContext?.("swapped");
    const afterSwap = await options.contextBuilder.build({
      events: options.log.all(),
      prefix: options.coordinator.activePrefix,
    });
    options.coordinator.notePostSwapTokens(afterSwap.estimate.tokens);
    await assertFits(options, budget);
    return true;
  }

  // Emergency: a single tool result can jump straight past the usable limit,
  // leaving the background precompute still in flight. Block once and swap
  // now; sending the request would overflow the window otherwise.
  if (before > budget.usableTokens) {
    const forced = await options.coordinator.compactNow({ reason: "auto", tokens: before });
    if (forced) {
      options.onContext?.("swapped");
      await assertFits(options, budget);
      return true;
    }
    throw new Error(
      `context_budget: this turn needs ${before} tokens but only ${budget.usableTokens} are usable, and the emergency compaction produced nothing (${options.coordinator.describeEmpty?.() ?? "unknown reason"}). ` +
        `Raise --context-window, or leave tool-output offload on so a large read becomes a pointer.`,
    );
  }

  return false;
}

async function assertFits(options: RunOptions, budget: ReturnType<typeof allocateBudget>): Promise<void> {
  const after = await options.contextBuilder.build({
    events: options.log.all(),
    prefix: options.coordinator.activePrefix,
  });
  if (after.estimate.tokens > budget.usableTokens) {
    throw new Error(
      `context_budget: still ${after.estimate.tokens} tokens after compaction, usable is ${budget.usableTokens}. ` +
        `Raise --context-window, or leave tool-output offload on.`,
    );
  }
}

/**
 * Public entry point: a failure is recorded before it propagates, so a crash
 * still leaves a terminal event and a handoff that says what happened.
 */
export async function runAgent(options: RunOptions): Promise<RunOutcome> {
  try {
    return await runAgentBody(options);
  } catch (error) {
    if (error instanceof ParkedError) {
      const ts = (options.clock ?? Date.now)();
      await appendEvent(options, { type: "run_parked", runId: options.runId, ts, reason: error.reason, detail: error.detail });
      await appendEvent(options, {
        type: "run_completed",
        runId: options.runId,
        ts,
        status: "partial",
        result: error.message,
      });
      const compactions = options.log.all().filter((event) => event.type === "context_view_swapped").length;
      return { status: "partial", result: error.message, iterations: options.maxIterations ?? 12, compactions };
    }
    const message = error instanceof Error ? error.message : String(error);
    try {
      await appendEvent(options, {
        type: "run_failed",
        runId: options.runId,
        ts: (options.clock ?? Date.now)(),
        code: errorCodeOf(error),
        message: message.slice(0, 800),
      });
    } catch {
      // Logging must never mask the original failure.
    }
    throw error;
  }
}
