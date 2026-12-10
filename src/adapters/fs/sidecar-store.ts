/** File-backed sidecar: the searchable artifact the model can read back. */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { stableStringify } from "../../core/replay-key.js";
import type { SidecarStore } from "../../runtime/ports.js";
import { hasWindowsDeviceName } from "./device-names.js";

const VOLATILE_EVENT_FIELDS = ["seq", "ts", "runId", "durationMs", "toolCallId"] as const;

/**
 * Name the file after the frozen events themselves, minus the fields that
 * differ between a recording and its replay. A timestamped name would be new
 * on every commit, and the pointer inside the checkpoint is part of the
 * messages a replay has to match byte for byte.
 */
function sidecarName(content: string): string {
  const normalized = content
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      try {
        const shape = JSON.parse(line) as Record<string, unknown>;
        for (const field of VOLATILE_EVENT_FIELDS) delete shape[field];
        return stableStringify(shape);
      } catch {
        return line;
      }
    })
    .join("\n");
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 12);
  return `history-${digest}.jsonl`;
}

export class FileSidecarStore implements SidecarStore {
  private readonly root: string;

  constructor(private readonly dir: string) {
    this.root = resolve(dir);
  }

  async write(content: string): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const path = join(this.dir, sidecarName(content));
    await writeFile(path, `${content}\n`, "utf8");
    return path;
  }

  async read(path: string): Promise<string> {
    if (process.platform === "win32" && hasWindowsDeviceName(path)) {
      throw new Error("sidecar read refused: path names a Windows device");
    }
    // Only files this store wrote may be read back. `history_recover` takes a
    // path from the model, so without this check it would be an arbitrary file
    // read primitive. `startsWith("..")` alone would also refuse a legitimate
    // in-root name like `..notes.txt`; compare whole path segments instead.
    const absolute = isAbsolute(path) ? resolve(path) : resolve(this.root, path);
    const rel = relative(this.root, absolute);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error("sidecar read refused: path is outside the history directory");
    }
    return readFile(absolute, "utf8");
  }
}