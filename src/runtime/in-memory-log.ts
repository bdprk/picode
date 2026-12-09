/** In-memory run log. The file-backed variant lives in src/adapters/fs. */

import type { AgentEvent } from "../core/events.js";
import type { AgentEventDraft, RunLog } from "./ports.js";

export class InMemoryRunLog implements RunLog {
  private readonly events: AgentEvent[] = [];
  private lastSeq = 0;

  async append(draft: AgentEventDraft): Promise<AgentEvent> {
    const event = { ...draft, seq: this.lastSeq + 1 } as AgentEvent;
    this.lastSeq = event.seq;
    this.events.push(event);
    return event;
  }

  all(): readonly AgentEvent[] {
    return this.events;
  }

  get size(): number {
    return this.events.length;
  }

  /** Test helper: seed events as if they had already been appended. */
  async seed(drafts: readonly AgentEventDraft[]): Promise<void> {
    for (const draft of drafts) await this.append(draft);
  }
}