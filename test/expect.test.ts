import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { evaluateExpectation } from "../src/core/expect.js";

const root = mkdtempSync(join(tmpdir(), "expect-"));
writeFileSync(join(root, "artifact.txt"), "made\n");

/** Mirrors what the filesystem adapter does: resolve inside the root, refuse escapes. */
function pathExists(rawPath: string): { ok: boolean; detail: string } {
  const absolute = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
  const escaped = !absolute.startsWith(root + "/") && !absolute.startsWith(root + "\\") && absolute !== root;
  if (escaped) return { ok: false, detail: `escapes the workspace: ${rawPath}` };
  return existsSync(absolute)
    ? { ok: true, detail: `${rawPath} exists` }
    : { ok: false, detail: `${rawPath} is missing` };
}

const base = { exitCode: 0, output: "", pathExists };

test("exit 0 is the default meaning", () => {
  assert.equal(evaluateExpectation("exit 0", base).ok, true);
  assert.equal(evaluateExpectation("exit code 0", base).ok, true);
  assert.equal(evaluateExpectation("exit 1", base).ok, false);
});

test("a non-zero exit fails a zero expectation even with output", () => {
  assert.equal(evaluateExpectation("exit 0", { ...base, exitCode: 2 }).ok, false);
});

test("output contains is checked, not assumed", () => {
  const context = { ...base, output: "tests passed: 12 passing" };
  assert.equal(evaluateExpectation("output contains: 12 passing", context).ok, true);
  assert.equal(evaluateExpectation("output contains: 99 passing", context).ok, false);
});

test("output matches honours a regex", () => {
  const context = { ...base, output: "PASS compaction.test.ts\nPASS loop.test.ts" };
  assert.equal(evaluateExpectation("output matches: /PASS .+\\.test\\.ts/", context).ok, true);
  assert.equal(evaluateExpectation("output matches: /FAIL/", context).ok, false);
});

test("an invalid regex fails closed", () => {
  const result = evaluateExpectation("output matches: /([/", base);
  assert.equal(result.ok, false);
  assert.equal(result.parsed, false);
});

test("file exists checks the workspace, and passes only when present", () => {
  assert.equal(evaluateExpectation("file exists: artifact.txt", base).ok, true);
  assert.equal(evaluateExpectation("file exists: missing.txt", base).ok, false);
});

test("file exists refuses to look outside the workspace", () => {
  const result = evaluateExpectation("file exists: ../outside.txt", base);
  assert.equal(result.ok, false);
  assert.equal(result.parsed, true, "the check ran; it was the path that was refused");
  assert.ok(result.detail.includes("escapes"));
});

test("an unrecognised expectation falls back to exit code and says so", () => {
  const result = evaluateExpectation("looks fine to me", base);
  assert.equal(result.ok, true);
  assert.equal(result.parsed, false);
  assert.ok(result.detail.includes("fell back"));
});

test("a failing check reports its reason, not just a boolean", () => {
  const result = evaluateExpectation("output contains: expected", { ...base, output: "actual" });
  assert.ok(result.detail.includes("missing"));
});