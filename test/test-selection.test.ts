import assert from "node:assert/strict";
import { test } from "node:test";

import { isTestFile, selectTests, stemOf } from "../src/core/test-selection.js";
import { buildRepoMap, mapFile } from "../src/core/repo-map.js";

test("recognises common test layouts", () => {
  assert.equal(isTestFile("test/loop.test.ts"), true);
  assert.equal(isTestFile("src/__tests__/loop.ts"), true);
  assert.equal(isTestFile("src/runtime/loop.spec.ts"), true);
  assert.equal(isTestFile("src/runtime/loop.ts"), false);
});

test("stem strips directories and suffixes", () => {
  assert.equal(stemOf("src/runtime/loop.ts"), "loop");
  assert.equal(stemOf("test/runtime/loop.test.ts"), "loop");
});

test("a name-matching test is selected directly", () => {
  const map = buildRepoMap([
    mapFile("src/runtime/loop.ts", "export function runAgent() {}\n"),
    mapFile("test/loop.test.ts", 'import { runAgent } from "../src/runtime/loop.js";\n'),
    mapFile("test/unrelated.test.ts", "export const nothing = 1;\n"),
  ]);
  const plan = selectTests(map, ["src/runtime/loop.ts"]);
  assert.ok(plan.files.includes("test/loop.test.ts"));
  assert.ok(!plan.files.includes("test/unrelated.test.ts"));
});

test("a test that imports the changed module is selected by import, not name", () => {
  const map = buildRepoMap([
    mapFile("src/core/math.ts", "export function add() {}\n"),
    mapFile("test/behaviour.test.ts", 'import { add } from "../src/core/math.js";\n'),
  ]);
  const plan = selectTests(map, ["src/core/math.ts"]);
  assert.deepEqual(plan.files, ["test/behaviour.test.ts"]);
});

test("one-hop dependents are included after direct matches", () => {
  const map = buildRepoMap([
    mapFile("src/core/math.ts", "export function add() {}\n"),
    mapFile("src/runtime/calc.ts", 'import { add } from "../core/math.js";\n'),
    mapFile("test/calc.test.ts", 'import { calc } from "../src/runtime/calc.js";\n'),
    mapFile("test/math.test.ts", 'import { add } from "../src/core/math.js";\n'),
  ]);
  const plan = selectTests(map, ["src/core/math.ts"]);
  assert.equal(plan.files[0], "test/math.test.ts", "direct match comes first");
  assert.ok(plan.files.includes("test/calc.test.ts"));
});

test("changed files with no test are reported as uncovered", () => {
  const map = buildRepoMap([mapFile("src/isolated.ts", "export const x = 1;\n")]);
  const plan = selectTests(map, ["src/isolated.ts"]);
  assert.deepEqual(plan.files, []);
  assert.deepEqual(plan.uncovered, ["src/isolated.ts"]);
  assert.ok(plan.commands.some((command) => command.includes("npm test")));
});

test("the plan renders commands the model can run", () => {
  const map = buildRepoMap([
    mapFile("src/a.ts", "export const a = 1;\n"),
    mapFile("test/a.test.ts", ""),
  ]);
  const plan = selectTests(map, ["src/a.ts"]);
  assert.ok(plan.commands[0]?.includes('"test/a.test.ts"'));
});
