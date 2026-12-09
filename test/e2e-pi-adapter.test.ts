import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  registerFauxProvider,
} from "@earendil-works/pi-ai/compat";

import { FileMemoryStore } from "../src/adapters/fs/memory-store.js";
import { FileProjectMapSource } from "../src/adapters/fs/project-map.js";
import { FileRunLog } from "../src/adapters/fs/run-log.js";
import { FileSidecarStore } from "../src/adapters/fs/sidecar-store.js";
import { WorkspaceTools, workspacePathChecker } from "../src/adapters/fs/tools.js";
import { PiModelPort, PiSummarizer } from "../src/adapters/pi/model-port.js";
import { NodeCommandRunner } from "../src/adapters/process/command-runner.js";
import { GitCheckpoints } from "../src/adapters/process/checkpoints.js";
import { defaultGuards, defaultPreToolGuards } from "../src/app/compose.js";
import { DEFAULT_COMPACTION_POLICY } from "../src/core/compaction/policy.js";
import { checkCommand } from "../src/core/safety.js";
import { ContractHandler, HistoryHandler, MemoryHandler, SkillHandler, TaskHandler, TestPlanHandler } from "../src/runtime/handlers.js";
import { FileRepoMap } from "../src/adapters/fs/repo-map.js";
import { composeSession } from "../src/runtime/session.js";
import { ToolRouter } from "../src/runtime/tool-router.js";

const policy = { checkCommand };
const skillSource = { list: async () => [], body: async () => "" };

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_CONFIG_(COUNT|KEY|VALUE)_/.test(key)) delete env[key];
  env.GIT_CONFIG_COUNT = "0";
  return env;
}

function seedRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "picode-e2e-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv() });
  writeFileSync(join(dir, "README.md"), "seed\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv() });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "seed"],
    { cwd: dir, env: gitEnv() },
  );
  return dir;
}

/**
 * The whole product, end to end, with the real pi-ai adapter on top of a faux
 * provider. Everything else is real: files, shell, git, acceptance execution,
 * gates, checkpoints. If this passes, only the provider credentials are untested.
 */
test("a complete autonomous run driven by the real pi-ai adapter", async () => {
  const repo = seedRepo();
  const faux = registerFauxProvider({
    api: "picode-e2e",
    provider: "picode-e2e",
    models: [{ id: "e2e-model", contextWindow: 200_000, maxTokens: 8_192 }],
  });

  try {
    // One response per model turn, matching the real loop:
    // contract -> red acceptance -> repair -> green acceptance -> done.
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("contract_set", {
          requirement: "create the release marker",
          criteria: [{ id: "c1", check: "node -e \"process.exit(require('fs').existsSync('release.done')?0:1)\"", expect: "exit 0" }],
          assumptions: ["the marker is a file at the repo root"],
        }),
      ]),
      fauxAssistantMessage([fauxToolCall("acceptance_run", {})]),
      fauxAssistantMessage([fauxToolCall("write", { path: "release.done", content: "released\n" })]),
      fauxAssistantMessage([fauxToolCall("acceptance_run", {})]),
      fauxAssistantMessage([fauxText("done: release marker created and verified")]),
    ]);

    const log = await FileRunLog.open(join(repo, ".agent", "run.jsonl"));
    const memory = new FileMemoryStore(join(repo, ".agent", "memory.json"));
    const sidecar = new FileSidecarStore(join(repo, ".agent", "history"));
    const runner = new NodeCommandRunner(repo, policy);
    const repoMap = new FileRepoMap(repo);

    const router = new ToolRouter(
      { log, runId: "e2e", clock: Date.now, inner: new WorkspaceTools({ root: repo, runner }) },
      [
        new ContractHandler(runner, { root: repo, pathExists: workspacePathChecker(repo) }),
        new TaskHandler(),
        new MemoryHandler(memory),
        new SkillHandler(skillSource),
        new HistoryHandler(sidecar),
        new TestPlanHandler(repoMap),
      ],
    );

    const checkpoints = new GitCheckpoints({ root: repo, runner });
    const session = composeSession({
      log,
      memory,
      sidecar,
      projectMap: new FileProjectMapSource(repo),
      skills: skillSource,
      runner,
      summarizer: new PiSummarizer({ model: faux.getModel() }),
      model: new PiModelPort({ model: faux.getModel() }),
      modelInfo: { provider: "picode-e2e", modelId: "e2e-model", contextWindow: 200_000, maxOutputTokens: 8_192 },
      tool: router,
      policy: DEFAULT_COMPACTION_POLICY,
      clock: Date.now,
      guards: defaultGuards(),
      preToolGuards: defaultPreToolGuards(),
      ...((await checkpoints.isRepo()) ? { checkpoints } : {}),
    });

    const outcome = await session.prompt("create the release marker");

    assert.equal(outcome.status, "complete", outcome.result);
    assert.ok(existsSync(join(repo, "release.done")), "the artifact must exist on disk");
    assert.equal(readFileSync(join(repo, "release.done"), "utf8").trim(), "released");

    // The acceptance gate saw a genuine red then a genuine green.
    const checks = log.all().filter((event) => event.type === "acceptance_checked");
    assert.equal(checks.length, 2);
    assert.equal(checks[0]?.type === "acceptance_checked" ? checks[0].results[0]?.ok : true, false, "first run must be red");
    assert.equal(checks[1]?.type === "acceptance_checked" ? checks[1].results[0]?.ok : false, true, "second run must be green");

    // A green checkpoint marks the accepted tree.
    assert.ok(checkpoints.history().some((record) => record.kind === "green"));

    const handoff = session.handoff();
    assert.ok(handoff.includes("Status: complete"));
    assert.ok(handoff.includes("Acceptance: 1/1 passed"));
  } finally {
    faux.unregister();
  }
});

