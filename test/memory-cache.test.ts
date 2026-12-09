import assert from "node:assert/strict";
import { test } from "node:test";

import {
  collectFailures,
  failureGuidance,
  fingerprintFailure,
  normalizeFailure,
  renderFailures,
} from "../src/core/failure-memory.js";
import type { AgentEvent } from "../src/core/events.js";
import { cacheSample, countSwaps, renderCacheLine, summarizeCache } from "../src/core/cache-meter.js";

function seq(n: number) {
  return { runId: "r", seq: n, ts: n };
}

function failed(n: number, output: string, tool = "bash"): AgentEvent {
  return { ...seq(n), type: "tool_completed", toolCallId: `t${n}`, name: tool, status: "error", output, durationMs: 5 };
}

function passed(n: number, tool = "bash"): AgentEvent {
  return { ...seq(n), type: "tool_completed", toolCallId: `t${n}`, name: tool, status: "success", output: "ok", durationMs: 1 };
}

test("normalization drops paths, line numbers, ids, and durations", () => {
  const a = normalizeFailure("AssertionError at /tmp/abc/compaction.test.ts:42:7 after 120 ms");
  const b = normalizeFailure("AssertionError at /tmp/xyz/compaction.test.ts:97:3 after 480 ms");
  assert.equal(a, b);
});

test("two runs of the same failure share a fingerprint", () => {
  const first = fingerprintFailure("bash", "E_TEST_FAIL: compaction.test.ts:42 expected 10 got 12");
  const second = fingerprintFailure("bash", "E_TEST_FAIL: compaction.test.ts:77 expected 10 got 12");
  assert.equal(first.key, second.key);
  assert.equal(first.code, "E_TEST_FAIL");
});

test("different error codes never share a fingerprint", () => {
  const a = fingerprintFailure("bash", "E_TIMEOUT: request took too long");
  const b = fingerprintFailure("bash", "E_AUTH: token rejected");
  assert.notEqual(a.key, b.key);
});

test("a failure is resolved when the same tool later succeeds", () => {
  const events: AgentEvent[] = [
    failed(1, "E_TEST_FAIL: a.test.ts:1 expected 1 got 2"),
    passed(2),
  ];
  const records = collectFailures(events);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.resolved, true);
});

test("repeated unresolved failures produce guidance to change approach", () => {
  const events: AgentEvent[] = [
    failed(1, "E_TEST_FAIL: a.test.ts:1 expected 1 got 2"),
    failed(2, "E_TEST_FAIL: a.test.ts:9 expected 1 got 2"),
  ];
  const guidance = failureGuidance(events, 1);
  assert.equal(guidance.repeated.length, 1);
  assert.equal(guidance.exhausted.length, 1);

  const text = renderFailures(collectFailures(events));
  assert.ok(text.includes("[FAILURE MEMORY]"));
  assert.ok(text.includes("E_TEST_FAIL"));
  assert.ok(text.includes("Do not repeat"));
});

test("resolved failures never reach the prefix", () => {
  const events: AgentEvent[] = [failed(1, "E_FAIL: x"), passed(2)];
  assert.equal(renderFailures(collectFailures(events)), "");
});

test("cache hit ratio is token-weighted, not request-weighted", () => {
  const small = cacheSample(1, { inputTokens: 100, cacheReadTokens: 100 });
  const big = cacheSample(2, { inputTokens: 10_000, cacheReadTokens: 0 });
  const report = summarizeCache([small, big], 0);
  assert.ok(report.hitRatio < 0.02, `expected a tiny weighted ratio, got ${report.hitRatio}`);
});

test("cache samples handle missing fields without NaN", () => {
  const sample = cacheSample(1, {});
  assert.equal(sample.hitRatio, 0);
  assert.equal(Number.isNaN(sample.hitRatio), false);
});

test("swap count reads the log", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "context_view_swapped", frozenUpTo: 5, tokensBefore: 1000 },
    { ...seq(2), type: "context_view_swapped", frozenUpTo: 9, tokensBefore: 1200 },
    { ...seq(3), type: "user_message", text: "x" },
  ];
  assert.equal(countSwaps(events), 2);
});

test("cache line reports ratio, samples, and repay cost", () => {
  const line = renderCacheLine({ samples: 4, hitRatio: 0.965, repayTokens: 12_000, compactions: 2 });
  assert.ok(line.includes("96.5%"));
  assert.ok(line.includes("12000 tokens"));
});
test("failure records show what was actually tried", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_started", toolCallId: "a", name: "bash", input: { command: "npm test -- --watch" } },
    { ...seq(2), type: "tool_completed", toolCallId: "a", name: "bash", status: "error", output: "E_SAME: boom at a.ts:1", durationMs: 1 },
    { ...seq(3), type: "tool_started", toolCallId: "b", name: "bash", input: { command: "npm test -- --runInBand" } },
    { ...seq(4), type: "tool_completed", toolCallId: "b", name: "bash", status: "error", output: "E_SAME: boom at a.ts:9", durationMs: 1 },
  ];

  const records = collectFailures(events);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0]?.approaches, ["npm test -- --watch", "npm test -- --runInBand"]);

  const text = renderFailures(records);
  assert.ok(text.includes("tried:"));
  assert.ok(text.includes("--watch"));
});
