/**
 * Session: a long-lived conversation over one run log.
 *
 * It receives ports, never concrete implementations. The composition root
 * (src/app) decides whether those are files, fakes, or a real provider.
 */

import { allocateBudget, DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from "../core/compaction/policy.js";
import { buildHandoff } from "../core/handoff.js";
import { extractLedger, pinsFromLedger, renderLedger as renderFactLedger } from "../core/compaction/ledger.js";
import { assembleContext } from "../core/compaction/view.js";
import { evaluateTrace, type TraceReport } from "../core/eval.js";
import { collectFailures } from "../core/failure-memory.js";
import { deriveLessons, mergeLessons, renderLessons } from "../core/lessons.js";
import { countSwaps } from "../core/cache-meter.js";
import { auditCache, renderCacheAudit, type CacheAudit, type CacheObservation } from "../core/cache-audit.js";
import type { Guard, PreToolGuard } from "../core/guard.js";
import type { ReviewerPort } from "../core/review.js";
import { TokenMeter } from "../core/token-meter.js";
import type { AgentEvent } from "../core/events.js";
import type { Task } from "../core/types.js";
import { CompactionService, prefixFromLog } from "./compaction-service.js";
import { ContextBuilder } from "./context-builder.js";
import { runAgent, type RunOutcome } from "./loop.js";
import type { Clock, CompactionPort, ModelInfo, ModelPort, RunLog, SessionPorts, SidecarStore, ToolPort } from "./ports.js";

export interface SessionOptions {
  runId: string;
  model: ModelInfo;
  log: RunLog;
  compaction: CompactionPort;
  contextBuilder: ContextBuilder;
  modelPort: ModelPort;
  toolPort: ToolPort;
  sidecar: SidecarStore;
  offloadPolicy?: import("../core/output-offload.js").OffloadPolicy;
  meter: TokenMeter;
  policy: CompactionPolicy;
  clock: Clock;
  guards?: readonly Guard[];
  preToolGuards?: readonly PreToolGuard[];
  reviewer?: ReviewerPort;
  checkpoints?: import("./ports.js").CheckpointPort;
  maxToolCalls?: number;
  timeoutMs?: number;
  maxIterations?: number;
  autoRollbackThreshold?: number;
  onEvent?: (event: import("../core/events.js").AgentEvent) => void;
  /** Repository-scoped lessons store; when present, lessons feed the context. */
  lessons?: import("../core/lessons.js").LessonsStore;
}

export class AgentSession {
  private runCounter = 0;
  /** A session owns one log; concurrent prompts would interleave its events. */
  private busy = false;
  private listener: ((event: import("../core/events.js").AgentEvent) => void) | undefined;
  private lessonsCache: import("../core/lessons.js").Lesson[] = [];
  private readonly cacheObservations: CacheObservation[] = [];
  private readonly usageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUSD: 0 };

  constructor(private readonly options: SessionOptions) {}

  /** Prompts share one meter so calibration is not lost between runs. */
  private async loadLessons(): Promise<void> {
    if (!this.options.lessons) return;
    this.lessonsCache = await this.options.lessons.load();
  }

  private async learnFromRun(outcome: RunOutcome): Promise<void> {
    if (!this.options.lessons || outcome.status !== "complete") return;
    const lessons = deriveLessons(this.options.log.all());
    if (lessons.length === 0) return;
    this.lessonsCache = mergeLessons(this.lessonsCache, lessons);
    await this.options.lessons.save(this.lessonsCache);
  }
  async prompt(text: string, runId?: string): Promise<RunOutcome> {
    if (this.busy) throw new Error("session_busy: a prompt is already running in this session");
    this.busy = true;
    try {
      await this.loadLessons();
      return await this.runPrompt(text, runId);
    } finally {
      this.busy = false;
    }
  }

  private async runPrompt(text: string, runId?: string): Promise<RunOutcome> {
    this.runCounter += 1;
    const task: Task = { id: `task-${this.runCounter}`, prompt: text };
    const outcome = await runAgent({
      runId: runId ?? `${this.options.runId}-${this.runCounter}`,
      task,
      model: this.options.model,
      log: this.options.log,
      coordinator: this.options.compaction,
      contextBuilder: this.options.contextBuilder,
      modelPort: this.options.modelPort,
      toolPort: this.options.toolPort,
      sidecar: this.options.sidecar,
      offloadPolicy: this.options.offloadPolicy,
      policy: this.options.policy,
      meter: this.options.meter,
      guards: this.options.guards,
      preToolGuards: this.options.preToolGuards,
      reviewer: this.options.reviewer,
      clock: this.options.clock,
      ...(this.options.maxIterations ? { maxIterations: this.options.maxIterations } : {}),
      ...(this.options.autoRollbackThreshold !== undefined
        ? { autoRollbackThreshold: this.options.autoRollbackThreshold }
        : {}),
      onEvent: (event) => {
        this.options.onEvent?.(event);
        this.listener?.(event);
      },
      ...(this.options.maxToolCalls ? { maxToolCalls: this.options.maxToolCalls } : {}),
      ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}),
      onUsage: (seq, usage) => this.observeUsage(seq, usage),
      ...(this.options.checkpoints ? { checkpoints: this.options.checkpoints } : {}),
      ...(this.options.lessons ? { lessons: this.lessonsText() } : {}),
    });
    await this.learnFromRun(outcome);
    return outcome;
  }

  /** Lessons from earlier runs in this repository, rendered for the model. */
  private lessonsText(): string | undefined {
    if (!this.options.lessons) return undefined;
    return renderLessons(this.lessonsCache);
  }

  /** Attach a progress listener; it never affects execution. */
  onEvent(listener: (event: import("../core/events.js").AgentEvent) => void): void {
    this.listener = listener;
  }

  /** Manual `/compact`. Blocking: the caller sees the swap when it returns. */
  async compact(instructions?: string): Promise<{ compacted: boolean; frozenUpTo: number | null }> {
    if (this.busy) throw new Error("session_busy: cannot compact while a prompt is running");
    this.busy = true;
    try {
      const compacted = await this.options.compaction.compactNow({ reason: "manual", instructions });
      if (compacted) {
        // Reset the growth baseline: growth is measured from the post-swap size,
        // not from the size before the fold.
        const after = await this.options.contextBuilder.build({
          events: this.options.log.all(),
          prefix: this.options.compaction.activePrefix,
        });
        this.options.compaction.notePostSwapTokens(after.estimate.tokens);
      }
      return { compacted, frozenUpTo: this.options.compaction.activePrefix?.frozenUpTo ?? null };
    } finally {
      this.busy = false;
    }
  }

  /** Why the last compaction produced nothing, when it did. */
  compactionEmptyReason(): string {
    return this.options.compaction.describeEmpty?.() ?? "";
  }

  /** Record one provider usage sample so the cache ratio is measurable. */
  observeUsage(seq: number, usage: import("../core/types.js").Usage): void {
    this.usageTotals.inputTokens += usage.inputTokens ?? 0;
    this.usageTotals.outputTokens += usage.outputTokens ?? 0;
    this.usageTotals.cacheReadTokens += usage.cacheReadTokens ?? 0;
    this.usageTotals.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
    this.usageTotals.costUSD += usage.costUSD ?? 0;
    this.cacheObservations.push({
      seq,
      at: Date.now(),
      provider: this.options.model.provider,
      modelId: this.options.model.modelId,
      inputTokens: usage.inputTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
    });
  }

  /** Cumulative token and cost totals for the whole session. */
  usageTotalsSnapshot(): typeof this.usageTotals {
    return { ...this.usageTotals };
  }

  /** Restore the last green checkpoint. Returns false when none exists. */
  async rollback(): Promise<boolean> {
    if (this.busy) throw new Error("session_busy: cannot roll back while a run is executing");
    const green = [...(this.options.checkpoints?.history() ?? [])]
      .reverse()
      .find((record) => record.kind === "green");
    const restored = await this.options.checkpoints?.rollbackToGreen();
    if (restored) {
      // A rollback changes the tree; it must be visible in the audit log.
      await this.options.log.append({
        type: "rollback_performed",
        runId: this.options.runId,
        ts: (this.options.clock ?? Date.now)(),
        sha: green?.sha ?? "",
      });
    }
    return restored ?? false;
  }

  /** Cache hit rate plus the cause of every miss that occurred. */
  cacheAudit(): CacheAudit {
    const swapSeqs: number[] = [];
    for (const event of this.options.log.all()) {
      if (event.type === "context_view_swapped") swapSeqs.push(event.seq);
    }
    return auditCache(this.cacheObservations, swapSeqs);
  }

  cacheAuditLine(): string {
    return renderCacheAudit(this.cacheAudit());
  }

  failures(): ReturnType<typeof collectFailures> {
    return collectFailures(this.options.log.all());
  }

  async status(): Promise<{
    tokens: number;
    anchor: string;
    margin: number;
    frozenUpTo: number | null;
    compaction: string;
    usable: number;
    triggerAt: number;
    compactions: number;
    cache: string;
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; costUSD: number };
  }> {
    const events = this.options.log.all();
    const budget = allocateBudget(this.options.model, this.options.policy);
    const context = await this.options.contextBuilder.build({
      events,
      prefix: this.options.compaction.activePrefix,
    });
    return {
      tokens: context.estimate.tokens,
      anchor: context.estimate.anchor,
      margin: context.estimate.margin,
      frozenUpTo: this.options.compaction.activePrefix?.frozenUpTo ?? null,
      compaction: this.options.compaction.status,
      usable: budget.usableTokens,
      triggerAt: budget.triggerAtTokens,
      compactions: countSwaps(events),
      cache: this.cacheAuditLine(),
      usage: this.usageTotalsSnapshot(),
    };
  }

  events(): readonly AgentEvent[] {
    return this.options.log.all();
  }

  evaluate(): TraceReport {
    return evaluateTrace(this.options.log.all());
  }

  handoff(): string {
    return buildHandoff(
      this.options.log.all(),
      this.cacheAuditLine(),
      this.options.checkpoints?.history(),
      this.usageTotalsSnapshot(),
    );
  }
}

