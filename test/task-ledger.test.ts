import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addSubtask,
  createLedger,
  hasOpenWork,
  latestLedger,
  renderLedger,
  setLastGreenCommit,
  setSubtaskStatus,
  touchFiles,
} from "../src/core/task-ledger.js";
import type { AgentEvent } from "../src/core/events.js";

test("subtasks move through todo -> doing -> done", () => {
  let ledger = createLedger("ship the compaction fix", ["do not change tool order"]);
  ledger = addSubtask(ledger, { id: "s1", goal: "reproduce the failure" });
  assert.equal(ledger.subtasks[0]?.status, "todo");
  assert.equal(hasOpenWork(ledger), true);

  ledger = setSubtaskStatus(ledger, "s1", "doing");
  ledger = touchFiles(ledger, "s1", ["src/runtime/compactor.ts"]);
  ledger = setSubtaskStatus(ledger, "s1", "done");

  assert.equal(ledger.subtasks[0]?.status, "done");
  assert.deepEqual(ledger.subtasks[0]?.touchedFiles, ["src/runtime/compactor.ts"]);
  assert.equal(hasOpenWork(ledger), false);
});

test("blocked work is a legal terminal state and records the reason", () => {
  let ledger = createLedger("ship it");
  ledger = addSubtask(ledger, { id: "s1", goal: "flaky test" });
  ledger = setSubtaskStatus(ledger, "s1", "blocked", "needs upstream fixture");
  assert.equal(ledger.subtasks[0]?.blockedReason, "needs upstream fixture");
  assert.equal(hasOpenWork(ledger), false);

  const text = renderLedger(ledger);
  assert.ok(text.includes("[TASK LEDGER]"));
  assert.ok(text.includes("blocked: needs upstream fixture"));
});

test("touching files deduplicates and keeps prior entries", () => {
  let ledger = createLedger("x");
  ledger = addSubtask(ledger, { id: "s1", goal: "y" });
  ledger = touchFiles(ledger, "s1", ["a.ts"]);
  ledger = touchFiles(ledger, "s1", ["a.ts", "b.ts"]);
  assert.deepEqual(ledger.subtasks[0]?.touchedFiles, ["a.ts", "b.ts"]);
});

test("latestLedger takes the newest snapshot from the log", () => {
  const ledger = addSubtask(createLedger("first"), { id: "s1", goal: "a" });
  const events: AgentEvent[] = [
    { runId: "r", seq: 1, ts: 1, type: "task_updated", ledger },
    { runId: "r", seq: 2, ts: 2, type: "task_updated", ledger: { ...ledger, requirement: "second" } },
  ];
  assert.equal(latestLedger(events)?.requirement, "second");
  assert.equal(latestLedger([]), null);
});
test("a green commit is recorded on the ledger", () => {
  let ledger = createLedger("x");
  ledger = addSubtask(ledger, { id: "s1", goal: "g" });
  assert.equal(ledger.lastGreenCommit, undefined);
  ledger = setLastGreenCommit(ledger, "abc123");
  assert.equal(ledger.lastGreenCommit, "abc123");
  assert.ok(renderLedger(ledger).includes("last green commit: abc123"));
});
