/**
 * Recorded review verdicts.
 *
 * The reviewer is a separate model call with its own context. Without recording
 * it, a replay would ask the provider again and could change the trajectory at
 * exactly the completion point. Keys are the review input (events with
 * seq/ts/runId/durationMs stripped, plus the author's result string); a replay
 * is strict about a miss.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { AgentEvent } from "../../core/events.js";
import type { ReviewVerdict } from "../../core/review.js";
import { stableForHash } from "../../core/replay-key.js";
import type { ReviewerPort } from "../../runtime/ports.js";

interface VerdictStore {
  get(key: string): Promise<ReviewVerdict | null>;
  put(key: string, verdict: ReviewVerdict): Promise<void>;
}

export class InMemoryVerdictStore implements VerdictStore {
  private readonly byKey = new Map<string, ReviewVerdict>();

  async get(key: string): Promise<ReviewVerdict | null> {
    return this.byKey.get(key) ?? null;
  }

  async put(key: string, verdict: ReviewVerdict): Promise<void> {
    this.byKey.set(key, verdict);
  }
}

export class FileVerdictStore implements VerdictStore {
  private loaded: Map<string, ReviewVerdict> | null = null;

  constructor(private readonly path: string) {}

  private async load(): Promise<Map<string, ReviewVerdict>> {
    if (this.loaded) return this.loaded;
    const byKey = new Map<string, ReviewVerdict>();
    try {
      const text = await readFile(this.path, "utf8");
      for (const line of text.split("\n")) {
        const entryLine = line.trim();
        if (!entryLine) continue;
        try {
          const entry = JSON.parse(entryLine) as { key: string; verdict: ReviewVerdict };
          if (entry.key && entry.verdict) byKey.set(entry.key, entry.verdict);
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

  async get(key: string): Promise<ReviewVerdict | null> {
    return (await this.load()).get(key) ?? null;
  }

  async put(key: string, verdict: ReviewVerdict): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify({ key, verdict })}\n`, { flag: "a", encoding: "utf8" });
    (await this.load()).set(key, verdict);
  }
}

function eventForKey(event: AgentEvent): string {
  const shape = { ...(event as unknown as Record<string, unknown>) };
  delete shape["seq"];
  delete shape["ts"];
  delete shape["runId"];
  delete shape["durationMs"];
  delete shape["toolCallId"];
  // The sidecar's directory is the workspace root, which differs between a
  // recording and a replay; the content-addressed name is the stable part.
  const sidecarPath = shape["sidecarPath"];
  if (typeof sidecarPath === "string") {
    shape["sidecarPath"] = sidecarPath.split(/[\\/]/).pop() ?? "";
  }
  return JSON.stringify(shape);
}

export function reviewKey(events: readonly AgentEvent[], result: string): string {
  return stableForHash(`${events.map(eventForKey).join("\n")}\n---\n${result}`);
}

export interface RecordedReviewerOptions {
  mode: "record" | "replay";
}

export class RecordedReviewerPort implements ReviewerPort {
  constructor(
    private readonly inner: ReviewerPort,
    private readonly store: VerdictStore,
    private readonly options: RecordedReviewerOptions,
  ) {}

  async review(input: { events: readonly AgentEvent[]; result: string }, signal: AbortSignal): Promise<ReviewVerdict> {
    const key = reviewKey(input.events, input.result);
    const hit = await this.store.get(key);
    if (hit) return hit;
    if (this.options.mode === "replay") {
      throw new Error("replay_miss: no recorded verdict for this review. The review input changed; re-record.");
    }
    const verdict = await this.inner.review(input, signal);
    await this.store.put(key, verdict);
    return verdict;
  }
}