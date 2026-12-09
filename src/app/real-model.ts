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

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";

import { getBuiltinModel, getBuiltinProviders, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

import { FileMemoryStore } from "../adapters/fs/memory-store.js";
import { FileProjectMapSource } from "../adapters/fs/project-map.js";
import { FileRunLog } from "../adapters/fs/run-log.js";
import { FileSidecarStore } from "../adapters/fs/sidecar-store.js";
import { FileLessonsStore } from "../adapters/fs/lessons-store.js";
import { FileSkillSource } from "../adapters/fs/skill-source.js";
import { WorkspaceTools, workspacePathChecker } from "../adapters/fs/tools.js";
import { FileRepoMap } from "../adapters/fs/repo-map.js";
import { PiModelPort, PiSummarizer } from "../adapters/pi/model-port.js";
import { PiReviewer } from "../adapters/pi/reviewer.js";
import { FileDecisionStore, RecordedModelPort } from "../adapters/replay/recorded-model.js";
import { FileObservationStore, RecordedToolPort } from "../adapters/replay/recorded-tool.js";
import { FileCommandResultStore, RecordedCommandRunner } from "../adapters/replay/recorded-command.js";
import { FileSummaryStore, RecordedSummarizerPort } from "../adapters/replay/recorded-summarizer.js";
import { FileVerdictStore, RecordedReviewerPort } from "../adapters/replay/recorded-reviewer.js";
import { NodeCommandRunner } from "../adapters/process/command-runner.js";
import { GitCheckpoints } from "../adapters/process/checkpoints.js";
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

const DEFAULT_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

interface ExternalProvider {
  name: string;
  api: string;
  baseUrl: string;
  apiKey: string;
  models: Array<{
    id: string;
    name?: string;
    contextWindow?: number;
    maxTokens?: number;
    reasoning?: boolean;
    input?: Array<"text" | "image">;
  }>;
}

/**
 * Providers the local Pi installation already knows about (custom gateways,
 * local relays). Reading their config means a developer with a working Pi setup
 * can run this agent without exporting another key.
 */
export function loadExternalProviders(): Record<string, ExternalProvider> {
  if (process.env["PICODE_DISABLE_EXTERNAL"] === "1") return {};
  const candidates = [
    join(homedir(), ".pi", "agent", "models.json"),
    join(homedir(), ".pi", "models.json"),
  ];
  for (const path of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { providers?: Record<string, ExternalProvider> };
      if (parsed.providers) return parsed.providers;
    } catch {
      continue;
    }
  }
  return {};
}

function buildExternalModel(provider: ExternalProvider, modelId: string): { model: Model<string>; apiKey?: string } | null {
  const entry = provider.models.find((candidate) => candidate.id === modelId);
  if (!entry) return null;
  const model = {
    id: entry.id,
    name: entry.name ?? entry.id,
    api: provider.api,
    provider: provider.name,
    baseUrl: provider.baseUrl,
    input: entry.input ?? ["text"],
    cost: DEFAULT_COST,
    contextWindow: entry.contextWindow ?? 128_000,
    maxTokens: entry.maxTokens ?? 8_192,
    reasoning: entry.reasoning ?? false,
  } as unknown as Model<string>;
  return { model, ...(provider.apiKey ? { apiKey: provider.apiKey } : {}) };
}

/** Resolve a concrete pi-ai model object, from the catalog or a local gateway. */
export function getModelObject(provider: string, modelId: string): { model: Model<string>; apiKey?: string } {
  const external = loadExternalProviders();
  const externalProvider = external[provider];
  const ext = externalProvider ? buildExternalModel(externalProvider, modelId) : null;
  if (ext) return ext;
  const builtin = getBuiltinModel(provider as never, modelId as never);
  return { model: builtin };
}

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
  /** Force a smaller window (useful to exercise compaction against a real model). */
  contextWindowOverride?: number;
  /** Disable tool-output offload, so large reads really grow the context. */
  offload?: boolean;
  /** Record every model decision to this JSONL file as the run happens. */
  recordTo?: string;
  /** Answer from a recording instead of the provider; a miss is an error. */
  replayFrom?: string;
}

