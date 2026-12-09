/**
 * Golden transcripts: the adapter's encode/decode path, tested without network.
 *
 * A golden transcript records, for a fixed input, the exact text the adapter
 * sends to the model and the exact Decision it produces from a canned response.
 * An SDK upgrade that silently changed either side fails these tests.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { decisionFromResponse, serializeForSummary } from "../src/adapters/pi/model-port.js";
import type { AssistantMessage, Usage as PiUsage } from "@earendil-works/pi-ai";
import type { AgentEvent } from "../src/core/events.js";

function piUsage(input = 100, output = 20): PiUsage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "fake",
    model: "fake-1",
    usage: piUsage(),
    stopReason,
    timestamp: 1,
  };
}

test("golden: a text response decodes to a respond decision", () => {
  const decision = decisionFromResponse(assistant([{ type: "text", text: "  all checks pass  " }]));
  assert.deepEqual(decision, { kind: "respond", content: "all checks pass" });
});

test("golden: a tool call response decodes to a call_tool intent with arguments preserved", () => {
  const decision = decisionFromResponse(
    assistant([
      { type: "text", text: "I will record the contract." },
      {
        type: "toolCall",
        id: "call-1",
        name: "contract_set",
        arguments: {
          requirement: "fix the watermark test",
          criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
        },
      },
    ]),
  );

  assert.equal(decision.kind, "call_tool");
  assert.ok(decision.kind === "call_tool");
  assert.equal(decision.intent.name, "contract_set");
  assert.deepEqual(decision.intent.arguments["criteria"], [
    { id: "c1", check: "npm test", expect: "exit 0" },
  ]);
});

test("golden: an empty text response still yields a usable decision", () => {
  const decision = decisionFromResponse(assistant([{ type: "text", text: "   " }]));
  assert.deepEqual(decision, { kind: "respond", content: "(no response)" });
});

test("golden: tool call wins over text when both are present", () => {
  const decision = decisionFromResponse(
    assistant([
      { type: "text", text: "thinking out loud" },
      { type: "toolCall", id: "c", name: "read", arguments: { path: "a.ts" } },
    ]),
  );
  assert.equal(decision.kind, "call_tool");
});

test("golden: summary serialization is deterministic and marks roles", () => {
  const events: AgentEvent[] = [
    { runId: "r", seq: 1, ts: 1, type: "user_message", text: "不要改工具顺序" },
    { runId: "r", seq: 2, ts: 2, type: "tool_started", toolCallId: "t1", name: "read", input: { path: "a.ts" } },
    {
      runId: "r",
      seq: 3,
      ts: 3,
      type: "tool_completed",
      toolCallId: "t1",
      name: "read",
      status: "success",
      output: "file body",
      durationMs: 1,
    },
  ];

  const first = serializeForSummary(events);
  const second = serializeForSummary(events);
  assert.equal(first, second);
  assert.ok(first.includes("[User]: 不要改工具顺序"));
  assert.ok(first.includes('[Tool call]: read({"path":"a.ts"})'));
  assert.ok(first.includes("[Tool result success]: file body"));
});

test("golden: summary serialization truncates huge tool bodies", () => {
  const huge: AgentEvent[] = [
    {
      runId: "r",
      seq: 1,
      ts: 1,
      type: "tool_completed",
      toolCallId: "t1",
      name: "bash",
      status: "error",
      output: "E_FAIL " + "x".repeat(10_000),
      durationMs: 1,
    },
  ];
  const text = serializeForSummary(huge);
  assert.ok(text.length < 3_000, "summarization input must stay bounded");
  assert.ok(text.includes("E_FAIL"));
});