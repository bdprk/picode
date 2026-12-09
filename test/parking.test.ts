import assert from "node:assert/strict";
import { test } from "node:test";

import { countReviewRejections, DEFAULT_PARK_POLICY, decideParking, renderParking } from "../src/core/parking.js";
import type { AgentEvent } from "../src/core/events.js";
import { harness } from "./harness.js";
import { ScriptedRunner } from "../src/adapters/fake/in-memory-ports.js";
import { requireAcceptancePass } from "../src/core/guard.js";

function seq(n: number) {
  return { runId: "r", seq: n, ts: n };
}

function blockedLedger(n: number, statuses: Array<"done" | "blocked" | "todo">): AgentEvent {
  return {
    ...seq(n),
    type: "task_updated",
    ledger: {
      requirement: "x",
      subtasks: statuses.map((status, i) => ({
        id: `s${i + 1}`,
        goal: `goal ${i + 1}`,
        status,
        touchedFiles: [],
        ...(status === "blocked" ? { blockedReason: "needs a decision" } : {}),
      })),
      constraints: [],
      openQuestions: [],
    },
  };
}

test("all remaining work blocked parks the run", () => {
  const decision = decideParking([blockedLedger(1, ["done", "blocked"])]);
  assert.equal(decision.park, true);
  assert.equal(decision.reason, "all_blocked");
  assert.ok((decision.detail ?? "").includes("needs a decision"));
});

test("an open todo subtask prevents parking", () => {
  const decision = decideParking([blockedLedger(1, ["blocked", "todo"])]);
  assert.equal(decision.park, false);
});

test("no ledger at all does not park a fresh run", () => {
  assert.equal(decideParking([]).park, false);
});

test("a failure retried past its allowance parks the run", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_completed", toolCallId: "a", name: "bash", status: "error", output: "E_SAME: boom at a.ts:1", durationMs: 1 },
    { ...seq(2), type: "tool_completed", toolCallId: "b", name: "bash", status: "error", output: "E_SAME: boom at a.ts:9", durationMs: 1 },
    { ...seq(3), type: "tool_completed", toolCallId: "c", name: "bash", status: "error", output: "E_SAME: boom at a.ts:17", durationMs: 1 },
  ];
  const decision = decideParking(events);
  assert.equal(decision.park, true);
  assert.equal(decision.reason, "failure_exhausted");
});

test("two attempts stay inside the allowance", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_completed", toolCallId: "a", name: "bash", status: "error", output: "E_SAME: boom at a.ts:1", durationMs: 1 },
    { ...seq(2), type: "tool_completed", toolCallId: "b", name: "bash", status: "error", output: "E_SAME: boom at a.ts:9", durationMs: 1 },
  ];
  assert.equal(decideParking(events).park, false);
});

test("a resolved failure never parks", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "tool_completed", toolCallId: "a", name: "bash", status: "error", output: "E_SAME: boom", durationMs: 1 },
    { ...seq(2), type: "tool_completed", toolCallId: "b", name: "bash", status: "error", output: "E_SAME: boom", durationMs: 1 },
    { ...seq(3), type: "tool_completed", toolCallId: "c", name: "bash", status: "success", output: "ok", durationMs: 1 },
  ];
  assert.equal(decideParking(events).park, false);
});

test("stale turns with a contract but no passing acceptance park the run", () => {
  const events: AgentEvent[] = [
    {
      ...seq(1),
      type: "contract_recorded",
      contract: {
        requirement: "x",
        criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
        assumptions: [],
        outOfScope: [],
        seal: "s",
        initialExpectation: "red",
        frozenPaths: [],
      },
    },
  ];
  for (let i = 2; i <= 10; i++) {
    events.push({ ...seq(i), type: "tool_started", toolCallId: `t${i}`, name: "bash", input: { command: "npm test" } });
  }
  const decision = decideParking(events, { ...DEFAULT_PARK_POLICY, staleTurns: 2 });
  assert.equal(decision.park, true);
  assert.equal(decision.reason, "no_progress");
});

test("an investigative task with no contract is never parked for staleness", () => {
  const events: AgentEvent[] = [];
  for (let i = 1; i <= DEFAULT_PARK_POLICY.staleTurns + 10; i++) {
    events.push({ ...seq(i), type: "tool_started", toolCallId: `t${i}`, name: "read", input: { path: "a.ts" } });
  }
  assert.equal(decideParking(events).park, false);
});

test("parking message names the reason and detail", () => {
  const text = renderParking({ park: true, reason: "all_blocked", detail: "s2: needs fixture" });
  assert.ok(text.includes("all_blocked"));
  assert.ok(text.includes("needs fixture"));
  assert.equal(renderParking({ park: false }), "");
});

test("a parked run reports partial and records the reason", async () => {
  const h = harness({
    script: [
      {
        kind: "tool",
        name: "contract_set",
        args: { requirement: "add a third argument", criteria: [{ id: "c1", check: "exit 1", expect: "never" }] },
      },
      { kind: "tool", name: "task_add", args: { id: "s1", goal: "decide semantics" } },
      { kind: "tool", name: "task_block", args: { id: "s1", reason: "needs a product decision" } },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "partial: waiting on a decision" },
    ],
    guards: [requireAcceptancePass],
    runner: new ScriptedRunner(() => ({ ok: false, exitCode: 1 })),
  });

  const outcome = await h.session.prompt("add a third argument");
  assert.equal(outcome.status, "partial");

  const parked = h.log.all().filter((event) => event.type === "run_parked");
  assert.equal(parked.length, 1);
  assert.equal(parked[0]?.reason, "all_blocked");

  const handoff = h.session.handoff();
  assert.ok(handoff.includes("Status: partial"));
});
test("review rejections are counted, not treated as a parking signal before a new attempt", () => {
  const events: AgentEvent[] = Array.from({ length: 2 }, (_, i) => ({
    ...seq(i + 1),
    type: "system_note",
    text: "[REVIEW] Changes requested: fix it",
  }));
  assert.equal(countReviewRejections(events), 2);
  // A new answer must still get reviewed; parking is decided after a rejection.
  assert.equal(decideParking(events).park, false);
});

