import assert from "node:assert/strict";
import { test } from "node:test";

import { FakeModel } from "../src/adapters/fake/fake-model.js";
import { stableStringify } from "../src/core/replay-key.js";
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
  const { decisionKey } = await import("../src/adapters/replay/recorded-model.js");
  const { stableForHash } = await import("../src/core/replay-key.js");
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
test("summaries record and replay keyed by shard and events, ignoring seq and ts", async () => {
  const { InMemorySummaryStore, RecordedSummarizerPort } = await import("../src/adapters/replay/recorded-summarizer.js");
  const signal = new AbortController().signal;
  const events = [{ runId: "r", seq: 1, ts: 1, type: "user_message" as const, text: "hi" }];

  let calls = 0;
  const inner = {
    async summarize(kind: string, items: readonly unknown[]) {
      calls += 1;
      return `summary ${kind} ${items.length} ${calls}`;
    },
  };
  const store = new InMemorySummaryStore();
  const recording = new RecordedSummarizerPort(inner as never, store, { mode: "record" });
  const one = await recording.summarize("intent_progress" as never, events as never, signal);
  const two = await recording.summarize("code_errors" as never, events as never, signal);
  assert.ok(one.startsWith("summary intent_progress"));
  assert.ok(two.startsWith("summary code_errors 1"));

  let replayCalls = 0;
  const replay = new RecordedSummarizerPort(
    {
      async summarize() {
        replayCalls += 1;
        throw new Error("no");
      },
    } as never,
    store,
    { mode: "replay" },
  );
  const again = await replay.summarize(
    "intent_progress" as never,
    [{ ...events[0], seq: 9, ts: 99 }] as never,
    signal,
  );
  assert.equal(again, one, "seq and ts must not change the key");
  assert.equal(replayCalls, 0);
  await assert.rejects(
    () => replay.summarize("user_verbatim" as never, events as never, signal),
    /replay_miss/,
  );
});

test("duration lines and ISO timestamps normalize in the hash; content does not", async () => {
  const { stableForHash } = await import("../src/core/replay-key.js");
  assert.equal(stableForHash("duration_ms 69.0260139"), stableForHash("duration_ms 401.7"));
  assert.equal(stableForHash("at 2026-12-09T10:00:00Z"), stableForHash("at 2026-12-10T11:22:33.123Z"));
  assert.notEqual(stableForHash("multiply"), stableForHash("add"));
});

test("a recorded compaction replays its summaries into the same checkpoint", async () => {
  const { InMemorySummaryStore, RecordedSummarizerPort } = await import("../src/adapters/replay/recorded-summarizer.js");
  const { FakeSummarizer } = await import("../src/adapters/fake/fake-summarizer.js");
  const { CompactionService } = await import("../src/runtime/compaction-service.js");
  const { InMemoryRunLog } = await import("../src/runtime/in-memory-log.js");
  const { InMemorySidecarStore } = await import("../src/adapters/fake/in-memory-ports.js");
  const { allocateBudget, DEFAULT_COMPACTION_POLICY } = await import("../src/core/compaction/policy.js");

  const budget = allocateBudget({ contextWindow: 100_000, maxOutputTokens: 4_000 }, DEFAULT_COMPACTION_POLICY);
  const store = new InMemorySummaryStore();

  async function build(wrap: (inner: never) => never) {
    const log = new InMemoryRunLog();
    for (let i = 1; i <= 6; i++) {
      await log.append({ type: "user_message", runId: "r", ts: i, text: `message ${i}` });
    }
    const service = new CompactionService({
      runId: "r",
      log,
      budget,
      policy: DEFAULT_COMPACTION_POLICY,
      summarizer: wrap(new FakeSummarizer() as never),
      sidecar: new InMemorySidecarStore(),
      clock: () => 1,
    });
    const ok = await service.compactNow({ reason: "manual" });
    const committed = [...log.all()].reverse().find((event) => event.type === "compaction_committed");
    return { ok, summary: committed?.type === "compaction_committed" ? committed.summary : "" };
  }

  const recorded = await build((inner) => new RecordedSummarizerPort(inner as never, store, { mode: "record" }) as never);
  let innerCalls = 0;
  const replayed = await build(
    () =>
      new RecordedSummarizerPort(
        {
          async summarize() {
            innerCalls += 1;
            throw new Error("no");
          },
        } as never,
        store,
        { mode: "replay" },
      ) as never,
  );

  assert.equal(recorded.ok, true);
  assert.equal(replayed.ok, true);
  assert.equal(innerCalls, 0);
  assert.ok(recorded.summary.length > 0);
  assert.equal(replayed.summary, recorded.summary);
});

