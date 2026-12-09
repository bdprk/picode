/**
 * Real reviewer: a fresh model call over diff + contract + user words only.
 *
 * It shares the provider and key with the main adapter but not the context: no
 * transcript, no summaries, no reasoning from the author. That separation is the
 * entire point, so the prompt is built by `core/review-prompt` and nothing else.
 */

import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { Model } from "@earendil-works/pi-ai";

import { buildReviewMaterial, parseReviewAnswer, renderReviewPrompt, REVIEWER_SYSTEM_PROMPT } from "../../core/review-prompt.js";
import type { ReviewVerdict, ReviewerPort } from "../../core/review.js";
import type { AgentEvent } from "../../core/events.js";
import type { CommandRunner } from "../../runtime/ports.js";
import { GitDiff } from "../process/git-diff.js";

export interface PiReviewerOptions {
  root: string;
  runner: CommandRunner;
  model: Model<string>;
  apiKey?: string;
  maxOutputTokens?: number;
  /** Commit the run started from. Review diffs against it, never against HEAD. */
  baseRef?: string;
}

export class PiReviewer implements ReviewerPort {
  private readonly diff: GitDiff;

  constructor(private readonly options: PiReviewerOptions) {
    this.diff = new GitDiff(options.root, options.runner, options.baseRef ?? "HEAD");
  }

  async review(input: { events: readonly AgentEvent[]; result: string }, signal: AbortSignal): Promise<ReviewVerdict> {
    void input.result; // The author's own summary is deliberately not used.
    const evidence = await this.diff.collect();
    const material = buildReviewMaterial(input.events, evidence.diff);

    const response = await completeSimple(
      this.options.model,
      {
        systemPrompt: REVIEWER_SYSTEM_PROMPT,
        messages: [{ role: "user", content: renderReviewPrompt(material), timestamp: Date.now() }],
      },
      {
        signal,
        ...(this.options.apiKey ? { apiKey: this.options.apiKey } : {}),
        ...(this.options.maxOutputTokens ? { maxTokens: this.options.maxOutputTokens } : {}),
        cacheRetention: "none",
      },
    );

    if (response.stopReason === "error" || response.stopReason === "length") {
      // An unavailable reviewer must not become an approval.
      return {
        approved: false,
        unavailable: true,
        issues: [`reviewer unavailable: ${response.errorMessage ?? response.stopReason}`],
      };
    }

    const text = response.content
      .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("\n");

    return parseReviewAnswer(text);
  }
}