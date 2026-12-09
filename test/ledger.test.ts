import assert from "node:assert/strict";
import { test } from "node:test";

import { extractLedger, pinsFromLedger, renderLedger } from "../src/core/compaction/ledger.js";
import type { AgentEvent } from "../src/core/events.js";

function base(seq: number) {
  return { runId: "r", seq, ts: seq };
}

const events: AgentEvent[] = [
  { ...base(1), type: "user_message", text: "不要改工具顺序。我同意按这个方案做。" },
  { ...base(2), type: "tool_started", toolCallId: "t1", name: "read", input: { path: "src/a.ts" } },
  { ...base(3), type: "tool_completed", toolCallId: "t1", name: "read", status: "success", output: "ok", durationMs: 1 },
  { ...base(4), type: "tool_started", toolCallId: "t2", name: "edit", input: { path: "src/b.ts" } },
  { ...base(5), type: "tool_completed", toolCallId: "t2", name: "edit", status: "success", output: "ok", durationMs: 1 },
  { ...base(6), type: "tool_started", toolCallId: "t3", name: "bash", input: { command: "npm test" } },
  {
    ...base(7),
    type: "tool_completed",
    toolCallId: "t3",
    name: "bash",
    status: "error",
    output: "E_TEST_FAIL: expected 10, got 12",
    durationMs: 5,
  },
  {
    ...base(8),
    type: "assistant_message",
    text: "reproduced at commit 56708d42ed65a94a08af7376a4b19a9298d0651",
  },
];

test("extracts file operations with cumulative ops", () => {
  const ledger = extractLedger(events);
  const fileA = ledger.files.find((file) => file.path === "src/a.ts");
  const fileB = ledger.files.find((file) => file.path === "src/b.ts");
  assert.deepEqual(fileA?.ops, ["read"]);
  assert.deepEqual(fileB?.ops, ["edit"]);
  assert.equal(fileA?.lastSeq, 2);
});

test("extracts error codes and unresolved errors", () => {
  const ledger = extractLedger(events);
  assert.equal(ledger.errors.length, 1);
  assert.equal(ledger.errors[0]?.code, "E_TEST_FAIL");
  assert.equal(ledger.errors[0]?.resolved, false);
});

test("extracts constraints, decisions, and full SHAs verbatim", () => {
  const ledger = extractLedger(events);
  assert.ok(ledger.constraints.some((note) => note.text.includes("不要改工具顺序")));
  assert.ok(ledger.decisions.some((note) => note.text.includes("我同意")));
  assert.equal(ledger.commits[0]?.sha, "56708d42ed65a94a08af7376a4b19a9298d0651");
});

test("rendered ledger carries exact identifiers, not prose", () => {
  const text = renderLedger(extractLedger(events));
  assert.ok(text.includes("src/a.ts"));
  assert.ok(text.includes("src/b.ts"));
  assert.ok(text.includes("E_TEST_FAIL"));
  assert.ok(text.includes("56708d42ed65a94a08af7376a4b19a9298d0651"));
  assert.ok(text.includes("不要改工具顺序"));
});

test("pins prefer the most recently read files", () => {
  const pins = pinsFromLedger(extractLedger(events));
  assert.deepEqual(pins, ["src/a.ts"]);
});