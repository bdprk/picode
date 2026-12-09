/**
 * Test harness: builds a session over in-memory ports so tests never touch
 * the filesystem or spawn a process.
 */

import { FakeModel, type ScriptStep } from "../src/adapters/fake/fake-model.js";
import { FakeSummarizer } from "../src/adapters/fake/fake-summarizer.js";
import { FakeTools } from "../src/adapters/fake/fake-tools.js";
import {
  InMemoryMemoryStore,
  InMemoryProjectMap,
  InMemorySidecarStore,
  InMemorySkillSource,
  ScriptedRunner,
} from "../src/adapters/fake/in-memory-ports.js";
import { buildHandlers } from "../src/app/compose.js";
import { DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from "../src/core/compaction/policy.js";
import type { ShardKind } from "../src/core/compaction/view.js";
import type { Guard, PreToolGuard } from "../src/core/guard.js";
import type { ReviewerPort } from "../src/core/review.js";
import { InMemoryRunLog } from "../src/runtime/in-memory-log.js";
import type { CommandRunner, ModelInfo, SummarizerPort } from "../src/runtime/ports.js";
import { composeSession, type AgentSession } from "../src/runtime/session.js";
import { ToolRouter, RUNTIME_TOOL_NAMES } from "../src/runtime/tool-router.js";

export const TEST_MODEL: ModelInfo = {
  provider: "fake",
  modelId: "fake-small",
  contextWindow: 200_000,
  maxOutputTokens: 8_000,
};

export const SMALL_MODEL: ModelInfo = {
  provider: "fake",
  modelId: "fake-small",
  contextWindow: 6_000,
  maxOutputTokens: 600,
};

export const SMALL_POLICY: CompactionPolicy = {
  ...DEFAULT_COMPACTION_POLICY,
  reserveTokens: 800,
  triggerRatio: 0.7,
  keepRecentTokens: 1_200,
  topVerbatimCap: 1_500,
};

export interface HarnessOptions {
  script?: readonly ScriptStep[];
  modelInfo?: ModelInfo;
  policy?: CompactionPolicy;
  guards?: readonly Guard[];
  preToolGuards?: readonly PreToolGuard[];
  reviewer?: ReviewerPort;
  runner?: CommandRunner;
  summarizer?: SummarizerPort;
  failShards?: readonly ShardKind[];
  projectMap?: string;
  /** Inner tool port override, for timing or failure scenarios. */
  tool?: import("../src/runtime/ports.js").ToolPort;
  /** Skills visible to the first turn. */
  skills?: readonly import("../src/core/skills.js").SkillMeta[];
  /** Set a huge threshold to test compaction independently of offload. */
  offloadPolicy?: import("../src/core/output-offload.js").OffloadPolicy;
}

export interface Harness {
  session: AgentSession;
  log: InMemoryRunLog;
  router: ToolRouter;
  sidecar: InMemorySidecarStore;
  memory: InMemoryMemoryStore;
  summarizer: SummarizerPort;
}

export function harness(options: HarnessOptions = {}): Harness {
  const log = new InMemoryRunLog();
  const memory = new InMemoryMemoryStore();
  const sidecar = new InMemorySidecarStore();
  const skills = new InMemorySkillSource(options.skills ?? []);
  const summarizer = options.summarizer ?? new FakeSummarizer(options.failShards ?? []);
  const runner = options.runner ?? new ScriptedRunner();

  const router = new ToolRouter(
    { log, runId: "test", clock: Date.now, inner: options.tool ?? new FakeTools() },
    buildHandlers({ runner, memory, skills }),
  );

  const session = composeSession({
    log,
    memory,
    sidecar,
    offloadPolicy: options.offloadPolicy ?? { offloadChars: Number.MAX_SAFE_INTEGER, keepChars: 1_200 },
    projectMap: new InMemoryProjectMap(options.projectMap),
    skills,
    skillsIndex: options.skills ?? [],
    runner,
    summarizer,
    model: new FakeModel(options.script ?? []),
    modelInfo: options.modelInfo ?? TEST_MODEL,
    tool: router,
    policy: options.policy ?? DEFAULT_COMPACTION_POLICY,
    clock: () => Date.now(),
    guards: options.guards ?? [],
    preToolGuards: options.preToolGuards ?? [],
    reviewer: options.reviewer,
  });

  return { session, log, router, sidecar, memory, summarizer };
}

export { RUNTIME_TOOL_NAMES };
export type { AgentSession };