export interface RealModelSession {
  session: AgentSession;
  log: FileRunLog;
  modelInfo: ModelInfo;
  checkpoints?: GitCheckpoints;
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
  const external = loadExternalProviders();
  if (!envProvider && !apiKey && Object.keys(external).length > 0) {
    // A local Pi gateway is configured; use it unless told otherwise.
    const first = Object.values(external).find((provider) => provider.models.length > 0);
    if (first) {
      return { provider: first.name, modelId: first.models[0]?.id ?? "", ...(first.apiKey ? { apiKey: first.apiKey } : {}) };
    }
  }
  if (envProvider && external[envProvider]) {
    const provider = external[envProvider];
    const id = modelId ?? envModel ?? provider.models[0]?.id;
    if (!id) throw new Error(`provider ${envProvider} has no models`);
    return { provider: envProvider, modelId: id, ...(provider.apiKey ? { apiKey: provider.apiKey } : {}) };
  }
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
  const resolved = getModelObject(chosen.provider, chosen.modelId);
  const model = resolved.model;

  const modelInfo: ModelInfo = {
    provider: chosen.provider,
    modelId: chosen.modelId,
    contextWindow: config.contextWindowOverride ?? model.contextWindow,
    maxOutputTokens: Math.min(model.maxTokens, config.contextWindowOverride ? Math.floor(config.contextWindowOverride / 4) : model.maxTokens),
  };

  const policy = config.policy ?? DEFAULT_COMPACTION_POLICY;
  const log = await FileRunLog.open(join(config.cwd, ".agent", "run.jsonl"));
  const memory = new FileMemoryStore(join(config.cwd, ".agent", "memory.json"));
  const sidecar = new FileSidecarStore(join(config.cwd, ".agent", "history"));
  const lessons = new FileLessonsStore(join(config.cwd, ".agent", "lessons.json"));
  const skills = config.skillsDir ? new FileSkillSource(config.skillsDir) : { list: async () => [], body: async () => "" };
  const skillsIndex = await skills.list();
  const runner = withRecordedCommands(new NodeCommandRunner(config.cwd, commandPolicy), config);

  // The ambient-auth marker means "use the provider's own login"; do not send it.
  const apiKey = resolved.apiKey ?? (chosen.apiKey === AMBIENT_KEY ? undefined : chosen.apiKey);
  // One stable id for the whole session: it is what keeps a long conversation
  // on one provider cache shard instead of drifting between them.
  const sessionId = `picode-${process.pid}-${Date.now().toString(36)}`;
  const adapterOptions = {
    model,
    ...(apiKey ? { apiKey } : {}),
    // Never ask for more output than the window can hold: a provider would
    // reject the request. modelInfo already accounts for an overridden window.
    maxOutputTokens: Math.min(8_000, model.maxTokens, modelInfo.maxOutputTokens),
    sessionId,
  };

  const router = new ToolRouter(
    { log, runId: "session", clock: Date.now, inner: new WorkspaceTools({ root: config.cwd, runner }) },
    buildHandlersWith({ runner, memory, skills, sidecar, repoMap: new FileRepoMap(config.cwd) }),
  );

  const checkpoints = new GitCheckpoints({ root: config.cwd, runner });
  const checkpointed = await checkpoints.isRepo();
  // Capture the run's base before any checkpoint commit exists.
  const baseRef = (await checkpoints.baseSha()) ?? undefined;

