/**
 * Recorded model decisions: determinism against a real provider.
 *
 * A real-provider run is not replayable in CI: the next call may differ. This
 * decorator records every decision under a key derived from the assembled
 * request, and a replay port answers from that recording without touching the
 * provider. Two modes:
 *
 *   record  - a hit is replayed, a miss is delegated and stored
 *   replay  - a miss is an error: a golden transcript must not silently go stale
 *
 * The key is the normalized message sequence, so it changes when anything the
 * harness assembles changes — which is exactly when a golden should be updated.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { AssembledContext } from "../../core/compaction/view.js";
import type { DecisionStore, ModelPort, ModelResult } from "../../runtime/ports.js";

/** Volatile text that differs between otherwise identical turns. */
export function stableForHash(content: string): string {
  return content
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<timestamp>")
    .replace(/\b\d+(?:\.\d+)?ms\b/g, "<ms>")
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>");
}

export function decisionKey(context: AssembledContext): string {
  const shape = context.messages.map((message) => [message.role, stableForHash(message.content)]);
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex");
}

/** In-memory store, for tests and for one process that replays its own calls. */
export class InMemoryDecisionStore implements DecisionStore {
  private readonly byKey = new Map<string, ModelResult>();

  async get(key: string): Promise<ModelResult | null> {
    return this.byKey.get(key) ?? null;
  }

  async put(key: string, result: ModelResult): Promise<void> {
    this.byKey.set(key, result);
  }
}

/** Append-only JSONL store: one line per decision, readable and diffable. */
export class FileDecisionStore implements DecisionStore {
  private loaded: Map<string, ModelResult> | null = null;

  constructor(private readonly path: string) {}

  private async load(): Promise<Map<string, ModelResult>> {
    if (this.loaded) return this.loaded;
    const byKey = new Map<string, ModelResult>();
    try {
      const text = await readFile(this.path, "utf8");
      for (const line of text.split("\n")) {
        const entryLine = line.trim();
        if (!entryLine) continue;
        try {
          const entry = JSON.parse(entryLine) as { key: string; result: ModelResult };
          if (entry.key && entry.result) byKey.set(entry.key, entry.result);
        } catch {
          continue;
        }
      }
    } catch {
      // A missing file is a first recording, not an error.
    }
    this.loaded = byKey;
    return byKey;
  }

  describe(): string {
    return `${this.path} (${this.loaded?.size ?? 0} entries loaded)`;
  }

  async get(key: string): Promise<ModelResult | null> {
    return (await this.load()).get(key) ?? null;
  }

  async put(key: string, result: ModelResult): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify({ key, result })}\n`, { flag: "a", encoding: "utf8" });
    (await this.load()).set(key, result);
  }
}

export interface RecordedModelOptions {
  mode: "record" | "replay";
}

export class RecordedModelPort implements ModelPort {
  private dumped = false;
  private dumpedKey = false;
  private callIndex = 0;
  constructor(
    private readonly inner: ModelPort,
    private readonly store: DecisionStore,
    private readonly options: RecordedModelOptions,
  ) {}

  async decide(context: AssembledContext, signal: AbortSignal): Promise<ModelResult> {
    this.callIndex += 1;
    // Optional diagnosis: write the first assembled request of each mode.
    const dump = process.env["PICODE_REPLAY_DUMP"];
    if (dump && !this.dumped) {
      this.dumped = true;
      const text = context.messages.map((message) => `--- ${message.role}\n${message.content}`).join("\n");
      await writeFile(`${dump}.${this.options.mode}`, text, "utf8").catch(() => undefined);
    }
    const key = decisionKey(context);
    if (dump && !this.dumpedKey) {
      this.dumpedKey = true;
      await writeFile(`${dump}.key`, key, "utf8").catch(() => undefined);
    }

    const hit = await this.store.get(key);
    if (hit) return hit;
    if (this.options.mode === "replay") {
      throw new Error(
        `replay_miss: no recorded decision for this request (${this.store.describe?.() ?? "unknown store"}). The assembled context changed; re-record the transcript. (call #${this.callIndex})`,
      );
    }
    const result = await this.inner.decide(context, signal);
    await this.store.put(key, result);
    return result;
  }
}