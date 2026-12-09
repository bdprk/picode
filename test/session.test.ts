import assert from "node:assert/strict";
import { test } from "node:test";

import { ScriptedRunner } from "../src/adapters/fake/in-memory-ports.js";
import { harness } from "./harness.js";
import { requireAcceptancePass } from "../src/core/guard.js";

/** Red-first integrity requires the first run to fail and later runs to pass. */
function redThenGreen(): ScriptedRunner {
  let calls = 0;
  return new ScriptedRunner(() => {
    calls += 1;
    return calls === 1 ? { ok: false, exitCode: 1 } : { ok: true, exitCode: 0 };
  });
}

const contract = {
  requirement: "ship the fix",
  criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
  assumptions: ["public API unchanged"],
  outOfScope: ["docs"],
};

test("ledger snapshots accumulate in the log through the router", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "task_add", args: { id: "s1", goal: "reproduce" } },
      { kind: "tool", name: "task_add", args: { id: "s2", goal: "patch" } },
      { kind: "tool", name: "task_update", args: { id: "s1", status: "done" } },
      { kind: "tool", name: "task_block", args: { id: "s2", reason: "needs fixture" } },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done" },
    ],
    guards: [requireAcceptancePass],
    runner: (() => { let n = 0; return new ScriptedRunner(() => { n += 1; return n === 1 ? { ok: false, exitCode: 1 } : { ok: true, exitCode: 0 }; }); })(),
  });

  const outcome = await h.session.prompt("ship it");
  // s1 is done and s2 is blocked, but acceptance passed on the current code:
  // a provable green wins over a park. (A blocked subtask only parks a run that
  // cannot prove itself.)
  assert.equal(outcome.status, "complete");
  assert.equal(h.log.all().filter((event) => event.type === "run_parked").length, 0);

  const snapshots = h.log.all().filter((event) => event.type === "task_updated");
  assert.ok(snapshots.length >= 4);

  const handoff = h.session.handoff();
  assert.ok(handoff.includes("1/2 done"));
  assert.ok(handoff.includes("BLOCKED s2"));
  assert.ok(handoff.includes("public API unchanged"));
});

test("a run with all subtasks done still completes when acceptance passes", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "task_add", args: { id: "s1", goal: "the only subtask" } },
      { kind: "tool", name: "task_update", args: { id: "s1", status: "done" } },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done" },
    ],
    guards: [requireAcceptancePass],
    runner: redThenGreen(),
  });

  const outcome = await h.session.prompt("ship it");
  assert.equal(outcome.status, "complete");
  assert.equal(h.log.all().filter((event) => event.type === "run_parked").length, 0);
});

test("an unknown tool name is rejected by the router", async () => {
  const h = harness({ script: [] });
  const result = await h.router.execute({ name: "kubectl", arguments: {} }, new AbortController().signal);
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "E_UNKNOWN_TOOL");
});

test("runtime tools take priority over the inner tool port", async () => {
  const h = harness({
    script: [{ kind: "tool", name: "task_show", args: {} }],
  });
  const result = await h.router.execute({ name: "task_show", arguments: {} }, new AbortController().signal);
  assert.equal(result.ok, true);
  assert.ok(result.output.includes("no task ledger"));
});

test("memory notes are stored and resurface in the context", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "memory_note", args: { note: "watermark must never regress" } },
      { kind: "respond", text: "noted" },
    ],
  });

  await h.session.prompt("note it");
  const state = await h.memory.load();
  assert.deepEqual(state.notes, ["watermark must never regress"]);
});

test("eval reports a clean trace for a well-formed run", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "read", path: "src/a.ts" },
      { kind: "tool", name: "edit", path: "src/a.ts" },
      { kind: "tool", name: "bash", command: "npm test" },
      { kind: "tool", name: "bash", command: "npm test" },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done" },
    ],
    guards: [requireAcceptancePass],
    runner: (() => { let n = 0; return new ScriptedRunner(() => { n += 1; return n === 1 ? { ok: false, exitCode: 1 } : { ok: true, exitCode: 0 }; }); })(),
  });

  await h.session.prompt("ship it");
  const report = h.session.evaluate();
  assert.deepEqual(report.failed, []);
  assert.ok(report.passed.length >= 6);
});

test("usage totals accumulate input, output, cache reads and cost", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "read", path: "a.ts" },
      { kind: "respond", text: "done" },
    ],
  });

  await h.session.prompt("do it");
  const totals = h.session.usageTotalsSnapshot();
  assert.ok(totals.inputTokens > 0 || totals.cacheReadTokens > 0);
  assert.ok(totals.outputTokens > 0);
  assert.ok(totals.costUSD > 0);

  const handoff = h.session.handoff();
  assert.ok(handoff.includes("Usage:"));
  assert.ok(handoff.includes("$"));
});
