/**
 * Recorded command results, closing the last environment dependency.
 *
 * Tool observations make a golden deterministic, but acceptance checks, git
 * checkpoints, and the reviewer still run commands. Recording those results too
 * makes a run replayable from files alone: no provider, no seeded repository,
 * no shell.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { CommandResult, CommandRunner } from "../../runtime/ports.js";

interface CommandResultStore {
  get(key: string): Promise<CommandResult | null>;
  put(key: string, result: CommandResult): Promise<void>;
}

export class InMemoryCommandResultStore implements CommandResultStore {
  private readonly byKey = new Map<string, CommandResult>();

  async get(key: string): Promise<CommandResult | null> {
    return this.byKey.get(key) ?? null;
  }

  async put(key: string, result: CommandResult): Promise<void> {
    this.byKey.set(key, result);
  }
}

export class FileCommandResultStore implements CommandResultStore {
  private loaded: Map<string, CommandResult> | null = null;

  constructor(private readonly path: string) {}

  private async load(): Promise<Map<string, CommandResult>> {
    if (this.loaded) return this.loaded;
    const byKey = new Map<string, CommandResult>();
    try {
      const text = await readFile(this.path, "utf8");
      for (const line of text.split("\n")) {
        const entryLine = line.trim();
        if (!entryLine) continue;
        try {
          const entry = JSON.parse(entryLine) as { key: string; result: CommandResult };
          if (entry.key && entry.result) byKey.set(entry.key, entry.result);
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

  async get(key: string): Promise<CommandResult | null> {
    return (await this.load()).get(key) ?? null;
  }

  async put(key: string, result: CommandResult): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify({ key, result })}\n`, { flag: "a", encoding: "utf8" });
    (await this.load()).set(key, result);
  }
}

export interface RecordedCommandOptions {
  mode: "record" | "replay";
}

export class RecordedCommandRunner implements CommandRunner {
  private readonly occurrences = new Map<string, number>();

  constructor(
    private readonly inner: CommandRunner,
    private readonly store: CommandResultStore,
    private readonly options: RecordedCommandOptions,
  ) {}

  async run(command: string, signal: AbortSignal): Promise<CommandResult> {
    const seen = (this.occurrences.get(command) ?? 0) + 1;
    this.occurrences.set(command, seen);
    const key = `${command}#${seen}`;

    const hit = await this.store.get(key);
    if (hit) return hit;
    if (this.options.mode === "replay") {
      throw new Error(`replay_miss: no recorded result for command ${JSON.stringify(command)}`);
    }
    const result = await this.inner.run(command, signal);
    await this.store.put(key, result);
    return result;
  }
}