test("review rejections from an earlier run do not count against the current one", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "run_started", taskId: "old" },
    { ...seq(2), type: "system_note", text: "[REVIEW] Changes requested: a" },
    { ...seq(3), type: "system_note", text: "[REVIEW] Changes requested: b" },
    { ...seq(4), type: "system_note", text: "[REVIEW] Changes requested: c" },
    { ...seq(5), type: "run_started", taskId: "new" },
    { ...seq(6), type: "system_note", text: "[REVIEW] Changes requested: d" },
  ];
  assert.equal(countReviewRejections(events), 1, "only the current run's rejection counts");
});

test("repeated blocked completions without an acceptance run park the run", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "run_started", taskId: "t" },
    {
      ...seq(2),
      type: "contract_recorded",
      contract: { requirement: "x", criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }], assumptions: [], outOfScope: [], seal: "s", initialExpectation: "red", frozenPaths: [] },
    },
  ];
  for (let i = 0; i < DEFAULT_PARK_POLICY.staleTurns; i++) {
    events.push({ ...seq(3 + i), type: "system_note", text: "[GUARD acceptance_not_run] run the checks" });
  }
  const decision = decideParking(events);
  assert.equal(decision.park, true);
  assert.equal(decision.reason, "no_progress");
});

test("an earlier run's green acceptance does not shorten the new run's leash", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "run_started", taskId: "old" },
    {
      ...seq(2),
      type: "contract_recorded",
      contract: { requirement: "x", criteria: [], assumptions: [], outOfScope: [], seal: "s", initialExpectation: "red", frozenPaths: [] },
    },
    { ...seq(3), type: "tool_completed", toolCallId: "e1", name: "edit", status: "success", output: "ok", durationMs: 1 },
    {
      ...seq(4),
      type: "acceptance_checked",
      results: [{ id: "c1", check: "npm test", ok: true, output: "pass" }],
    },
    // Ten turns of the old run after its green: enough to park on no_progress.
    ...Array.from({ length: 10 }, (_, i) => ({ ...seq(5 + i), type: "tool_started" as const, toolCallId: `o${i}`, name: "read", input: {} })),
    { ...seq(15), type: "run_started", taskId: "new" },
  ];
  const decision = decideParking(events);
  assert.equal(decision.park, false, "the new run has its own turn budget");
});

test("three review rejections park the run after the newest rejection", async () => {
  let calls = 0;
  const h = harness({
    script: [
      { kind: "respond", text: "attempt 1" },
      { kind: "respond", text: "attempt 2" },
      { kind: "respond", text: "attempt 3" },
      { kind: "respond", text: "attempt 4" },
    ],
    reviewer: {
      async review() {
        calls += 1;
        return { approved: false, issues: ["not addressed"] };
      },
    },
  });

  const outcome = await h.session.prompt("do the thing");
  assert.equal(outcome.status, "partial");
  assert.equal(calls, 3, "three review attempts, then park");
  assert.ok(h.log.all().some((event) => event.type === "run_parked"));
});

test("an untested edit is not a stall until the allowance is spent", () => {
  const events: AgentEvent[] = [
    {
      ...seq(1),
      type: "contract_recorded",
      contract: {
        requirement: "x",
        criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
        assumptions: [],
        outOfScope: [],
        seal: "s",
        initialExpectation: "red",
        frozenPaths: [],
      },
    },
    { ...seq(2), type: "baseline_checked", results: [{ id: "c1", check: "npm test", ok: false, output: "fail" }] },
    { ...seq(3), type: "tool_started", toolCallId: "e1", name: "edit", input: { path: "src/a.ts" } },
    { ...seq(4), type: "tool_completed", toolCallId: "e1", name: "edit", status: "success", output: "ok", durationMs: 1 },
  ];
  // A couple of turns later there is still a chance to run acceptance.
  events.push({ ...seq(5), type: "tool_started", toolCallId: "t5", name: "read", input: { path: "a.ts" } });
  assert.equal(decideParking(events).park, false, "the edit has not been verified yet");

  // But a model that keeps answering without ever checking its own edit is
  // stalling: the run must park rather than spin to the iteration cap.
  for (let i = 6; i <= DEFAULT_PARK_POLICY.staleTurns + 10; i++) {
    events.push({ ...seq(i), type: "system_note", text: "[GUARD acceptance_not_run] run the checks" });
  }
  const decision = decideParking(events);
  assert.equal(decision.park, true);
  assert.equal(decision.reason, "no_progress");
});

test("repeated refusals of any completion guard count, not only acceptance", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "run_started", taskId: "t" },
    {
      ...seq(2),
      type: "contract_recorded",
      contract: { requirement: "x", criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }], assumptions: [], outOfScope: [], seal: "s", initialExpectation: "red", frozenPaths: [] },
    },
  ];
  for (let i = 0; i < DEFAULT_PARK_POLICY.staleTurns; i++) {
    events.push({ ...seq(3 + i), type: "system_note", text: "[GUARD red_first_missing] baseline passed before any edit" });
  }
  const decision = decideParking(events);
  assert.equal(decision.park, true);
  assert.equal(decision.reason, "no_progress");
});
