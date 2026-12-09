import assert from "node:assert/strict";
import { test } from "node:test";

import { deriveLessons, mergeLessons, renderLessons } from "../src/core/lessons.js";
import type { AgentEvent } from "../src/core/events.js";

function seq(n: number) {
  return { runId: "r", seq: n, ts: n };
}

const completeRun: AgentEvent[] = [
  { ...seq(1), type: "run_started", taskId: "t" },
  { ...seq(2), type: "user_message", text: "fix it" },
  { ...seq(3), type: "tool_started", toolCallId: "t1", name: "contract_set", input: {} },
  { ...seq(4), type: "tool_completed", toolCallId: "t1", name: "contract_set", status: "success", output: "ok", durationMs: 1 },
  { ...seq(5), type: "tool_started", toolCallId: "t2", name: "read", input: { path: "a.ts" } },
  { ...seq(6), type: "tool_completed", toolCallId: "t2", name: "read", status: "success", output: "ok", durationMs: 1 },
  { ...seq(7), type: "system_note", text: "[GUARD acceptance_not_run] run acceptance" },
  { ...seq(8), type: "system_note", text: "[GUARD acceptance_not_run] run acceptance" },
  { ...seq(9), type: "run_completed", status: "complete", result: "done" },
];

test("a completed run yields its proven tool order and repeated pitfalls", () => {
  const lessons = deriveLessons(completeRun);
  assert.ok(lessons.some((lesson) => lesson.kind === "pattern" && lesson.text.includes("contract_set -> read")));
  assert.ok(lessons.some((lesson) => lesson.kind === "pitfall" && lesson.text.includes("acceptance_not_run")));
});

test("a failed run teaches nothing", () => {
  const failed: AgentEvent[] = [
    { ...seq(1), type: "run_started", taskId: "t" },
    { ...seq(2), type: "run_completed", status: "partial", result: "stopped" },
  ];
  assert.deepEqual(deriveLessons(failed), []);
});

test("the same lesson accumulates weight across runs", () => {
  const first = deriveLessons(completeRun);
  const second = deriveLessons(completeRun.map((event) => ({ ...event, seq: event.seq + 100 })));
  const merged = mergeLessons(first, second);
  const pattern = merged.find((lesson) => lesson.kind === "pattern");
  assert.equal(pattern?.weight, 2);
});

test("rendered lessons stay bounded and labelled as evidence", () => {
  const text = renderLessons(mergeLessons([], deriveLessons(completeRun)));
  assert.ok(text.startsWith("[LESSONS FROM EARLIER RUNS"));
  assert.ok(text.includes("contract_set -> read"));
  assert.ok(text.includes("counted from real runs"));
});
