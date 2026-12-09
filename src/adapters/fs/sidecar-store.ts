/** File-backed sidecar: the searchable artifact the model can read back. */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { SidecarStore } from "../../runtime/ports.js";

export class FileSidecarStore implements SidecarStore {
  private counter = 0;

  constructor(private readonly dir: string) {}

  async write(content: string): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    this.counter += 1;
    const name = `history-${Date.now()}-${this.counter}.jsonl`;
    const path = join(this.dir, name);
    await writeFile(path, `${content}\n`, "utf8");
    return path;
  }

  async read(path: string): Promise<string> {
    return readFile(path, "utf8");
  }
}