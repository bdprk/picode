import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { FileRunLog } from "../src/adapters/fs/run-log.js";
import { FileMemoryStore } from "../src/adapters/fs/memory-store.js";
import { FileSidecarStore } from "../src/adapters/fs/sidecar-store.js";
import { FileProjectMapSource } from "../src/adapters/fs/project-map.js";
import { FileSkillSource } from "../src/adapters/fs/skill-source.js";
import { WorkspaceTools } from "../src/adapters/fs/tools.js";
import { minimalEnv, NodeCommandRunner } from "../src/adapters/process/command-runner.js";
import { checkCommand } from "../src/core/safety.js";
import { renderMemory } from "../src/core/memory.js";
import { mkdir, writeFile } from "node:fs/promises";

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

test("file log appends JSONL, assigns monotonic sequence, and reloads", async () => {
  const dir = await tempDir("pi-log-");
  const path = join(dir, "run.jsonl");

  const log = await FileRunLog.open(path);
  assert.equal((await log.append({ type: "user_message", runId: "r", ts: 1, text: "中文内容" })).seq, 1);
  assert.equal((await log.append({ type: "assistant_message", runId: "r", ts: 2, text: "reply" })).seq, 2);

  const lines = (await readFile(path, "utf8")).trim().split("\n");
  assert.equal(lines.length, 2);

  const reopened = await FileRunLog.open(path);
  assert.equal(reopened.size, 2);
  assert.equal(reopened.all()[1]?.seq, 2);
});

test("memory survives a reload and renders plan, tasks, notes", async () => {
  const dir = await tempDir("pi-mem-");
  const store = new FileMemoryStore(join(dir, ".agent", "memory.json"));

  const state = await store.load();
  state.plan = "fix the watermark test";
  state.tasks.push({ text: "reproduce", done: true }, { text: "patch", done: false });
  state.notes.push("fails at seq 12");
  await store.save(state);

  const text = renderMemory(await new FileMemoryStore(join(dir, ".agent", "memory.json")).load());
  assert.ok(text.includes("fix the watermark test"));
  assert.ok(text.includes("[x] reproduce"));
  assert.ok(text.includes("[ ] patch"));
  assert.ok(text.includes("fails at seq 12"));
});

test("sidecar writes a readable file per compaction", async () => {
  const dir = await tempDir("pi-side-");
  const store = new FileSidecarStore(join(dir, "history"));
  const path = await store.write('{"seq":1}');
  assert.ok(path.includes("history-"));
  assert.equal((await readFile(path, "utf8")).trim(), '{"seq":1}');
});

test("project map prefers AGENTS.md over README", async () => {
  const dir = await tempDir("pi-map-");
  await writeFile(join(dir, "README.md"), "readme", "utf8");
  await writeFile(join(dir, "AGENTS.md"), "src/core = pure domain", "utf8");
  const map = await new FileProjectMapSource(dir).load();
  assert.ok(map?.includes("src/core = pure domain"));
  assert.ok(!map?.includes("readme"));
});

test("skill source exposes metadata and loads the body on demand", async () => {
  const dir = await tempDir("pi-skills-");
  const skillDir = join(dir, "sql-review");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    "---\nname: sql-review\ndescription: Review SQL for missing indexes\n---\n\n# Body\n" + "x".repeat(200),
    "utf8",
  );

  const source = new FileSkillSource(dir);
  const metas = await source.list();
  assert.equal(metas[0]?.name, "sql-review");
  assert.ok((await source.body(metas[0]!)).includes("# Body"));
});

test("runner executes real commands and reports exit codes", async () => {
  const dir = await tempDir("pi-run-");
  const runner = new NodeCommandRunner(dir, { checkCommand });
  assert.equal((await runner.run('node -e "process.exit(0)"', new AbortController().signal)).ok, true);

  const failed = await runner.run('node -e "process.exit(3)"', new AbortController().signal);
  assert.equal(failed.ok, false);
  assert.equal(failed.exitCode, 3);
});

test("runner refuses denied commands before the shell sees them", async () => {
  const dir = await tempDir("pi-run-deny-");
  const runner = new NodeCommandRunner(dir, { checkCommand });
  const result = await runner.run("git push origin main", new AbortController().signal);
  assert.equal(result.ok, false);
  assert.ok(result.output.includes("refused"));
});

test("tool subprocess gets a minimal environment, not the parent's secrets", () => {
  const env = minimalEnv();
  assert.ok(env.PATH ?? env.Path, "PATH must survive");
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
});

test("grep finds content across the workspace with file:line locations", async () => {
  const dir = await tempDir("pi-grep-");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "a.ts"), "export const watermark = 1;\n", "utf8");
  await writeFile(join(dir, "src", "b.ts"), "const other = 2;\n", "utf8");
  await writeFile(join(dir, "src", "c.md"), "watermark docs\n", "utf8");

  const tools = new WorkspaceTools({ root: dir, runner: new NodeCommandRunner(dir, { checkCommand }) });
  const signal = new AbortController().signal;

  const result = await tools.execute({ name: "grep", arguments: { pattern: "watermark" } }, signal);
  assert.equal(result.ok, true);
  assert.ok(result.output.includes("src/a.ts:1"));
  assert.ok(result.output.includes("src/c.md:1"));
  assert.ok(!result.output.includes("src/b.ts"));
});

test("grep refuses an invalid pattern", async () => {
  const dir = await tempDir("pi-grep2-");
  const tools = new WorkspaceTools({ root: dir, runner: new NodeCommandRunner(dir, { checkCommand }) });
  const signal = new AbortController().signal;

  const invalid = await tools.execute({ name: "grep", arguments: { pattern: "([" } }, signal);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errorCode, "E_ARGS");
});
