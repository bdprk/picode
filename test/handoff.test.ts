import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentEvent } from "../src/core/events.js";
import { buildHandoff } from "../src/core/handoff.js";

function seq(n: number) {
  return { runId: "r", seq: n, ts: n };
}

test("handoff reports acceptance counts, assumptions, and blocked work", () => {
  const events: AgentEvent[] = [
    {
      ...seq(1),
      type: "contract_recorded",
      contract: {
        requirement: "fix the watermark test",
        criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
        assumptions: ["keep the public API"],
        outOfScope: ["performance"],
      },
    },
    {
      ...seq(2),
      type: "task_updated",
      ledger: {
        requirement: "fix the watermark test",
        subtasks: [
          { id: "s1", goal: "reproduce", status: "done", touchedFiles: [] },
          { id: "s2", goal: "flaky integration", status: "blocked", touchedFiles: [], blockedReason: "needs fixture" },
        ],
        constraints: ["do not change tool order"],
        openQuestions: [],
      },
    },
    {
      ...seq(3),
      type: "acceptance_checked",
      results: [
        { id: "c1", check: "npm test", ok: false, output: "1 failing" },
      ],
    },
    { ...seq(4), type: "run_completed", status: "partial", result: "stopped" },
  ];

  const text = buildHandoff(events);
  assert.ok(text.includes("Status: partial"));
  assert.ok(text.includes("Acceptance: 0/1 passed"));
  assert.ok(text.includes("FAILED c1"));
  assert.ok(text.includes("Assumptions made without asking"));
  assert.ok(text.includes("blocked: needs fixture") || text.includes("BLOCKED s2"));
});

test("handoff flags missing acceptance as a risk", () => {
  const events: AgentEvent[] = [
    {
      ...seq(1),
      type: "contract_recorded",
      contract: {
        requirement: "x",
        criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
        assumptions: [],
        outOfScope: [],
      },
    },
    { ...seq(2), type: "run_completed", status: "complete", result: "done" },
  ];
  const text = buildHandoff(events);
  assert.ok(text.includes("Risks:"));
  assert.ok(text.includes("never executed"));
});