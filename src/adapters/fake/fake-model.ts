/** Fake model: a scripted decision source for deterministic runs. */

import type { AssembledContext } from "../../core/compaction/view.js";
import type { Usage } from "../../core/types.js";
import type { ModelPort, ModelResult } from "../../runtime/ports.js";

export interface ScriptStep {
  kind: "tool" | "respond";
  name?: string;
  path?: string;
  command?: string;
  text?: string;
  /** Arbitrary tool arguments; overrides the path/command shortcuts. */
  args?: Record<string, unknown>;
  /** Simulated provider token accounting: tokens per normalised char. */
  tokensPerUnit?: number;
}

export class FakeModel implements ModelPort {
  private step = 0;

  constructor(private readonly script: readonly ScriptStep[]) {}

  async decide(context: AssembledContext): Promise<ModelResult> {
    const step = this.script[this.step];
    this.step += 1;
    if (!step) {
      return { decision: { kind: "respond", content: "done" }, usage: this.usage(context) };
    }

    const usage = this.usage(context);
    if (step.kind === "respond") {
      return { decision: { kind: "respond", content: step.text ?? "done" }, usage };
    }

    if (step.name === "read" || step.name === "edit") {
      return {
        decision: {
          kind: "call_tool",
          intent: { name: step.name, arguments: step.args ?? { path: step.path ?? "src/app.ts" } },
        },
        usage,
      };
    }

    return {
      decision: {
        kind: "call_tool",
        intent: { name: step.name ?? "bash", arguments: step.args ?? { command: step.command ?? "npm test" } },
      },
      usage,
    };
  }

  private usage(context: AssembledContext): Usage {
    const step = this.script[Math.max(0, this.step - 1)];
    const perUnit = step?.tokensPerUnit ?? 1.4;
    // Provider-style count derived from real characters, not our units.
    return { totalTokens: Math.ceil(context.estimate.tokens * perUnit) };
  }
}