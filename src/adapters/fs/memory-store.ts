/** JSON-file memory store. Plan, tasks, and progress survive restarts. */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { emptyMemory, type MemoryState } from "../../core/memory.js";
import type { MemoryStore } from "../../runtime/ports.js";

export { emptyMemory };

export class FileMemoryStore implements MemoryStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<MemoryState> {
    try {
      const text = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(text) as Partial<MemoryState>;
      return {
        plan: typeof parsed.plan === "string" ? parsed.plan : "",
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
        notes: Array.isArray(parsed.notes) ? parsed.notes : [],
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return emptyMemory();
    }
  }

  async save(state: MemoryState): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, `${JSON.stringify({ ...state, updatedAt: Date.now() }, null, 2)}\n`, "utf8");
  }
}