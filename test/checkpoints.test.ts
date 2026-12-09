import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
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
  const dir = mkdtempSync(join(tmpdir(), "ckpt-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv() });
  writeFileSync(join(dir, "a.txt"), "initial\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv() });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"],
    { cwd: dir, env: gitEnv() },
  );
  return dir;
}

test("a wip checkpoint commits work so a crash cannot lose it", async () => {
  const dir = gitRepo();
  const runner = new NodeCommandRunner(dir, policy);
  const checkpoints = new GitCheckpoints({ root: dir, runner });

  writeFileSync(join(dir, "a.txt"), "changed\n", "utf8");
  const record = await checkpoints.wip("after tool batch", 12);

  assert.ok(record);
  assert.equal(record?.kind, "wip");
  assert.equal(record?.seq, 12);
  assert.equal(checkpoints.history().length, 1);
});

test("a wip checkpoint with no changes records nothing", async () => {
  const dir = gitRepo();
  const runner = new NodeCommandRunner(dir, policy);
  const checkpoints = new GitCheckpoints({ root: dir, runner });

  assert.equal(await checkpoints.wip("nothing to do", 1), null);
  assert.equal(checkpoints.history().length, 0);
});

test("green commit is the rollback target", async () => {
  const dir = gitRepo();
  const runner = new NodeCommandRunner(dir, policy);
  const checkpoints = new GitCheckpoints({ root: dir, runner });

  writeFileSync(join(dir, "a.txt"), "good state\n", "utf8");
  const green = await checkpoints.green("acceptance passed", 20);
  assert.ok(green);
  assert.equal(green?.kind, "green");

  // Work goes wrong afterwards.
  writeFileSync(join(dir, "a.txt"), "broken state\n", "utf8");
  await checkpoints.wip("mid-edit", 21);

  assert.equal(await checkpoints.rollbackToGreen(), true);
  const content = execFileSync("git", ["show", `HEAD:a.txt`], { cwd: dir, env: gitEnv() }).toString();
  assert.ok(content.includes("good state"));
});

test("rollback without a green commit is refused", async () => {
  const dir = gitRepo();
  const runner = new NodeCommandRunner(dir, policy);
  const checkpoints = new GitCheckpoints({ root: dir, runner });
  assert.equal(await checkpoints.rollbackToGreen(), false);
});

test("protected paths are never staged", async () => {
  const dir = gitRepo();
  const runner = new NodeCommandRunner(dir, policy);
  const checkpoints = new GitCheckpoints({
    root: dir,
    runner,
    protectedPaths: [".env"],
  });

  writeFileSync(join(dir, ".env"), "SECRET=xyz\n", "utf8");
  const record = await checkpoints.wip("with secret present", 5);
  // The only change was a protected file, so there is nothing safe to commit.
  assert.equal(record, null);

  const tracked = execFileSync("git", ["ls-files"], { cwd: dir, env: gitEnv() }).toString();
  assert.ok(!tracked.includes(".env"), ".env must never be committed");
});

test("a non-repo directory yields no checkpoints instead of throwing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "norepo-"));
  const runner = new NodeCommandRunner(dir, policy);
  const checkpoints = new GitCheckpoints({ root: dir, runner });
  assert.equal(await checkpoints.wip("x", 1), null);
});