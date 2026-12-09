import assert from "node:assert/strict";
import { test } from "node:test";

import { FakeModel } from "../src/adapters/fake/fake-model.js";
import { FakeSummarizer } from "../src/adapters/fake/fake-summarizer.js";
import {
  InMemoryMemoryStore,
  InMemoryProjectMap,
  InMemorySidecarStore,
  InMemorySkillSource,
} from "../src/adapters/fake/in-memory-ports.js";
import {
  InMemoryDecisionStore,
  RecordedModelPort,
} from "../src/adapters/replay/recorded-model.js";
import { buildHandlers } from "../src/app/compose.js";
import { DEFAULT_COMPACTION_POLICY } from "../src/core/compaction/policy.js";
import { InMemoryRunLog } from "../src/runtime/in-memory-log.js";
import type { ModelPort, ToolPort } from "../src/runtime/ports.js";
import { composeSession } from "../src/runtime/session.js";
import { ToolRouter } from "../src/runtime/tool-router.js";
import {
  InMemoryObservationStore,
  RecordedToolPort,
} from "../src/adapters/replay/recorded-tool.js";
import {
  InMemoryCommandResultStore,
  RecordedCommandRunner,
} from "../src/adapters/replay/recorded-command.js";

const modelInfo = { provider: "fake", modelId: "fake", contextWindow: 200_000, maxOutputTokens: 8_000 };

function fixedTool(): ToolPort {
  return {
    async execute(intent) {
      return { name: intent.name, ok: true, output: `ok: ${intent.name}` };
    },
  };
}

function sessionWith(model: ModelPort) {
  const log = new InMemoryRunLog();
  const memory = new InMemoryMemoryStore();
  const sidecar = new InMemorySidecarStore();
  const skills = new InMemorySkillSource([]);
  const router = new ToolRouter({ log, runId: "replay", clock: () => 1, inner: fixedTool() }, buildHandlers({ runner: undefined as never, memory, skills, sidecar }));
  return composeSession({
    log,
    memory,
    sidecar,
    projectMap: new InMemoryProjectMap(""),
    skills,
    runner: { async run() { return { ok: true, exitCode: 0, output: "ok" }; } },
    summarizer: new FakeSummarizer(),
    model,
    modelInfo,
    tool: router,
    policy: DEFAULT_COMPACTION_POLICY,
    clock: () => 1,
  });
}

test("a recorded run replays deterministically without touching the model", async () => {
  const store = new InMemoryDecisionStore();
  const script = [
    { kind: "tool" as const, name: "read", path: "src/app.ts" },
    { kind: "respond" as const, text: "done" },
  ];

  const recording = sessionWith(
    new RecordedModelPort(new FakeModel(script), store, { mode: "record" }),
  );
  const first = await recording.prompt("fix it");
  assert.equal(first.status, "complete");

  let calls = 0;
  const forbidden: ModelPort = {
    async decide() {
      calls += 1;
      throw new Error("the model must not be called during replay");
    },
  };
  const replaying = sessionWith(new RecordedModelPort(forbidden, store, { mode: "replay" }));
  const second = await replaying.prompt("fix it");

  assert.equal(second.status, "complete");
  assert.equal(calls, 0, "every decision came from the recording");
  assert.equal(second.iterations, first.iterations);
});

test("a replay miss is an error, not a silent network call", async () => {
  const store = new InMemoryDecisionStore();
  const replaying = sessionWith(
    new RecordedModelPort(new FakeModel([{ kind: "respond", text: "done" }]), store, {
      mode: "replay",
    }),
  );
  await assert.rejects(() => replaying.prompt("different task"), /replay_miss/);
});
test("the decision key ignores timing noise but not real content", async () => {
  const { decisionKey, stableForHash } = await import("../src/adapters/replay/recorded-model.js");
  assert.equal(stableForHash("took 12.5ms at 2026-12-09T10:00:00Z"), stableForHash("took 99ms at 2026-12-09T11:22:33Z"));
  const a = decisionKey({ messages: [{ role: "user", content: "test took 12ms" }] } as never);
  const b = decisionKey({ messages: [{ role: "user", content: "test took 900ms" }] } as never);
  const c = decisionKey({ messages: [{ role: "user", content: "fix multiply" }] } as never);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("repeated identical tool calls replay in order, and a miss is an error", async () => {
  const store = new InMemoryObservationStore();
  let calls = 0;
  const inner = {
    async execute(intent: { name: string }) {
      calls += 1;
      return { name: intent.name, ok: true, output: `obs ${calls}` };
    },
  };
  const signal = new AbortController().signal;
  const recording = new RecordedToolPort(inner, store, { mode: "record" });
  assert.equal((await recording.execute({ name: "read", arguments: { path: "a.ts" } }, signal)).output, "obs 1");
  assert.equal((await recording.execute({ name: "read", arguments: { path: "a.ts" } }, signal)).output, "obs 2");

  let innerCalls = 0;
  const forbidden = {
    async execute() {
      innerCalls += 1;
      throw new Error("the inner tool must not run on replay");
    },
  };
  const replay = new RecordedToolPort(forbidden, store, { mode: "replay" });
  assert.equal((await replay.execute({ name: "read", arguments: { path: "a.ts" } }, signal)).output, "obs 1");
  assert.equal((await replay.execute({ name: "read", arguments: { path: "a.ts" } }, signal)).output, "obs 2");
  assert.equal(innerCalls, 0);
  await assert.rejects(
    () => replay.execute({ name: "grep", arguments: { pattern: "x" } }, signal),
    /replay_miss/,
  );
});

test("command results replay by command and occurrence", async () => {
  const store = new InMemoryCommandResultStore();
  let calls = 0;
  const inner = {
    async run() {
      calls += 1;
      return { ok: true, exitCode: 0, output: `run ${calls}` };
    },
  };
  const signal = new AbortController().signal;
  const recording = new RecordedCommandRunner(inner, store, { mode: "record" });
  assert.equal((await recording.run("npm test", signal)).output, "run 1");
  assert.equal((await recording.run("npm test", signal)).output, "run 2");

  let innerCalls = 0;
  const replay = new RecordedCommandRunner(
    {
      async run() {
        innerCalls += 1;
        throw new Error("no");
      },
    },
    store,
    { mode: "replay" },
  );
  assert.equal((await replay.run("npm test", signal)).output, "run 1");
  assert.equal((await replay.run("npm test", signal)).output, "run 2");
  assert.equal(innerCalls, 0);
});
