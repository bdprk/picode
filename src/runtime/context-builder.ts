/**
 * Context builder: assembles the model input for one turn.
 *
 * Split from the loop so the view can be tested and changed without touching
 * execution, gates, or budgets.
 */

import type { AgentEvent } from "../core/events.js";
import { extractLedger, pinsFromLedger, renderLedger as renderFactLedger } from "../core/compaction/ledger.js";
import { allocateBudget, type CompactionPolicy } from "../core/compaction/policy.js";
import { assembleContext, type AssembledContext, type StaticContext } from "../core/compaction/view.js";
import { latestContract, renderContract } from "../core/acceptance.js";
import { collectFailures, renderFailures } from "../core/failure-memory.js";
import { renderSkillsIndex, type SkillMeta } from "../core/skills.js";
import { latestLedger, renderLedger as renderTaskLedger } from "../core/task-ledger.js";
import type { TokenMeter } from "../core/token-meter.js";
import type { ModelInfo } from "../core/types.js";
import type { MemoryStore, ProjectMapSource } from "./ports.js";
import { renderMemory } from "../core/memory.js";

export interface ContextBuilderDeps {
  model: ModelInfo;
  policy: CompactionPolicy;
  meter: TokenMeter;
  memory?: MemoryStore;
  projectMap?: ProjectMapSource;
  skills?: () => readonly SkillMeta[];
}

export interface BuildInput {
  events: readonly AgentEvent[];
  prefix: import("../core/compaction/view.js").CompactedPrefix | null;
  /** Evidence from earlier runs in this repository. */
  lessons?: string;
}

export class ContextBuilder {
  /**
   * The log is append-only, so its length is a valid cache key: if no events
   * were appended, the derived text cannot have changed. This keeps a long
   * session O(1) per turn instead of re-deriving the whole ledger every time.
   */
  private ledgerCache: { length: number; text: string } | null = null;
  private failureCache: { length: number; text: string } | null = null;

  constructor(private readonly deps: ContextBuilderDeps) {}

  private ledgerTextFor(events: readonly AgentEvent[]): string {
    if (this.ledgerCache && this.ledgerCache.length === events.length) return this.ledgerCache.text;
    const text = renderFactLedger(extractLedger(events));
    this.ledgerCache = { length: events.length, text };
    return text;
  }

  private failureTextFor(events: readonly AgentEvent[]): string {
    if (this.failureCache && this.failureCache.length === events.length) return this.failureCache.text;
    const text = renderFailures(collectFailures(events));
    this.failureCache = { length: events.length, text };
    return text;
  }

  async build(input: BuildInput): Promise<AssembledContext> {
    const { events, prefix } = input;
    const budget = allocateBudget(this.deps.model, this.deps.policy);
    const factLedger = extractLedger(events);
    return assembleContext({
      events,
      prefix,
      ledgerText: this.ledgerTextFor(events),
      pins: pinsFromLedger(factLedger),
      budget,
      meter: this.deps.meter,
      staticContext: { ...(await this.staticContext(events)), ...(input.lessons ? { lessons: input.lessons } : {}) },
    });
  }

  /** Re-read from disk every turn: compaction can never lose any of this. */
  private async staticContext(events: readonly AgentEvent[]): Promise<StaticContext> {
    const contract = latestContract(events);
    const ledger = latestLedger(events);
    const memory = this.deps.memory ? await this.deps.memory.load() : undefined;
    return {
      contract: contract ? renderContract(contract) : undefined,
      ledger: ledger ? renderTaskLedger(ledger) : undefined,
      projectMap: this.deps.projectMap ? await this.deps.projectMap.load() : undefined,
      memory: memory ? renderMemory(memory) : undefined,
      skillsIndex: renderSkillsIndex(this.deps.skills?.() ?? []),
      failures: this.failureTextFor(events),
    };
  }
}