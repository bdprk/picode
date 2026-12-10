import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { packageVersion, parseArgs } from "../src/main.js";

test("--version reports the package's own version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  assert.equal(packageVersion(), pkg.version);
});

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

test("an unknown option is refused, not silently ignored", () => {
  assert.throws(() => parseArgs(["do it", "--cd", "../elsewhere"]), /unknown option --cd/);
  assert.throws(() => parseArgs(["do it", "--max-iteration", "3"]), /unknown option --max-iteration/);
});

test("a numeric option without a number is refused", () => {
  assert.throws(() => parseArgs(["do it", "--timeout-ms"]), /--timeout-ms needs a number/);
  assert.throws(() => parseArgs(["do it", "--timeout-ms", "--quiet"]), /--timeout-ms needs a number/);
});

test("numeric options must be positive whole numbers", () => {
  assert.throws(() => parseArgs(["do it", "--timeout-ms", "-5"]), /positive whole number/);
  assert.throws(() => parseArgs(["do it", "--max-iterations", "1.5"]), /positive whole number/);
  assert.throws(() => parseArgs(["do it", "--context-window", "0"]), /positive whole number/);
  assert.throws(() => parseArgs(["do it", "--max-tool-calls", "-1"]), /positive whole number/);
});

test("the documented options still parse", () => {
  const args = parseArgs([
    "do it",
    "--cwd", ".",
    "--max-iterations", "5",
    "--context-window", "40000",
    "--no-offload",
  ]);
  assert.equal(args.prompt, "do it");
  assert.equal(args.maxIterations, 5);
  assert.equal(args.contextWindow, 40000);
  assert.equal(args.offload, false);
  assert.equal(args.timeoutMs, 1_800_000);
});

test("record and replay options parse separately", () => {
  const rec = parseArgs(["do it", "--record", "goldens/run.jsonl"]);
  assert.ok(rec.recordTo?.endsWith("goldens/run.jsonl") || rec.recordTo?.endsWith("goldens\\run.jsonl"));
  assert.equal(rec.replayFrom, undefined);
  const rep = parseArgs(["do it", "--replay", "goldens/old.jsonl"]);
  assert.ok(rep.replayFrom);
  assert.equal(rep.recordTo, undefined);
});

test("record and replay without a file are usage errors", () => {
  assert.throws(() => parseArgs(["do it", "--record"]), /--record needs a file/);
  assert.throws(() => parseArgs(["do it", "--replay"]), /--replay needs a file/);
});

test("record and replay together are refused", () => {
  assert.throws(() => parseArgs(["do it", "--record", "a.jsonl", "--replay", "b.jsonl"]), /not both/);
});
