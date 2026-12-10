import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { WorkspaceTools, workspacePathChecker } from "../src/adapters/fs/tools.js";
import { hasWindowsDeviceName } from "../src/adapters/fs/device-names.js";
import { NodeCommandRunner } from "../src/adapters/process/command-runner.js";
import { checkCommand } from "../src/core/safety.js";

async function tools(): Promise<{ dir: string; port: WorkspaceTools }> {
  const dir = await mkdtemp(join(tmpdir(), "ws-tools-"));
  return { dir, port: new WorkspaceTools({ root: dir, runner: new NodeCommandRunner(dir, { checkCommand }) }) };
}

const signal = new AbortController().signal;

test("a path escaping the workspace is refused for read, write, edit and ls", async () => {
  const { port } = await tools();
  for (const name of ["read", "write", "edit", "ls"] as const) {
    const result = await port.execute({ name, arguments: { path: "../escape.txt", content: "x", oldText: "a", newText: "b" } }, signal);
    assert.equal(result.ok, false, `${name} must refuse an escaping path`);
    assert.equal(result.errorCode, "E_PATH");
  }
});

test("reading a missing file is reported, not thrown", async () => {
  const { port } = await tools();
  const result = await port.execute({ name: "read", arguments: { path: "missing.ts" } }, signal);
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "E_NOT_FOUND");
});

test("writing creates parent directories", async () => {
  const { dir, port } = await tools();
  const result = await port.execute(
    { name: "write", arguments: { path: "deep/nested/file.ts", content: "hello" } },
    signal,
  );
  assert.equal(result.ok, true);
  const reread = await port.execute({ name: "read", arguments: { path: "deep/nested/file.ts" } }, signal);
  assert.equal(reread.output, "hello");
  void dir;
});

test("edit refuses a missing oldText and an ambiguous match", async () => {
  const { port } = await tools();
  await port.execute({ name: "write", arguments: { path: "a.ts", content: "const x = 1;\nconst x = 1;\n" } }, signal);

  const missing = await port.execute(
    { name: "edit", arguments: { path: "a.ts", oldText: "not there", newText: "y" } },
    signal,
  );
  assert.equal(missing.errorCode, "E_NO_MATCH");

  const ambiguous = await port.execute(
    { name: "edit", arguments: { path: "a.ts", oldText: "const x = 1;", newText: "const x = 2;" } },
    signal,
  );
  assert.equal(ambiguous.errorCode, "E_AMBIGUOUS");

  const exact = await port.execute(
    { name: "edit", arguments: { path: "a.ts", oldText: "const x = 1;\nconst x = 1;", newText: "const x = 3;" } },
    signal,
  );
  assert.equal(exact.ok, true);
});

test("edit on a missing file is reported", async () => {
  const { port } = await tools();
  const result = await port.execute(
    { name: "edit", arguments: { path: "nope.ts", oldText: "a", newText: "b" } },
    signal,
  );
  assert.equal(result.errorCode, "E_NOT_FOUND");
});

test("a read above the size cap is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ws-big-"));
  await writeFile(join(dir, "big.bin"), "x".repeat(50), "utf8");
  const port = new WorkspaceTools({
    root: dir,
    runner: new NodeCommandRunner(dir, { checkCommand }),
    maxReadBytes: 10,
  });
  const result = await port.execute({ name: "read", arguments: { path: "big.bin" } }, signal);
  assert.equal(result.errorCode, "E_TOO_LARGE");
});

test("ls hides node_modules and .git and lists directories", async () => {
  const { dir, port } = await tools();
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, ".git"), { recursive: true });
  await writeFile(join(dir, "src", "a.ts"), "", "utf8");

  const result = await port.execute({ name: "ls", arguments: {} }, signal);
  assert.equal(result.ok, true);
  assert.ok(result.output.includes("d src"));
  assert.ok(!result.output.includes("node_modules"));
  assert.ok(!result.output.includes(".git"));
});

test("unknown tools and missing args are reported", async () => {
  const { port } = await tools();
  const unknown = await port.execute({ name: "deploy", arguments: {} }, signal);
  assert.equal(unknown.errorCode, "E_UNKNOWN_TOOL");

  const noPattern = await port.execute({ name: "grep", arguments: {} }, signal);
  assert.equal(noPattern.errorCode, "E_ARGS");

  const noCommand = await port.execute({ name: "bash", arguments: {} }, signal);
  assert.equal(noCommand.ok, false);

  const noOldText = await port.execute({ name: "edit", arguments: { path: "a.ts", newText: "b" } }, signal);
  assert.equal(noOldText.errorCode, "E_ARGS");
});

test("the workspace path checker is scoped to the root", () => {
  const checker = workspacePathChecker(join(tmpdir(), "work"));
  assert.equal(checker(join(tmpdir(), "other", "x")).ok, false);
});

test("edit matches a CRLF file when the model sends LF", async () => {
  const { dir, port } = await tools();
  await writeFile(join(dir, "win.cjs"), "line one\r\nline two\r\n", "utf8");

  const result = await port.execute(
    { name: "edit", arguments: { path: "win.cjs", oldText: "line one\nline two", newText: "line one\nline two changed" } },
    signal,
  );
  assert.equal(result.ok, true);
  const reread = await port.execute({ name: "read", arguments: { path: "win.cjs" } }, signal);
  assert.ok(reread.output.includes("line two changed"));
});

test("an edit with the wrong indentation still matches, replacing the original block", async () => {
  const { port } = await tools();
  const source = "function f() {\n    return 1;\n}\n";
  await port.execute({ name: "write", arguments: { path: "a.ts", content: source } }, signal);
  // The model reproduced the block flat while the file uses four spaces.
  const result = await port.execute(
    {
      name: "edit",
      arguments: { path: "a.ts", oldText: "function f() {\nreturn 1;\n}", newText: "function f() {\n    return 2;\n}" },
    },
    signal,
  );
  assert.equal(result.ok, true, result.output);
  const reread = await port.execute({ name: "read", arguments: { path: "a.ts" } }, signal);
  assert.equal(reread.output, "function f() {\n    return 2;\n}\n");
});

test("a whitespace-tolerant match that is not unique is refused", async () => {
  const { port } = await tools();
  const source = "if (a) {\n  x();\n}\nif (b) {\n  x();\n}\n";
  await port.execute({ name: "write", arguments: { path: "b.ts", content: source } }, signal);
  const result = await port.execute(
    { name: "edit", arguments: { path: "b.ts", oldText: "x();\n", newText: "y();\n" } },
    signal,
  );
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "E_AMBIGUOUS");
});

test("Windows device names are recognised from any path segment", () => {
  for (const path of ["CON", "con", "docs/NUL.txt", "src\\com1.rs", "AUX.", "lpt9 "]) {
    assert.equal(hasWindowsDeviceName(path), true, path);
  }
  for (const path of ["nulify.ts", "con-artist.md", "auxiliary.txt", "console.ts"]) {
    assert.equal(hasWindowsDeviceName(path), false, path);
  }
});

test("a device-name read has a defined outcome on both platforms", async () => {
  const { port } = await tools();
  const result = await port.execute({ name: "read", arguments: { path: "CON" } }, signal);
  assert.equal(result.ok, false);
  if (process.platform === "win32") {
    assert.ok(result.output.includes("device name"));
  }
});
