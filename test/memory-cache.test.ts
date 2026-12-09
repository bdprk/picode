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
import { countSwaps } from "../src/core/cache-meter.js";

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

test("swap count reads the log", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "context_view_swapped", frozenUpTo: 5, tokensBefore: 1000 },
    { ...seq(2), type: "context_view_swapped", frozenUpTo: 9, tokensBefore: 1200 },
    { ...seq(3), type: "user_message", text: "x" },
  ];
  assert.equal(countSwaps(events), 2);
});
