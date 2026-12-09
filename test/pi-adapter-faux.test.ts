import assert from "node:assert/strict";
import { test } from "node:test";

import { registerFauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/compat";

import { PiModelPort, PiSummarizer } from "../src/adapters/pi/model-port.js";
import type { AssembledContext } from "../src/core/compaction/view.js";
import type { AgentEvent } from "../src/core/events.js";

/**
 * End-to-end adapter test against pi-ai's real stream machinery, using its
 * built-in faux provider. No network and no key, but every layer the production
 * path uses: request encoding, the event stream, response decoding, usage
 * mapping. This is the closest thing to a live run that CI can execute.
 */

function context(messages: AssembledContext["messages"]): AssembledContext {
  return {
    messages,
    estimate: { tokens: 100, anchor: "heuristic", margin: 10 },
    bands: { static: 0, topVerbatim: 0, summary: 0, recent: 0, pins: 0, anchors: 0 },
    forcedAnchors: 0,
  };
}

test("the real adapter decodes a text response through pi-ai", async () => {
  const faux = registerFauxProvider({
    api: "faux-wire-text",
    provider: "faux-wire",
    models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 4_096 }],
  });
  try {
    faux.setResponses([fauxAssistantMessage([fauxText("  all checks pass  ")])]);
    const port = new PiModelPort({ model: faux.getModel() });

    const result = await port.decide(context([{ role: "user", content: "status?" }]), new AbortController().signal);
    assert.deepEqual(result.decision, { kind: "respond", content: "all checks pass" });
    assert.ok(result.usage);
    assert.equal(faux.state.callCount, 1);
  } finally {
    faux.unregister();
  }
});

test("the real adapter decodes a tool call and preserves its arguments", async () => {
  const faux = registerFauxProvider({
    api: "faux-wire-tool",
    provider: "faux-wire",
    models: [{ id: "faux-2", contextWindow: 100_000, maxTokens: 4_096 }],
  });
  try {
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("Recording the contract."),
        fauxToolCall("contract_set", {
          requirement: "fix the test",
          criteria: [{ id: "c1", check: "npm test", expect: "exit 0" }],
        }),
      ]),
    ]);
    const port = new PiModelPort({ model: faux.getModel() });

    const result = await port.decide(context([{ role: "user", content: "fix it" }]), new AbortController().signal);
    assert.equal(result.decision.kind, "call_tool");
    if (result.decision.kind === "call_tool") {
      assert.equal(result.decision.intent.name, "contract_set");
      assert.deepEqual(result.decision.intent.arguments["criteria"], [
        { id: "c1", check: "npm test", expect: "exit 0" },
      ]);
    }
  } finally {
    faux.unregister();
  }
});

test("the real summarizer returns text and rejects tool-call output", async () => {
  const faux = registerFauxProvider({
    api: "faux-wire-sum",
    provider: "faux-wire",
    models: [{ id: "faux-3", contextWindow: 100_000, maxTokens: 4_096 }],
  });
  try {
    faux.setResponses([fauxAssistantMessage([fauxText("## Intent & Progress\nwork summarized")])]);
    const summarizer = new PiSummarizer({ model: faux.getModel() });

    const events: AgentEvent[] = [
      { runId: "r", seq: 1, ts: 1, type: "user_message", text: "修好测试" },
      { runId: "r", seq: 2, ts: 2, type: "assistant_message", text: "working" },
    ];
    const text = await summarizer.summarize("intent_progress", events, new AbortController().signal);
    assert.ok(text.includes("work summarized"));

    // A summarizer that answers with a tool call must be rejected, not stored.
    faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "rm -rf /" })])]);
    await assert.rejects(
      () => summarizer.summarize("code_errors", events, new AbortController().signal),
      /attempted to call a tool/,
    );
  } finally {
    faux.unregister();
  }
});

test("an error response is surfaced as a thrown error, not an empty decision", async () => {
  const faux = registerFauxProvider({
    api: "faux-wire-err",
    provider: "faux-wire",
    models: [{ id: "faux-4", contextWindow: 100_000, maxTokens: 4_096 }],
  });
  try {
    faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "provider exploded" })]);
    const port = new PiModelPort({ model: faux.getModel() });
    await assert.rejects(
      () => port.decide(context([{ role: "user", content: "x" }]), new AbortController().signal),
      /provider exploded/,
    );
  } finally {
    faux.unregister();
  }
});

test("a length stop is rejected rather than treated as a complete answer", async () => {
  const faux = registerFauxProvider({
    api: "faux-wire-len",
    provider: "faux-wire",
    models: [{ id: "faux-5", contextWindow: 100_000, maxTokens: 4_096 }],
  });
  try {
    faux.setResponses([fauxAssistantMessage([fauxText("partial")], { stopReason: "length" })]);
    const port = new PiModelPort({ model: faux.getModel() });
    await assert.rejects(
      () => port.decide(context([{ role: "user", content: "x" }]), new AbortController().signal),
      /output limit/,
    );
  } finally {
    faux.unregister();
  }
});

test("an empty summarizer answer is retried once before being accepted as none", async () => {
  const faux = registerFauxProvider({
    api: "faux-wire-empty",
    provider: "faux-wire",
    models: [{ id: "faux-6", contextWindow: 100_000, maxTokens: 4_096 }],
  });
  try {
    const events: AgentEvent[] = [{ runId: "r", seq: 1, ts: 1, type: "user_message", text: "work" }];
    const summarizer = new PiSummarizer({ model: faux.getModel() });

    faux.setResponses([
      fauxAssistantMessage([]),
      fauxAssistantMessage([fauxText("recovered section")]),
    ]);
    assert.equal(
      await summarizer.summarize("intent_progress", events, new AbortController().signal),
      "recovered section",
    );
    assert.equal(faux.getPendingResponseCount(), 0);

    faux.setResponses([fauxAssistantMessage([]), fauxAssistantMessage([fauxText("   ")])]);
    assert.equal(await summarizer.summarize("code_errors", events, new AbortController().signal), "");
    assert.equal(faux.getPendingResponseCount(), 0);
  } finally {
    faux.unregister();
  }
});