test("review verdicts record and replay keyed by events and result", async () => {
  const { InMemoryVerdictStore, RecordedReviewerPort } = await import("../src/adapters/replay/recorded-reviewer.js");
  const signal = new AbortController().signal;
  const events = [{ runId: "r", seq: 1, ts: 1, type: "user_message" as const, text: "fix" }];
  const store = new InMemoryVerdictStore();

  let calls = 0;
  const recording = new RecordedReviewerPort(
    {
      async review() {
        calls += 1;
        return { approved: false, issues: ["tighten the check"] };
      },
    },
    store,
    { mode: "record" },
  );
  const first = await recording.review({ events, result: "done" }, signal);
  assert.equal(calls, 1);
  assert.deepEqual(first.issues, ["tighten the check"]);

  let replayCalls = 0;
  const replaying = new RecordedReviewerPort(
    {
      async review() {
        replayCalls += 1;
        throw new Error("no");
      },
    },
    store,
    { mode: "replay" },
  );
  const again = await replaying.review({ events: [{ runId: "r", seq: 9, ts: 9, type: "user_message", text: "fix" }], result: "done" }, signal);
  assert.deepEqual(again, first);
  assert.equal(replayCalls, 0);
  await assert.rejects(() => replaying.review({ events, result: "different" }, signal), /replay_miss/);
});

test("review keys ignore the workspace directory in a sidecar pointer", async () => {
  const { InMemoryVerdictStore, RecordedReviewerPort } = await import("../src/adapters/replay/recorded-reviewer.js");
  const signal = new AbortController().signal;
  const store = new InMemoryVerdictStore();
  const verdict = { approved: true, issues: [] };

  const recordedEvent = {
    runId: "r",
    seq: 4,
    ts: 4,
    type: "compaction_committed",
    frozenUpTo: 9,
    sidecarPath: "/tmp/recording/.agent/history/history-abc.jsonl",
    shards: { intent_progress: "ok", code_errors: "ok", user_verbatim: "ok" },
    summary: "checkpoint",
  };
  const recording = new RecordedReviewerPort({ async review() { return verdict; } }, store, { mode: "record" });
  await recording.review({ events: [recordedEvent as never], result: "done" }, signal);

  const replayEvent = {
    ...recordedEvent,
    runId: "other",
    seq: 99,
    ts: 99,
    sidecarPath: "/home/replay/.agent/history/history-abc.jsonl",
  };
  const replaying = new RecordedReviewerPort({ async review() { throw new Error("no"); } }, store, { mode: "replay" });
  assert.deepEqual(await replaying.review({ events: [replayEvent as never], result: "done" }, signal), verdict);
});

test("keys ignore toolCallIds that embed the session run id", async () => {
  const { InMemoryVerdictStore, RecordedReviewerPort } = await import("../src/adapters/replay/recorded-reviewer.js");
  const signal = new AbortController().signal;
  const recorded = [
    {
      runId: "session-a-1",
      seq: 1,
      ts: 1,
      type: "tool_completed" as const,
      toolCallId: "session-a-1-1",
      name: "edit",
      status: "success" as const,
      output: "ok",
      durationMs: 1,
    },
  ];
  const replayed = [
    {
      runId: "session-b-1",
      seq: 5,
      ts: 5,
      type: "tool_completed" as const,
      toolCallId: "session-b-1-1",
      name: "edit",
      status: "success" as const,
      output: "ok",
      durationMs: 9,
    },
  ];
  const store = new InMemoryVerdictStore();
  const recording = new RecordedReviewerPort(
    { async review() { return { approved: true, issues: [] }; } },
    store,
    { mode: "record" },
  );
  const first = await recording.review({ events: recorded as never, result: "done" }, signal);
  const replaying = new RecordedReviewerPort(
    { async review() { throw new Error("no"); } },
    store,
    { mode: "replay" },
  );
  const again = await replaying.review({ events: replayed as never, result: "done" }, signal);
  assert.deepEqual(again, first);
});

test("key order is by code unit, so replay keys do not depend on the host locale", () => {
  assert.equal(stableStringify({ "ä": 1, z: 0 }), '{"z":0,"ä":1}');
  assert.equal(stableStringify({ b: 2, a: 1 }), '{"a":1,"b":2}');
});
