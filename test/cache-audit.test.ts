import assert from "node:assert/strict";
import { test } from "node:test";

import { auditCache, hitRatioOf, renderCacheAudit, type CacheObservation } from "../src/core/cache-audit.js";

function obs(overrides: Partial<CacheObservation> & { seq: number; at: number }): CacheObservation {
  return {
    provider: "anthropic",
    modelId: "model-a",
    inputTokens: 1_000,
    cacheReadTokens: 9_000,
    cacheWriteTokens: 0,
    ...overrides,
  };
}

test("hit ratio is token-weighted", () => {
  assert.equal(hitRatioOf(obs({ seq: 1, at: 0 })), 0.9);
  assert.equal(hitRatioOf(obs({ seq: 1, at: 0, cacheReadTokens: 0 })), 0);
});

test("a healthy session reports no misses", () => {
  const audit = auditCache(
    [obs({ seq: 1, at: 0 }), obs({ seq: 2, at: 1_000 }), obs({ seq: 3, at: 2_000 })],
    [],
  );
  assert.equal(audit.byCause.swap, 0);
  assert.equal(audit.details.length, 0);
  assert.ok(audit.hitRatio > 0.85);
});

test("a swap immediately before a cold request is attributed to the swap", () => {
  const observations = [
    obs({ seq: 2, at: 1_000 }),
    obs({ seq: 8, at: 2_000, cacheReadTokens: 0 }),
  ];
  const audit = auditCache(observations, [5]);
  assert.equal(audit.details[0]?.cause, "swap");
  assert.ok(audit.details[0]?.detail.includes("seq 5"));
});

test("a long gap is attributed to TTL expiry", () => {
  const observations = [
    obs({ seq: 1, at: 0 }),
    obs({ seq: 2, at: 10 * 60 * 1000, cacheReadTokens: 0 }),
  ];
  const audit = auditCache(observations, [], { ttlMs: 5 * 60 * 1000 });
  assert.equal(audit.details[0]?.cause, "ttl");
});

test("a model switch outranks a concurrent swap", () => {
  const observations = [
    obs({ seq: 1, at: 0 }),
    obs({ seq: 9, at: 1_000, modelId: "model-b", cacheReadTokens: 0 }),
  ];
  const audit = auditCache(observations, [5]);
  assert.equal(audit.details[0]?.cause, "model_switch");
  assert.ok(audit.details[0]?.detail.includes("model-a") && audit.details[0]?.detail.includes("model-b"));
});

test("growth without a swap or TTL expiry is attributed to new content", () => {
  const observations = [
    obs({ seq: 1, at: 0 }),
    obs({ seq: 2, at: 1_000, inputTokens: 40_000, cacheReadTokens: 0 }),
  ];
  const audit = auditCache(observations, []);
  assert.equal(audit.details[0]?.cause, "new_content");
});

test("an unexplained miss is marked unknown rather than guessed", () => {
  const observations = [
    obs({ seq: 1, at: 0 }),
    obs({ seq: 2, at: 1_000, inputTokens: 0, cacheReadTokens: 0 }),
  ];
  const audit = auditCache(observations, []);
  assert.equal(audit.details[0]?.cause, "unknown");
});

test("the first request is new content, not a bug", () => {
  const audit = auditCache([obs({ seq: 1, at: 0, cacheReadTokens: 0 })], []);
  assert.equal(audit.details[0]?.cause, "new_content");
});

test("the rendered line names every cause that occurred", () => {
  const audit = auditCache(
    [
      obs({ seq: 1, at: 0, cacheReadTokens: 0 }),
      obs({ seq: 2, at: 1_000 }),
      obs({ seq: 5, at: 2_000, cacheReadTokens: 0 }),
    ],
    [3],
  );
  const line = renderCacheAudit(audit);
  assert.ok(line.includes("cache hit"));
  assert.ok(line.includes("swapx1"));
});

test("a provider without cache fields is a data gap, not a miss", () => {
  const audit = auditCache(
    [
      { seq: 1, at: 0, provider: "fake", modelId: "m", inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 100 },
      { seq: 2, at: 1_000, provider: "fake", modelId: "m", inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150 },
    ],
    [],
  );
  assert.equal(audit.details[0]?.cause, "no_cache_data");
  assert.equal(audit.byCause.unknown, 0, "a data gap must not be reported as an anomaly");
});

test("an empty session does not divide by zero", () => {
  const audit = auditCache([], []);
  assert.equal(audit.hitRatio, 0);
  assert.equal(audit.observations, 0);
});