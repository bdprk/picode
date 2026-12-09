import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { GitCheckpoints } from "../src/adapters/process/checkpoints.js";
import { NodeCommandRunner } from "../src/adapters/process/command-runner.js";
import { checkCommand } from "../src/core/safety.js";

/** The ambient shell exports GIT_CONFIG_* vars that some git builds cannot
 * parse (missing keys), which breaks every git call in these tests. Strip them. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY|VALUE)_/.test(key)) delete env[key];
  }
  // Git reads GIT_CONFIG_COUNT even when every key is gone, so zero it explicitly.
  env.GIT_CONFIG_COUNT = "0";
  return env;
}

const policy = { checkCommand };

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ckpt-excl-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv() });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.txt"), "seed\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv() });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "seed"], { cwd: dir, env: gitEnv() });
  return dir;
}

test("untracked agent state alone does not block a green checkpoint", async () => {
  const dir = gitRepo();
  const runner = new NodeCommandRunner(dir, policy);
  const checkpoints = new GitCheckpoints({ root: dir, runner });

  // Simulate what the runtime does: writes run state, then resets it.
  mkdirSync(join(dir, ".agent", "history"), { recursive: true });
  writeFileSync(join(dir, ".agent", "run.jsonl"), '{"seq":1}\n', "utf8");

  writeFileSync(join(dir, "src", "a.txt"), "fixed\n", "utf8");
  const wip = await checkpoints.wip("edit", 10);
  assert.ok(wip, "a real edit must produce a wip checkpoint");

  const green = await checkpoints.green("acceptance passed", 20);
  assert.ok(green, "green must be recorded even with agent state present");
  assert.equal(green?.sha, wip?.sha, "no new content between wip and green");
});

test("green after a real edit creates its own commit", async () => {
  const dir = gitRepo();
  const runner = new NodeCommandRunner(dir, policy);
  const checkpoints = new GitCheckpoints({ root: dir, runner });

  writeFileSync(join(dir, "src", "a.txt"), "first change\n", "utf8");
  const wip = await checkpoints.wip("first", 1);

  writeFileSync(join(dir, "src", "a.txt"), "accepted change\n", "utf8");
  const green = await checkpoints.green("accepted", 2);

  assert.ok(wip && green);
  assert.notEqual(green?.sha, wip?.sha);
  const log = execFileSync("git", ["log", "--oneline"], { cwd: dir, env: gitEnv() }).toString();
  assert.ok(log.includes("green: accepted"));
});