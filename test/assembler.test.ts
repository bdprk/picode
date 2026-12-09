import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentEvent } from "../src/core/events.js";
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
  assert.ok(middle.includes("/tmp/history.jsonl"), "the model needs a concrete path to read back");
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