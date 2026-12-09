/** Filesystem walker for the repo map: reads sources, delegates extraction. */

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

import { buildRepoMap, mapFile, type RepoMap } from "../../core/repo-map.js";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".agent",
  "coverage",
  ".next",
  ".cache",
  "target",
  "vendor",
]);

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".rb"];
const MAX_FILE_BYTES = 200_000;
const MAX_SCAN_FILES = 1_500;

export class FileRepoMap {
  private cached: RepoMap | null = null;

  constructor(private readonly root: string) {}

  async get(refresh = false): Promise<RepoMap> {
    if (this.cached && !refresh) return this.cached;
    const files = await this.walk(this.root, []);
    this.cached = buildRepoMap(files);
    return this.cached;
  }

  private async walk(dir: string, collected: ReturnType<typeof mapFile>[]): Promise<ReturnType<typeof mapFile>[]> {
    if (collected.length >= MAX_SCAN_FILES) return collected;

    let entries: Array<{ name: string; isDirectory(): boolean }> = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return collected;
    }

    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        await this.walk(full, collected);
        continue;
      }
      if (!SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) continue;

      try {
        const info = await stat(full);
        if (info.size > MAX_FILE_BYTES) continue;
        const source = await readFile(full, "utf8");
        collected.push(mapFile(relative(this.root, full).replace(/\\/g, "/"), source));
      } catch {
        continue;
      }
    }

    return collected;
  }
}