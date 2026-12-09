/**
 * Token accounting.
 *
 * Three tiers, in order of trust:
 *   1. provider usage  - exact billing-side count, used as an anchor
 *   2. calibrated      - char heuristic corrected by observed provider counts
 *   3. heuristic       - CJK-aware char estimate, deliberately biased high
 *
 * The estimator must never under-count. An under-count makes compaction fire
 * late and the next request overflows the window; an over-count only wastes a
 * little context budget.
 */

import type { Message, ModelInfo, Usage } from "./types.js";

const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x3040, 0x30ff], // hiragana + katakana
  [0x3400, 0x4dbf], // CJK extension A
  [0x4e00, 0x9fff], // CJK unified ideographs
  [0xac00, 0xd7af], // hangul
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xff00, 0xffef], // fullwidth forms
];

function isCjk(codePoint: number): boolean {
  for (const range of CJK_RANGES) {
    if (codePoint >= range[0] && codePoint <= range[1]) return true;
  }
  return false;
}

export interface TextShape {
  /** Normalised units where one ASCII char is 1/4 and one CJK char is 1. */
  units: number;
  ascii: number;
  cjk: number;
}

export function shapeText(text: string): TextShape {
  let ascii = 0;
  let cjk = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isCjk(cp)) cjk += 1;
    else ascii += 1;
  }
  return { units: ascii / 4 + cjk, ascii, cjk };
}

const MESSAGE_OVERHEAD_TOKENS = 4;

export function shapeMessages(messages: readonly Message[]): TextShape {
  let units = 0;
  let ascii = 0;
  let cjk = 0;
  for (const message of messages) {
    const shape = shapeText(message.content);
    units += shape.units;
    ascii += shape.ascii;
    cjk += shape.cjk;
    if (message.toolName) {
      const nameShape = shapeText(message.toolName);
      units += nameShape.units;
      ascii += nameShape.ascii;
      cjk += nameShape.cjk;
    }
  }
  return { units, ascii, cjk };
}

export function usageContextTokens(usage: Usage): number {
  if (typeof usage.totalTokens === "number" && usage.totalTokens > 0) {
    return usage.totalTokens;
  }
  return (
    (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.cacheReadTokens ?? 0) +
    (usage.cacheWriteTokens ?? 0)
  );
}

export type TokenAnchor = "usage" | "calibrated" | "heuristic";

export interface TokenEstimate {
  tokens: number;
  anchor: TokenAnchor;
  /** Estimated absolute error in tokens. Callers use this as a decision margin. */
  margin: number;
}

export interface TokenMeterOptions {
  safetyFactor?: number;
  initialTokensPerUnit?: number;
  /** Observations needed before the estimate is reported as calibrated. */
  calibrationThreshold?: number;
}

const MIN_TOKENS_PER_UNIT = 0.5;
const MAX_TOKENS_PER_UNIT = 3;
const EWMA_ALPHA = 0.3;

export class TokenMeter {
  readonly model: ModelInfo;
  private readonly safetyFactor: number;
  private readonly calibrationThreshold: number;
  private tokensPerUnit: number;
  private observations = 0;

  constructor(model: ModelInfo, options: TokenMeterOptions = {}) {
    this.model = model;
    this.safetyFactor = options.safetyFactor ?? 1.1;
    this.calibrationThreshold = options.calibrationThreshold ?? 2;
    this.tokensPerUnit = options.initialTokensPerUnit ?? 1;
  }

  get calibrated(): boolean {
    return this.observations >= this.calibrationThreshold;
  }

  get tokensPerUnitValue(): number {
    return this.tokensPerUnit;
  }

  /**
   * Estimate messages with no provider anchor. Always applies the safety
   * factor, so the result is an upper bound in expectation.
   */
  measure(messages: readonly Message[]): TokenEstimate {
    const shape = shapeMessages(messages);
    const body = shape.units * this.tokensPerUnit;
    const tokens = Math.ceil((body + messages.length * MESSAGE_OVERHEAD_TOKENS) * this.safetyFactor);
    const anchor: TokenAnchor = this.calibrated ? "calibrated" : "heuristic";
    const relative = this.calibrated ? 0.1 : 0.35;
    return { tokens, anchor, margin: Math.ceil(tokens * relative) };
  }

  /**
   * Anchor on provider usage and add an estimate only for what came after it.
   * This is the normal path inside a live run: the anchor is exact, the
   * estimated tail is small.
   */
  measureWithAnchor(anchorUsage: Usage, trailing: readonly Message[]): TokenEstimate {
    const anchorTokens = usageContextTokens(anchorUsage);
    if (anchorTokens <= 0) {
      return this.measure(trailing);
    }
    const tail = this.measure(trailing);
    const tokens = Math.ceil(anchorTokens * this.safetyFactor) + tail.tokens;
    return { tokens, anchor: "usage", margin: tail.margin };
  }

  /**
   * Learn from a completed request: compare the provider's reported total with
   * the shape of the messages that produced it, and fold the ratio in.
   */
  observe(usage: Usage, messages: readonly Message[]): void {
    const actual = usageContextTokens(usage);
    const shape = shapeMessages(messages);
    if (actual <= 0 || shape.units <= 0) return;
    const observed = actual / shape.units;
    const clamped = Math.min(MAX_TOKENS_PER_UNIT, Math.max(MIN_TOKENS_PER_UNIT, observed));
    this.tokensPerUnit = this.tokensPerUnit * (1 - EWMA_ALPHA) + clamped * EWMA_ALPHA;
    this.observations += 1;
  }
}