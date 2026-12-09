import assert from "node:assert/strict";
import { test } from "node:test";

import { decideCommit, detectPhase } from "../src/core/compaction/phase.js";
import type { AgentEvent } from "../src/core/events.js";

function seq(n: number) {
  return { runId: "r", seq: n, ts: n };
}

function ledgerEvent(n: number, statuses: Array<"todo" | "doing" | "done" | "blocked">): AgentEvent {
  return {
    ...seq(n),
    type: "task_updated",
    ledger: {
      requirement: "x",
      subtasks: statuses.map((status, i) => ({ id: `s${i + 1}`, goal: "g", status, touchedFiles: [] })),
      constraints: [],
      openQuestions: [],
    },
  };
}

test("an open tool call is detected", () => {
  const phase = detectPhase([
    { ...seq(1), type: "tool_started", toolCallId: "t1", name: "bash", input: { command: "npm test" } },
  ]);
  assert.equal(phase.openToolCall, true);
});

test("a completed tool call closes the batch", () => {
  const phase = detectPhase([
    { ...seq(1), type: "tool_started", toolCallId: "t1", name: "bash", input: {} },
    { ...seq(2), type: "tool_completed", toolCallId: "t1", name: "bash", status: "success", output: "ok", durationMs: 1 },
  ]);
  assert.equal(phase.openToolCall, false);
});

test("a completed subtask marks a boundary", () => {
  const phase = detectPhase([ledgerEvent(1, ["done", "todo"])]);
  assert.equal(phase.justCompletedSubtask, true);
});

test("a new assistant turn ends the boundary window", () => {
  const phase = detectPhase([ledgerEvent(1, ["done"]), { ...seq(2), type: "assistant_message", text: "next" }]);
  assert.equal(phase.justCompletedSubtask, false);
});

test("a terminal event marks the run finished", () => {
  const phase = detectPhase([{ ...seq(1), type: "run_completed", status: "complete", result: "ok" }]);
  assert.equal(phase.runFinished, true);
});

test("commit is refused while a tool call is open, at any size", () => {
  const decision = decideCommit({
    phase: { openToolCall: true, justCompletedSubtask: true, runFinished: false },
    tokens: 999_999,
    usableTokens: 1_000,
  });
  assert.equal(decision.commit, false);
  if (!decision.commit) assert.ok(decision.reason.includes("tool call is still open"));
});

test("commit is refused mid-work even above the trigger, below the ceiling", () => {
  const decision = decideCommit({
    phase: { openToolCall: false, justCompletedSubtask: false, runFinished: false },
    tokens: 9_000,
    usableTokens: 10_000,
  });
  assert.equal(decision.commit, false);
  if (!decision.commit) assert.ok(decision.reason.includes("prefix cache"));
});

test("commit happens at a subtask boundary", () => {
  const decision = decideCommit({
    phase: { openToolCall: false, justCompletedSubtask: true, runFinished: false },
    tokens: 5_000,
    usableTokens: 10_000,
  });
  assert.equal(decision.commit, true);
  if (decision.commit) assert.equal(decision.reason, "boundary");
});

test("emergency overrides the boundary rule to prevent overflow", () => {
  const decision = decideCommit({
    phase: { openToolCall: false, justCompletedSubtask: false, runFinished: false },
    tokens: 10_000,
    usableTokens: 10_000,
  });
  assert.equal(decision.commit, true);
  if (decision.commit) assert.equal(decision.reason, "emergency");
});

test("manual compaction always commits when no tool call is open", () => {
  const decision = decideCommit({
    phase: { openToolCall: false, justCompletedSubtask: false, runFinished: false },
    tokens: 10,
    usableTokens: 10_000,
    manual: true,
  });
  assert.equal(decision.commit, true);
  if (decision.commit) assert.equal(decision.reason, "manual");
});

test("manual compaction still never splits a tool call", () => {
  const decision = decideCommit({
    phase: { openToolCall: true, justCompletedSubtask: false, runFinished: false },
    tokens: 10,
    usableTokens: 10_000,
    manual: true,
  });
  assert.equal(decision.commit, false);
});
test("growth due commits at a closed tool batch, without a subtask boundary", () => {
  const decision = decideCommit({
    phase: { openToolCall: false, justCompletedSubtask: false, runFinished: false },
    tokens: 90_000,
    usableTokens: 1_000_000,
    growthDue: true,
  });
  assert.equal(decision.commit, true);
  if (decision.commit) assert.equal(decision.reason, "growth");
});

test("growth due never splits an open tool call", () => {
  const decision = decideCommit({
    phase: { openToolCall: true, justCompletedSubtask: false, runFinished: false },
    tokens: 90_000,
    usableTokens: 1_000_000,
    growthDue: true,
  });
  assert.equal(decision.commit, false);
});
