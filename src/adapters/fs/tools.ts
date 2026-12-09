/**
 * Real repository tools: the operations a coding agent actually performs.
 * Every path is resolved inside the workspace root; anything escaping it is
 * refused rather than followed.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { Observation, ToolIntent } from "../../core/types.js";
import type { CommandRunner, ToolPort } from "../../runtime/ports.js";

export interface WorkspaceToolsOptions {
  root: string;
  runner: CommandRunner;
  /** Refuse reads/writes above this many bytes to protect the context. */
  maxReadBytes?: number;
}

/** Workspace-scoped existence check, for acceptance `file exists` criteria. */
export function workspacePathChecker(root: string): (rawPath: string) => { ok: boolean; detail: string } {
  return (rawPath: string) => {
    const absolute = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
    const relativePath = relative(resolve(root), absolute);
    if (relativePath.startsWith("..")) {
      return { ok: false, detail: `escapes the workspace: ${rawPath}` };
    }
    return existsSync(absolute)
      ? { ok: true, detail: `${rawPath} exists` }
      : { ok: false, detail: `${rawPath} is missing` };
  };
}

const ok = (name: string, output: string): Observation => ({ name, ok: true, output });
const fail = (name: string, output: string, errorCode = "E_TOOL"): Observation => ({
  name,
  ok: false,
  errorCode,
  output,
});

export class WorkspaceTools implements ToolPort {
  private readonly root: string;
  private readonly maxReadBytes: number;

  constructor(private readonly options: WorkspaceToolsOptions) {
    this.root = resolve(options.root);
    this.maxReadBytes = options.maxReadBytes ?? 400_000;
  }

  /** Resolve a tool path and refuse anything outside the workspace. */
  private resolveInside(path: string): { ok: true; absolute: string; relative: string } | { ok: false; reason: string } {
    const absolute = isAbsolute(path) ? resolve(path) : resolve(this.root, path);
    const rel = relative(this.root, absolute);
    if (rel.startsWith("..") || (rel !== "" && rel.includes(`..${sep}`))) {
      return { ok: false, reason: `path escapes the workspace: ${path}` };
    }
    return { ok: true, absolute, relative: rel || "." };
  }

  async execute(intent: ToolIntent, signal: AbortSignal): Promise<Observation> {
    const rawPath = typeof intent.arguments["path"] === "string" ? intent.arguments["path"] : "";

    switch (intent.name) {
      case "read":
        return this.read(intent.name, rawPath);
      case "write":
        return this.write(intent.name, rawPath, String(intent.arguments["content"] ?? ""));
      case "edit":
        return this.edit(
          intent.name,
          rawPath,
          String(intent.arguments["oldText"] ?? intent.arguments["old"] ?? ""),
          String(intent.arguments["newText"] ?? intent.arguments["new"] ?? ""),
        );
      case "ls":
        return this.list(intent.name, rawPath);
      case "bash": {
        const command = typeof intent.arguments["command"] === "string" ? intent.arguments["command"] : "";
        if (!command) return fail(intent.name, "bash requires a command");
        const result = await this.options.runner.run(command, signal);
        return {
          name: intent.name,
          ok: result.ok,
          ...(result.ok ? {} : { errorCode: "E_COMMAND" }),
          output: result.output || `exit ${result.exitCode ?? "unknown"}`,
        };
      }
      default:
        return fail(intent.name, `unknown tool: ${intent.name}`, "E_UNKNOWN_TOOL");
    }
  }

  private async read(name: string, path: string): Promise<Observation> {
    const resolved = this.resolveInside(path);
    if (!resolved.ok) return fail(name, resolved.reason, "E_PATH");
    try {
      const info = await stat(resolved.absolute);
      if (info.size > this.maxReadBytes) {
        return fail(name, `${resolved.relative} is ${info.size} bytes, above the ${this.maxReadBytes} read limit`, "E_TOO_LARGE");
      }
      const text = await readFile(resolved.absolute, "utf8");
      return ok(name, text);
    } catch {
      return fail(name, `cannot read ${resolved.relative}`, "E_NOT_FOUND");
    }
  }

  private async write(name: string, path: string, content: string): Promise<Observation> {
    const resolved = this.resolveInside(path);
    if (!resolved.ok) return fail(name, resolved.reason, "E_PATH");
    await mkdir(dirname(resolved.absolute), { recursive: true });
    await writeFile(resolved.absolute, content, "utf8");
    return ok(name, `wrote ${content.length} chars to ${resolved.relative}`);
  }

  private async edit(name: string, path: string, oldText: string, newText: string): Promise<Observation> {
    if (!oldText) return fail(name, "edit requires oldText", "E_ARGS");
    const resolved = this.resolveInside(path);
    if (!resolved.ok) return fail(name, resolved.reason, "E_PATH");

    let current: string;
    try {
      current = await readFile(resolved.absolute, "utf8");
    } catch {
      return fail(name, `cannot read ${resolved.relative}`, "E_NOT_FOUND");
    }

    const at = current.indexOf(oldText);
    if (at < 0) {
      return fail(name, `oldText not found in ${resolved.relative}`, "E_NO_MATCH");
    }
    if (current.indexOf(oldText, at + 1) >= 0) {
      return fail(name, `oldText appears more than once in ${resolved.relative}; provide more context`, "E_AMBIGUOUS");
    }

    const next = `${current.slice(0, at)}${newText}${current.slice(at + oldText.length)}`;
    await writeFile(resolved.absolute, next, "utf8");
    return ok(name, `edited ${resolved.relative}: replaced ${oldText.length} chars with ${newText.length}`);
  }

  private async list(name: string, path: string): Promise<Observation> {
    const resolved = this.resolveInside(path || ".");
    if (!resolved.ok) return fail(name, resolved.reason, "E_PATH");
    try {
      const entries = await readdir(resolved.absolute, { withFileTypes: true });
      const lines = entries
        .filter((entry) => entry.name !== "node_modules" && entry.name !== ".git")
        .map((entry) => `${entry.isDirectory() ? "d" : "-"} ${join(resolved.relative, entry.name)}`)
        .sort();
      return ok(name, lines.join("\n") || "(empty)");
    } catch {
      return fail(name, `cannot list ${resolved.relative}`, "E_NOT_FOUND");
    }
  }
}