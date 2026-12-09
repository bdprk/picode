/**
 * Concise context map read from the repository: a short AGENTS.md that tells
 * the agent where things live instead of loading the whole project.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { ProjectMapSource } from "../../runtime/ports.js";

const CANDIDATES = ["AGENTS.md", "CLAUDE.md", "README.md"];

export class FileProjectMapSource implements ProjectMapSource {
  constructor(
    private readonly cwd: string,
    private readonly maxChars = 2_500,
  ) {}

  async load(): Promise<string | undefined> {
    for (const name of CANDIDATES) {
      try {
        const text = (await readFile(join(this.cwd, name), "utf8")).trim();
        if (!text) continue;
        return text.length > this.maxChars
          ? `${text.slice(0, this.maxChars)}\n[... project map truncated; read ${name} for details]`
          : text;
      } catch {
        continue;
      }
    }
    return undefined;
  }
}