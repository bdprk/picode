/**
 * Real-model entry point.
 *
 * Everything here is opt-in: without a provider key the fake path is used, so
 * demos and tests never need network. With a key, the same runtime runs against
 * a real model, which is what makes the token meter and cache metering mean
 * something.
 *
 * Usage:  PI_PROVIDER=anthropic PI_MODEL=claude-sonnet-4-5 node ...
 */

import { join } from "node:path";

import { getBuiltinModel, getBuiltinProviders, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

import { FileMemoryStore } from "../adapters/fs/memory-store.js";
import { FileProjectMapSource } from "../adapters/fs/project-map.js";
import { FileRunLog } from "../adapters/fs/run-log.js";
import { FileSidecarStore } from "../adapters/fs/sidecar-store.js";
import { FileSkillSource } from "../adapters/fs/skill-source.js";
import { WorkspaceTools, workspacePathChecker } from "../adapters/fs/tools.js";
import { FileRepoMap } from "../adapters/fs/repo-map.js";
import { PiModelPort, PiSummarizer } from "../adapters/pi/model-port.js";
import { PiReviewer } from "../adapters/pi/reviewer.js";
import { NodeCommandRunner } from "../adapters/process/command-runner.js";
import { checkCommand } from "../core/safety.js";
import { DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from "../core/compaction/policy.js";
import type { ModelInfo } from "../core/types.js";
import {
  TaskHandler,
  ContractHandler,
  HistoryHandler,
  MemoryHandler,
  RepoMapHandler,
  SkillHandler,
  TestPlanHandler,
  type ToolHandler,
} from "../runtime/handlers.js";
import { composeSession, type AgentSession } from "../runtime/session.js";
import { ToolRouter } from "../runtime/tool-router.js";
import { defaultGuards, defaultPreToolGuards } from "./compose.js";

const commandPolicy = { checkCommand };
const AMBIENT_KEY = "<authenticated>";

export interface RealModelConfig {
  cwd: string;
  provider: string;
  modelId: string;
  apiKey?: string;
  skillsDir?: string;
  policy?: CompactionPolicy;
  maxIterations?: number;
  maxToolCalls?: number;
  timeoutMs?: number;
}

export interface RealModelSession {
  session: AgentSession;
  log: FileRunLog;
  modelInfo: ModelInfo;
}

/**
 * Pick a provider/model. Preference order: explicit argument, ambient auth
 * (no key needed), then the first catalog model that is usable.
 */
export function resolveModel(provider?: string, modelId?: string): { provider: string; modelId: string; apiKey?: string } {
  const envProvider = process.env["PI_PROVIDER"];
  const envModel = process.env["PI_MODEL"];
  const providerKeys: Array<{ provider: string; key: string }> = [
    { provider: "anthropic", key: process.env["ANTHROPIC_API_KEY"] ?? "" },
    { provider: "openai", key: process.env["OPENAI_API_KEY"] ?? "" },
    { provider: "deepseek", key: process.env["DEEPSEEK_API_KEY"] ?? "" },
  ].filter((entry) => entry.key.length > 0);
  const apiKey = process.env["PI_API_KEY"] ?? providerKeys[0]?.key;

  const chosenProvider = provider ?? envProvider;
  if (chosenProvider) {
    const id = modelId ?? envModel;
    if (!id) {
      const first = getBuiltinModels(chosenProvider as never)[0]?.id;
      if (!first) throw new Error(`provider ${chosenProvider} has no models in the catalog`);
      return { provider: chosenProvider, modelId: first, ...(apiKey ? { apiKey } : {}) };
    }
    return { provider: chosenProvider, modelId: id, ...(apiKey ? { apiKey } : {}) };
  }

  const providers = getBuiltinProviders();
  // Prefer a provider we actually have a key for; otherwise fall back to the
  // first known provider and let the request fail with a clear auth error.
  const keyed = providerKeys.find((entry) => providers.includes(entry.provider as never))?.provider;
  const preferred =
    keyed ??
    ["anthropic", "openai", "deepseek", "zai"].find((name) => providers.includes(name as never));
  if (!preferred) throw new Error("no known provider in the catalog");
  const first = getBuiltinModels(preferred as never)[0]?.id;
  if (!first) throw new Error(`provider ${preferred} has no models`);
  return { provider: preferred, modelId: first, ...(apiKey ? { apiKey } : {}) };
}

export async function buildRealModelSession(config: RealModelConfig): Promise<RealModelSession> {
  const chosen = resolveModel(config.provider, config.modelId);
  const model = getBuiltinModel(chosen.provider as never, chosen.modelId as never);

  const modelInfo: ModelInfo = {
    provider: chosen.provider,
    modelId: chosen.modelId,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxTokens,
  };

  const policy = config.policy ?? DEFAULT_COMPACTION_POLICY;
  const log = await FileRunLog.open(join(config.cwd, ".agent", "run.jsonl"));
  const memory = new FileMemoryStore(join(config.cwd, ".agent", "memory.json"));
  const sidecar = new FileSidecarStore(join(config.cwd, ".agent", "history"));
  const skills = config.skillsDir ? new FileSkillSource(config.skillsDir) : { list: async () => [], body: async () => "" };
  const skillsIndex = await skills.list();
  const runner = new NodeCommandRunner(config.cwd, commandPolicy);

  // The ambient-auth marker means "use the provider's own login"; do not send it.
  const apiKey = chosen.apiKey === AMBIENT_KEY ? undefined : chosen.apiKey;
  // One stable id for the whole session: it is what keeps a long conversation
  // on one provider cache shard instead of drifting between them.
  const sessionId = `picode-${process.pid}-${Date.now().toString(36)}`;
  const adapterOptions = {
    model,
    ...(apiKey ? { apiKey } : {}),
    maxOutputTokens: Math.min(8_000, model.maxTokens),
    sessionId,
  };

  const router = new ToolRouter(
    { log, runId: "session", clock: Date.now, inner: new WorkspaceTools({ root: config.cwd, runner }) },
    buildHandlersWith({ runner, memory, skills, sidecar, repoMap: new FileRepoMap(config.cwd) }),
  );

  const session = composeSession({
    log,
    memory,
    sidecar,
    projectMap: new FileProjectMapSource(config.cwd),
    skills,
    skillsIndex,
    runner,
    summarizer: new PiSummarizer(adapterOptions),
    model: new PiModelPort(adapterOptions),
    modelInfo,
    tool: router,
    policy,
    clock: Date.now,
    guards: defaultGuards(),
    preToolGuards: defaultPreToolGuards(),
    ...(config.maxIterations !== undefined ? { maxIterations: config.maxIterations } : {}),
    ...(config.maxToolCalls !== undefined ? { maxToolCalls: config.maxToolCalls } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    // A reviewer with its own context: it reads the diff, not the author's story.
    reviewer: new PiReviewer({
      root: config.cwd,
      runner,
      model,
      ...(apiKey ? { apiKey } : {}),
      maxOutputTokens: 2_000,
    }),
  });

  return { session, log, modelInfo };
}

function buildHandlersWith(deps: {
  runner: import("../runtime/ports.js").CommandRunner;
  memory: import("../runtime/ports.js").MemoryStore;
  skills: import("../runtime/ports.js").SkillSource;
  sidecar: import("../runtime/ports.js").SidecarStore;
  repoMap: import("../runtime/ports.js").RepoMapSource;
}): ToolHandler[] {
  return [
    new ContractHandler(deps.runner),
    new TaskHandler(),
    new MemoryHandler(deps.memory),
    new SkillHandler(deps.skills),
    new HistoryHandler(deps.sidecar),
    new RepoMapHandler(deps.repoMap),
    new TestPlanHandler(deps.repoMap),
  ];
}

/** Whether a real provider looks usable in this environment. */
export function hasRealModel(): boolean {
  return Boolean(
    process.env["PI_API_KEY"] ??
      process.env["ANTHROPIC_API_KEY"] ??
      process.env["OPENAI_API_KEY"] ??
      process.env["DEEPSEEK_API_KEY"],
  );
}