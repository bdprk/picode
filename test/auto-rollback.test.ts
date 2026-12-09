import assert from "node:assert/strict";
import { test } from "node:test";

import { ScriptedRunner } from "../src/adapters/fake/in-memory-ports.js";
import { harness } from "./harness.js";
import { requireAcceptancePass } from "../src/core/guard.js";
import type { CheckpointPort, CheckpointRecord } from "../src/runtime/ports.js";

const contract = {
  requirement: "make the check pass",
  criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
};

function stubCheckpoints(): CheckpointPort & { rollbacks: number } {
  const records: CheckpointRecord[] = [
    { sha: "green12345678", kind: "green", label: "accepted", seq: 4 },
  ];
  return {
    rollbacks: 0,
    async wip() { return null; },
    async green() { return null; },
    async rollbackToGreen() { this.rollbacks += 1; return true; },
    history() { return records; },
  };
}

test("repeated acceptance failures restore the last green checkpoint", async () => {
  const checkpoints = stubCheckpoints();
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done" },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done" },
      { kind: "respond", text: "done" },
    ],
    runner: new ScriptedRunner(() => ({ ok: false, exitCode: 1 })),
    guards: [requireAcceptancePass],
  });
  const options = h.session as unknown as {
    options: { checkpoints?: CheckpointPort; autoRollbackThreshold?: number };
  };
  options.options.checkpoints = checkpoints;
  options.options.autoRollbackThreshold = 2;

  await h.session.prompt("make it pass");

  assert.equal(checkpoints.rollbacks, 1, "the tree must be restored once");
  assert.equal(h.log.all().filter((event) => event.type === "rollback_performed").length, 1);
  assert.ok(
    h.log.all().some((event) => event.type === "system_note" && event.text.startsWith("[ROLLBACK]")),
    "the model must be told the tree was restored",
  );
});

test("no rollback when a green checkpoint does not exist", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done" },
      { kind: "respond", text: "done" },
    ],
    runner: new ScriptedRunner(() => ({ ok: false, exitCode: 1 })),
    guards: [requireAcceptancePass],
  });
  const options = h.session as unknown as {
    options: { checkpoints?: CheckpointPort; autoRollbackThreshold?: number };
  };
  options.options.checkpoints = {
    async wip() { return null; },
    async green() { return null; },
    async rollbackToGreen() { return false; },
    history() { return []; },
  };
  options.options.autoRollbackThreshold = 1;

  await h.session.prompt("make it pass");
  assert.equal(h.log.all().filter((event) => event.type === "rollback_performed").length, 0);
});
