import assert from "node:assert/strict";
import { test } from "node:test";

import { shapeText, TokenMeter, usageContextTokens } from "../src/core/token-meter.js";
import type { Message } from "../src/core/types.js";

const model = {
  provider: "fake",
  modelId: "fake-model",
  contextWindow: 200_000,
  maxOutputTokens: 8_000,
};

test("CJK characters weigh more than ASCII characters", () => {
  const ascii = shapeText("abcdefgh");
  const cjk = shapeText("运行时必须以日志为事实来源");
  assert.equal(ascii.cjk, 0);
  assert.equal(cjk.ascii, 0);
  assert.ok(cjk.cjk === 13);
  assert.ok(cjk.units > ascii.units, "13 CJK chars must outweigh 8 ASCII chars");
});

test("heuristic over-estimates Chinese text instead of under-counting", () => {
  const meter = new TokenMeter(model);
  const text = "运行时必须以追加写入的事件日志作为唯一事实来源。";
  const estimate = meter.measure([{ role: "user", content: text }]);
  const naive = Math.ceil(text.length / 4);
  assert.ok(estimate.tokens > naive * 3, `expected >3x the naive char/4 count, got ${estimate.tokens} vs ${naive}`);
  assert.equal(estimate.anchor, "heuristic");
  assert.ok(estimate.margin >= estimate.tokens * 0.3);
});

test("calibration moves the estimator toward the provider's real ratio", () => {
  const meter = new TokenMeter(model, { calibrationThreshold: 2 });
  const messages: Message[] = [{ role: "user", content: "这是一段用于校准的中文文本，包含足够的字符。" }];
  const units = shapeText(messages[0]?.content ?? "").units;

  for (let i = 0; i < 4; i++) {
    meter.observe({ totalTokens: Math.ceil(units * 1.6) }, messages);
  }

  assert.equal(meter.calibrated, true);
  assert.ok(
    Math.abs(meter.tokensPerUnitValue - 1.6) < 0.25,
    `expected ratio near 1.6, got ${meter.tokensPerUnitValue}`,
  );
  assert.equal(meter.measure(messages).anchor, "calibrated");
});

test("provider usage anchors the estimate and only the tail is heuristic", () => {
  const meter = new TokenMeter(model);
  const trailing: Message[] = [{ role: "assistant", content: "好的" }];
  const estimate = meter.measureWithAnchor({ totalTokens: 120_000 }, trailing);
  assert.equal(estimate.anchor, "usage");
  assert.ok(estimate.tokens >= 120_000);
  assert.ok(estimate.margin < 200, "anchored error should be bounded by the small tail");
});

test("usageContextTokens falls back to summing components", () => {
  assert.equal(
    usageContextTokens({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 1 }),
    126,
  );
});