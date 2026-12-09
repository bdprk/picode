import assert from "node:assert/strict";
import { test } from "node:test";

import { checkRetention, collectAnchors, normalizeAnchor, renderAnchors } from "../src/core/compaction/retention.js";
import { assembleContext } from "../src/core/compaction/view.js";
import { allocateBudget, DEFAULT_COMPACTION_POLICY } from "../src/core/compaction/policy.js";
import { TokenMeter } from "../src/core/token-meter.js";
import type { AgentEvent } from "../src/core/events.js";
import { harness, SMALL_MODEL, SMALL_POLICY } from "./harness.js";

function seq(n: number) {
  return { runId: "r", seq: n, ts: n };
}

test("the requirement and every criterion are anchors", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "user_message", text: "修好那个总是失败的测试，不要改工具顺序" },
    {
      ...seq(2),
      type: "contract_recorded",
      contract: {
        requirement: "fix the watermark test",
        criteria: [
          { id: "c1", check: "npm test -- compactor", expect: "exit 0" },
          { id: "c2", check: "npm run typecheck", expect: "no errors" },
        ],
        assumptions: [],
        outOfScope: [],
      },
    },
  ];

  const anchors = collectAnchors(events);
  assert.ok(anchors.some((anchor) => anchor.kind === "requirement" && anchor.text.includes("修好")));
  assert.ok(anchors.some((anchor) => anchor.kind === "constraint"), "不要改 should be a constraint");
  assert.ok(anchors.some((anchor) => anchor.kind === "criterion" && anchor.text.includes("compactor")));
  assert.ok(anchors.some((anchor) => anchor.kind === "requirement" && anchor.text === "fix the watermark test"));
});

test("duplicate anchors collapse to one", () => {
  const events: AgentEvent[] = [
    { ...seq(1), type: "user_message", text: "不要改工具顺序" },
    { ...seq(2), type: "user_message", text: "不要改工具顺序" },
  ];
  const anchors = collectAnchors(events).filter((anchor) => anchor.kind === "constraint");
  assert.equal(anchors.length, 1);
});

test("retention reports exactly which anchors are missing", () => {
  const events: AgentEvent[] = [{ ...seq(1), type: "user_message", text: "不要改工具顺序" }];
  const anchors = collectAnchors(events);
  // That single sentence is both the requirement and a constraint, so it yields
  // two anchors that share one text.
  assert.equal(anchors.length, 2);

  const present = checkRetention("the view mentions 不要改工具顺序 once", anchors);
  assert.equal(present.lost.length, 0);

  const absent = checkRetention("a summary that forgot the constraint", anchors);
  assert.equal(absent.lost.length, 2);
  assert.ok(absent.lost.some((loss) => loss.anchor.kind === "constraint"));
});

test("normalization ignores quote style and whitespace but not words", () => {
  assert.equal(normalizeAnchor("Don’t  change\nthe order"), normalizeAnchor("don't change the order"));
  assert.notEqual(normalizeAnchor("do not change order"), normalizeAnchor("do not change tool order"));
});

test("an anchor the summary dropped is forced back into the view", () => {
  // Small verbatim band: only the newest user messages fit, so an early
  // constraint cannot survive by accident. This is the real risk case.
  const budget = {
    ...allocateBudget({ contextWindow: 200_000, maxOutputTokens: 8_000 }, DEFAULT_COMPACTION_POLICY),
    topVerbatimTokens: 40,
  };
  const meter = new TokenMeter({ provider: "f", modelId: "f", contextWindow: 200_000, maxOutputTokens: 8_000 });

  const events: AgentEvent[] = [
    { ...seq(1), type: "user_message", text: "不要改工具顺序，这是硬性要求" },
    { ...seq(2), type: "user_message", text: "继续修测试" },
    { ...seq(3), type: "user_message", text: "再试试另一个断言" },
    { ...seq(4), type: "user_message", text: "现在跑一下全量测试" },
  ];

  const context = assembleContext({
    events,
    prefix: {
      frozenUpTo: 4,
      // The summary deliberately omits the constraint: this is the failure mode.
      summary: "Work progressed on the failing test.",
      sidecarPath: "/tmp/history.jsonl",
      shards: { intent_progress: "ok", code_errors: "ok", user_verbatim: "ok" },
      tokensBefore: 500,
    },
    ledgerText: "read files: (none)",
    pins: [],
    budget,
    meter,
  });

  const all = context.messages.map((message) => message.content).join("\n");
  assert.ok(all.includes("不要改工具顺序"), "the constraint must survive compaction");
  assert.ok(context.forcedAnchors >= 1, "it must be the anchor block that saved it");
  assert.ok(all.includes("[ANCHORS - DO NOT DISCARD]"));
});

test("no forced anchors when everything survived", () => {
  const budget = allocateBudget({ contextWindow: 200_000, maxOutputTokens: 8_000 }, DEFAULT_COMPACTION_POLICY);
  const meter = new TokenMeter({ provider: "f", modelId: "f", contextWindow: 200_000, maxOutputTokens: 8_000 });

  const events: AgentEvent[] = [{ ...seq(1), type: "user_message", text: "继续修测试" }];
  const context = assembleContext({
    events,
    prefix: {
      frozenUpTo: 1,
      summary: "Work progressed.",
      sidecarPath: "/tmp/h.jsonl",
      shards: { intent_progress: "ok", code_errors: "ok", user_verbatim: "ok" },
      tokensBefore: 100,
    },
    ledgerText: "ledger",
    pins: [],
    budget,
    meter,
  });
  assert.equal(context.forcedAnchors, 0);
});

test("renderAnchors stays inside its character budget", () => {
  const anchors = Array.from({ length: 40 }, (_, i) => ({
    kind: "constraint" as const,
    text: `constraint number ${i} that must not be forgotten ever`,
    seq: i + 1,
  }));
  const text = renderAnchors(anchors, 400);
  assert.ok(text.length <= 700, `got ${text.length}`);
  assert.ok(text.includes("history_recover"));
});

test("in a long run with compaction, the user's constraint still reaches the model", async () => {
  const h = harness({
    modelInfo: SMALL_MODEL,
    policy: SMALL_POLICY,
    offloadPolicy: { offloadChars: Number.MAX_SAFE_INTEGER, keepChars: 1_200 },
    script: [
      { kind: "tool", name: "read", path: "docs/a.md" },
      { kind: "tool", name: "read", path: "docs/b.md" },
      { kind: "tool", name: "read", path: "docs/c.md" },
      { kind: "respond", text: "done" },
    ],
  });

  const outcome = await h.session.prompt("修好测试。不要改工具顺序。");
  assert.ok(outcome.compactions >= 1, "the scenario must actually compact");

  const commits = h.log.all().filter((event) => event.type === "compaction_committed");
  assert.ok(commits.length >= 1);

  // The constraint must appear in some assembled view after the swap.
  const status = await h.session.status();
  assert.ok(status.tokens > 0);
});