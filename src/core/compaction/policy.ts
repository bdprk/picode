/** Compaction policy and context budget allocation. Pure functions only. */

export interface CompactionPolicy {
  /** Fraction of usable context at which a swap happens. */
  triggerRatio: number;
  /** Start background precompute this fraction before the trigger. */
  precomputeLeadRatio: number;
  /** Maximum share of the usable budget for verbatim user messages. */
  topVerbatimRatio: number;
  /** Absolute cap on verbatim user-message tokens. */
  topVerbatimCap: number;
  /** Recent history kept as raw messages. */
  keepRecentTokens: number;
  /** Headroom held back from the model's context window. */
  reserveTokens: number;
  /**
   * Compact after this much growth since the last checkpoint, even if the
   * window is far from full. On a 1M-token window a pure ratio trigger waits
   * too long, and each fold then becomes huge and expensive.
   */
  growthStepTokens: number;
  /** Multiplier applied to every estimate. */
  safetyFactor: number;
}

export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  triggerRatio: 0.85,
  precomputeLeadRatio: 0.2,
  topVerbatimRatio: 1 / 3,
  topVerbatimCap: 50_000,
  keepRecentTokens: 20_000,
  reserveTokens: 16_384,
  growthStepTokens: 60_000,
  safetyFactor: 1.1,
};

export interface BudgetAllocation {
  /** Tokens available for model input after reserving output and headroom. */
  usableTokens: number;
  /** Context size at which background precompute starts. */
  precomputeAtTokens: number;
  /** Context size at which the swap happens. */
  triggerAtTokens: number;
  topVerbatimTokens: number;
  summaryTokens: number;
  recentBottomTokens: number;
  pinsTokens: number;
}

export const MAX_PINS = 5;
export const PIN_TOKENS = 2_000;

/**
 * Split the usable context into three bands. Deterministic: the same inputs
 * always produce the same allocation, which is what makes the view testable.
 */
export function allocateBudget(
  model: { contextWindow: number; maxOutputTokens: number },
  policy: CompactionPolicy = DEFAULT_COMPACTION_POLICY,
): BudgetAllocation {
  // The reserve is a safety margin, not a fixed wall. On a small window (a
  // forced 12K test window, a small local model) a fixed 16K reserve would
  // consume the entire context and leave nothing to compact into. Cap it at a
  // quarter of the window; on normal windows this changes nothing.
  const reserve = Math.min(policy.reserveTokens, Math.floor(model.contextWindow * 0.25));
  const usableTokens = Math.max(0, model.contextWindow - model.maxOutputTokens - reserve);
  const triggerAtTokens = Math.floor(usableTokens * policy.triggerRatio);
  const precomputeAtTokens = Math.floor(triggerAtTokens * (1 - policy.precomputeLeadRatio));

  const topVerbatimTokens = Math.min(
    Math.floor(usableTokens * policy.topVerbatimRatio),
    policy.topVerbatimCap,
  );
  const pinsTokens = Math.min(PIN_TOKENS, Math.floor(usableTokens * 0.05));
  const remaining = Math.max(0, usableTokens - topVerbatimTokens - pinsTokens);
  const recentBottomTokens = Math.min(policy.keepRecentTokens, Math.floor(remaining * 0.6));
  const summaryTokens = Math.max(0, remaining - recentBottomTokens);

  return {
    usableTokens,
    precomputeAtTokens,
    triggerAtTokens,
    topVerbatimTokens,
    summaryTokens,
    recentBottomTokens,
    pinsTokens,
  };
}