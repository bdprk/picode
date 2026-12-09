/**
 * Compaction service: the orchestration half.
 *
 * Timing decisions come from pure functions in core/compaction/coordinator.
 * This file only performs side effects: summarizing, writing the sidecar, and
 * appending events. It knows nothing about the agent loop.
 */

import type { AgentEvent } from "../core/events.js";
import { maxSeq } from "../core/events.js";
import {
  composeSummary,
  decideCompaction,
  isSummarizable,
  makePrefix,
  type CompactionPhase,
} from "../core/compaction/coordinator.js";
import type { BudgetAllocation, CompactionPolicy } from "../core/compaction/policy.js";
import { SHARD_KINDS, type CompactedPrefix, type ShardKind, type ShardStatus } from "../core/compaction/view.js";
import { decideCommit, detectPhase } from "../core/compaction/phase.js";
import type { Clock, CompactionPort, RunLog, SidecarStore, SummarizerPort } from "./ports.js";

export interface CompactionServiceOptions {
  runId: string;
  log: RunLog;
  budget: BudgetAllocation;
  policy: CompactionPolicy;
  summarizer: SummarizerPort;
  sidecar: SidecarStore;
  clock?: Clock;
  shardTimeoutMs?: number;
  /** A checkpoint replayed from a previous process, so a restart resumes. */
  initialPrefix?: CompactedPrefix | null;
}

export class CompactionService implements CompactionPort {
  private committed: CompactedPrefix | null = null;
  private precompute: Promise<CompactedPrefix | null> | null = null;
  private ready: CompactedPrefix | null = null;
  private readonly clock: Clock;
  /** Context size right after the last swap; growth is measured from here. */
  private postSwapTokens = 0;
  private readonly shardTimeoutMs: number;
  private emptyReason = "";

  constructor(private readonly options: CompactionServiceOptions) {
    this.clock = options.clock ?? Date.now;
    // Measured on the configured gateway: summarising a 5K-char slice took
    // 24s and a 20K-char slice took 41s. A 30s deadline cut those calls off
    // and the whole compaction reported "no output". 90s still bounds a hung
    // provider without discarding work that is merely slow.
    this.shardTimeoutMs = options.shardTimeoutMs ?? 90_000;
    this.committed = options.initialPrefix ?? null;
  }

  get activePrefix(): CompactedPrefix | null {
    return this.committed;
  }

  get status(): CompactionPhase {
    if (this.precompute) return "precomputing";
    if (this.ready) return "ready";
    return this.committed ? "committed" : "idle";
  }

  async onContextMeasured(tokens: number): Promise<boolean> {
    // Precomputing is always allowed; *committing* waits for a phase boundary so
    // a swap does not throw away a prefix cache that is still earning.
    const phase = detectPhase(this.options.log.all());
    const growthBaseline = this.postSwapTokens > 0 ? this.postSwapTokens : (this.committed?.tokensBefore ?? 0);
    const growthDue =
      this.committed !== null && tokens - growthBaseline >= this.options.policy.growthStepTokens;

    const commitDecision = decideCommit({
      phase,
      tokens,
      usableTokens: this.options.budget.usableTokens,
      growthDue,
    });

    if (!commitDecision.commit) {
      // Still prepare in the background when the lead window has opened.
      if (tokens >= this.options.budget.precomputeAtTokens && !this.precompute && !this.ready) {
        void this.kickPrecompute();
      }
      return false;
    }

    // Growth since the last checkpoint: on a large window this fires long
    // before the ratio threshold, keeping each fold small.
    const intent = decideCompaction({ tokens, phase: this.status, growthDue }, this.options.budget);
    switch (intent.action) {
      case "precompute":
        // Fire and forget: the main loop must not wait for a summary it does
        // not need yet. The freeze happens here, synchronously, so the
        // watermark cannot drift while shards are being written.
        void this.kickPrecompute();
        return false;
      case "await-then-commit": {
        const ready = await this.kickPrecompute();
        return ready ? this.commit(ready, tokens, "auto") : false;
      }
      case "precompute-then-commit": {
        const ready = await this.kickPrecompute();
        return ready ? this.commit(ready, tokens, "auto") : false;
      }
      case "commit":
        return this.ready ? this.commit(this.ready, tokens, "auto") : false;
      case "none":
        return false;
    }
  }

  notePostSwapTokens(tokens: number): void {
    this.postSwapTokens = tokens;
  }

