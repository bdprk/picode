/** File-backed run log: append-only JSONL, the durable source of truth. */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { AgentEvent } from "../../core/events.js";
import type { AgentEventDraft, RunLog } from "../../runtime/ports.js";

export class FileRunLog implements RunLog {
  private readonly events: AgentEvent[] = [];
  private lastSeq = 0;
  /** Lines skipped because a crash left them unparseable. */
  skippedLines = 0;

  private constructor(private readonly filePath: string) {}

  static async open(filePath: string): Promise<FileRunLog> {
    const log = new FileRunLog(filePath);
    await mkdir(dirname(filePath), { recursive: true });
    let text = "";
    try {
      text = await readFile(filePath, "utf8");
    } catch {
      text = "";
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as AgentEvent;
        log.events.push(event);
        if (event.seq > log.lastSeq) log.lastSeq = event.seq;
      } catch {
        // A crash can leave a truncated final line. Skip the damaged line
        // instead of making the whole session unopenable; the events before it
        // are still valid and replayable.
        log.skippedLines += 1;
      }
    }
    return log;
  }

  async append(draft: AgentEventDraft): Promise<AgentEvent> {
    const event = { ...draft, seq: this.lastSeq + 1 } as AgentEvent;
    this.lastSeq = event.seq;
    this.events.push(event);
    await appendFile(this.filePath, `${JSON.stringify(event)}\n`, "utf8");
    return event;
  }

  all(): readonly AgentEvent[] {
    return this.events;
  }

  get size(): number {
    return this.events.length;
  }
}