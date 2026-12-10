import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { locateSymbolBlock } from "../src/core/symbol-edit.js";
import { WorkspaceTools } from "../src/adapters/fs/tools.js";
import { NodeCommandRunner } from "../src/adapters/process/command-runner.js";
import { checkCommand } from "../src/core/safety.js";

test("locates an ES function block whole, including its final brace", () => {
  const source = [
    "const before = 1;",
    "",
    "export function multiply(a, b) {",
    "  if (!a) { return 0; }",
    "  return a * b;",
    "}",
    "",
    "const after = 2;",
  ].join("\n");
  const block = locateSymbolBlock(source, "multiply");
  assert.ok(block && block !== "ambiguous");
  assert.equal(source.slice(block.start, block.end), [
    "export function multiply(a, b) {",
    "  if (!a) { return 0; }",
    "  return a * b;",
    "}",
  ].join("\n"));
});

test("locates a CommonJS export assignment and its terminating semicolon", () => {
  const source = [
    "exports.multiply = function multiply(a, b) {",
    "  return a * b;",
    "};",
    "",
    "exports.add = function add(a, b) {",
    "  return a + b;",
    "};",
  ].join("\n");
  const block = locateSymbolBlock(source, "multiply");
  assert.ok(block && block !== "ambiguous");
  assert.equal(source.slice(block.start, block.end), [
    "exports.multiply = function multiply(a, b) {",
    "  return a * b;",
    "};",
  ].join("\n"));

  const add = locateSymbolBlock(source, "add");
  assert.ok(add && add !== "ambiguous");
  assert.equal(add.start > block.start, true, "the second symbol starts after the first");
});

test("locates a typed class method among its siblings", () => {
  const source = [
    "class Calculator {",
    "  public multiply(a: number, b: number): number {",
    "    return a * b;",
    "  }",
    "",
    "  async save(path: string): Promise<void> {",
    "    await write(path);",
    "  }",
    "}",
  ].join("\n");
  const block = locateSymbolBlock(source, "multiply");
  assert.ok(block && block !== "ambiguous");
  assert.equal(
    source.slice(block.start, block.end),
    [
      "  public multiply(a: number, b: number): number {",
      "    return a * b;",
      "  }",
    ].join("\n"),
  );
  assert.ok(locateSymbolBlock(source, "save"));
});

test("an object-literal method is located, a call line is not", () => {
  const literal = [
    "const lib = {",
    "  multiply(a, b) {",
    "    return a * b;",
    "  },",
    "  add(a, b) { return a + b; },",
    "};",
  ].join("\n");
  const block = locateSymbolBlock(literal, "multiply");
  assert.ok(block && block !== "ambiguous");
  assert.equal(
    literal.slice(block.start, block.end),
    ["  multiply(a, b) {", "    return a * b;", "  },"].join("\n"),
  );

  assert.equal(locateSymbolBlock("function run() {\n  multiply(3, 4);\n}\n", "multiply"), null);
});

test("locates class fields written as arrow and function expressions", () => {
  const source = [
    "class Calc {",
    "  multiply = (a: number, b: number): number => {",
    "    return a * b;",
    "  };",
    "",
    "  greet = function (name: string) {",
    '    return "hi " + name;',
    "  };",
    "}",
  ].join("\n");
  const arrow = locateSymbolBlock(source, "multiply");
  assert.ok(arrow && arrow !== "ambiguous");
  assert.equal(
    source.slice(arrow.start, arrow.end),
    ["  multiply = (a: number, b: number): number => {", "    return a * b;", "  };"].join("\n"),
  );

  const functionField = locateSymbolBlock(source, "greet");
  assert.ok(functionField && functionField !== "ambiguous");
  assert.equal(
    source.slice(functionField.start, functionField.end),
    ["  greet = function (name: string) {", '    return "hi " + name;', "  };"].join("\n"),
  );
});

test("locates an arrow one-liner to its semicolon", () => {
  const source = "const double = (n) => n * 2;\nconst other = 3;\n";
  const block = locateSymbolBlock(source, "double");
  assert.ok(block && block !== "ambiguous");
  assert.equal(source.slice(block.start, block.end), "const double = (n) => n * 2;");
});

test("braces inside strings and comments do not end the block early", () => {
  const source = [
    "function describe() {",
    '  return "a } brace in text";',
    "  // a } in a comment",
    "  /* } in a block comment */",
    "}",
  ].join("\n");
  const block = locateSymbolBlock(source, "describe");
  assert.ok(block && block !== "ambiguous");
  assert.equal(source.slice(block.start, block.end).endsWith("}"), true);
  assert.equal(source.slice(block.start, block.end).includes('return "a } brace in text";'), true);
});

test("two definitions of the same name are ambiguous, not guessed", () => {
  const source = "function pick() { return 1; }\nexport function pick() { return 2; }\n";
  assert.equal(locateSymbolBlock(source, "pick"), "ambiguous");
});

test("an absent symbol is null", () => {
  assert.equal(locateSymbolBlock("function one() {}\n", "two"), null);
});

test("the edit tool replaces a block by symbol alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "symbol-edit-"));
  const tools = new WorkspaceTools({ root: dir, runner: new NodeCommandRunner(dir, { checkCommand }) });
  const signal = new AbortController().signal;
  await tools.execute({ name: "write", arguments: { path: "src/math.cjs", content: "exports.multiply = function multiply(a, b) {\n  return a + b;\n};\n" } }, signal);
  const result = await tools.execute(
    {
      name: "edit",
      arguments: {
        path: "src/math.cjs",
        symbol: "multiply",
        newText: "exports.multiply = function multiply(a, b) {\n  return a * b;\n};",
      },
    },
    signal,
  );
  assert.equal(result.ok, true, result.output);
  const reread = await tools.execute({ name: "read", arguments: { path: "src/math.cjs" } }, signal);
  assert.equal(reread.output, "exports.multiply = function multiply(a, b) {\n  return a * b;\n};\n");

});

test("the edit tool replaces a typed class method by symbol", async () => {
  const dir = await mkdtemp(join(tmpdir(), "symbol-edit-"));
  const tools = new WorkspaceTools({ root: dir, runner: new NodeCommandRunner(dir, { checkCommand }) });
  const signal = new AbortController().signal;
  await tools.execute(
    {
      name: "write",
      arguments: {
        path: "calc.ts",
        content: "class Calc {\n  multiply(a: number, b: number): number {\n    return a + b;\n  }\n}\n",
      },
    },
    signal,
  );
  const result = await tools.execute(
    {
      name: "edit",
      arguments: {
        path: "calc.ts",
        symbol: "multiply",
        newText: "  multiply(a: number, b: number): number {\n    return a * b;\n  }",
      },
    },
    signal,
  );
  assert.equal(result.ok, true, result.output);
  const reread = await tools.execute({ name: "read", arguments: { path: "calc.ts" } }, signal);
  assert.equal(
    reread.output,
    "class Calc {\n  multiply(a: number, b: number): number {\n    return a * b;\n  }\n}\n",
  );
});

test("editing an absent symbol is a reported miss, not a throw", async () => {
  const dir = await mkdtemp(join(tmpdir(), "symbol-edit-"));
  const tools = new WorkspaceTools({ root: dir, runner: new NodeCommandRunner(dir, { checkCommand }) });
  const signal = new AbortController().signal;
  await tools.execute({ name: "write", arguments: { path: "a.ts", content: "export const one = 1;\n" } }, signal);
  const result = await tools.execute(
    { name: "edit", arguments: { path: "a.ts", symbol: "two", newText: "export const two = 2;" } },
    signal,
  );
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "E_NO_MATCH");
});