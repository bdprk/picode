/**
 * Recorded tool observations, so a golden transcript is self-contained.
 *
 * Recording model decisions alone still needs the environment. Recording the
 * tool results alone is not enough either: handler tools (contract_set,
 * acceptance_run, task updates) append events that shape the next request.
 * So each recorded call stores both its Observation and the events the handler
 * appended while executing it; a replay re-appends those events and returns the
 * observation without touching the file system or a shell.
 *
 * Keys are the tool name plus a stable, key-sorted encoding of its arguments;
 * repeated identical calls in one run are numbered per occurrence
 * (`read:.../1`), so a replay answers the second identical call with the
 * second recorded observation, not the first.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { AgentEvent } from "../../core/events.js";
import type { Observation, ToolIntent } from "../../core/types.js";
import type { ToolPort } from "../../runtime/ports.js";

/** Access to the append-only log, for recording and replaying handler effects. */
export interface SideEffectSource {
  size(): number;
  since(size: number): readonly AgentEvent[];
  appendRecorded(events: readonly AgentEvent[]): Promise<void>;
}

export interface RecordedObservation {
  observation: Observation;
  /** Events the handler appended while executing this call (may be empty). */
  events: readonly AgentEvent[];
}

interface ObservationStore {
  get(key: string): Promise<RecordedObservation | null>;
  put(key: string, entry: RecordedObservation): Promise<void>;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

export function toolCallKey(name: string, args: unknown, occurrence: number): string {
  return `${name}:${stableStringify(args ?? {})}#${occurrence}`;
}

export class InMemoryObservationStore implements ObservationStore {
  private readonly byKey = new Map<string, RecordedObservation>();

  async get(key: string): Promise<RecordedObservation | null> {
    return this.byKey.get(key) ?? null;
  }

  async put(key: string, entry: RecordedObservation): Promise<void> {
    this.byKey.set(key, entry);
  }
}

export class FileObservationStore implements ObservationStore {
  private loaded: Map<string, RecordedObservation> | null = null;

  constructor(private readonly path: string) {}

  private async load(): Promise<Map<string, RecordedObservation>> {
    if (this.loaded) return this.loaded;
    const byKey = new Map<string, RecordedObservation>();
    try {
      const text = await readFile(this.path, "utf8");
      for (const line of text.split("\n")) {
        const entryLine = line.trim();
        if (!entryLine) continue;
        try {
          const entry = JSON.parse(entryLine) as { key: string; observation: Observation; events?: AgentEvent[] };
          if (entry.key && entry.observation) {
            byKey.set(entry.key, { observation: entry.observation, events: entry.events ?? [] });
          }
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

  describe(): string {
    return `${this.path} (${this.loaded?.size ?? 0} entries loaded)`;
  }

  async get(key: string): Promise<RecordedObservation | null> {
    return (await this.load()).get(key) ?? null;
  }

  async put(key: string, entry: RecordedObservation): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(
      this.path,
      `${JSON.stringify({ key, observation: entry.observation, events: entry.events })}\n`,
      { flag: "a", encoding: "utf8" },
    );
    (await this.load()).set(key, entry);
  }
}

export interface RecordedToolOptions {
  mode: "record" | "replay";
  /** Required to capture and replay handler effects (contracts, ledger, checks). */
  sideEffects?: SideEffectSource;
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
    const key = toolCallKey(intent.name, intent.arguments, occurrence);

    const hit = await this.store.get(key);
    if (hit) {
      if (hit.events.length > 0 && this.options.sideEffects) {
        await this.options.sideEffects.appendRecorded(hit.events);
      }
      return hit.observation;
    }
    if (this.options.mode === "replay") {
      throw new Error(`replay_miss: no recorded observation for tool call ${intent.name} (${key})`);
    }

    const before = this.options.sideEffects?.size() ?? 0;
    const observation = await this.inner.execute(intent, signal);
    const events = this.options.sideEffects?.since(before) ?? [];
    await this.store.put(key, { observation, events: [...events] });
    return observation;
  }
}