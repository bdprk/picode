/**
 * Real repository tools: the operations a coding agent actually performs.
 * Every path is resolved inside the workspace root; anything escaping it is
 * refused rather than followed.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { Observation, ToolIntent } from "../../core/types.js";
import { locateSymbolBlock } from "../../core/symbol-edit.js";
import type { CommandRunner, ToolPort } from "../../runtime/ports.js";
import { hasWindowsDeviceName } from "./device-names.js";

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

const SOURCES = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".rb", ".md", ".json", ".yml", ".yaml"];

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
    if (process.platform === "win32" && hasWindowsDeviceName(path)) {
      return { ok: false, reason: `refusing a Windows device name: ${path}` };
    }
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
        return this.read(
          intent.name,
          rawPath,
          typeof intent.arguments["offset"] === "number" ? (intent.arguments["offset"] as number) : undefined,
          typeof intent.arguments["limit"] === "number" ? (intent.arguments["limit"] as number) : undefined,
        );
      case "write":
        return this.write(intent.name, rawPath, String(intent.arguments["content"] ?? ""));
      case "edit":
        return this.edit(
          intent.name,
          rawPath,
          String(intent.arguments["oldText"] ?? intent.arguments["old"] ?? ""),
          String(intent.arguments["newText"] ?? intent.arguments["new"] ?? ""),
          String(intent.arguments["symbol"] ?? ""),
        );
      case "ls":
        return this.list(intent.name, rawPath);
      case "grep":
        return this.grep(
          intent.name,
          String(intent.arguments["pattern"] ?? ""),
          rawPath || ".",
          typeof intent.arguments["maxResults"] === "number" ? (intent.arguments["maxResults"] as number) : 60,
        );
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

  private async read(
    name: string,
    path: string,
    offset?: number,
    limit?: number,
  ): Promise<Observation> {
    const resolved = this.resolveInside(path);
    if (!resolved.ok) return fail(name, resolved.reason, "E_PATH");
    try {
      const info = await stat(resolved.absolute);
      if (info.size > this.maxReadBytes) {
        return fail(name, `${resolved.relative} is ${info.size} bytes, above the ${this.maxReadBytes} read limit`, "E_TOO_LARGE");
      }
      const text = await readFile(resolved.absolute, "utf8");

      // Line-ranged reads keep large files affordable: read a window, not the
      // whole thing, when only one function or section is relevant.
      if (offset === undefined && limit === undefined) return ok(name, text);
      const lines = text.split(String.fromCharCode(10));
      const start = Math.max(0, (offset ?? 1) - 1);
      const end = limit !== undefined ? Math.min(lines.length, start + Math.max(0, limit)) : lines.length;
      const slice = lines.slice(start, end);
      return ok(
        name,
        `[lines ${start + 1}-${end} of ${lines.length}]` + String.fromCharCode(10) + slice.join(String.fromCharCode(10)),
      );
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

  private async edit(
    name: string,
    path: string,
    oldText: string,
    newText: string,
    symbol = "",
  ): Promise<Observation> {
    if (!oldText && !symbol) return fail(name, "edit requires oldText or symbol", "E_ARGS");
    const resolved = this.resolveInside(path);
    if (!resolved.ok) return fail(name, resolved.reason, "E_PATH");

    let current: string;
    try {
      current = await readFile(resolved.absolute, "utf8");
    } catch {
      return fail(name, `cannot read ${resolved.relative}`, "E_NOT_FOUND");
    }

    // Symbol-aware edit: the block is located in the source, so the model does
    // not have to reproduce its indentation or its exact outgoing text.
    if (!oldText && symbol) {
      const located = locateSymbolBlock(current, symbol);
      if (located === "ambiguous") {
        return fail(name, `symbol ${symbol} appears more than once in ${resolved.relative}`, "E_AMBIGUOUS");
      }
      if (!located) {
        return fail(name, `symbol ${symbol} not found in ${resolved.relative}`, "E_NO_MATCH");
      }
      const next = `${current.slice(0, located.start)}${newText}${current.slice(located.end)}`;
      await writeFile(resolved.absolute, next, "utf8");
      return ok(name, `edited ${resolved.relative}: replaced block of ${symbol} (${located.end - located.start} chars)`);
    }

    // Line endings: a file written on Windows has CRLF, while the model usually
    // sends LF. Try the exact match first, then retry with both sides normalised.
    let base = current;
    let needle = oldText;
    let at = base.indexOf(needle);
    if (at < 0) {
      base = current.replace(/\r\n/g, "\n");
      needle = oldText.replace(/\r\n/g, "\n");
      at = base.indexOf(needle);
    }
    if (at < 0) {
      // The model often reproduces a block with the wrong indentation depth or
      // trailing spaces. Match line-by-line on trimmed text, but only when the
      // range is unique; then replace the original lines exactly.
      const fuzzy = locateByLines(base, needle);
      if (fuzzy === "ambiguous") {
        return fail(name, `oldText appears more than once in ${resolved.relative}; provide more context`, "E_AMBIGUOUS");
      }
      if (fuzzy) {
        at = fuzzy.start;
        needle = base.slice(fuzzy.start, fuzzy.end);
      }
    }
    if (at < 0) {
      return fail(name, `oldText not found in ${resolved.relative}`, "E_NO_MATCH");
    }
    if (base.indexOf(needle, at + 1) >= 0) {
      return fail(name, `oldText appears more than once in ${resolved.relative}; provide more context`, "E_AMBIGUOUS");
    }

    const next = `${base.slice(0, at)}${newText}${base.slice(at + needle.length)}`;
    await writeFile(resolved.absolute, next, "utf8");
    return ok(name, `edited ${resolved.relative}: replaced ${oldText.length} chars with ${newText.length}`);
  }

  /**
   * Content search. This is the working tool for "where is this used": the repo
   * map finds a symbol, grep finds the call site. Results are bounded so a broad
   * pattern cannot flood the context.
   */
  private async grep(name: string, pattern: string, path: string, maxResults: number): Promise<Observation> {
    if (!pattern) return fail(name, "grep requires a pattern", "E_ARGS");
    const resolved = this.resolveInside(path);
    if (!resolved.ok) return fail(name, resolved.reason, "E_PATH");

    let matcher: RegExp;
    try {
      matcher = new RegExp(pattern, "i");
    } catch {
      return fail(name, `invalid pattern: ${pattern}`, "E_ARGS");
    }

    const results: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      if (results.length >= maxResults) return;
      let entries: Array<{ name: string; isDirectory(): boolean }> = [];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= maxResults) return;
        if (entry.isDirectory()) {
          if (["node_modules", ".git", "dist", ".agent", "coverage"].includes(entry.name)) continue;
          await walk(join(dir, entry.name));
          continue;
        }
        if (!SOURCES.some((extension) => entry.name.endsWith(extension))) continue;
        const full = join(dir, entry.name);
        try {
          const info = await stat(full);
          if (info.size > 400_000) continue;
          const text = await readFile(full, "utf8");
          const lines = text.split(String.fromCharCode(10));
          for (let i = 0; i < lines.length && results.length < maxResults; i++) {
            const line = lines[i] ?? "";
            if (matcher.test(line)) {
              results.push(`${relative(this.root, full).split(String.fromCharCode(92)).join("/")}:${i + 1}: ${line.trim().slice(0, 200)}`);
            }
          }
        } catch {
          continue;
        }
      }
    };

    await walk(resolved.absolute);
    if (results.length === 0) return ok(name, `no matches for ${pattern}`);
    const summary = `${results.length}${results.length >= maxResults ? "+" : ""} match(es):`;
    return ok(name, [summary, ...results].join(String.fromCharCode(10)));
  }

  private async list(name: string, path: string): Promise<Observation> {
    const resolved = this.resolveInside(path || ".");
    if (!resolved.ok) return fail(name, resolved.reason, "E_PATH");
    try {
      const entries = await readdir(resolved.absolute, { withFileTypes: true });
      const lines = entries
        .filter((entry) => !["node_modules", ".git", ".agent"].includes(entry.name))
        .map((entry) => `${entry.isDirectory() ? "d" : "-"} ${join(resolved.relative, entry.name)}`)
        .sort();
      return ok(name, lines.join("\n") || "(empty)");
    } catch {
      return fail(name, `cannot list ${resolved.relative}`, "E_NOT_FOUND");
    }
  }
}
/**
 * Locate a block by line content, ignoring indentation and surrounding
 * whitespace on each line. Returns the byte range to replace, "ambiguous" when
 * more than one range matches, or null when there is no match.
 */
function locateByLines(base: string, needle: string): { start: number; end: number } | "ambiguous" | null {
  const baseLines = base.split("\n");
  const wanted = needle
    .split("\n")
    .map((line) => line.trim())
    .filter((line, index, all) => !(line === "" && index === all.length - 1));
  if (wanted.length === 0) return null;

  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of baseLines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }

  const hits: Array<{ start: number; end: number }> = [];
  for (let i = 0; i + wanted.length <= baseLines.length; i++) {
    let match = true;
    for (let j = 0; j < wanted.length; j++) {
      if (baseLines[i + j]!.trim() !== wanted[j]) {
        match = false;
        break;
      }
    }
    if (!match) continue;
    const last = i + wanted.length - 1;
    hits.push({ start: lineStarts[i]!, end: lineStarts[last]! + baseLines[last]!.length });
  }

  if (hits.length === 0) return null;
  if (hits.length > 1) return "ambiguous";
  return hits[0]!;
}
