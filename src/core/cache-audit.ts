/**
 * Cache miss attribution.
 *
 * A hit rate alone does not tell you what to fix. Each miss is attributed to
 * one of four causes, in priority order:
 *
 *   model_switch - the request went to a different model; the cache is keyed by
 *                  model, so the whole prefix is cold
 *   swap         - a compaction changed the request prefix between requests
 *   ttl          - too long since the previous request; the provider's cache
 *                  entry expired
 *   new_content  - the prefix grew faster than the cache could absorb
 *   unknown      - none of the above; worth investigating
 *
 * Order matters: a model switch invalidates the cache even if a swap also
 * happened, so it is checked first.
 */

export interface CacheObservation {
  seq: number;
  /** Milliseconds since epoch when the response arrived. */
  at: number;
  provider: string;
  modelId: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Context size reported by the provider, if any. */
  totalTokens?: number;
}

export type MissCause = "model_switch" | "swap" | "ttl" | "new_content" | "no_cache_data" | "unknown";

export interface CacheAttribution {
  seq: number;
  hitRatio: number;
  cause: MissCause;
  detail: string;
}

export interface CacheAuditOptions {
  /** Provider cache lifetime. Conservative default: 5 minutes. */
  ttlMs?: number;
  /** Only attribute a miss when the hit ratio is below this. */
  hitThreshold?: number;
}

export interface CacheAudit {
  observations: number;
  /** Token-weighted hit ratio over the whole session. */
  hitRatio: number;
  /** Misses grouped by cause. */
  byCause: Record<MissCause, number>;
  details: CacheAttribution[];
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_HIT_THRESHOLD = 0.85;

export function hitRatioOf(observation: CacheObservation): number {
  const total = observation.inputTokens + observation.cacheReadTokens + observation.cacheWriteTokens;
  return total > 0 ? observation.cacheReadTokens / total : 0;
}

/**
 * Attribute every miss. `swapSeqs` are the seq numbers of committed swaps; a
 * swap counts when it falls between the previous observation and this one.
 */
export function auditCache(
  observations: readonly CacheObservation[],
  swapSeqs: readonly number[],
  options: CacheAuditOptions = {},
): CacheAudit {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const threshold = options.hitThreshold ?? DEFAULT_HIT_THRESHOLD;
  const details: CacheAttribution[] = [];
  const byCause: Record<MissCause, number> = {
    model_switch: 0,
    swap: 0,
    ttl: 0,
    new_content: 0,
    no_cache_data: 0,
    unknown: 0,
  };

  let read = 0;
  let total = 0;
  for (const observation of observations) {
    read += observation.cacheReadTokens;
    total += observation.inputTokens + observation.cacheReadTokens + observation.cacheWriteTokens;
  }

  for (let i = 0; i < observations.length; i++) {
    const current = observations[i];
    if (!current) continue;
    const ratio = hitRatioOf(current);
    if (ratio >= threshold) continue;

    // A provider that reports no cache fields at all cannot be audited. That is
    // a data gap, not a cache miss, and must not be disguised as one.
    if (
      current.cacheReadTokens === 0 &&
      current.cacheWriteTokens === 0 &&
      current.inputTokens === 0 &&
      (current.totalTokens ?? 0) > 0
    ) {
      details.push({
        seq: current.seq,
        hitRatio: ratio,
        cause: "no_cache_data",
        detail: "provider reported total tokens but no cache breakdown",
      });
      byCause.no_cache_data += 1;
      continue;
    }

    const previous = observations[i - 1];

    // No previous request: nothing could have been cached yet.
    if (!previous) {
      details.push({
        seq: current.seq,
        hitRatio: ratio,
        cause: "new_content",
        detail: "first request in the session",
      });
      byCause.new_content += 1;
      continue;
    }

    if (current.provider !== previous.provider || current.modelId !== previous.modelId) {
      details.push({
        seq: current.seq,
        hitRatio: ratio,
        cause: "model_switch",
        detail: `${previous.provider}/${previous.modelId} -> ${current.provider}/${current.modelId}`,
      });
      byCause.model_switch += 1;
      continue;
    }

    const swap = swapSeqs.find((seq) => seq > previous.seq && seq <= current.seq);
    if (swap !== undefined) {
      details.push({
        seq: current.seq,
        hitRatio: ratio,
        cause: "swap",
        detail: `compaction committed at seq ${swap}`,
      });
      byCause.swap += 1;
      continue;
    }

    const gap = current.at - previous.at;
    if (gap > ttlMs) {
      details.push({
        seq: current.seq,
        hitRatio: ratio,
        cause: "ttl",
        detail: `${Math.round(gap / 1000)}s since the previous request`,
      });
      byCause.ttl += 1;
      continue;
    }

    const growth = current.inputTokens - previous.inputTokens;
    if (growth > 0) {
      details.push({
        seq: current.seq,
        hitRatio: ratio,
        cause: "new_content",
        detail: `${growth} new input tokens since the previous request`,
      });
      byCause.new_content += 1;
      continue;
    }

    details.push({
      seq: current.seq,
      hitRatio: ratio,
      cause: "unknown",
      detail: "no model change, swap, TTL expiry, or growth explains the miss",
    });
    byCause.unknown += 1;
  }

  return {
    observations: observations.length,
    hitRatio: total > 0 ? read / total : 0,
    byCause,
    details,
  };
}

export function renderCacheAudit(audit: CacheAudit): string {
  const pct = (audit.hitRatio * 100).toFixed(1);
  const causes = (Object.entries(audit.byCause) as Array<[MissCause, number]>)
    .filter(([, count]) => count > 0)
    .map(([cause, count]) => `${cause}x${count}`)
    .join(" ");
  return `cache hit ${pct}% over ${audit.observations} responses; misses ${causes || "none"}`;
}