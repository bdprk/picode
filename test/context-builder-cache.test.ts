import assert from "node:assert/strict";
import { test } from "node:test";

import { ContextBuilder } from "../src/runtime/context-builder.js";
import { allocateBudget, DEFAULT_COMPACTION_POLICY } from "../src/core/compaction/policy.js";
import { TokenMeter } from "../src/core/token-meter.js";
import type { AgentEvent } from "../src/core/events.js";

const model = { provider: "f", modelId: "f", contextWindow: 200_000, maxOutputTokens: 8_000 };

function builder(): ContextBuilder {
  return new ContextBuilder({
    model,
    policy: DEFAULT_COMPACTION_POLICY,
    meter: new TokenMeter(model),
  });
}

const events: AgentEvent[] = [
  { runId: "r", seq: 1, ts: 1, type: "tool_started", toolCallId: "t1", name: "read", input: { path: "src/a.ts" } },
  {
    runId: "r",
    seq: 2,
    ts: 2,
    type: "tool_completed",
    toolCallId: "t1",
    name: "read",
    status: "error",
    output: "E_FAIL: boom",
    durationMs: 1,
  },
];

test("repeated builds over the same log are byte-identical", async () => {
  const b = builder();
  const first = await b.build({ events, prefix: null });
  const second = await b.build({ events, prefix: null });
  assert.deepEqual(first.messages.map((message) => message.content), second.messages.map((message) => message.content));
});

test("appending an event invalidates the derived text", async () => {
  const b = builder();
  await b.build({ events, prefix: null });

  const grown: AgentEvent[] = [
    ...events,
    { runId: "r", seq: 3, ts: 3, type: "user_message", text: "不要改工具顺序" },
  ];
  const after = await b.build({ events: grown, prefix: null });
  assert.ok(after.messages.some((message) => message.content.includes("不要改工具顺序")));
});

test("a failure appears in the volatile block and disappears once resolved", async () => {
  const b = builder();
  const withFailure = await b.build({ events, prefix: null });
  assert.ok(withFailure.messages.some((message) => message.content.includes("E_FAIL")));

  const resolved: AgentEvent[] = [
    ...events,
    { runId: "r", seq: 3, ts: 3, type: "tool_completed", toolCallId: "t2", name: "read", status: "success", output: "ok", durationMs: 1 },
  ];
  const after = await b.build({ events: resolved, prefix: null });
  assert.ok(!after.messages.some((message) => message.content.includes("FAILURE MEMORY")));
});

test("lessons from earlier runs are injected into the assembled context", async () => {
  const b = builder();
  const context = await b.build({
    events,
    prefix: null,
    lessons: "[LESSONS FROM EARLIER RUNS IN THIS REPO]\n- (pattern, seen 2x) contract_set -> read -> edit",
  });
  assert.ok(
    context.messages.some((message) => message.content.includes("[LESSONS FROM EARLIER RUNS")),
    "lessons must reach the model",
  );
});
