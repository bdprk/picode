/** File-backed lessons store, one file per repository. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { LessonsStore, Lesson } from "../../core/lessons.js";

export class FileLessonsStore implements LessonsStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<Lesson[]> {
    try {
      const text = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(text) as { lessons?: Lesson[] };
      return Array.isArray(parsed.lessons) ? parsed.lessons : [];
    } catch {
      return [];
    }
  }

  async save(lessons: Lesson[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, `${JSON.stringify({ lessons }, null, 2)}
`, "utf8");
  }
}