  async compactNow(
    options: { reason?: "auto" | "manual"; instructions?: string; tokens?: number } = {},
  ): Promise<boolean> {
    const ready = this.ready ?? (await this.kickPrecompute(options.instructions));
    if (!ready) return false;
    return this.commit(ready, options.tokens ?? 0, options.reason ?? "manual");
  }

  describeEmpty(): string {
    return this.emptyReason;
  }

  private kickPrecompute(instructions?: string): Promise<CompactedPrefix | null> {
    if (this.precompute) return this.precompute;

    // Freeze the watermark synchronously, before any await: events appended
    // while shards are written must never be claimed by this summary.
    const from = this.committed?.frozenUpTo ?? 0;
    const frozen = this.options.log
      .all()
      .filter((event) => event.seq > from && isSummarizable(event.type));
    if (frozen.length === 0) {
      this.emptyReason = "no summarizable events in the frozen slice";
      return Promise.resolve(null);
    }
    this.emptyReason = "";
    const frozenUpTo = maxSeq(frozen);

    const promise = this.summarizeFrozen(frozen, frozenUpTo, instructions)
      .catch(() => null)
      .then((prefix) => {
        if (prefix) {
          this.ready = prefix;
          this.emptyReason = "";
        } else if (!this.emptyReason) {
          this.emptyReason = "all shards produced no output";
        }
        return prefix;
      })
      .finally(() => {
        this.precompute = null;
      });
    this.precompute = promise;
    return promise;
  }

  private async summarizeFrozen(
    frozen: readonly AgentEvent[],
    frozenUpTo: number,
    instructions?: string,
  ): Promise<CompactedPrefix | null> {
    const priorSummary = this.committed?.summary;

    const results = await Promise.allSettled(
      SHARD_KINDS.map(async (kind) => {
        const signal = AbortSignal.timeout(this.shardTimeoutMs);
        return {
          kind,
          text: await this.options.summarizer.summarize(kind, frozen, signal, { priorSummary, instructions }),
        };
      }),
    );

    const texts = emptyShards();
    const statuses: Record<ShardKind, ShardStatus> = {
      intent_progress: "failed",
      code_errors: "failed",
      user_verbatim: "failed",
    };

    results.forEach((result, index) => {
      const kind = SHARD_KINDS[index];
      if (!kind) return;
      if (result.status === "fulfilled" && result.value.text.trim()) {
        texts[kind] = result.value.text.trim();
        statuses[kind] = "ok";
      }
    });

    if (Object.values(statuses).every((status) => status === "failed")) {
      const thrown = results.find((result) => result.status === "rejected");
      const why =
        thrown && thrown.status === "rejected"
          ? thrown.reason instanceof Error
            ? thrown.reason.message
            : String(thrown.reason)
          : "";
      this.emptyReason = why ? `every shard failed (${why})` : "all shards produced no output";
      return null;
    }

    const sidecarPath = await this.options.sidecar.write(
      frozen.map((event) => JSON.stringify(event)).join("\n"),
    );

    return makePrefix({
      frozenUpTo,
      summary: composeSummary(texts, statuses),
      sidecarPath,
      shards: statuses,
      tokensBefore: 0,
    });
  }

  private async commit(prefix: CompactedPrefix, tokens: number, reason: "auto" | "manual"): Promise<boolean> {
    const committed: CompactedPrefix = { ...prefix, tokensBefore: tokens };
    const { runId, log } = this.options;
    const ts = this.clock();

    await log.append({
      type: "compaction_committed",
      runId,
      ts,
      frozenUpTo: committed.frozenUpTo,
      sidecarPath: committed.sidecarPath,
      shards: committed.shards,
      summary: committed.summary,
      reason,
    });
    await log.append({
      type: "context_view_swapped",
      runId,
      ts: this.clock(),
      frozenUpTo: committed.frozenUpTo,
      tokensBefore: tokens,
    });

    this.committed = committed;
    this.ready = null;
    return true;
  }
}

function emptyShards(): Record<ShardKind, string> {
  return { intent_progress: "", code_errors: "", user_verbatim: "" };
}

/** Replay a committed prefix from the log, for session resume. */
export function prefixFromLog(events: readonly AgentEvent[]): CompactedPrefix | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type !== "compaction_committed") continue;
    return {
      frozenUpTo: event.frozenUpTo,
      summary: event.summary,
      sidecarPath: event.sidecarPath,
      shards: event.shards as Record<ShardKind, ShardStatus>,
      tokensBefore: 0,
    };
  }
  return null;
}