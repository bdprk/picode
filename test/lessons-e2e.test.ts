import assert from "node:assert/strict";
import { test } from "node:test";

import { FakeModel } from "../src/adapters/fake/fake-model.js";
import { FakeSummarizer } from "../src/adapters/fake/fake-summarizer.js";
import {
  InMemoryLessonsStore,
  InMemoryMemoryStore,
  InMemoryProjectMap,
  InMemorySidecarStore,
  InMemorySkillSource,
  ScriptedRunner,
} from "../src/adapters/fake/in-memory-ports.js";
import { WorkspaceTools } from "../src/adapters/fs/tools.js";
import { buildHandlers } from "../src/app/compose.js";
import { DEFAULT_COMPACTION_POLICY } from "../src/core/compaction/policy.js";
import { InMemoryRunLog } from "../src/runtime/in-memory-log.js";
import { composeSession } from "../src/runtime/session.js";
import { ToolRouter } from "../src/runtime/tool-router.js";

const modelInfo = { provider: "fake", modelId: "fake", contextWindow: 200_000, maxOutputTokens: 8_000 };

/**
 * End-to-end self-evolution: run one task, let the session write lessons, then
 * prove the *next* prompt in the same session carries them.
 */
test("a second prompt in the same session starts with the lessons of the first", async () => {
  const log = new InMemoryRunLog();
  const lessons = new InMemoryLessonsStore();

  const seen: string[] = [];
  const model = new FakeModel([
    { kind: "tool", name: "read", path: "src/app.ts" },
    { kind: "respond", text: "done" },
    { kind: "respond", text: "done again" },
  ]);
  const summarizer = new FakeSummarizer();
  const memory = new InMemoryMemoryStore();
  const sidecar = new InMemorySidecarStore();
  const skills = new InMemorySkillSource([]);
  const runner = new ScriptedRunner();
  const router = new ToolRouter(
    { log, runId: "lessons-e2e", clock: () => 1, inner: new WorkspaceTools({ root: "/tmp-lessons", runner: new ScriptedRunner() }) },
    buildHandlers({ runner, memory, skills, sidecar }),
  );
  const session = composeSession({
    log,
    memory,
    sidecar,
    lessons,
    projectMap: new InMemoryProjectMap("map"),
    skills,
    runner,
    summarizer,
    model: {
      async decide(context, signal) {
        seen.push(...context.messages.map((message) => message.content));
        return model.decide(context);
      },
    },
    modelInfo,
    tool: router,
    policy: DEFAULT_COMPACTION_POLICY,
    clock: () => 1,
  });

  await session.prompt("fix the thing");
  const stored = await lessons.load();
  assert.ok(stored.length > 0, "a completed run must leave lessons behind");

  await session.prompt("fix the other thing");
  assert.ok(
    seen.some((content) => content.includes("LESSONS FROM EARLIER RUNS")),
    "the second prompt must see the first run's lessons",
  );
});
