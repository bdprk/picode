import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentEvent } from "../src/core/events.js";
import { auditReadBeforeEdit, requireReadBeforeEdit, requireTestsAfterEdits } from "../src/core/guard.js";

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