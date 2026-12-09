import assert from "node:assert/strict";
import { test } from "node:test";

import { InMemorySidecarStore } from "../src/adapters/fake/in-memory-ports.js";
import { buildRepoMap, mapFile } from "../src/core/repo-map.js";
import { InMemoryRunLog } from "../src/runtime/in-memory-log.js";
import { RepoMapHandler, TestPlanHandler } from "../src/runtime/handlers.js";
import { ToolRouter } from "../src/runtime/tool-router.js";

test("test_plan derives changed files from the log and selects matching tests", async () => {
  const log = new InMemoryRunLog();
  const map = buildRepoMap([
    mapFile("src/math.ts", "export function add() {}\n"),
    mapFile("test/math.test.ts", 'import { add } from "../src/math.js";\n'),
  ]);

  const router = new ToolRouter(
    { log, runId: "t", clock: () => 1 },
    [new TestPlanHandler({ async get() { return map; } })],
  );

  await log.append({ type: "tool_started", runId: "t", ts: 1, toolCallId: "e1", name: "edit", input: { path: "src/math.ts" } });
  await log.append({
    type: "tool_completed",
    runId: "t",
    ts: 2,
    toolCallId: "e1",
    name: "edit",
    status: "success",
    output: "ok",
    durationMs: 1,
  });

  const result = await router.execute({ name: "test_plan", arguments: {} }, new AbortController().signal);
  assert.equal(result.ok, true);
  assert.ok(result.output.includes("test/math.test.ts"));
  assert.ok(result.output.includes("targeted:"));
});

test("test_plan accepts an explicit file list", async () => {
  const log = new InMemoryRunLog();
  const map = buildRepoMap([mapFile("src/a.ts", "export const a = 1;\n")]);
  const router = new ToolRouter(
    { log, runId: "t", clock: () => 1 },
    [new TestPlanHandler({ async get() { return map; } })],
  );

  const result = await router.execute(
    { name: "test_plan", arguments: { files: ["src/a.ts"] } },
    new AbortController().signal,
  );
  assert.ok(result.output.includes("uncovered"));
});

test("test_plan does not count a failed edit as a change", async () => {
  const log = new InMemoryRunLog();
  const map = buildRepoMap([mapFile("src/a.ts", "export const a = 1;\n")]);
  const router = new ToolRouter(
    { log, runId: "t", clock: () => 1 },
    [new TestPlanHandler({ async get() { return map; } })],
  );

  await log.append({ type: "tool_started", runId: "t", ts: 1, toolCallId: "e1", name: "edit", input: { path: "src/a.ts" } });
  await log.append({
    type: "tool_completed",
    runId: "t",
    ts: 2,
    toolCallId: "e1",
    name: "edit",
    status: "error",
    output: "failed",
    durationMs: 1,
  });

  const result = await router.execute({ name: "test_plan", arguments: {} }, new AbortController().signal);
  assert.ok(result.output.includes("no changed files"));
  void InMemorySidecarStore;
});

test("the repo map refreshes when the log has grown", async () => {
  const log = new InMemoryRunLog();
  let refreshes = 0;
  const map = buildRepoMap([mapFile("src/a.ts", "export const a = 1;\n")]);
  const router = new ToolRouter(
    { log, runId: "t", clock: () => 1 },
    [new RepoMapHandler({ async get(refresh?: boolean) { if (refresh) refreshes += 1; return map; } })],
  );

  await router.execute({ name: "repo_map", arguments: {} }, new AbortController().signal);
  await log.append({ type: "user_message", runId: "t", ts: 1, text: "next turn" });
  await router.execute({ name: "repo_map", arguments: {} }, new AbortController().signal);

  assert.equal(refreshes, 2, "each query after new events must rebuild");
});
