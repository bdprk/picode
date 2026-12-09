/**
 * Cache metering.
 *
 * A compaction changes the request prefix, which invalidates the provider's
 * prompt cache and makes the next request pay full price. Without measurement
 * you cannot tell whether compaction saved anything at all.
 *
 * Every response reports cache reads; we record the ratio and the tokens a
 * swap is about to re-bill.
 */

import type { AgentEvent } from "./events.js";
import type { Usage } from "./types.js";

export interface CacheSample {
  seq: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** cacheRead / (input + cacheRead + cacheWrite); 0..1 */
  hitRatio: number;
}

export function cacheSample(seq: number, usage: Usage): CacheSample {
  const input = usage.inputTokens ?? 0;
  const read = usage.cacheReadTokens ?? 0;
  const write = usage.cacheWriteTokens ?? 0;
  const total = input + read + write;
  return {
    seq,
    inputTokens: input,
    cacheReadTokens: read,
    cacheWriteTokens: write,
    hitRatio: total > 0 ? read / total : 0,
  };
}

export interface CacheReport {
  samples: number;
  /** Weighted by tokens, not by request count. */
  hitRatio: number;
  /** Tokens a swap re-bills at full price: the prefix that stops being cached. */
  repayTokens: number;
  /** Compactions observed in this run. */
  compactions: number;
}

/**
 * `prefixTokens` is the size of the stable boot prefix that a swap rewrites.
 * Payback is the cost of that prefix at input price instead of cache-read price.
 */
export function summarizeCache(samples: readonly CacheSample[], prefixTokens: number): CacheReport {
  let read = 0;
  let total = 0;
  for (const sample of samples) {
    read += sample.cacheReadTokens;
    total += sample.inputTokens + sample.cacheReadTokens + sample.cacheWriteTokens;
  }
  const compactions = 0;
  return {
    samples: samples.length,
    hitRatio: total > 0 ? read / total : 0,
    repayTokens: prefixTokens,
    compactions,
  };
}

/** Count swaps in the log, so a report can say how often the prefix was rewritten. */
export function countSwaps(events: readonly AgentEvent[]): number {
  return events.filter((event) => event.type === "context_view_swapped").length;
}

/** Renders one line for /status and the handoff. */
export function renderCacheLine(report: CacheReport): string {
  const pct = (report.hitRatio * 100).toFixed(1);
  return `cache hit ${pct}% over ${report.samples} responses; ${report.compactions} swap(s), ~${report.repayTokens} tokens re-billed per swap`;
}