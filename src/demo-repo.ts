/**
 * Long-task demo inside a real git repository.
 *
 * Proves the full unattended loop on disk: contract -> red -> repair -> green,
 * with WIP checkpoints after each tool batch and a green checkpoint on success.
 * Run it against a temp repo so nothing in this project is touched.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ScriptStep } from "./adapters/fake/fake-model.js";
import { buildAutonomousSession } from "./app/compose.js";
import { DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from "./core/compaction/policy.js";

const model = { provider: "fake", modelId: "fake-small", contextWindow: 8_000, maxOutputTokens: 800 };

const policy: CompactionPolicy = {
  ...DEFAULT_COMPACTION_POLICY,
  reserveTokens: 800,
  triggerRatio: 0.7,
  keepRecentTokens: 1_400,
  topVerbatimCap: 1_800,
};

const source = `exports.add = function add(a, b) {
  return a - b; // bug: should be +
};
`;

const check = `node -e "const m=require('./src/math.cjs');process.exit(m.add(2,3)===5?0:1)"`;

const contract = {
  requirement: "fix add() so it really adds",
  criteria: [{ id: "c1", check, expect: "exit code 0" }],
  assumptions: ["keep the exported name"],
  outOfScope: [],
};

const script: ScriptStep[] = [
  { kind: "tool", name: "contract_set", args: contract },
  { kind: "tool", name: "task_add", args: { id: "s1", goal: "reproduce the wrong sum, then fix it" } },
  { kind: "tool", name: "read", path: "src/math.cjs" },
  { kind: "tool", name: "acceptance_run", args: {} },
  {
    kind: "tool",
    name: "edit",
    args: {
      path: "src/math.cjs",
      oldText: "  return a - b; // bug: should be +",
      newText: "  return a + b;",
    },
  },
  { kind: "tool", name: "task_update", args: { id: "s1", status: "done" } },
  { kind: "tool", name: "acceptance_run", args: {} },
  { kind: "respond", text: "done: add() now adds; red first, then green; checkpointed" },
];

/** Ambient GIT_CONFIG_* vars can be malformed on some machines; strip them. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY|VALUE)_/.test(key)) delete env[key];
  }
  env.GIT_CONFIG_COUNT = "0";
  return env;
}

async function main(): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), "pi-repo-demo-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: gitEnv() });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "math.cjs"), source, "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv() });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add buggy add"], {
    cwd: repo,
    env: gitEnv(),
  });

  const { session, log, checkpoints } = await buildAutonomousSession({
    cwd: repo,
    modelInfo: model,
    policy,
    script,
  });

  const outcome = await session.prompt(contract.requirement);
  console.log("outcome:", outcome);
  console.log("\n" + session.handoff());

  console.log("\n--- checkpoints ---");
  if (!checkpoints) {
    console.log("(workspace was not detected as a git repo)");
  } else {
    for (const record of checkpoints.history()) {
      console.log(`${record.kind.padEnd(5)} ${record.sha.slice(0, 8)} seq=${record.seq} ${record.label}`);
    }
  }

  console.log("\n--- events ---");
  for (const event of log.all()) {
    let detail = "";
    if (event.type === "tool_completed") detail = ` ${event.status}`;
    if (event.type === "compaction_committed") detail = ` frozenUpTo=${event.frozenUpTo}`;
    if (event.type === "tool_started") detail = ` ${event.name}`;
    if (event.type === "system_note") detail = ` ${event.text.slice(0, 80)}`;
    console.log(`${String(event.seq).padStart(3)} ${event.type}${detail}`);
  }

  console.log("\nsrc/math.cjs now:");
  console.log(readFileSync(join(repo, "src", "math.cjs"), "utf8"));
  console.log("git log:");
  console.log(
    execFileSync("git", ["log", "--oneline"], { cwd: repo, env: gitEnv() }).toString(),
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});