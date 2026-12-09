import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_OFFLOAD_POLICY, offloadIndex, shouldOffload, buildOffloadedOutput } from "../src/core/output-offload.js";
import { renderRange, searchEvents, eventText } from "../src/core/history.js";
import type { AgentEvent } from "../src/core/events.js";
import { harness } from "./harness.js";
import { CompactionService } from "../src/runtime/compaction-service.js";
import { InMemoryRunLog } from "../src/runtime/in-memory-log.js";
import { InMemorySidecarStore } from "../src/adapters/fake/in-memory-ports.js";
import { FakeSummarizer } from "../src/adapters/fake/fake-summarizer.js";
import { allocateBudget, DEFAULT_COMPACTION_POLICY } from "../src/core/compaction/policy.js";

const bigOutput = "E_TEST_FAIL: compaction.test.ts:42 expected 10 got 12\n" + "x".repeat(10_000);

test("large tool bodies are offloaded with head, tail, and a pointer", () => {
  assert.equal(shouldOffload("short"), false);
  assert.equal(shouldOffload(bigOutput), true);

  const offloaded = buildOffloadedOutput(bigOutput, "mem://h.jsonl");
  assert.ok(offloaded.text.includes("characters omitted"));
  assert.ok(offloaded.text.includes("mem://h.jsonl"));
  assert.ok(offloaded.text.startsWith("E_TEST_FAIL"));
  assert.ok(offloaded.text.length < bigOutput.length);
  assert.ok(offloaded.omittedChars > 0);
});

test("offload index keeps identifiers for later search", () => {
  const index = offloadIndex(bigOutput);
  assert.ok(index.includes("compaction.test.ts:42"));
  assert.ok(index.includes("E_TEST_FAIL"));
});

test("search finds events by keyword and reports seq", () => {
  const events: AgentEvent[] = [
    { runId: "r", seq: 1, ts: 1, type: "user_message", text: "the watermark must never regress" },
    { runId: "r", seq: 2, ts: 2, type: "assistant_message", text: "unrelated" },
  ];
  const hits = searchEvents(events, "watermark");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.seq, 1);
  assert.ok(hits[0]?.snippet.includes("watermark"));
});

test("renderRange returns exact events for a seq window", () => {
  const events: AgentEvent[] = [
    { runId: "r", seq: 1, ts: 1, type: "user_message", text: "one" },
    { runId: "r", seq: 2, ts: 2, type: "assistant_message", text: "two" },
    { runId: "r", seq: 3, ts: 3, type: "user_message", text: "three" },
  ];
  const text = renderRange(events, 2, 3);
  assert.ok(text.includes("two"));
  assert.ok(text.includes("three"));
  assert.ok(!text.includes("one"));
});

test("eventText covers tool calls and checkpoints", () => {
  const call: AgentEvent = {
    runId: "r",
    seq: 1,
    ts: 1,
    type: "tool_started",
    toolCallId: "t1",
    name: "bash",
    input: { command: "npm test" },
  };
  assert.ok(eventText(call).includes("npm test"));
});

test("an offloaded body is replaced inline but stays in the log", async () => {
  const h = harness({
    script: [
      { kind: "tool", name: "read", path: "big.ts" },
      { kind: "respond", text: "done" },
    ],
    // Default policy here so the large read actually triggers offload.
    offloadPolicy: DEFAULT_OFFLOAD_POLICY,
  });

  await h.session.prompt("read the big file");
  const offloads = h.log.all().filter((event) => event.type === "output_offloaded");
  assert.equal(offloads.length, 1, "expected the large read output to be offloaded");

  const completed = h.log.all().filter((event) => event.type === "tool_completed");
  assert.ok((completed[0]?.output.length ?? 0) > 4_000, "the log keeps the exact bytes");

  // The sidecar holds the same exact bytes for read-back.
  const path = offloads[0]?.path ?? "";
  const stored = await h.sidecar.read(path);
  assert.equal(stored.trim(), completed[0]?.output);
});

test("offload reduces the assembled context size", async () => {
  const log = new InMemoryRunLog();
  const budget = allocateBudget({ contextWindow: 200_000, maxOutputTokens: 8_000 }, DEFAULT_COMPACTION_POLICY);

  // Without offload: the raw body is what the model would see.
  const raw: AgentEvent[] = [
    { runId: "r", seq: 1, ts: 1, type: "tool_started", toolCallId: "t1", name: "read", input: { path: "a.ts" } },
    { runId: "r", seq: 2, ts: 2, type: "tool_completed", toolCallId: "t1", name: "read", status: "success", output: bigOutput, durationMs: 1 },
  ];

  const { assembleContext } = await import("../src/core/compaction/view.js");
  const { TokenMeter } = await import("../src/core/token-meter.js");
  const model = { provider: "fake", modelId: "fake", contextWindow: 200_000, maxOutputTokens: 8_000 };

  const withoutOffload = assembleContext({
    events: raw,
    prefix: null,
    ledgerText: "ledger",
    pins: [],
    budget,
    meter: new TokenMeter(model),
  });

  const withPointer: AgentEvent[] = [
    ...raw,
    {
      runId: "r",
      seq: 3,
      ts: 3,
      type: "output_offloaded",
      toolCallId: "t1",
      path: "mem://h.jsonl",
      omittedChars: 8_000,
      index: ["compaction.test.ts:42"],
    },
  ];
  const withOffload = assembleContext({
    events: withPointer,
    prefix: null,
    ledgerText: "ledger",
    pins: [],
    budget,
    meter: new TokenMeter(model),
  });

  assert.ok(
    withOffload.estimate.tokens < withoutOffload.estimate.tokens / 2,
    `offload should more than halve the view: ${withOffload.estimate.tokens} vs ${withoutOffload.estimate.tokens}`,
  );
  void log;
  void CompactionService;
  void InMemorySidecarStore;
  void FakeSummarizer;
});
test("history renders a checkpoint event and truncates a huge range", () => {
  const events: AgentEvent[] = [
    {
      runId: "r",
      seq: 1,
      ts: 1,
      type: "compaction_committed",
      frozenUpTo: 0,
      sidecarPath: "mem://h",
      shards: {},
      summary: "checkpoint text",
      reason: "auto",
    },
    { runId: "r", seq: 2, ts: 2, type: "user_message", text: "x".repeat(30_000) },
  ];
  const text = renderRange(events, 1, 2, 1_000);
  assert.ok(text.includes("checkpoint up to seq 0"));
  assert.ok(text.includes("range truncated"));
});
