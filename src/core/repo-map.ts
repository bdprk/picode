import { compareCodeUnits } from "./replay-key.js";

/**
 * Repo map: a concise index of a codebase, so the agent locates a symbol
 * instead of reading every file that mentions it.
 *
 * Pure extraction: no filesystem, no glob. A walker adapter supplies files;
 * this module turns contents into a map. That keeps it testable and lets the
 * same extractor run over a virtual tree in tests.
 *
 * What it captures, per file:
 *   - exported names (the public surface)
 *   - imported modules (who depends on whom)
 *   - top-level declarations (functions, classes, interfaces) with line numbers
 *
 * Deliberately no embeddings: grep plus this index beats a vector store for
 * code, and it is exact rather than approximate.
 */

export interface FileMap {
  path: string;
  /** Exported names, e.g. `add`, `runAgent`. */
  exports: string[];
  /** Modules this file imports, as recorded in the source. */
  imports: string[];
  /** Top-level declarations: name + line. */
  symbols: Array<{ name: string; kind: "function" | "class" | "interface" | "type"; line: number }>;
  /** One-line purpose guess from the first doc comment, if any. */
  summary?: string;
}

export interface RepoMap {
  files: FileMap[];
  /** Module -> modules it imports, for reverse lookup. */
  deps: Record<string, string[]>;
  /** Module -> modules that import it. */
  usedBy: Record<string, string[]>;
}

const MAX_FILES = 400;
const MAX_IMPORTS_PER_FILE = 12;

/**
 * Extract one file's map. Deterministic and dependency-free; a file that cannot
 * be parsed yields an empty map rather than throwing, because one odd file must
 * never break the whole index.
 */
export function mapFile(path: string, source: string): FileMap {
  const lines = source.split("\n");
  const exports: string[] = [];
  const imports: string[] = [];
  const symbols: FileMap["symbols"] = [];

  // Skip obvious non-source files; the walker already filtered, but be safe.
  if (path.endsWith(".md") && !path.endsWith("README.md")) {
    return { path, exports, imports, symbols };
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    // Imports: keep the module specifier only, deduplicated, bounded.
    const importMatch = /(?:^|\n)\s*(?:import|require)\s+[^'"]*['"]([^'"]+)['"]/.exec(line);
    if (importMatch?.[1] && imports.length < MAX_IMPORTS_PER_FILE) {
      const specifier = importMatch[1] ?? "";
      if (specifier && !imports.includes(specifier)) imports.push(specifier);
    }

    // Exports: `export function foo`, `export const foo`, `exports.foo =`.
    const exportFunction = /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(line);
    const exportConst = /export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line);
    const exportClass = /export\s+class\s+([A-Za-z_$][\w$]*)/.exec(line);
    // `export default function main()` / `export default class Svc` name the
    // declaration; `export default identifier` names the binding. Check the
    // declaration form first, or the keyword itself is captured as the name.
    const exportDefaultNamed =
      /export\s+default\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/.exec(line);
    const exportDefaultIdent =
      /export\s+default\s+([A-Za-z_$][\w$]*)\s*$/.exec(line);
    const cjsExport = /exports\.([A-Za-z_$][\w$]*)\s*=/.exec(line);

    const exportedName =
      exportFunction?.[1] ??
      exportConst?.[1] ??
      exportClass?.[1] ??
      exportDefaultNamed?.[1] ??
      exportDefaultIdent?.[1] ??
      cjsExport?.[1];
    if (exportedName && !exports.includes(exportedName)) exports.push(exportedName);

    // Symbols are for navigation, so only top-level (column 0) declarations.
    const isTopLevel =
      /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(function|class|interface|type)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (isTopLevel) {
      const kind = isTopLevel[1] ?? "";
      const name = isTopLevel[2] ?? "";
      if (name && !symbols.some((symbol) => symbol.name === name)) {
        symbols.push({
          name,
          kind: kind as FileMap["symbols"][number]["kind"],
          line: i + 1,
        });
      }
    }
  }

  const summary = firstDocComment(lines);

  return { path, exports, imports, symbols, ...(summary ? { summary } : {}) };
}

