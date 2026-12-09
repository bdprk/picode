import assert from "node:assert/strict";
import { test } from "node:test";

import { assembleContext } from "../src/core/compaction/view.js";
import { allocateBudget, DEFAULT_COMPACTION_POLICY } from "../src/core/compaction/policy.js";
import { TokenMeter } from "../src/core/token-meter.js";
import type { AgentEvent } from "../src/core/events.js";

const model = { provider: "f", modelId: "f", contextWindow: 200_000, maxOutputTokens: 8_000 };
const budget = allocateBudget(model, DEFAULT_COMPACTION_POLICY);
const meter = new TokenMeter(model);

function seq(n: number) {
  return { runId: "r", seq: n, ts: n };
}

const contractText = "[ACCEPTANCE CONTRACT]\nrequirement: fix the watermark test";
const projectMap = "src/core = pure domain";
const skills = "- sql-review: review SQL";

function assemble(overrides: {
  ledger: string;
  failures?: string;
  memory?: string;
  events: readonly AgentEvent[];
}): string[] {
  const context = assembleContext({
    events: overrides.events,
    prefix: null,
    ledgerText: "fact ledger",
    pins: [],
    budget,
    meter,
    staticContext: {
      contract: contractText,
      projectMap,
      skillsIndex: skills,
      ledger: overrides.ledger,
      ...(overrides.failures ? { failures: overrides.failures } : {}),
      ...(overrides.memory ? { memory: overrides.memory } : {}),
    },
  });
  return context.messages.map((message) => message.content);
}

const events: AgentEvent[] = [
  { ...seq(1), type: "user_message", text: "fix it" },
  { ...seq(2), type: "assistant_message", text: "working" },
];

test("the stable head is byte-identical when only the ledger changes", () => {
  const before = assemble({ ledger: "[TASK LEDGER]\n- [ ] s1 (todo) patch" , events });
  const after = assemble({ ledger: "[TASK LEDGER]\n- [x] s1 (done) patch", events });

  assert.equal(before[0], after[0], "the first message must not change between turns");
  assert.ok(before[0]?.includes(contractText));
  assert.ok(before[0]?.includes(projectMap));
});

test("the stable head is byte-identical when failures and memory change", () => {
  const first = assemble({ ledger: "ledger A", failures: "[FAILURE MEMORY]\n- E_A", memory: "Plan: x", events });
  const second = assemble({ ledger: "ledger B", failures: "[FAILURE MEMORY]\n- E_B", memory: "Plan: y", events });
  assert.equal(first[0], second[0]);
});

test("volatile state lives in the tail, not the head", () => {
  const messages = assemble({ ledger: "UNIQUE_LEDGER_TOKEN", memory: "UNIQUE_MEMORY_TOKEN", events });
  assert.ok(!(messages[0] ?? "").includes("UNIQUE_LEDGER_TOKEN"), "ledger must not lead the request");
  assert.ok(!(messages[0] ?? "").includes("UNIQUE_MEMORY_TOKEN"), "memory must not lead the request");

  const tail = messages.join("\n");
  assert.ok(tail.includes("UNIQUE_LEDGER_TOKEN"));
  assert.ok(tail.includes("UNIQUE_MEMORY_TOKEN"));
});

test("the head still precedes every other message", () => {
  const messages = assemble({ ledger: "ledger", events });
  assert.ok(messages.length >= 2);
  assert.ok((messages[0] ?? "").startsWith("[ACCEPTANCE CONTRACT]"));
});

test("with a compacted prefix, the head stays first and the checkpoint follows", () => {
  const context = assembleContext({
    events: [],
    prefix: {
      frozenUpTo: 0,
      summary: "## Intent & Progress\nwork so far",
      sidecarPath: "/tmp/h.jsonl",
      shards: { intent_progress: "ok", code_errors: "ok", user_verbatim: "ok" },
      tokensBefore: 100,
    },
    ledgerText: "fact ledger",
    pins: [],
    budget,
    meter,
    staticContext: { contract: contractText, ledger: "VOLATILE_LEDGER", projectMap },
  });

  const contents = context.messages.map((message) => message.content);
  assert.ok((contents[0] ?? "").startsWith("[ACCEPTANCE CONTRACT]"), "stable head first");
  assert.ok((contents[1] ?? "").startsWith("[CONTEXT CHECKPOINT]"), "checkpoint second");
  assert.ok(contents.some((content) => content.includes("VOLATILE_LEDGER")), "volatile state still present");
  assert.ok(
    contents.findIndex((content) => content.includes("VOLATILE_LEDGER")) > 1,
    "volatile state must not sit in the head",
  );
});