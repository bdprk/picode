import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentEvent } from "../src/core/events.js";
import {
  auditReadBeforeEdit,
  isFrozenCandidate,
  requireFrozenAcceptancePaths,
  requireReadBeforeEdit,
  requireTestsAfterEdits,
} from "../src/core/guard.js";

function seq(n: number) {
  return { runId: "r", seq: n, ts: n };
}

test("blocks completion after an edit with no passing test", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_started", toolCallId: "t1", name: "edit", input: { path: "a.ts" } },
    { ...seq(2), type: "tool_completed", toolCallId: "t1", name: "edit", status: "success", output: "ok", durationMs: 1 },
  ];
  const violation = requireTestsAfterEdits(events);
  assert.equal(violation?.code, "tests_after_edits");
});

test("allows completion once a test command passed after the edit", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_started", toolCallId: "t1", name: "edit", input: { path: "a.ts" } },
    { ...seq(2), type: "tool_completed", toolCallId: "t1", name: "edit", status: "success", output: "ok", durationMs: 1 },
    { ...seq(3), type: "tool_started", toolCallId: "t2", name: "bash", input: { command: "npm test" } },
    { ...seq(4), type: "tool_completed", toolCallId: "t2", name: "bash", status: "success", output: "passed", durationMs: 1 },
  ];
  assert.equal(requireTestsAfterEdits(events), null);
});

test("a failing test run does not satisfy the gate", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_started", toolCallId: "t1", name: "edit", input: { path: "a.ts" } },
    { ...seq(2), type: "tool_completed", toolCallId: "t1", name: "edit", status: "success", output: "ok", durationMs: 1 },
    { ...seq(3), type: "tool_started", toolCallId: "t2", name: "bash", input: { command: "npm test" } },
    { ...seq(4), type: "tool_completed", toolCallId: "t2", name: "bash", status: "error", output: "failed", durationMs: 1 },
  ];
  assert.equal(requireTestsAfterEdits(events)?.code, "tests_after_edits");
});

test("blocks an edit of a file that was never read", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_started", toolCallId: "t1", name: "edit", input: { path: "unseen.ts" } },
    { ...seq(2), type: "tool_completed", toolCallId: "t1", name: "edit", status: "success", output: "ok", durationMs: 1 },
  ];
  assert.equal(
    requireReadBeforeEdit(events, { name: "edit", arguments: { path: "unseen.ts" } })?.code,
    "read_before_edit",
  );
  assert.equal(auditReadBeforeEdit(events)?.code, "read_before_edit");
});

test("read-then-edit passes the read gate", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_started", toolCallId: "t1", name: "read", input: { path: "seen.ts" } },
    { ...seq(2), type: "tool_completed", toolCallId: "t1", name: "read", status: "success", output: "ok", durationMs: 1 },
    { ...seq(3), type: "tool_started", toolCallId: "t2", name: "edit", input: { path: "seen.ts" } },
    { ...seq(4), type: "tool_completed", toolCallId: "t2", name: "edit", status: "success", output: "ok", durationMs: 1 },
  ];
  assert.equal(requireReadBeforeEdit(events, { name: "edit", arguments: { path: "seen.ts" } }), null);
  assert.equal(auditReadBeforeEdit(events), null);
});
test("only test-like paths count as frozen acceptance files", () => {
  assert.equal(isFrozenCandidate("test/math.test.cjs"), true);
  assert.equal(isFrozenCandidate("tests/a.ts"), true);
  assert.equal(isFrozenCandidate("acceptance/c1.ts"), true);
  assert.equal(isFrozenCandidate("src/math.cjs"), false, "a source file must never be frozen");
});

test("a source path listed in frozenPaths does not block the edit", () => {
  const sealed = {
    requirement: "fix range",
    criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
    assumptions: [],
    outOfScope: [],
    seal: "x",
    initialExpectation: "red" as const,
    frozenPaths: ["src/range.cjs"],
  };
  const events: AgentEvent[] = [{ ...seq(1), type: "contract_recorded", contract: sealed }];
  assert.equal(
    requireFrozenAcceptancePaths(events, { name: "edit", arguments: { path: "src/range.cjs" } }),
    null,
  );
});
