import assert from "node:assert/strict";
import { test } from "node:test";

import { parseArgs } from "../src/main.js";

test("parses a quoted task", () => {
  const args = parseArgs(["fix the test"]);
  assert.equal(args.prompt, "fix the test");
  assert.equal(typeof args.cwd, "string");
});

test("joins unquoted words into one prompt", () => {
  const args = parseArgs(["fix", "the", "test"]);
  assert.equal(args.prompt, "fix the test");
});

test("parses cwd and budgets", () => {
  const args = parseArgs(["do it", "--cwd", ".", "--max-tool-calls", "12", "--timeout-ms", "5000"]);
  assert.equal(args.maxToolCalls, 12);
  assert.equal(args.timeoutMs, 5000);
});

test("an empty prompt is refused", () => {
  assert.throws(() => parseArgs(["--cwd", "."]), /usage:/);
});
