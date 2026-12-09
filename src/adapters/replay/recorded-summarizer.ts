/**
 * Recorded summaries, so a golden transcript that compacts also replays.
 *
 * A long run's compaction is 3 model calls of its own (one per shard). Without
 * recording them, replaying a compacing transcript would either call a provider
 * or miss. Keys are the shard kind plus the events (without seq/ts/runId and
 * measured durations) plus the summarize input; a replay is strict about a
 * miss, like the other layers.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { AgentEvent } from "../../core/events.js";
import { stableForHash } from "../../core/replay-key.js";
import type { SummarizeInput, SummarizerPort } from "../../runtime/ports.js";

type ShardKind = Parameters<SummarizerPort["summarize"]>[0];

interface SummaryStore {
  get(key: string): Promise<string | null>;
  put(key: string, text: string): Promise<void>;
}

export class InMemorySummaryStore implements SummaryStore {
  private readonly byKey = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.byKey.get(key) ?? null;
  }

  async put(key: string, text: string): Promise<void> {
    this.byKey.set(key, text);
  }
}

export class FileSummaryStore implements SummaryStore {
  private loaded: Map<string, string> | null = null;

  constructor(private readonly path: string) {}

  private async load(): Promise<Map<string, string>> {
    if (this.loaded) return this.loaded;
    const byKey = new Map<string, string>();
    try {
      const text = await readFile(this.path, "utf8");
      for (const line of text.split("\n")) {
        const entryLine = line.trim();
        if (!entryLine) continue;
        try {
          const entry = JSON.parse(entryLine) as { key: string; summary: string };
          if (entry.key && typeof entry.summary === "string") byKey.set(entry.key, entry.summary);
        } catch {
          continue;
        }
      }
    } catch {
      // Missing file: first recording.
    }
    this.loaded = byKey;
    return byKey;
  }

  async get(key: string): Promise<string | null> {
    return (await this.load()).get(key) ?? null;
  }

  async put(key: string, text: string): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify({ key, summary: text })}\n`, { flag: "a", encoding: "utf-8" });
    (await this.load()).set(key, text);
  }
}

function eventForKey(event: AgentEvent): string {
  const shape = { ...(event as unknown as Record<string, unknown>) };
  delete shape["seq"];
  delete shape["ts"];
  delete shape["runId"];
  delete shape["durationMs"];
  delete shape["toolCallId"];
  return stableForHash(JSON.stringify(shape));
}

export function summaryKey(kind: string, events: readonly AgentEvent[], input?: SummarizeInput): string {
  const material = `${kind}\n${events.map(eventForKey).join("\n")}\n${input?.priorSummary ?? ""}\n${input?.instructions ?? ""}`;
  return stableForHash(material);
}

export interface RecordedSummarizerOptions {
  mode: "record" | "replay";
}

export class RecordedSummarizerPort implements SummarizerPort {
  constructor(
    private readonly inner: SummarizerPort,
    private readonly store: SummaryStore,
    private readonly options: RecordedSummarizerOptions,
  ) {}

  async summarize(
    kind: ShardKind,
    events: readonly AgentEvent[],
    signal: AbortSignal,
    input?: SummarizeInput,
  ): Promise<string> {
    const key = summaryKey(kind, events, input);
    const hit = await this.store.get(key);
    if (hit !== null) return hit;
    if (this.options.mode === "replay") {
      throw new Error(`replay_miss: no recorded summary for shard ${kind}. The frozen slice changed; re-record.`);
    }
    const text = await this.inner.summarize(kind, events, signal, input);
    await this.store.put(key, text);
    return text;
  }
}