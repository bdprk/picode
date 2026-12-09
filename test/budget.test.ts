import assert from "node:assert/strict";
import { test } from "node:test";

import { harness } from "./harness.js";

test("a run stops after the tool-call budget", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "read", path: "a.ts" },
      { kind: "tool", name: "read", path: "b.ts" },
      { kind: "tool", name: "read", path: "c.ts" },
      { kind: "respond", text: "done" },
    ],
  });
  (h.session as unknown as { options: { maxToolCalls?: number } }).options.maxToolCalls = 2;

  await assert.rejects(
    () => h.session.prompt("read everything", "budget-tools"),
    /budget_tools/,
  );
});

test("a run stops when its wall-clock budget expires", async () => {
  const slowTool = {
    async execute(intent: { name: string }) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { name: intent.name, ok: true, output: "ok" };
    },
  };
  const h = harness({
    tool: slowTool,
    script: [
      { kind: "tool", name: "read", path: "a.ts" },
      { kind: "tool", name: "read", path: "b.ts" },
      { kind: "respond", text: "done" },
    ],
  });

  // The tool takes 40ms; a 10ms budget must abort mid-run.
  (h.session as unknown as { options: { timeoutMs?: number } }).options.timeoutMs = 10;

  await assert.rejects(
    () => h.session.prompt("do it", "budget-timeout"),
    /budget_timeout|run aborted|aborted/,
  );
});

test("the no-progress guard stops a repeated identical observation", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "bash", command: "echo same" },
      { kind: "tool", name: "bash", command: "echo same" },
      { kind: "tool", name: "bash", command: "echo same" },
      { kind: "tool", name: "bash", command: "echo same" },
      { kind: "tool", name: "bash", command: "echo same" },
    ],
  });
  // FakeTools returns "tests passed" for every bash after the first, so the
  // same observation repeats and must trip the guard.
  await assert.rejects(() => h.session.prompt("loop forever", "no-progress"), /no_progress/);
});

test("a failing run records a terminal run_failed event before throwing", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "read", path: "a.ts" },
      { kind: "tool", name: "read", path: "b.ts" },
      { kind: "tool", name: "read", path: "c.ts" },
      { kind: "respond", text: "done" },
    ],
  });
  (h.session as unknown as { options: { maxToolCalls?: number } }).options.maxToolCalls = 1;

  await assert.rejects(() => h.session.prompt("read", "failure-run"), /budget_tools/);

  const failed = h.log.all().filter((event) => event.type === "run_failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.code, "budget_tools");

  const handoff = h.session.handoff();
  assert.ok(handoff.includes("Status: failed"));
  assert.ok(handoff.includes("budget_tools"));
});