/**
 * Assemble a session from ports. Kept here rather than in app so both the CLI
 * and tests get the same wiring, and app only supplies implementations.
 */
export function composeSession(
  ports: SessionPorts & {
    runId?: string;
    guards?: readonly Guard[];
    preToolGuards?: readonly PreToolGuard[];
    reviewer?: ReviewerPort;
    toolPort?: ToolPort;
    checkpoints?: import("./ports.js").CheckpointPort;
    maxToolCalls?: number;
    timeoutMs?: number;
    maxIterations?: number;
    autoRollbackThreshold?: number;
  },
): AgentSession {
  const policy = ports.policy ?? DEFAULT_COMPACTION_POLICY;
  const clock = ports.clock ?? Date.now;
  const budget = allocateBudget(ports.modelInfo, policy);
  const meter = new TokenMeter(ports.modelInfo, { safetyFactor: policy.safetyFactor });
  // A time-scoped default avoids reusing run ids after a restart in the same log.
  const runId = ports.runId ?? `session-${Date.now().toString(36)}`;

  const compaction = new CompactionService({
    runId,
    log: ports.log,
    budget,
    policy,
    summarizer: ports.summarizer,
    sidecar: ports.sidecar,
    clock,
    // Resume from the last committed checkpoint instead of re-summarizing the
    // whole log after a restart.
    initialPrefix: prefixFromLog(ports.log.all()),
  });

  // Skills metadata must be present on the very first turn, so callers should
  // preload it. The async fallback exists only for callers that cannot.
  const skills: Array<{ name: string; description: string; dir: string }> = [...(ports.skillsIndex ?? [])];
  if (!ports.skillsIndex) {
    void ports.skills.list().then((metas) => skills.push(...metas));
  }

  const contextBuilder = new ContextBuilder({
    model: ports.modelInfo,
    policy,
    meter,
    memory: ports.memory,
    projectMap: ports.projectMap,
    skills: () => skills,
  });

  return new AgentSession({
    runId,
    model: ports.modelInfo,
    log: ports.log,
    compaction,
    contextBuilder,
    modelPort: ports.model,
    toolPort: ports.toolPort ?? ports.tool ?? {
      async execute() {
        return { name: "unknown", ok: false, errorCode: "E_NO_TOOL", output: "no tool port configured" };
      },
    },
    sidecar: ports.sidecar,
    offloadPolicy: ports.offloadPolicy,
    meter,
    policy,
    clock,
    guards: ports.guards,
    preToolGuards: ports.preToolGuards,
    reviewer: ports.reviewer,
    ...(ports.checkpoints ? { checkpoints: ports.checkpoints } : {}),
    ...(ports.lessons ? { lessons: ports.lessons } : {}),
    ...(ports.maxToolCalls ? { maxToolCalls: ports.maxToolCalls } : {}),
    ...(ports.timeoutMs ? { timeoutMs: ports.timeoutMs } : {}),
    ...(ports.maxIterations ? { maxIterations: ports.maxIterations } : {}),
    ...(ports.autoRollbackThreshold !== undefined ? { autoRollbackThreshold: ports.autoRollbackThreshold } : {}),
  });
}

export { renderFactLedger, pinsFromLedger, extractLedger, assembleContext };