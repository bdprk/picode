/**
 * Eval runner: run every task and report comparable numbers.
 *
 * The point is a baseline you cannot get by reading a transcript: completion,
 * tokens, compactions, and the degradation counters, all from the event log.
 * Run with the scripted model to check the harness, or with a real provider to
 * compare harness changes.
 *
 * Usage:
 *   npx tsx src/eval/run.ts            # scripted model, no network
 *   PI_PROVIDER=anthropic ... npx tsx src/eval/run.ts --real
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { FakeModel } from "../adapters/fake/fake-model.js";
import { FakeSummarizer } from "../adapters/fake/fake-summarizer.js";
import { FileMemoryStore } from "../adapters/fs/memory-store.js";
import { FileProjectMapSource } from "../adapters/fs/project-map.js";
import { FileRunLog } from "../adapters/fs/run-log.js";
import { FileSidecarStore } from "../adapters/fs/sidecar-store.js";
import { WorkspaceTools, workspacePathChecker } from "../adapters/fs/tools.js";
import { GitCheckpoints } from "../adapters/process/checkpoints.js";
import { NodeCommandRunner } from "../adapters/process/command-runner.js";
import { PiModelPort, PiSummarizer } from "../adapters/pi/model-port.js";
import { defaultGuards, defaultPreToolGuards } from "../app/compose.js";
import { getModelObject, hasRealModel, resolveModel } from "../app/real-model.js";
import { DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from "../core/compaction/policy.js";
import { measureDegradation, renderMetrics } from "../core/metrics.js";
import { checkCommand } from "../core/safety.js";
import type { ModelInfo } from "../core/types.js";
import { ContractHandler, HistoryHandler, MemoryHandler, RepoMapHandler, SkillHandler, TaskHandler, TestPlanHandler } from "../runtime/handlers.js";
import { FileRepoMap } from "../adapters/fs/repo-map.js";
import { composeSession } from "../runtime/session.js";
import { ToolRouter } from "../runtime/tool-router.js";
import { EVAL_TASKS, EXTRA_EVAL_TASKS, type EvalTask } from "./tasks.js";

/**
 * One task must not hang the whole eval. The per-request timeout is the real
 * protection against a stalled provider; the task budget is a generous outer
 * fence so a legitimate long task is not cut short.
 */
const EVAL_TASK_TIMEOUT_MS = 600_000;
const EVAL_REQUEST_TIMEOUT_MS = 120_000;

const SCRIPTED_MODEL: ModelInfo = {
  provider: "scripted",
  modelId: "scripted-small",
  contextWindow: 8_000,
  maxOutputTokens: 800,
};

const POLICY: CompactionPolicy = {
  ...DEFAULT_COMPACTION_POLICY,
  reserveTokens: 800,
  triggerRatio: 0.7,
  keepRecentTokens: 1_400,
  topVerbatimCap: 1_800,
};

interface TaskResult {
  id: string;
  status: string;
  iterations: number;
  compactions: number;
  /** Present when the run itself threw (budget timeout, infrastructure fault). */
  error?: string;
  metrics: ReturnType<typeof measureDegradation>;
}

