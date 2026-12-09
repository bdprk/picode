import assert from "node:assert/strict";
import { test } from "node:test";

import {
  allocateBudget,
  DEFAULT_COMPACTION_POLICY,
  MAX_PINS,
  PIN_TOKENS,
} from "../src/core/compaction/policy.js";

test("budget bands respect the top-verbatim cap and the 1/3 ratio", () => {
  const budget = allocateBudget({ contextWindow: 1_000_000, maxOutputTokens: 32_000 });
  assert.ok(budget.topVerbatimTokens <= 50_000);
  assert.equal(budget.topVerbatimTokens, Math.min(Math.floor(budget.usableTokens / 3), 50_000));
  assert.ok(budget.summaryTokens > 0);
  assert.ok(budget.recentBottomTokens > 0);
});

test("trigger fires before the usable limit and precompute starts earlier", () => {
  const policy = { ...DEFAULT_COMPACTION_POLICY, reserveTokens: 800 };
  const budget = allocateBudget({ contextWindow: 6_000, maxOutputTokens: 600 }, policy);
  assert.ok(budget.precomputeAtTokens < budget.triggerAtTokens);
  assert.ok(budget.triggerAtTokens < budget.usableTokens);
  assert.equal(budget.triggerAtTokens, Math.floor(budget.usableTokens * policy.triggerRatio));
});

test("tiny windows never produce negative bands", () => {
  const budget = allocateBudget({ contextWindow: 1_000, maxOutputTokens: 900 });
  assert.ok(budget.usableTokens >= 0);
  for (const value of Object.values(budget)) assert.ok(value >= 0);
});

test("pins are bounded", () => {
  assert.equal(MAX_PINS, 5);
  assert.ok(PIN_TOKENS <= 2_000);
});
test("a small window shrinks the reserve instead of consuming the whole context", () => {
  const small = allocateBudget({ contextWindow: 12_000, maxOutputTokens: 3_000 });
  assert.ok(small.usableTokens > 0, "a forced 12K window must still have usable context");
  assert.ok(small.usableTokens >= 5_000);
  assert.ok(small.triggerAtTokens < small.usableTokens);

  // Normal windows keep the configured reserve.
  const normal = allocateBudget({ contextWindow: 200_000, maxOutputTokens: 8_000 });
  assert.equal(normal.usableTokens, 200_000 - 8_000 - 16_384);
});