  const session = composeSession({
    log,
    memory,
    sidecar,
    projectMap: new FileProjectMapSource(config.cwd),
    skills,
    skillsIndex,
    runner,
    lessons,
    summarizer: withRecordedSummarizer(new PiSummarizer(adapterOptions), config),
    model: withRecording(new PiModelPort(adapterOptions), config),
    modelInfo,
    tool: withRecordedTools(router, config, log),
    policy,
    clock: Date.now,
    guards: defaultGuards(),
    preToolGuards: defaultPreToolGuards(),
    ...(config.maxIterations !== undefined ? { maxIterations: config.maxIterations } : {}),
    ...(config.maxToolCalls !== undefined ? { maxToolCalls: config.maxToolCalls } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(checkpointed ? { checkpoints } : {}),
    ...(config.offload === false
      ? { offloadPolicy: { offloadChars: Number.MAX_SAFE_INTEGER, keepChars: 1_200 } }
      : {}),
    // A reviewer with its own context: it reads the diff, not the author's story.
    reviewer: withRecordedReviewer(new PiReviewer({
      root: config.cwd,
      runner,
      model,
      ...(apiKey ? { apiKey } : {}),
      ...(baseRef ? { baseRef } : {}),
      maxOutputTokens: 2_000,
    }), config),
  });

  return { session, log, modelInfo, checkpoints: checkpointed ? checkpoints : undefined };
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
function withRecordedCommands(
  inner: import("../runtime/ports.js").CommandRunner,
  config: RealModelConfig,
): import("../runtime/ports.js").CommandRunner {
  if (config.replayFrom) {
    return new RecordedCommandRunner(inner, new FileCommandResultStore(config.replayFrom + ".commands"), { mode: "replay" });
  }
  if (config.recordTo) {
    return new RecordedCommandRunner(inner, new FileCommandResultStore(config.recordTo + ".commands"), { mode: "record" });
  }
  return inner;
}

function withRecordedReviewer(
  inner: import("../runtime/ports.js").ReviewerPort,
  config: RealModelConfig,
): import("../runtime/ports.js").ReviewerPort {
  if (config.replayFrom) {
    return new RecordedReviewerPort(inner, new FileVerdictStore(config.replayFrom + ".reviews"), { mode: "replay" });
  }
  if (config.recordTo) {
    return new RecordedReviewerPort(inner, new FileVerdictStore(config.recordTo + ".reviews"), { mode: "record" });
  }
  return inner;
}

function withRecordedSummarizer(
  inner: import("../runtime/ports.js").SummarizerPort,
  config: RealModelConfig,
): import("../runtime/ports.js").SummarizerPort {
  if (config.replayFrom) {
    return new RecordedSummarizerPort(inner, new FileSummaryStore(config.replayFrom + ".summaries"), {
      mode: "replay",
    });
  }
  if (config.recordTo) {
    return new RecordedSummarizerPort(inner, new FileSummaryStore(config.recordTo + ".summaries"), {
      mode: "record",
    });
  }
  return inner;
}

function withRecordedTools(
  inner: import("../runtime/ports.js").ToolPort,
  config: RealModelConfig,
  log: import("../runtime/ports.js").RunLog,
): import("../runtime/ports.js").ToolPort {
  const sideEffects = {
    size: () => log.all().length,
    since: (size: number) => log.all().slice(size),
    appendRecorded: async (events: readonly import("../core/events.js").AgentEvent[]) => {
      const all = log.all();
      const runId = all[all.length - 1]?.runId ?? "session";
      for (const event of events) await log.append({ ...event, runId } as never);
    },
  };
  if (config.replayFrom) {
    return new RecordedToolPort(inner, new FileObservationStore(config.replayFrom + ".tools"), { mode: "replay", sideEffects });
  }
  if (config.recordTo) {
    return new RecordedToolPort(inner, new FileObservationStore(config.recordTo + ".tools"), { mode: "record", sideEffects });
  }
  return inner;
}

function withRecording(inner: import("../runtime/ports.js").ModelPort, config: RealModelConfig): import("../runtime/ports.js").ModelPort {
  if (config.replayFrom) {
    return new RecordedModelPort(inner, new FileDecisionStore(config.replayFrom), { mode: "replay" });
  }
  if (config.recordTo) {
    return new RecordedModelPort(inner, new FileDecisionStore(config.recordTo), { mode: "record" });
  }
  return inner;
}

export function hasRealModel(): boolean {
  const external = loadExternalProviders();
  if (Object.values(external).some((provider) => provider.models.length > 0)) return true;
  return Boolean(
    process.env["PI_API_KEY"] ??
      process.env["ANTHROPIC_API_KEY"] ??
      process.env["OPENAI_API_KEY"] ??
      process.env["DEEPSEEK_API_KEY"],
  );
}