/** First `/** ... *\/` comment above the first declaration: a purpose hint. */
function firstDocComment(lines: readonly string[]): string | undefined {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*\/\*\*/.test(line)) {
      const block: string[] = [];
      for (let j = i; j < lines.length && j < i + 6; j++) {
        const text = (lines[j] ?? "").replace(/^\s*\/\*\*?/, "").replace(/\*\/$/, "").trim();
        if (text) block.push(text);
        if (/\*\//.test(lines[j] ?? "")) break;
      }
      const joined = block.join(" ").replace(/\s+/g, " ").trim();
      if (joined.length > 8 && joined.length < 140) return joined;
      return undefined;
    }
    if (/^(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var)\s+/.test(line)) {
      return undefined;
    }
  }
  return undefined;
}

/** Merge many file maps into one index. Deterministic ordering. */
export function buildRepoMap(files: readonly FileMap[]): RepoMap {
  const sorted = [...files].sort((a, b) => compareCodeUnits(a.path, b.path));
  const deps: Record<string, string[]> = {};
  const usedBy: Record<string, string[]> = {};

  for (const file of sorted) {
    deps[file.path] = file.imports;
    for (const imported of file.imports) {
      const list = usedBy[imported] ?? [];
      if (!list.includes(file.path)) list.push(file.path);
      usedBy[imported] = list;
    }
  }

  return { files: sorted.slice(0, MAX_FILES), deps, usedBy };
}

/** Search the map for a symbol, returning where it lives. */
export function findSymbol(map: RepoMap, name: string): Array<{ path: string; line: number; kind: string }> {
  const hits: Array<{ path: string; line: number; kind: string }> = [];
  for (const file of map.files) {
    for (const symbol of file.symbols) {
      if (symbol.name === name) hits.push({ path: file.path, line: symbol.line, kind: symbol.kind });
    }
    if (file.exports.includes(name)) {
      const already = hits.some((hit) => hit.path === file.path);
      if (!already) hits.push({ path: file.path, line: 0, kind: "export" });
    }
  }
  return hits;
}

/** Who imports a module: the reverse of deps, useful for refactors. */
export function whoImports(map: RepoMap, module: string): string[] {
  return map.usedBy[module] ?? [];
}

/** Compact text form: paths with exports and symbols, one line each. */
export function renderRepoMap(map: RepoMap, maxFiles = 120): string {
  if (map.files.length === 0) return "(no source files indexed)";
  const lines: string[] = ["[REPO MAP]"];
  for (const file of map.files.slice(0, maxFiles)) {
    const parts: string[] = [file.path];
    if (file.exports.length > 0) parts.push(`exports: ${file.exports.slice(0, 8).join(", ")}`);
    if (file.symbols.length > 0) {
      parts.push(
        `symbols: ${file.symbols.slice(0, 6).map((symbol) => `${symbol.name}@${symbol.line}`).join(", ")}`,
      );
    }
    if (file.summary) parts.push(`- ${file.summary}`);
    lines.push(parts.join("  |  "));
  }
  if (map.files.length > maxFiles) {
    lines.push(`[... ${map.files.length - maxFiles} more files omitted; narrow the repo_map query ...]`);
  }
  return lines.join("\n");
}

/** Render only what a query needs: one file, or one symbol. */
export function renderRepoMapQuery(map: RepoMap, query: string): string {
  const q = query.trim();
  if (!q) return renderRepoMap(map);

  const symbolHits = findSymbol(map, q);
  if (symbolHits.length > 0) {
    return [
      `[REPO MAP: ${q}]`,
      ...symbolHits.map(
        (hit) => `- ${hit.path}:${hit.line} (${hit.kind})${hit.kind === "export" ? "" : ""}`,
      ),
    ].join("\n");
  }

  const file = map.files.find((candidate) => candidate.path.endsWith(q) || candidate.path.includes(q));
  if (file) {
    return [
      `[REPO MAP: ${file.path}]`,
      `exports: ${file.exports.join(", ") || "(none)"}`,
      `imports: ${file.imports.join(", ") || "(none)"}`,
      `symbols: ${file.symbols.map((symbol) => `${symbol.name}@${symbol.line}`).join(", ") || "(none)"}`,
      ...(file.summary ? [`- ${file.summary}`] : []),
    ].join("\n");
  }

  return `no match for ${q}; try a path fragment or a symbol name`;
}