/**
 * Ports: every boundary the runtime depends on.
 *
 * Runtime code imports only this file for infrastructure. Concrete adapters
 * live in src/adapters and are wired in src/app. This keeps the dependency
 * direction one-way: app -> adapters -> runtime -> core.
 *
 * Ports exist only where a real substitution is expected: storage, processes,
 * model calls, summarization, review, clock. Pure functions stay pure and get
 * no interface around them.
 */

import type { AgentEvent } from "../core/events.js";
import type { CompactionPolicy, BudgetAllocation } from "../core/compaction/policy.js";
import type { CompactedPrefix, ShardKind } from "../core/compaction/view.js";
import type { MemoryState } from "../core/memory.js";
import type { ReviewVerdict } from "../core/review.js";
import type { TokenMeter } from "../core/token-meter.js";
import type { ModelInfo, Observation, ToolIntent, Usage } from "../core/types.js";
import type { AssembledContext } from "../core/compaction/view.js";
import type { Decision } from "../core/types.js";
import type { SkillMeta } from "../core/skills.js";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type AgentEventDraft = DistributiveOmit<AgentEvent, "seq">;

// --------------------------------------------------------------------- events

export interface RunLog {
  append(draft: AgentEventDraft): Promise<AgentEvent>;
  all(): readonly AgentEvent[];
  readonly size: number;
}

// -------------------------------------------------------------------- storage

export interface MemoryStore {
  load(): Promise<MemoryState>;
  save(state: MemoryState): Promise<void>;
}

/** Persist a frozen slice or an offloaded body; returns a path to read back. */
export interface SidecarStore {
  write(content: string): Promise<string>;
  read(path: string): Promise<string>;
}

export interface ProjectMapSource {
  load(): Promise<string | undefined>;
}

/** A cache-stable index of symbols and imports, queried on demand. */
export interface RepoMapSource {
  get(refresh?: boolean): Promise<import("../core/repo-map.js").RepoMap>;
}

export interface SkillSource {
  list(): Promise<readonly SkillMeta[]>;
  body(meta: SkillMeta): Promise<string>;
}

// -------------------------------------------------------------------- process

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
}

export interface CommandPolicy {
  checkCommand(command: string): { allowed: boolean; reason?: string };
}

export interface CommandRunner {
  run(command: string, signal: AbortSignal): Promise<CommandResult>;
}

// --------------------------------------------------------------- model / tools

export interface ModelResult {
  decision: Decision;
  usage?: Usage;
}

/** Recorded decisions keyed by the assembled request; used by the replay adapter. */
export interface DecisionStore {
  /** Human-readable location and size, used in replay_miss messages. */
  describe?(): string;
  get(key: string): Promise<ModelResult | null>;
  put(key: string, result: ModelResult): Promise<void>;
}

export interface ModelPort {
  decide(context: AssembledContext, signal: AbortSignal): Promise<ModelResult>;
}

export interface ToolPort {
  execute(intent: ToolIntent, signal: AbortSignal): Promise<Observation>;
}

// ------------------------------------------------------------ compaction side

export interface SummarizeInput {
  priorSummary?: string;
  instructions?: string;
}

export interface SummarizerPort {
  summarize(
    kind: ShardKind,
    events: readonly AgentEvent[],
    signal: AbortSignal,
    input?: SummarizeInput,
  ): Promise<string>;
}

export interface ReviewerPort {
  review(input: { events: readonly AgentEvent[]; result: string }, signal: AbortSignal): Promise<ReviewVerdict>;
}

/**
 * Compaction as the loop sees it. The loop never learns how summaries are
 * produced, only when a swap happened.
 */
export interface CompactionPort {
  readonly activePrefix: CompactedPrefix | null;
  readonly status: "idle" | "precomputing" | "ready" | "committed";
  onContextMeasured(tokens: number): Promise<boolean>;
  /** Record the measured size after a swap, so growth is counted from there. */
  notePostSwapTokens(tokens: number): void;
  /** Why the last compaction produced nothing, when it did. */
  describeEmpty?(): string;

  compactNow(options?: {
    reason?: "auto" | "manual";
    instructions?: string;
    tokens?: number;
  }): Promise<boolean>;
}

export type Clock = () => number;

export type LessonsStore = import("../core/lessons.js").LessonsStore;

export interface CheckpointRecord {
  sha: string;
  kind: "wip" | "green";
  label: string;
  seq: number;
}

export interface CheckpointPort {
  wip(label: string, seq: number): Promise<CheckpointRecord | null>;
  green(label: string, seq: number): Promise<CheckpointRecord | null>;
  rollbackToGreen(): Promise<boolean>;
  history(): readonly CheckpointRecord[];
}

// ------------------------------------------------------------------ aggregate

/** Everything composeSession needs; defined here so app has one import site. */
export interface SessionPorts {
  log: RunLog;
  memory: MemoryStore;
  sidecar: SidecarStore;
  projectMap: ProjectMapSource;
  skills: SkillSource;
  /** Preloaded metadata; if absent composeSession loads it asynchronously. */
  skillsIndex?: readonly SkillMeta[];
  /** Repository-scoped lessons from earlier runs. */
  lessons?: import("../core/lessons.js").LessonsStore;
  runner: CommandRunner;
  summarizer: SummarizerPort;
  model: ModelPort;
  modelInfo: ModelInfo;
  tool?: ToolPort;
  offloadPolicy?: import("../core/output-offload.js").OffloadPolicy;
  policy?: CompactionPolicy;
  clock?: Clock;
}

export type { AgentEvent, BudgetAllocation, CompactedPrefix, ModelInfo, TokenMeter };