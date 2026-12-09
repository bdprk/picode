import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildRepoMap,
  findSymbol,
  mapFile,
  renderRepoMap,
  renderRepoMapQuery,
  whoImports,
} from "../src/core/repo-map.js";

const source = `/**
 * Agent loop. Compaction checks run automatically after every turn.
 */
import { runAgent } from "./loop.js";
import type { Task } from "../core/types.js";

export function execute(task: Task): void {
  runAgent(task);
}

export class Runtime {
  run(): void {}
}

interface Options {
  fast: boolean;
}

type Result = string;
`;

test("extracts exports, imports, and top-level symbols with line numbers", () => {
  const file = mapFile("src/runtime/loop.ts", source);
  assert.deepEqual(file.exports, ["execute", "Runtime"]);
  assert.deepEqual(file.imports, ["./loop.js", "../core/types.js"]);
  const names = file.symbols.map((symbol) => symbol.name);
  assert.deepEqual(names, ["execute", "Runtime", "Options", "Result"]);
  assert.equal(file.symbols[0]?.line, 7);
  assert.equal(file.symbols[0]?.kind, "function");
});

test("captures a doc comment as a one-line summary", () => {
  const file = mapFile("a.ts", source);
  assert.ok(file.summary?.includes("Compaction checks run"));
});

test("commonjs exports are recognised", () => {
  const file = mapFile("math.cjs", "exports.add = function (a, b) { return a + b; };\n");
  assert.ok(file.exports.includes("add"));
});

test("a malformed or empty file yields an empty map instead of throwing", () => {
  const file = mapFile("x.ts", "");
  assert.deepEqual(file.exports, []);
  assert.deepEqual(file.symbols, []);
});

test("building the map records forward and reverse dependencies", () => {
  const a = mapFile("a.ts", 'import { b } from "./b.js";\nexport const a = 1;\n');
  const b = mapFile("b.ts", "export const b = 2;\n");
  const map = buildRepoMap([a, b]);

  assert.deepEqual(map.deps["a.ts"], ["./b.js"]);
  assert.deepEqual(whoImports(map, "./b.js"), ["a.ts"]);
});

test("symbol lookup returns file and line", () => {
  const map = buildRepoMap([mapFile("src/runtime/loop.ts", source)]);
  const hits = findSymbol(map, "Runtime");
  assert.equal(hits[0]?.path, "src/runtime/loop.ts");
  assert.equal(hits[0]?.line, 11);
});

test("rendered map stays compact and lists exports", () => {
  const map = buildRepoMap([mapFile("src/runtime/loop.ts", source)]);
  const text = renderRepoMap(map);
  assert.ok(text.startsWith("[REPO MAP]"));
  assert.ok(text.includes("src/runtime/loop.ts"));
  assert.ok(text.includes("execute"));
  assert.ok(text.includes("Runtime@11"));
});

test("a query narrows to one symbol or one file", () => {
  const map = buildRepoMap([
    mapFile("src/runtime/loop.ts", source),
    mapFile("src/core/types.ts", "export interface Task { id: string }\n"),
  ]);

  const symbol = renderRepoMapQuery(map, "Task");
  assert.ok(symbol.includes("[REPO MAP: Task]"));

  const file = renderRepoMapQuery(map, "loop.ts");
  assert.ok(file.includes("exports:"));

  assert.ok(renderRepoMapQuery(map, "nothing-here").includes("no match"));
});

test("the map is bounded and sorted, so it is cache-stable", () => {
  const many = Array.from({ length: 10 }, (_, i) =>
    mapFile(`z${String(9 - i).padStart(2, "0")}.ts`, `export const v${i} = ${i};\n`),
  );
  const first = buildRepoMap(many);
  const second = buildRepoMap([...many].reverse());
  assert.deepEqual(
    first.files.map((file) => file.path),
    second.files.map((file) => file.path),
    "input order must not change the map",
  );
});
test("markdown files are not parsed as code", () => {
  const file = mapFile("docs/notes.md", "export function fake() {}\n");
  assert.deepEqual(file.exports, []);
  assert.deepEqual(file.symbols, []);
});

test("a file without a doc comment has no summary", () => {
  const file = mapFile("a.ts", "export const x = 1;\n");
  assert.equal(file.summary, undefined);
});

test("a summary is not taken from an unrelated later comment", () => {
  const file = mapFile("a.ts", "const x = 1;\n/** later comment */\nexport const y = 2;\n");
  assert.equal(file.summary, undefined);
});

test("renderRepoMap bounds the number of listed files", () => {
  const many = Array.from({ length: 5 }, (_, i) => mapFile(`f${i}.ts`, `export const v${i} = ${i};\n`));
  const text = renderRepoMap(buildRepoMap(many), 2);
  assert.ok(text.includes("more files omitted"));
});

test("class, interface, type and default exports are all recognised", () => {
  const file = mapFile(
    "a.ts",
    "export default function main() {}\nexport class Service {}\ninterface Opts { x: number }\ntype Alias = string;\n",
  );
  assert.ok(file.exports.includes("main"));
  assert.ok(file.exports.includes("Service"));
  assert.deepEqual(file.symbols.map((s) => `${s.name}:${s.kind}`), [
    "main:function",
    "Service:class",
    "Opts:interface",
    "Alias:type",
  ]);
});

test("duplicate imports are collapsed and the count is bounded", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `import { x${i} } from "./m${i}.js";`);
  lines.push('import { y } from "./m0.js";');
  const file = mapFile("a.ts", lines.join("\n"));
  assert.ok(file.imports.length <= 12);
  assert.equal(new Set(file.imports).size, file.imports.length);
});

test("symbol lookup falls back to an export-only match", () => {
  const map = buildRepoMap([mapFile("a.ts", "export const onlyExported = 1;\n")]);
  const hits = findSymbol(map, "onlyExported");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.line, 0);
  assert.equal(hits[0]?.kind, "export");
});

test("whoImports returns an empty list for an unknown module", () => {
  const map = buildRepoMap([mapFile("a.ts", "export const a = 1;\n")]);
  assert.deepEqual(whoImports(map, "./nothing.js"), []);
});

test("an empty repo renders a clear message", () => {
  const text = renderRepoMap(buildRepoMap([]));
  assert.ok(text.includes("no source files indexed"));
});
