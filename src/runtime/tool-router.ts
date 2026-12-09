/**
 * Tool router: dispatch by name only. It knows no domain logic, so adding a
 * handler is a constructor change, never a switch statement edit.
 */

import type { Observation, ToolIntent } from "../core/types.js";
import type { ToolHandler } from "./handlers.js";
import type { ToolPort } from "./ports.js";

export interface RouterDeps {
  log: import("./ports.js").RunLog;
  runId: string;
  clock: import("./ports.js").Clock;
  inner?: ToolPort;
}

export class ToolRouter implements ToolPort {
  private readonly byName = new Map<string, ToolHandler>();

  constructor(
    private readonly deps: RouterDeps,
    handlers: readonly ToolHandler[],
  ) {
    for (const handler of handlers) {
      for (const name of handler.names) this.byName.set(name, handler);
    }
  }

  has(name: string): boolean {
    return this.byName.has(name) || this.deps.inner !== undefined;
  }

  async execute(intent: ToolIntent, signal: AbortSignal): Promise<Observation> {
    const handler = this.byName.get(intent.name);
    if (handler) {
      return handler.handle(intent, {
        log: this.deps.log,
        runId: this.deps.runId,
        clock: this.deps.clock,
        events: () => this.deps.log.all(),
        signal,
      });
    }
    if (this.deps.inner) return this.deps.inner.execute(intent, signal);
    return {
      name: intent.name,
      ok: false,
      errorCode: "E_UNKNOWN_TOOL",
      output: `unknown tool: ${intent.name}`,
    };
  }
}

/** Names served by runtime handlers, for the allowlist in core/safety. */
export const RUNTIME_TOOL_NAMES = [
  "contract_set",
  "contract_show",
  "acceptance_run",
  "task_add",
  "task_update",
  "task_block",
  "task_show",
  "memory_plan",
  "memory_task_add",
  "memory_task_done",
  "memory_note",
  "skill_load",
] as const;