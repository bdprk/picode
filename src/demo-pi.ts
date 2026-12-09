/**
 * Real-adapter demo: the production pi-ai path, driven by pi-ai's built-in faux
 * provider so it runs with no API key and no network.
 *
 * Everything below the provider is the real thing: real workspace files, real
 * shell, real git, real acceptance execution, real gates, real checkpoints.
 * Swap `registerFauxProvider` for a live model and this is the production loop.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  registerFauxProvider,
} from "@earendil-works/pi-ai/compat";

import { FileMemoryStore } from "./adapters/fs/memory-store.js";
import { FileProjectMapSource } from "./adapters/fs/project-map.js";
import { FileRepoMap } from "./adapters/fs/repo-map.js";
import { FileRunLog } from "./adapters/fs/run-log.js";
import { FileSidecarStore } from "./adapters/fs/sidecar-store.js";
import { WorkspaceTools, workspacePathChecker } from "./adapters/fs/tools.js";
import { PiModelPort, PiSummarizer } from "./adapters/pi/model-port.js";
import { NodeCommandRunner } from "./adapters/process/command-runner.js";
import { GitCheckpoints } from "./adapters/process/checkpoints.js";
import { defaultGuards, defaultPreToolGuards } from "./app/compose.js";
import { DEFAULT_COMPACTION_POLICY } from "./core/compaction/policy.js";
import { checkCommand } from "./core/safety.js";
import {
  ContractHandler,
  HistoryHandler,
  MemoryHandler,
  SkillHandler,
  TaskHandler,
  TestPlanHandler,
} from "./runtime/handlers.js";
import { composeSession } from "./runtime/session.js";
import { ToolRouter } from "./runtime/tool-router.js";

const policy = { checkCommand };
const skills = { list: async () => [], body: async () => "" };

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY|VALUE)_/.test(key)) delete env[key];
  }
  env.GIT_CONFIG_COUNT = "0";
  return env;
}

async function main(): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), "picode-pi-demo-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: gitEnv() });
  writeFileSync(join(repo, "README.md"), "demo repo\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv() });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "seed"],
    { cwd: repo, env: gitEnv() },
  );

  const faux = registerFauxProvider({
    api: "picode-demo",
    provider: "picode-demo",
    models: [{ id: "demo-model", contextWindow: 200_000, maxTokens: 8_192 }],
  });

  try {
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("contract_set", {
          requirement: "create a release marker file",
          criteria: [
            {
              id: "c1",
              check: "node -e \"process.exit(require('fs').existsSync('release.done')?0:1)\"",
              expect: "exit 0",
            },
          ],
          assumptions: ["the marker lives at the repo root"],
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
      { log, runId: "demo-pi", clock: Date.now, inner: new WorkspaceTools({ root: repo, runner }) },
      [
        new ContractHandler(runner, { root: repo, pathExists: workspacePathChecker(repo) }),
        new TaskHandler(),
        new MemoryHandler(memory),
        new SkillHandler(skills),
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
      skills,
      runner,
      summarizer: new PiSummarizer({ model: faux.getModel() }),
      model: new PiModelPort({ model: faux.getModel() }),
      modelInfo: { provider: "picode-demo", modelId: "demo-model", contextWindow: 200_000, maxOutputTokens: 8_192 },
      tool: router,
      policy: DEFAULT_COMPACTION_POLICY,
      clock: Date.now,
      guards: defaultGuards(),
      preToolGuards: defaultPreToolGuards(),
      ...((await checkpoints.isRepo()) ? { checkpoints } : {}),
    });

    const outcome = await session.prompt("create a release marker file");
    console.log("outcome:", outcome);
    console.log("\n" + session.handoff());
    console.log("\nrelease.done:", readFileSync(join(repo, "release.done"), "utf8").trim());
    console.log("checkpoints:", checkpoints.history().map((record) => `${record.kind}:${record.sha.slice(0, 8)}`).join(", "));
  } finally {
    faux.unregister();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});