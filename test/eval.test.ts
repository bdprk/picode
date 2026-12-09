import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentEvent } from "../src/core/events.js";
import { evaluateTrace } from "../src/core/eval.js";

function seq(n: number) {
  return { runId: "r", seq: n, ts: n };
}

const goodTrace: AgentEvent[] = [
  { ...seq(1), type: "run_started", taskId: "t" },
  { ...seq(2), type: "user_message", text: "fix it" },
  { ...seq(3), type: "tool_started", toolCallId: "t1", name: "read", input: { path: "a.ts" } },
  { ...seq(4), type: "tool_completed", toolCallId: "t1", name: "read", status: "success", output: "ok", durationMs: 1 },
  { ...seq(5), type: "tool_started", toolCallId: "t2", name: "edit", input: { path: "a.ts" } },
  { ...seq(6), type: "tool_completed", toolCallId: "t2", name: "edit", status: "success", output: "ok", durationMs: 1 },
  { ...seq(7), type: "tool_started", toolCallId: "t3", name: "bash", input: { command: "npm test" } },
  { ...seq(8), type: "tool_completed", toolCallId: "t3", name: "bash", status: "success", output: "passed", durationMs: 1 },
  {
    ...seq(9),
    type: "compaction_committed",
    frozenUpTo: 8,
    sidecarPath: "/tmp/h.jsonl",
    shards: { intent_progress: "ok", code_errors: "ok", user_verbatim: "ok" },
    summary: "## Intent\nfix it",
    reason: "auto",
  },
  { ...seq(10), type: "assistant_message", text: "done" },
];

test("a healthy trace passes every behavioural check", () => {
  const report = evaluateTrace(goodTrace);
  assert.deepEqual(report.failed, []);
  assert.ok(report.passed.length >= 6);
});

test("a dangling tool call fails the trace", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_started", toolCallId: "t1", name: "read", input: { path: "a.ts" } },
  ];
  const report = evaluateTrace(events);
  assert.ok(report.failed.some((item) => item.id === "no-dangling-tool-calls"));
});

test("a regressing compaction watermark fails the trace", () => {
  const events: AgentEvent[] = [
    {
      ...seq(1),
      type: "compaction_committed",
      frozenUpTo: 20,
      sidecarPath: "a",
      shards: {},
      summary: "s",
      reason: "auto",
    },
    {
      ...seq(2),
      type: "compaction_committed",
      frozenUpTo: 10,
      sidecarPath: "b",
      shards: {},
      summary: "s",
      reason: "manual",
    },
  ];
  const report = evaluateTrace(events);
  assert.ok(report.failed.some((item) => item.id === "compaction-boundary-monotonic"));
});

test("a compaction without a sidecar fails the trace", () => {
  const events: AgentEvent[] = [
    {
      ...seq(1),
      type: "compaction_committed",
      frozenUpTo: 5,
      sidecarPath: "",
      shards: {},
      summary: "s",
      reason: "auto",
    },
  ];
  const report = evaluateTrace(events);
  assert.ok(report.failed.some((item) => item.id === "compaction-has-sidecar"));
});
function sealed() {
  return {
    requirement: "fix it",
    criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
    assumptions: [],
    outOfScope: [],
    seal: "s",
    initialExpectation: "red" as const,
    frozenPaths: [],
  };
}

test("a complete run without acceptance proof fails the trace", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "run_started", taskId: "t" },
    { ...seq(2), type: "contract_recorded", contract: sealed() },
    { ...seq(3), type: "run_completed", status: "complete", result: "done" },
  ];
  const report = evaluateTrace(events);
  assert.ok(report.failed.some((item) => item.id === "complete-run-has-proof"));
});

test("a complete run with a red baseline and acceptance passes the trace", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "run_started", taskId: "t" },
    { ...seq(2), type: "user_message", text: "fix it, npm test must pass" },
    { ...seq(3), type: "contract_recorded", contract: sealed() },
    { ...seq(4), type: "baseline_checked", results: [{ id: "c1", check: "npm test", ok: false, output: "fail" }] },
    { ...seq(5), type: "acceptance_checked", results: [{ id: "c1", check: "npm test", ok: true, output: "pass" }] },
    { ...seq(6), type: "run_completed", status: "complete", result: "done" },
  ];
  const report = evaluateTrace(events);
  assert.deepEqual(report.failed, []);
  assert.ok(report.passed.some((item) => item.id === "complete-run-has-proof"));
  assert.ok(report.passed.some((item) => item.id === "red-first-evidence"));
});

test("a compaction watermark inside a tool call fails the trace", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_started", toolCallId: "t1", name: "bash", input: { command: "npm test" } },
    { ...seq(2), type: "context_view_swapped", frozenUpTo: 2, tokensBefore: 100 },
    { ...seq(3), type: "tool_completed", toolCallId: "t1", name: "bash", status: "success", output: "ok", durationMs: 1 },
  ];
  const report = evaluateTrace(events);
  assert.ok(report.failed.some((item) => item.id === "no-swap-splits-a-tool-call"));
});
