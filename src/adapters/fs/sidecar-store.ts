/** File-backed sidecar: the searchable artifact the model can read back. */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import type { SidecarStore } from "../../runtime/ports.js";

export class FileSidecarStore implements SidecarStore {
  private counter = 0;
  private readonly root: string;

  constructor(private readonly dir: string) {
    this.root = resolve(dir);
  }

  async write(content: string): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    this.counter += 1;
    const name = `history-${Date.now()}-${this.counter}.jsonl`;
    const path = join(this.dir, name);
    await writeFile(path, `${content}\n`, "utf8");
    return path;
  }

  async read(path: string): Promise<string> {
    // Only files this store wrote may be read back. `history_recover` takes a
    // path from the model, so without this check it would be an arbitrary file
    // read primitive.
    const absolute = isAbsolute(path) ? resolve(path) : resolve(this.root, path);
    if (relative(this.root, absolute).startsWith("..")) {
      throw new Error("sidecar read refused: path is outside the history directory");
    }
    return readFile(absolute, "utf8");
  }
}