/** Ambient GIT_CONFIG_* vars can be malformed on some machines; strip them. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY|VALUE)_/.test(key)) delete env[key];
  }
  env.GIT_CONFIG_COUNT = "0";
  return env;
}

function seedRepo(task: EvalTask): string {
  const repo = mkdtempSync(join(tmpdir(), `eval-${task.id}-`));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: gitEnv() });
  for (const [path, content] of Object.entries(task.seed)) {
    const absolute = join(repo, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content, "utf8");
  }
  // A seed commit so WIP checkpoints have a parent.
  execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv() });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "seed"], {
    cwd: repo,
    env: gitEnv(),
  });
  return repo;
}

async function runTask(task: EvalTask, useReal: boolean): Promise<TaskResult> {
  const repo = seedRepo(task);
  const runner = new NodeCommandRunner(repo, { checkCommand });
  const log = await FileRunLog.open(join(repo, ".agent", "run.jsonl"));
  const memory = new FileMemoryStore(join(repo, ".agent", "memory.json"));
  const sidecar = new FileSidecarStore(join(repo, ".agent", "history"));
  const skills = { list: async () => [], body: async () => "" };

  const router = new ToolRouter(
    { log, runId: task.id, clock: Date.now, inner: new WorkspaceTools({ root: repo, runner }) },
    [
      new ContractHandler(runner, { root: repo, pathExists: workspacePathChecker(repo) }),
      new TaskHandler(),
      new MemoryHandler(memory),
      new SkillHandler(skills),
      new HistoryHandler(sidecar),
      new RepoMapHandler(new FileRepoMap(repo)),
      new TestPlanHandler(new FileRepoMap(repo)),
    ],
  );

  let modelInfo = SCRIPTED_MODEL;
  let model;
  let summarizer;
  if (useReal) {
    const chosen = resolveModel();
    const { model: realModel, apiKey } = getModelObject(chosen.provider, chosen.modelId);
    modelInfo = {
      provider: chosen.provider,
      modelId: chosen.modelId,
      contextWindow: realModel.contextWindow,
      maxOutputTokens: realModel.maxTokens,
    };
    const options = { model: realModel, ...(apiKey ? { apiKey } : {}), requestTimeoutMs: EVAL_REQUEST_TIMEOUT_MS };
    model = new PiModelPort(options);
    summarizer = new PiSummarizer(options);
  } else {
    model = new FakeModel(task.script);
    summarizer = new FakeSummarizer();
  }

  const checkpoints = new GitCheckpoints({ root: repo, runner });
  const session = composeSession({
    log,
    memory,
    sidecar,
    projectMap: new FileProjectMapSource(repo),
    skills,
    runner,
    summarizer,
    model,
    modelInfo,
    tool: router,
    policy: POLICY,
    clock: Date.now,
    ...(task.keepOutputInline
      ? { offloadPolicy: { offloadChars: Number.MAX_SAFE_INTEGER, keepChars: 1_200 } }
      : {}),
    guards: defaultGuards(),
    preToolGuards: defaultPreToolGuards(),
    timeoutMs: EVAL_TASK_TIMEOUT_MS,
    ...((await checkpoints.isRepo()) ? { checkpoints } : {}),
  });

  // One task failing is a data point, not the end of the suite: a run that hits
// its wall-clock budget or fails internally is reported as `failed` with the
// reason, and the next task still runs.
  let outcome;
  try {
    outcome = await session.prompt(task.requirement);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      id: task.id,
      status: message.includes("budget_timeout") ? "timeout" : "failed",
      iterations: 0,
      compactions: 0,
      error: message,
      metrics: measureDegradation(log.all()),
    };
  }
  return {
    id: task.id,
    status: outcome.status,
    iterations: outcome.iterations,
    compactions: outcome.compactions,
    metrics: measureDegradation(log.all()),
  };
}

async function main(): Promise<void> {
  const useReal = process.argv.includes("--real");
  const asJson = process.argv.includes("--json");
  const taskIndex = process.argv.indexOf("--task");
  const onlyTask = taskIndex >= 0 ? process.argv[taskIndex + 1] : undefined;
  if (useReal && !hasRealModel()) {
    console.error("--real requested but no provider key is present (PI_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY)");
    process.exitCode = 1;
    return;
  }

  if (!asJson) console.log(`model: ${useReal ? "real provider" : "scripted"}\n`);
  const results: TaskResult[] = [];
  const tasks = [...EVAL_TASKS, ...EXTRA_EVAL_TASKS].filter((task) => !onlyTask || task.id === onlyTask);
  for (const task of tasks) {
    const result = await runTask(task, useReal);
    results.push(result);
    if (!asJson) {
      console.log(`[${result.status.padEnd(8)}] ${result.id}`);
      console.log(`  iterations=${result.iterations} compactions=${result.compactions}`);
      if (result.error) console.log(`  error=${result.error}`);
      console.log(`  ${renderMetrics(result.metrics)}`);
    }
  }

  const completed = results.filter((result) => result.status === "complete").length;
  const totalCompactions = results.reduce((sum, result) => sum + result.compactions, 0);
  const repeatedReads = results.reduce((sum, result) => sum + result.metrics.repeatedReads, 0);
  const repeatedErrors = results.reduce((sum, result) => sum + result.metrics.repeatedErrors, 0);

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          model: useReal ? "real" : "scripted",
          summary: { tasks: results.length, completed, compactions: totalCompactions, repeatedReads, repeatedErrors },
          results,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log("\n=== baseline ===");
  console.log(`tasks=${results.length} completed=${completed} compactions=${totalCompactions}`);
  console.log(`repeatedReads=${repeatedReads} repeatedErrors=${repeatedErrors}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});