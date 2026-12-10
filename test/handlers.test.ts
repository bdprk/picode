import assert from "node:assert/strict";
import { test } from "node:test";

import {
  InMemoryMemoryStore,
  InMemorySidecarStore,
  InMemorySkillSource,
  ScriptedRunner,
} from "../src/adapters/fake/in-memory-ports.js";
import { InMemoryRunLog } from "../src/runtime/in-memory-log.js";
import {
  ContractHandler,
  HistoryHandler,
  MemoryHandler,
  RepoMapHandler,
  SkillHandler,
  TaskHandler,
  TestPlanHandler,
} from "../src/runtime/handlers.js";
import { ToolRouter } from "../src/runtime/tool-router.js";

function router(): ToolRouter {
  const log = new InMemoryRunLog();
  return new ToolRouter(
    { log, runId: "t", clock: () => 1 },
    [
      new ContractHandler(new ScriptedRunner()),
      new TaskHandler(),
      new MemoryHandler(new InMemoryMemoryStore()),
      new SkillHandler(new InMemorySkillSource([{ name: "audit", description: "audit code", dir: "" }])),
      new HistoryHandler(new InMemorySidecarStore()),
      new RepoMapHandler(),
      new TestPlanHandler(),
    ],
  );
}

const signal = new AbortController().signal;

test("contract_show with no contract says so", async () => {
  const result = await router().execute({ name: "contract_show", arguments: {} }, signal);
  assert.equal(result.ok, true);
  assert.ok(result.output.includes("no contract recorded"));
});

test("task_show with no ledger says so", async () => {
  const result = await router().execute({ name: "task_show", arguments: {} }, signal);
  assert.equal(result.ok, true);
  assert.ok(result.output.includes("no task ledger"));
});

test("task_update without a ledger is refused", async () => {
  const result = await router().execute({ name: "task_update", arguments: { id: "s1", status: "done" } }, signal);
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "E_LEDGER");
});

test("task_update rejects an invalid status", async () => {
  const r = router();
  await r.execute({ name: "task_add", arguments: { id: "s1", goal: "g" } }, signal);
  const result = await r.execute({ name: "task_update", arguments: { id: "s1", status: "finished" } }, signal);
  assert.equal(result.ok, false);
  assert.ok(result.output.includes("invalid status"));
});

test("task_add requires both id and goal", async () => {
  const result = await router().execute({ name: "task_add", arguments: { id: "s1" } }, signal);
  assert.equal(result.ok, false);
  assert.ok(result.output.includes("requires id and goal"));
});

test("task_block requires a ledger but records the reason once created", async () => {
  const r = router();
  const missing = await r.execute({ name: "task_block", arguments: { id: "s1", reason: "x" } }, signal);
  assert.equal(missing.ok, false);

  await r.execute({ name: "task_add", arguments: { id: "s1", goal: "g" } }, signal);
  const blocked = await r.execute({ name: "task_block", arguments: { id: "s1", reason: "needs a decision" } }, signal);
  assert.equal(blocked.ok, true);
  assert.ok(blocked.output.includes("needs a decision"));
});

test("memory task tools add and complete tasks", async () => {
  const r = router();
  const added = await r.execute({ name: "memory_task_add", arguments: { text: "write a test" } }, signal);
  assert.equal(added.ok, true);

  const done = await r.execute({ name: "memory_task_done", arguments: { text: "write a test" } }, signal);
  assert.equal(done.ok, true);
  assert.ok(done.output.includes("task completed"));
});

test("memory_plan saves a plan", async () => {
  const result = await router().execute({ name: "memory_plan", arguments: { plan: "ship it" } }, signal);
  assert.equal(result.ok, true);
});

test("skill_load returns a known skill and refuses an unknown one", async () => {
  const r = router();
  const known = await r.execute({ name: "skill_load", arguments: { name: "audit" } }, signal);
  assert.equal(known.ok, true);

  const unknown = await r.execute({ name: "skill_load", arguments: { name: "nope" } }, signal);
  assert.equal(unknown.ok, false);
  assert.ok(unknown.output.includes("unknown skill"));
});

test("history_search needs a query and reports no matches honestly", async () => {
  const r = router();
  const missing = await r.execute({ name: "history_search", arguments: {} }, signal);
  assert.equal(missing.ok, false);

  const none = await r.execute({ name: "history_search", arguments: { query: "absent" } }, signal);
  assert.equal(none.ok, true);
  assert.ok(none.output.includes("no matches"));
});

test("history_recover requires a path or a range", async () => {
  const result = await router().execute({ name: "history_recover", arguments: {} }, signal);
  assert.equal(result.ok, false);
  assert.ok(result.output.includes("requires either path"));
});

test("repo_map and test_plan report a missing source instead of crashing", async () => {
  const r = router();
  const map = await r.execute({ name: "repo_map", arguments: {} }, signal);
  assert.equal(map.ok, false);
  assert.ok(map.output.includes("no repo map"));

  const plan = await r.execute({ name: "test_plan", arguments: {} }, signal);
  assert.equal(plan.ok, false);
  assert.ok(plan.output.includes("no repo map"));
});

test("a second contract_set in one run is refused and shows the sealed contract", async () => {
  const log = new InMemoryRunLog();
  const r = new ToolRouter({ log, runId: "t", clock: () => 1 }, [new ContractHandler(new ScriptedRunner())]);
  const args = {
    requirement: "fix the failing test",
    criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
  };
  const first = await r.execute({ name: "contract_set", arguments: args }, signal);
  assert.equal(first.ok, true, first.output);

  const second = await r.execute(
    { name: "contract_set", arguments: { requirement: "do something easier", criteria: [] } },
    signal,
  );
  assert.equal(second.ok, false);
  assert.equal(second.errorCode, "E_CONTRACT");
  assert.ok(second.output.includes("contract already sealed for this run"));
  assert.ok(second.output.includes("fix the failing test"), "the model sees the contract it must keep");
});

test("a new run in the same workspace may seal a contract of its own", async () => {
  const log = new InMemoryRunLog();
  const r = new ToolRouter({ log, runId: "t", clock: () => 1 }, [new ContractHandler(new ScriptedRunner())]);
  const args = {
    requirement: "fix the failing test",
    criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
  };
  assert.equal((await r.execute({ name: "contract_set", arguments: args }, signal)).ok, true);
  await log.append({ type: "run_started", runId: "t", ts: 2, taskId: "t2" });
  assert.equal((await r.execute({ name: "contract_set", arguments: args }, signal)).ok, true);
});