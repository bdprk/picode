import assert from "node:assert/strict";
import { test } from "node:test";

import { harness } from "./harness.js";
import type { CheckpointPort, CheckpointRecord } from "../src/runtime/ports.js";

function stubCheckpoints(): CheckpointPort & { rolledBack: number } {
  const records: CheckpointRecord[] = [{ sha: "abc", kind: "green", label: "green", seq: 1 }];
  return {
    rolledBack: 0,
    async wip() { return null; },
    async green() { return null; },
    async rollbackToGreen() { this.rolledBack += 1; return true; },
    history() { return records; },
  };
}

test("a session can roll back to its last green checkpoint", async () => {
  const checkpoints = stubCheckpoints();
  const h = harness({ script: [{ kind: "respond", text: "done" }] });
  (h.session as unknown as { options: { checkpoints?: CheckpointPort } }).options.checkpoints = checkpoints;

  assert.equal(await h.session.rollback(), true);
  assert.equal(checkpoints.rolledBack, 1);

  const events = h.log.all().filter((event) => event.type === "rollback_performed");
  assert.equal(events.length, 1);
  assert.equal(events[0]?.sha, "abc");
  assert.ok(h.session.handoff().includes("Rollbacks: 1"));
});

test("rollback without a checkpoint port reports false", async () => {
  const h = harness({ script: [] });
  assert.equal(await h.session.rollback(), false);
});

test("rollback is refused while a prompt is running", async () => {
  const checkpoints = stubCheckpoints();
  const h = harness({
    script: [
      { kind: "tool", name: "read", path: "a.ts" },
      { kind: "respond", text: "done" },
    ],
  });
  (h.session as unknown as { options: { checkpoints?: CheckpointPort } }).options.checkpoints = checkpoints;

  const running = h.session.prompt("work");
  await assert.rejects(() => h.session.rollback(), /session_busy/);
  await running;
});
