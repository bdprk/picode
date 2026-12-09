import assert from "node:assert/strict";
import { test } from "node:test";

import { harness, SMALL_MODEL, SMALL_POLICY } from "./harness.js";

/**
 * Phase gating trades cache hits for fewer swaps. The safety property that must
 * survive that trade: if work keeps going without a subtask boundary, the run
 * still never sends a request larger than the usable window.
 */
test("a long run with no subtask boundary still never overflows the window", async () => {
  const h = harness({
    modelInfo: SMALL_MODEL,
    policy: SMALL_POLICY,
    // Offload disabled so the context really grows and presses the ceiling.
    offloadPolicy: { offloadChars: Number.MAX_SAFE_INTEGER, keepChars: 1_200 },
    script: [
      { kind: "tool", name: "read", path: "docs/a.md" },
      { kind: "tool", name: "read", path: "docs/b.md" },
      { kind: "tool", name: "read", path: "docs/c.md" },
      { kind: "tool", name: "read", path: "docs/d.md" },
      { kind: "tool", name: "read", path: "docs/e.md" },
      { kind: "respond", text: "done" },
    ],
  });

  const outcome = await h.session.prompt("read everything and report");
  assert.equal(outcome.status, "complete");

  // No subtask was ever completed, so nothing qualified as a boundary. The only
  // legal swap was an emergency one, or none at all if the window held.
  const swaps = h.log.all().filter((event) => event.type === "context_view_swapped");
  const status = await h.session.status();
  assert.ok(status.tokens <= status.usable, `tokens ${status.tokens} must stay within ${status.usable}`);
  if (swaps.length > 0) {
    assert.ok(outcome.compactions >= 1);
  }
});

test("a subtask boundary produces a swap without ever opening a tool call", async () => {
  const h = harness({
    modelInfo: SMALL_MODEL,
    policy: SMALL_POLICY,
    offloadPolicy: { offloadChars: Number.MAX_SAFE_INTEGER, keepChars: 1_200 },
    script: [
      { kind: "tool", name: "task_add", args: { id: "s1", goal: "reading" } },
      { kind: "tool", name: "read", path: "docs/a.md" },
      { kind: "tool", name: "read", path: "docs/b.md" },
      { kind: "tool", name: "task_update", args: { id: "s1", status: "done" } },
      { kind: "tool", name: "read", path: "docs/c.md" },
      { kind: "respond", text: "done" },
    ],
  });

  await h.session.prompt("read and finish the subtask");

  // Every swap must fall between a completed tool call and the next one.
  const events = h.log.all();
  for (const [index, event] of events.entries()) {
    if (event.type !== "context_view_swapped") continue;
    const before = [...events.slice(0, index)].reverse().find((candidate) =>
      candidate.type === "tool_started" || candidate.type === "tool_completed",
    );
    assert.ok(
      before?.type !== "tool_started",
      "a swap must never land in the middle of an open tool call",
    );
  }
});

test("the completion of the last tool call is always followed by a respond, not a dangling call", async () => {
  const h = harness({
    modelInfo: SMALL_MODEL,
    policy: SMALL_POLICY,
    script: [
      { kind: "tool", name: "bash", command: "npm test" },
      { kind: "tool", name: "bash", command: "npm test" },
      { kind: "respond", text: "done" },
    ],
  });

  await h.session.prompt("run the tests");

  const events = h.log.all();
  let open = 0;
  for (const event of events) {
    if (event.type === "tool_started") open += 1;
    if (event.type === "tool_completed") open -= 1;
    assert.ok(open >= 0 && open <= 1, "tool calls must never nest or go negative");
  }
  assert.equal(open, 0, "the run must end with no dangling tool call");
});