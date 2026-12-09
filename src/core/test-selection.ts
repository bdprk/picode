/**
 * Targeted test selection.
 *
 * Running the whole suite after every edit is what makes long coding tasks slow
 * and expensive. Given the files a change touched and a repository map, pick the
 * tests that can actually observe the change:
 *
 *   1. a test file whose path matches the changed file's stem
 *      (`loop.ts` -> `loop.test.ts`, `test/loop.test.ts`)
 *   2. a test file that imports the changed file (direct)
 *   3. a test file that imports a module which imports the changed file (one hop)
 *
 * Everything else can wait for the phase-end full run. This is a heuristic, so
 * the full suite still gates completion: targeted selection only shortens the
 * loop, it never replaces the proof.
 */

import type { RepoMap } from "./repo-map.js";

export interface TestPlan {
  /** Ordered: direct matches first, then one hop. */
  files: string[];
  /** Files that had no matching test and therefore need the full suite. */
  uncovered: string[];
  /** Suggested command fragments, for the model to adapt to the repo. */
  commands: string[];
}

const TEST_PATTERN = /(?:^|[/\\])(?:test|tests|__tests__)[/\\]|[._-](?:test|spec)\.[cm]?[jt]sx?$/i;

export function isTestFile(path: string): boolean {
  return TEST_PATTERN.test(path);
}

/** `src/runtime/loop.ts` -> `loop` */
export function stemOf(path: string): string {
  const name = path.split(/[/\\]/).pop() ?? path;
  return name.replace(/\.[^.]+$/, "").replace(/\.(test|spec)$/, "");
}

/** Cheap suffix match: `./loop.js` resolves to `loop.ts` for our purposes. */
function moduleMatches(specifier: string, candidate: string): boolean {
  const clean = specifier.replace(/^\.\//, "").replace(/^\.\.\//, "");
  const withoutExtension = clean.replace(/\.(?:js|mjs|cjs|ts|tsx)$/, "");
  const candidateWithoutExtension = candidate.replace(/\.(?:js|mjs|cjs|ts|tsx)$/, "");
  return candidateWithoutExtension.endsWith(withoutExtension) || candidate.endsWith(clean);
}

export function selectTests(map: RepoMap, changedFiles: readonly string[]): TestPlan {
  const testFiles = map.files.filter((file) => isTestFile(file.path)).map((file) => file.path);
  const direct = new Set<string>();
  const oneHop = new Set<string>();
  const uncovered: string[] = [];

  for (const changed of changedFiles) {
    const stem = stemOf(changed);
    let found = 0;

    for (const testFile of testFiles) {
      if (stemOf(testFile) === stem) {
        direct.add(testFile);
        found += 1;
      }
    }

    // Direct imports: a test that imports the changed module.
    for (const testFile of map.files) {
      if (!isTestFile(testFile.path)) continue;
      if (testFile.imports.some((specifier) => moduleMatches(specifier, changed))) {
        direct.add(testFile.path);
        found += 1;
      }
    }

    // One hop: tests importing a module that imports the changed module.
    for (const testFile of map.files) {
      if (!isTestFile(testFile.path)) continue;
      for (const imported of testFile.imports) {
        const intermediary = map.files.find(
          (candidate) => !isTestFile(candidate.path) && moduleMatches(imported, candidate.path),
        );
        if (intermediary?.imports.some((specifier) => moduleMatches(specifier, changed))) {
          oneHop.add(testFile.path);
          found += 1;
        }
      }
    }

    if (found === 0) uncovered.push(changed);
  }

  const files = [...direct, ...[...oneHop].filter((file) => !direct.has(file))];
  const commands: string[] = [];
  if (files.length > 0) {
    commands.push(`node --test --import tsx ${files.map((file) => `"${file}"`).join(" ")}`);
  }
  if (uncovered.length > 0) {
    commands.push("npm test   # full suite: no targeted test covers the changed files");
  }

  return { files, uncovered, commands };
}

export function renderTestPlan(plan: TestPlan): string {
  if (plan.files.length === 0 && plan.uncovered.length === 0) return "no changed files to test";
  const lines = ["[TEST PLAN]"];
  if (plan.files.length > 0) {
    lines.push("targeted:", ...plan.files.map((file) => `- ${file}`));
  }
  if (plan.uncovered.length > 0) {
    lines.push("uncovered (run the full suite):", ...plan.uncovered.map((file) => `- ${file}`));
  }
  if (plan.commands.length > 0) {
    lines.push("commands:", ...plan.commands.map((command) => `- ${command}`));
  }
  return lines.join("\n");
}