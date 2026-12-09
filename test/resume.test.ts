import assert from "node:assert/strict";
import { test } from "node:test";

import { FakeModel } from "../src/adapters/fake/fake-model.js";
import { FakeSummarizer } from "../src/adapters/fake/fake-summarizer.js";
import {
  InMemoryMemoryStore,
  InMemoryProjectMap,
  InMemorySidecarStore,
  InMemorySkillSource,
  ScriptedRunner,
} from "../src/adapters/fake/in-memory-ports.js";
import { buildHandlers } from "../src/app/compose.js";
import { DEFAULT_COMPACTION_POLICY } from "../src/core/compaction/policy.js";
import type { AgentEvent } from "../src/core/events.js";
import { InMemoryRunLog } from "../src/runtime/in-memory-log.js";
import { composeSession } from "../src/runtime/session.js";
import { ToolRouter } from "../src/runtime/tool-router.js";

const modelInfo = { provider: "fake", modelId: "fake", contextWindow: 200_000, maxOutputTokens: 8_000 };

test("a restarted session resumes from the last committed checkpoint", async () => {
  const log = new InMemoryRunLog();
  const events: AgentEvent[] = [
    { runId: "old", seq: 1, ts: 1, type: "user_message", text: "the original requirement" },
    { runId: "old", seq: 2, ts: 2, type: "assistant_message", text: "working" },
    {
      runId: "old",
      seq: 3,
      ts: 3,
      type: "compaction_committed",
      frozenUpTo: 2,
      sidecarPath: "mem://history-1.jsonl",
      shards: { intent_progress: "ok", code_errors: "ok", user_verbatim: "ok" },
      summary: "OLD CHECKPOINT: requirement remembered",
      reason: "manual",
    },
    { runId: "old", seq: 4, ts: 4, type: "context_view_swapped", frozenUpTo: 2, tokensBefore: 100 },
    { runId: "old", seq: 5, ts: 5, type: "user_message", text: "continue after restart" },
  ];
  for (const event of events) {
    await log.append({ ...event } as never);
  }

  const memory = new InMemoryMemoryStore();
  const sidecar = new InMemorySidecarStore();
  const skills = new InMemorySkillSource([]);
  const router = new ToolRouter(
    { log, runId: "resumed", clock: () => 1, inner: new ScriptedRunner() as never },
    buildHandlers({ runner: new ScriptedRunner(), memory, skills, sidecar }),
  );

  const seen: string[] = [];
  const model = new FakeModel([{ kind: "respond", text: "done" }]);
  const summarizer = new FakeSummarizer();
  const session = composeSession({
    log,
    memory,
    sidecar,
    projectMap: new InMemoryProjectMap("map"),
    skills,
    runner: new ScriptedRunner(),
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

  const status = await session.status();
  assert.equal(status.frozenUpTo, 2, "the watermark must be restored from the log");
  assert.ok(status.tokens > 0);

  await session.prompt("continue");

  assert.ok(
    seen.some((content) => content.includes("OLD CHECKPOINT")),
    "the first request after restart must use the restored checkpoint",
  );
  assert.equal(summarizer.calls.length, 0, "resuming must not summarize the old history again");
});
