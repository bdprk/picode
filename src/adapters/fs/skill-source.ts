/**
 * Skills from the filesystem: only name + description stay in context, the
 * body loads on demand through skill_load.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { parseFrontmatter, type SkillMeta } from "../../core/skills.js";
import { compareCodeUnits } from "../../core/replay-key.js";
import type { SkillSource } from "../../runtime/ports.js";

export class FileSkillSource implements SkillSource {
  constructor(
    private readonly dir: string,
    private readonly maxBodyChars = 12_000,
  ) {}

  async list(): Promise<readonly SkillMeta[]> {
    let entries: string[] = [];
    try {
      entries = await readdir(this.dir);
    } catch {
      return [];
    }

    const metas: SkillMeta[] = [];
    for (const entry of entries) {
      const dir = join(this.dir, entry);
      try {
        const text = await readFile(join(dir, "SKILL.md"), "utf8");
        const front = parseFrontmatter(text);
        metas.push({
          name: front.name ?? entry,
          description: front.description ?? "(no description)",
          dir,
        });
      } catch {
        continue;
      }
    }
    return metas.sort((a, b) => compareCodeUnits(a.name, b.name));
  }

  async body(meta: SkillMeta): Promise<string> {
    const text = await readFile(join(meta.dir, "SKILL.md"), "utf8");
    return text.length > this.maxBodyChars
      ? `${text.slice(0, this.maxBodyChars)}\n[... skill truncated]`
      : text;
  }
}