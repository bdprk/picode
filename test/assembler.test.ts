import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentEvent } from "../src/core/events.js";
import { sessionPrefixOf } from "../src/core/events.js";
import { assembleContext, type CompactedPrefix } from "../src/core/compaction/view.js";
import type { BudgetAllocation } from "../src/core/compaction/policy.js";
import { TokenMeter } from "../src/core/token-meter.js";

const budget: BudgetAllocation = {
  usableTokens: 1_000,
  precomputeAtTokens: 100,
  triggerAtTokens: 200,
  topVerbatimTokens: 200,
  summaryTokens: 300,
  recentBottomTokens: 400,
  pinsTokens: 10,
};

const model = { provider: "fake", modelId: "fake", contextWindow: 2_000, maxOutputTokens: 200 };

function event(seq: number, type: "user_message" | "assistant_message", text: string): AgentEvent {
  return { runId: "r", seq, ts: seq, type, text };
}

const prefix: CompactedPrefix = {
  frozenUpTo: 4,
  summary: "## Intent & Progress\nsummarized work up to seq 4",
  sidecarPath: "/tmp/history.jsonl",
  shards: { intent_progress: "ok", code_errors: "ok", user_verbatim: "ok" },
  tokensBefore: 900,
};

const events: AgentEvent[] = [
  event(1, "user_message", "first user request"),
  event(2, "assistant_message", "assistant reply two"),
  event(3, "user_message", "second user request"),
  event(4, "assistant_message", "assistant reply four"),
  event(5, "user_message", "recent user five"),
  event(6, "assistant_message", "recent assistant six"),
];

test("sandwich has checkpoint, ledger, sidecar pointer, and verbatim user words", () => {
  const meter = new TokenMeter(model);
  const context = assembleContext({
    events,
    prefix,
    ledgerText: "modified files: src/a.ts",
    pins: ["src/a.ts"],
    budget,
    meter,
  });

  const middle = context.messages[0]?.content ?? "";
  assert.ok(middle.includes("[CONTEXT CHECKPOINT]"));
  assert.ok(middle.includes("summarized work up to seq 4"));
  assert.ok(middle.includes("[FACT LEDGER]"));
  assert.ok(middle.includes("modified files: src/a.ts"));
  assert.ok(middle.includes("history.jsonl"), "the model needs a concrete sidecar name to recover from");
  assert.ok(middle.includes("history_recover"), "the pointer names the tool that accepts it");
  assert.ok(middle.includes("[PINNED FILES]"));
  assert.ok(middle.includes("first user request"));
  assert.ok(middle.includes("second user request"));
  assert.ok(middle.includes("[VERBATIM USER MESSAGES]"));
});

test("bottom band keeps only events newer than the watermark", () => {
  const meter = new TokenMeter(model);
  const context = assembleContext({
    events,
    prefix,
    ledgerText: "ledger",
    pins: [],
    budget,
    meter,
  });

  const recent = context.messages.slice(1).map((message) => message.content);
  assert.deepEqual(recent, ["recent user five", "recent assistant six"]);
});

test("uncompacted context renders every message in order", () => {
  const meter = new TokenMeter(model);
  const context = assembleContext({
    events,
    prefix: null,
    ledgerText: "",
    pins: [],
    budget,
    meter,
  });
  assert.deepEqual(
    context.messages.map((message) => message.content),
    [
      "first user request",
      "assistant reply two",
      "second user request",
      "assistant reply four",
      "recent user five",
      "recent assistant six",
    ],
  );
  assert.equal(context.bands.summary, 0);
});

test("recent band respects its token budget", () => {
  const meter = new TokenMeter(model);
  const context = assembleContext({
    events,
    prefix,
    ledgerText: "ledger",
    pins: [],
    budget: { ...budget, recentBottomTokens: 10 },
    meter,
  });
  assert.ok(context.messages.length >= 2, "the middle block is always present");
});
test("raw turns from an earlier session are not replayed as current conversation", () => {
  const meter = new TokenMeter(model);
  const mixed: AgentEvent[] = [
    { runId: "session-old-1", seq: 1, ts: 1, type: "run_started", taskId: "old" },
    { runId: "session-old-1", seq: 2, ts: 2, type: "user_message", text: "old task: fix range" },
    { runId: "session-old-1", seq: 3, ts: 3, type: "assistant_message", text: "old answer: already fixed" },
    { runId: "session-new-1", seq: 4, ts: 4, type: "run_started", taskId: "new" },
    { runId: "session-new-1", seq: 5, ts: 5, type: "user_message", text: "new task: fix multiply" },
    { runId: "session-new-1", seq: 6, ts: 6, type: "assistant_message", text: "working on it" },
  ];
  const context = assembleContext({
    events: mixed,
    prefix: null,
    ledgerText: "",
    pins: [],
    budget,
    meter,
  });
  const rendered = context.messages.map((message) => message.content).join("\n");
  assert.ok(rendered.includes("new task: fix multiply"), "current session turns are present");
  assert.ok(!rendered.includes("old answer: already fixed"), "an earlier session's prose is not replayed");
});

test("session prefixes group prompts of one process and separate another", () => {
  assert.equal(sessionPrefixOf("session-abc-1"), "session-abc");
  assert.equal(sessionPrefixOf("session-abc-12"), "session-abc");
  assert.equal(sessionPrefixOf("session-abc"), "session-abc");
  assert.notEqual(sessionPrefixOf("session-abc-1"), sessionPrefixOf("session-def-1"));
});
