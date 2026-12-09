import assert from "node:assert/strict";
import { test } from "node:test";

import { fauxAssistantMessage, fauxText, registerFauxProvider } from "@earendil-works/pi-ai/compat";

import { PiModelPort } from "../src/adapters/pi/model-port.js";
import type { AssembledContext } from "../src/core/compaction/view.js";

function context(): AssembledContext {
  return {
    messages: [{ role: "user", content: "go" }],
    estimate: { tokens: 10, anchor: "heuristic", margin: 1 },
    bands: { static: 0, topVerbatim: 0, summary: 0, recent: 0, pins: 0, anchors: 0 },
    forcedAnchors: 0,
  };
}

test("a transient provider error is retried and then succeeds", async () => {
  const faux = registerFauxProvider({
    api: "picode-retry",
    provider: "picode-retry",
    models: [{ id: "retry-model", contextWindow: 100_000, maxTokens: 4_096 }],
  });
  try {
    faux.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "ECONNRESET: socket hang up" }),
      fauxAssistantMessage([fauxText("recovered")]),
    ]);

    const port = new PiModelPort({
      model: faux.getModel(),
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
    });

    const result = await port.decide(context(), new AbortController().signal);
    assert.deepEqual(result.decision, { kind: "respond", content: "recovered" });
    assert.equal(faux.state.callCount, 2, "the failed call plus one retry");
  } finally {
    faux.unregister();
  }
});

test("a non-retryable error fails immediately", async () => {
  const faux = registerFauxProvider({
    api: "picode-retry-fatal",
    provider: "picode-retry",
    models: [{ id: "retry-model", contextWindow: 100_000, maxTokens: 4_096 }],
  });
  try {
    faux.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid api key" }),
      fauxAssistantMessage([fauxText("should not be used")]),
    ]);

    const port = new PiModelPort({
      model: faux.getModel(),
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
    });

    await assert.rejects(() => port.decide(context(), new AbortController().signal), /invalid api key/);
    assert.equal(faux.state.callCount, 1, "a deterministic error must not be retried");
  } finally {
    faux.unregister();
  }
});

test("retries are bounded", async () => {
  const faux = registerFauxProvider({
    api: "picode-retry-exhaust",
    provider: "picode-retry",
    models: [{ id: "retry-model", contextWindow: 100_000, maxTokens: 4_096 }],
  });
  try {
    faux.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "ETIMEDOUT" }),
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "ETIMEDOUT" }),
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "ETIMEDOUT" }),
    ]);

    const port = new PiModelPort({
      model: faux.getModel(),
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
    });

    await assert.rejects(() => port.decide(context(), new AbortController().signal));
    assert.equal(faux.state.callCount, 2, "one attempt plus one retry, no more");
  } finally {
    faux.unregister();
  }
});
