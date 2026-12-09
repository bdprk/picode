/**
 * Recorded tool observations, so a golden transcript is self-contained.
 *
 * A model recording alone still needs the environment: the repo files, a git
 * state, a shell. Recording the tool results as well makes a run replayable
 * from files on disk, with no provider, no repository seeding and no shell.
 *
 * Keys are the tool name plus a stable, key-sorted encoding of its arguments;
 * repeated identical calls in one run are numbered per occurrence
 * (`read:.../1`), so a replay answers the second identical call with the
 * second recorded observation, not the first.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { Observation, ToolIntent } from "../../core/types.js";
import type { ToolPort } from "../../runtime/ports.js";

interface ObservationStore {
  get(key: string): Promise<Observation | null>;
  put(key: string, observation: Observation): Promise<void>;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

export function toolKey(intent: ToolIntent, occurrence: number): string {
  const args = stableStringify(intent.arguments ?? {});
  return `${intent.name}:${args}#${occurrence}`;
}

export class InMemoryObservationStore implements ObservationStore {
  private readonly byKey = new Map<string, Observation>();

  async get(key: string): Promise<Observation | null> {
    return this.byKey.get(key) ?? null;
  }

  async put(key: string, observation: Observation): Promise<void> {
    this.byKey.set(key, observation);
  }
}

export class FileObservationStore implements ObservationStore {
  private loaded: Map<string, Observation> | null = null;

  constructor(private readonly path: string) {}

  private async load(): Promise<Map<string, Observation>> {
    if (this.loaded) return this.loaded;
    const byKey = new Map<string, Observation>();
    try {
      const text = await readFile(this.path, "utf8");
      for (const line of text.split("\n")) {
        const entryLine = line.trim();
        if (!entryLine) continue;
        try {
          const entry = JSON.parse(entryLine) as { key: string; observation: Observation };
          if (entry.key && entry.observation) byKey.set(entry.key, entry.observation);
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

  async get(key: string): Promise<Observation | null> {
    return (await this.load()).get(key) ?? null;
  }

  async put(key: string, observation: Observation): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify({ key, observation })}\n`, { flag: "a", encoding: "utf8" });
    (await this.load()).set(key, observation);
  }
}

export interface RecordedToolOptions {
  mode: "record" | "replay";
}

export class RecordedToolPort implements ToolPort {
  private readonly occurrences = new Map<string, number>();

  constructor(
    private readonly inner: ToolPort,
    private readonly store: ObservationStore,
    private readonly options: RecordedToolOptions,
  ) {}

  async execute(intent: ToolIntent, signal: AbortSignal): Promise<Observation> {
    const base = `${intent.name}:${stableStringify(intent.arguments ?? {})}`;
    const seen = this.occurrences.get(base) ?? 0;
    const occurrence = seen + 1;
    this.occurrences.set(base, occurrence);
    const key = `${base}#${occurrence}`;

    const hit = await this.store.get(key);
    if (hit) return hit;
    if (this.options.mode === "replay") {
      throw new Error(`replay_miss: no recorded observation for tool call ${intent.name} (${key})`);
    }
    const observation = await this.inner.execute(intent, signal);
    await this.store.put(key, observation);
    return observation;
  }
}