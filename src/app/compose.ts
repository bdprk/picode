/**
 * Composition root. The only place that knows which concrete implementation
 * backs each port. Everything here is wiring; there is no logic.
 */

import { join } from "node:path";

import { FakeModel, type ScriptStep } from "../adapters/fake/fake-model.js";
import { FakeSummarizer } from "../adapters/fake/fake-summarizer.js";
import { FakeTools } from "../adapters/fake/fake-tools.js";
import { InMemoryProjectMap, InMemorySkillSource, InMemoryMemoryStore, InMemorySidecarStore, ScriptedRunner } from "../adapters/fake/in-memory-ports.js";
import { InMemoryRunLog } from "../runtime/in-memory-log.js";
import { FileMemoryStore } from "../adapters/fs/memory-store.js";
import { FileProjectMapSource } from "../adapters/fs/project-map.js";
import { FileRunLog } from "../adapters/fs/run-log.js";
import { FileSidecarStore } from "../adapters/fs/sidecar-store.js";
import { FileSkillSource } from "../adapters/fs/skill-source.js";
import { NodeCommandRunner } from "../adapters/process/command-runner.js";
import { WorkspaceTools, workspacePathChecker } from "../adapters/fs/tools.js";
import { FileRepoMap } from "../adapters/fs/repo-map.js";
import { GitCheckpoints } from "../adapters/process/checkpoints.js";
import { checkCommand } from "../core/safety.js";
import { DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from "../core/compaction/policy.js";
import {
  denyDestructiveCommands,
  requireAcceptancePass,
  requireContractBeforeEdit,
  requireContractBeforeWork,
  requireFrozenAcceptancePaths,
  requireIntactContract,
  requireReadBeforeEdit,
  type Guard,
  type PreToolGuard,
} from "../core/guard.js";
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
import type { ModelInfo, SessionPorts, ToolPort } from "../runtime/ports.js";
import { composeSession, type AgentSession } from "../runtime/session.js";
import { ToolRouter } from "../runtime/tool-router.js";

const commandPolicy = { checkCommand };

export interface SessionConfig {
  cwd: string;
  modelInfo: ModelInfo;
  policy?: CompactionPolicy;
  skillsDir?: string;
  /** Swap the model and summarizer for a real provider later. */
  script?: readonly ScriptStep[];
  maxIterations?: number;
  /** Override the inner tool port (tests use fakes). */
  tool?: ToolPort;
  /** Set a huge threshold to demonstrate compaction instead of offload. */
  offloadPolicy?: import("../core/output-offload.js").OffloadPolicy;
}

export interface Assembled {
  session: AgentSession;
  log: FileRunLog;
  router: ToolRouter;
  /** Present only when the workspace is a git repository. */
  checkpoints?: GitCheckpoints;
}

/** Default autonomous wiring: fake provider, real filesystem, real commands. */
export async function buildAutonomousSession(config: SessionConfig): Promise<Assembled> {
  const policy = config.policy ?? DEFAULT_COMPACTION_POLICY;
  const log = await FileRunLog.open(join(config.cwd, ".agent", "run.jsonl"));
  const memory = new FileMemoryStore(join(config.cwd, ".agent", "memory.json"));
  const skills = config.skillsDir
    ? new FileSkillSource(config.skillsDir)
    : new InMemorySkillSource([]);
  const skillsIndex = await skills.list();

  const runner = new NodeCommandRunner(config.cwd, commandPolicy);
  const sidecar = new FileSidecarStore(join(config.cwd, ".agent", "history"));
  // Real tools by default: a demo that cannot touch disk proves nothing.
  const inner = config.tool ?? new WorkspaceTools({ root: config.cwd, runner });
  const repoMap = new FileRepoMap(config.cwd);
  const router = new ToolRouter(
    { log, runId: "session", clock: Date.now, inner },
    buildHandlers({ runner, memory, skills, sidecar, repoMap, root: config.cwd }),
  );

  const ports: SessionPorts = {
    log,
    memory,
    sidecar,
    projectMap: new FileProjectMapSource(config.cwd),
    skills,
    skillsIndex,
    runner,
    summarizer: new FakeSummarizer(),
    model: new FakeModel(config.script ?? []),
    modelInfo: config.modelInfo,
    tool: router,
    policy,
    ...(config.offloadPolicy ? { offloadPolicy: config.offloadPolicy } : {}),
    clock: Date.now,
  };

  // Recoverability is opt-in by repository: a non-repo workspace has nothing
  // to snapshot, and fabricating one would be worse than none.
  const checkpoints = new GitCheckpoints({ root: config.cwd, runner });
  const enabled = await checkpoints.isRepo();

  const session = composeSession({
    ...ports,
    guards: defaultGuards(),
    preToolGuards: defaultPreToolGuards(),
    ...(enabled ? { checkpoints } : {}),
  });
  return { session, log, router, checkpoints: enabled ? checkpoints : undefined };
}

export function buildHandlers(deps: {
  runner?: import("../runtime/ports.js").CommandRunner;
  memory?: import("../runtime/ports.js").MemoryStore;
  skills?: import("../runtime/ports.js").SkillSource;
  sidecar?: import("../runtime/ports.js").SidecarStore;
  repoMap?: import("../runtime/ports.js").RepoMapSource;
  root?: string;
}): ToolHandler[] {
  return [
    new ContractHandler(deps.runner, deps.root ? { root: deps.root, pathExists: workspacePathChecker(deps.root) } : {}),
    new TaskHandler(),
    new MemoryHandler(deps.memory),
    new SkillHandler(deps.skills),
    new HistoryHandler(deps.sidecar),
    new RepoMapHandler(deps.repoMap),
    new TestPlanHandler(deps.repoMap),
  ];
}

export function defaultGuards(): Guard[] {
  return [requireAcceptancePass];
}

export function defaultPreToolGuards(): PreToolGuard[] {
  return [
    denyDestructiveCommands,
    requireContractBeforeWork,
    requireContractBeforeEdit,
    requireIntactContract,
    requireFrozenAcceptancePaths,
    requireReadBeforeEdit,
  ];
}

/** Test/demo wiring: everything in memory, no filesystem touch. */
export function buildInMemorySession(config: {
  modelInfo: ModelInfo;
  script?: readonly ScriptStep[];
  policy?: CompactionPolicy;
  tool?: ToolPort;
  projectMap?: string;
  skills?: readonly import("../core/skills.js").SkillMeta[];
  runner?: import("../runtime/ports.js").CommandRunner;
  repoMap?: import("../runtime/ports.js").RepoMapSource;
  root?: string;
}): {
  session: AgentSession;
  log: import("../runtime/in-memory-log.js").InMemoryRunLog;
  router: ToolRouter;
  sidecar: import("../adapters/fake/in-memory-ports.js").InMemorySidecarStore;
  memory: import("../adapters/fake/in-memory-ports.js").InMemoryMemoryStore;
} {
  const log = new InMemoryRunLog();
  const memory = new InMemoryMemoryStore();
  const sidecar = new InMemorySidecarStore();
  const skills = new InMemorySkillSource(config.skills ?? []);

  const router = new ToolRouter(
    { log, runId: "session", clock: Date.now, inner: config.tool ?? new FakeTools() },
    buildHandlers({ runner: config.runner, memory, skills, sidecar, repoMap: config.repoMap, root: config.root }),
  );

  const session = composeSession({
    log,
    memory,
    sidecar,
    projectMap: new InMemoryProjectMap(config.projectMap),
    skills,
    runner: config.runner ?? new ScriptedRunner(),
    summarizer: new FakeSummarizer(),
    model: new FakeModel(config.script ?? []),
    modelInfo: config.modelInfo,
    tool: router,
    policy: config.policy,
    clock: Date.now,
    guards: defaultGuards(),
    preToolGuards: defaultPreToolGuards(),
  });

  return { session, log, router, sidecar, memory };
}