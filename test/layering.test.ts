/**
 * Decomposition test: the dependency direction is a test, not a convention.
 *
 *   app        -> adapters, runtime, core
 *   adapters   -> runtime (ports), core
 *   runtime    -> core
 *   core       -> nothing (no runtime, no adapters, no node builtins)
 *
 * Any violation fails the build. Without this, layering erodes silently.
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

async function collect(dir: string, out: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await collect(full, out);
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

interface ImportRef {
  file: string;
  layer: string;
  specifier: string;
}

function layerOf(relativePath: string): string {
  const first = relativePath.split(sep)[0];
  return first ?? "";
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const pattern = /(?:^|\n)\s*(?:import|export)[^;]*?from\s+["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (match[1]) specifiers.push(match[1]);
  }
  const sideEffect = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  while ((match = sideEffect.exec(source)) !== null) {
    if (match[1]) specifiers.push(match[1]);
  }
  return specifiers;
}

const NODE_BUILTIN = /^node:/;
const CORE_FORBIDDEN_LAYERS = ["runtime/", "adapters/", "app/"];
const RUNTIME_FORBIDDEN_LAYERS = ["adapters/", "app/"];
const ADAPTER_FORBIDDEN = [/^\.\.\/\.\.\/adapters\//, /^\.\.\/adapters\//];

test("core imports no outer layer and no node builtins", async () => {
  const root = SRC;
  const files = await collect(join(root, "core"));
  const violations: string[] = [];

  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const specifier of importSpecifiers(source)) {
      const where = relative(root, file);
      if (NODE_BUILTIN.test(specifier)) {
        violations.push(`${where}: core must not import ${specifier}`);
      }
      if (CORE_FORBIDDEN_LAYERS.some((layer) => specifier.includes(layer))) {
        violations.push(`${where}: core must not import ${specifier}`);
      }
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("runtime imports core and its own ports, never adapters", async () => {
  const root = SRC;
  const files = await collect(join(root, "runtime"));
  const violations: string[] = [];

  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const specifier of importSpecifiers(source)) {
      const where = relative(root, file);
      if (RUNTIME_FORBIDDEN_LAYERS.some((layer) => specifier.includes(layer))) {
        violations.push(`${where}: runtime must not import ${specifier}`);
      }
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("adapters do not import each other's concrete implementations", async () => {
  const root = SRC;
  const files = await collect(join(root, "adapters"));
  const violations: string[] = [];

  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const specifier of importSpecifiers(source)) {
      const where = relative(root, file);
      if (ADAPTER_FORBIDDEN.some((pattern) => pattern.test(specifier))) {
        violations.push(`${where}: adapters must not cross-import ${specifier}`);
      }
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("layer boundaries are real directories", async () => {
  const root = SRC;
  const entries = await readdir(root, { withFileTypes: true });
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  for (const required of ["core", "runtime", "adapters"]) {
    assert.ok(dirs.includes(required), `missing layer directory: ${required}`);
  }
  assert.ok(layerOf(join("core", "x.ts")) === "core");
  assert.ok(layerOf(join("runtime", "x.ts")) === "runtime");
  assert.ok(layerOf(join("adapters", "fs", "x.ts")) === "adapters");
});