test("a run that never reaches a green state parks instead of claiming success", async () => {
  const repo = seedRepo();
  const faux = registerFauxProvider({
    api: "picode-e2e-red",
    provider: "picode-e2e",
    models: [{ id: "e2e-model", contextWindow: 200_000, maxTokens: 8_192 }],
  });

  try {
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("contract_set", {
          requirement: "make an impossible check pass",
          criteria: [{ id: "c1", check: "node -e \"process.exit(1)\"", expect: "exit 0" }],
        }),
      ]),
      fauxAssistantMessage([fauxToolCall("task_add", { id: "s1", goal: "try once" })]),
      fauxAssistantMessage([fauxToolCall("acceptance_run", {})]),
      fauxAssistantMessage([fauxToolCall("task_block", { id: "s1", reason: "the check cannot pass by construction" })]),
      fauxAssistantMessage([fauxText("partial: blocked by an unsatisfiable check")]),
    ]);

    const log = await FileRunLog.open(join(repo, ".agent", "run.jsonl"));
    const memory = new FileMemoryStore(join(repo, ".agent", "memory.json"));
    const sidecar = new FileSidecarStore(join(repo, ".agent", "history"));
    const runner = new NodeCommandRunner(repo, policy);

    const router = new ToolRouter(
      { log, runId: "e2e-red", clock: Date.now, inner: new WorkspaceTools({ root: repo, runner }) },
      [
        new ContractHandler(runner, { root: repo, pathExists: workspacePathChecker(repo) }),
        new TaskHandler(),
        new MemoryHandler(memory),
        new SkillHandler(skillSource),
        new HistoryHandler(sidecar),
        new TestPlanHandler(new FileRepoMap(repo)),
      ],
    );

    const session = composeSession({
      log,
      memory,
      sidecar,
      projectMap: new FileProjectMapSource(repo),
      skills: skillSource,
      runner,
      summarizer: new PiSummarizer({ model: faux.getModel() }),
      model: new PiModelPort({ model: faux.getModel() }),
      modelInfo: { provider: "picode-e2e", modelId: "e2e-model", contextWindow: 200_000, maxOutputTokens: 8_192 },
      tool: router,
      policy: DEFAULT_COMPACTION_POLICY,
      clock: Date.now,
      guards: defaultGuards(),
      preToolGuards: defaultPreToolGuards(),
    });

    const outcome = await session.prompt("make an impossible check pass");
    assert.equal(outcome.status, "partial");
    assert.ok(log.all().some((event) => event.type === "run_parked"));
  } finally {
    faux.unregister();
  }
});