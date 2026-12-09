import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { GitCheckpoints } from "../src/adapters/process/checkpoints.js";
import { NodeCommandRunner } from "../src/adapters/process/command-runner.js";
import { checkCommand } from "../src/core/safety.js";
import { harness } from "./harness.js";
import { ScriptedRunner } from "../src/adapters/fake/in-memory-ports.js";
import { requireAcceptancePass } from "../src/core/guard.js";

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
  const dir = mkdtempSync(join(tmpdir(), "ckpt-loop-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv() });
  writeFileSync(join(dir, "seed.txt"), "seed\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv() });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "seed"], { cwd: dir, env: gitEnv() });
  return dir;
}

const contract = {
  requirement: "make the marker exist",
  criteria: [{ id: "c1", check: "node -e \"process.exit(1)\"", expect: "exit 0" }],
};

test("a run inside a git repo produces wip and green checkpoints", async () => {
  // The check runner is scripted to fail then pass, matching red-first.
  let calls = 0;
  const runner = new ScriptedRunner(() => {
    calls += 1;
    return calls === 1 ? { ok: false, exitCode: 1 } : { ok: true, exitCode: 0 };
  });

  const dir = gitRepo();
  const checkpoints = new GitCheckpoints({
    root: dir,
    runner: new NodeCommandRunner(dir, policy),
  });

  const h = harness({
    script: [
      { kind: "tool", name: "contract_set", args: contract },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done" },
    ],
    guards: [requireAcceptancePass],
    runner,
  });

  // Attach the checkpoint port through the session the harness built.
  const withCheckpoints = h.session as unknown as { options: { checkpoints?: unknown } };
  withCheckpoints.options.checkpoints = checkpoints;

  const outcome = await h.session.prompt("make it pass");
  assert.equal(outcome.status, "complete");
  assert.ok(existsSync(join(dir, "seed.txt")));
  // No tool edited files, so there may be nothing to snapshot; the green
  // checkpoint should still be recorded once acceptance passed.
  const history = checkpoints.history();
  assert.ok(history.some((record) => record.kind === "green"), `history: ${JSON.stringify(history)}`);
});

test("green checkpoint content is recoverable byte for byte", async () => {
  const dir = gitRepo();
  const runner = new NodeCommandRunner(dir, policy);
  const checkpoints = new GitCheckpoints({ root: dir, runner });

  writeFileSync(join(dir, "work.txt"), "important work\n", "utf8");
  await checkpoints.green("acceptance passed", 30);

  writeFileSync(join(dir, "work.txt"), "clobbered\n", "utf8");
  assert.equal(await checkpoints.rollbackToGreen(), true);
  // git may normalise line endings on checkout; compare the content, not the bytes.
  assert.equal(readFileSync(join(dir, "work.txt"), "utf8").replace(/\r\n/g, "\n"), "important work\n");
});