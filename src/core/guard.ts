/**
 * Deterministic guardrails. A guard is a pure function over the event log; it
 * cannot be talked out of a violation by the model, unlike a prompt.
 */

import type { AgentEvent } from "./events.js";
import { latestRunStartSeq, scopeToCurrentRun } from "./events.js";
import { hasContract, latestContract, latestSealSeq } from "./acceptance.js";
import { alreadySatisfiedAtBase, auditContract, redFirstEvidence, type SealedContract } from "./acceptance-integrity.js";
import { checkCommand, checkToolName } from "./safety.js";
import type { ToolIntent } from "./types.js";

export interface GuardViolation {
  code: string;
  message: string;
}

export type Guard = (events: readonly AgentEvent[]) => GuardViolation | null;

/** Runs before a tool executes, so a bad action is refused rather than undone. */
export type PreToolGuard = (
  events: readonly AgentEvent[],
  intent: ToolIntent,
) => GuardViolation | null;

/** Gate 0: no code changes before the requirement is a set of executable checks. */
export const requireContractBeforeEdit: PreToolGuard = (events, intent) => {
  if (intent.name !== "edit" && intent.name !== "write") return null;
  if (hasContract(events)) return null;
  return {
    code: "contract_before_edit",
    message:
      "No acceptance contract recorded. Call contract_set with runnable criteria before editing code.",
  };
};

/**
 * A coding task must have a contract before real work starts. A small amount of
 * exploration is fine (read, ls, grep, repo_map), but once the agent starts
 * running commands or writing, an unsealed contract would make "done"
 * unprovable. After a few exploratory calls, every non-contract tool is refused.
 */
export const requireContractBeforeWork: PreToolGuard = (events, intent) => {
  if (hasContract(events)) return null;
  if (intent.name === "contract_set" || intent.name === "contract_show") return null;

  const EXPLORATION = new Set(["read", "ls", "grep", "repo_map", "test_plan", "history_search", "history_recover"]);
  // Count only this run's calls: an earlier run's exploration must not consume
  // the new run's allowance before it has done anything.
  const toolCalls = scopeToCurrentRun(events).filter((event) => event.type === "tool_started").length;
  if (EXPLORATION.has(intent.name) && toolCalls < 6) return null;

  return {
    code: "contract_required",
    message:
      "No acceptance contract. Call contract_set with runnable criteria before running commands or changing code.",
  };
};

/** No confirmation prompts: unknown tools and destructive commands are refused. */
export const denyDestructiveCommands: PreToolGuard = (_events, intent) => {
  const tool = checkToolName(intent.name);
  if (!tool.allowed) {
    return { code: "tool_not_allowed", message: tool.reason ?? `tool not allowed: ${intent.name}` };
  }
  if (intent.name === "bash") {
    const command = typeof intent.arguments["command"] === "string" ? intent.arguments["command"] : "";
    const verdict = checkCommand(command);
    if (!verdict.allowed) {
      return { code: "destructive_command", message: verdict.reason ?? "command denied" };
    }
  }
  return null;
};

/**
 * Gate 0 integrity: a sealed contract whose hash no longer matches, or that
 * was never revised through the proper event, blocks all edits.
 */
export const requireIntactContract: PreToolGuard = (events, intent) => {
  if (intent.name !== "edit" && intent.name !== "write") return null;
  if (!hasContract(events)) return null; // handled by requireContractBeforeEdit

  const audit = auditContract(events);
  if (audit.ok) return null;
  return {
    code: "contract_tampered",
    message: `Contract integrity failed: ${audit.problems.join("; ")}. Record a contract_revised event with the reason, then re-seal.`,
  };
};

/** Acceptance files stay frozen; changing one requires a revision event. */
/** Only test-like paths are frozen: freezing a source file would block the task. */
export function isFrozenCandidate(path: string): boolean {
  const testDir = /(?:^|[\/])(?:test|tests|__tests__|acceptance|spec)[\/]/;
  const testFile = /[._-](?:test|spec)\.[cm]?[jt]sx?$/i;
  return testDir.test(path) || testFile.test(path);
}
export const requireFrozenAcceptancePaths: PreToolGuard = (events, intent) => {
  if (intent.name !== "edit" && intent.name !== "write") return null;

  const contract = latestContract(events) as SealedContract | null;
  const frozen = (contract?.frozenPaths ?? []).filter(isFrozenCandidate);
  if (frozen.length === 0) return null;

  const path = typeof intent.arguments["path"] === "string" ? intent.arguments["path"] : "";
  if (!path) return null;
  if (!frozen.some((target) => path === target || path.endsWith(target))) return null;

  const revised = events.some((event) => event.type === "contract_revised");
  if (revised) return null;

  return {
    code: "frozen_acceptance_path",
    message: `${path} is part of the frozen acceptance set. Record a contract_revised event with the reason before changing it.`,
  };
};

const TEST_COMMAND = /\b(npm test|pnpm test|yarn test|vitest|jest|pytest|go test|cargo test|make test)\b/i;

/**
 * A test run is required after *code* changes, not after a note or a document
 * was written: gating a .md write on the test suite is noise, not proof.
 */
const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "cjs", "mjs", "py", "go", "rs", "java", "rb", "php",
  "c", "cc", "cpp", "h", "hpp", "cs", "kt", "kts", "swift", "scala", "sh",
]);

export function isCodePath(path: string): boolean {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? "";
  if (base === "package.json") return true;
  const dot = base.lastIndexOf(".");
  return dot >= 0 && CODE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

/**
 * Layer 2 gate: an agent that edited code must have run a real test command
 * successfully before it is allowed to declare the work complete.
 */
export const requireTestsAfterEdits: Guard = (events) => {
  let lastEdit = 0;
  const commandByCall = new Map<string, string>();
  const pathByCall = new Map<string, string>();

  for (const event of events) {
    if (event.type === "tool_started") {
      const command = typeof event.input["command"] === "string" ? event.input["command"] : "";
      if (command) commandByCall.set(event.toolCallId, command);
      const path = typeof event.input["path"] === "string" ? event.input["path"] : "";
      if (path) pathByCall.set(event.toolCallId, path);
    }
    if (
      event.type === "tool_completed" &&
      event.status === "success" &&
      (event.name === "edit" || event.name === "write")
    ) {
      const path = pathByCall.get(event.toolCallId) ?? "";
      // Unknown path: stay conservative and require the tests.
      if (path === "" || isCodePath(path)) lastEdit = Math.max(lastEdit, event.seq);
    }
  }

  if (lastEdit === 0) return null;

  let lastPassingTest = 0;
  for (const event of events) {
    if (event.type !== "tool_completed" || event.status !== "success" || event.name !== "bash") continue;
    const command = commandByCall.get(event.toolCallId) ?? "";
    if (TEST_COMMAND.test(command)) lastPassingTest = Math.max(lastPassingTest, event.seq);
  }

  if (lastPassingTest > lastEdit) return null;

  return {
    code: "tests_after_edits",
    message:
      "Code was edited but no test command has passed afterwards. Run the test suite and fix failures before completing.",
  };
};

/**
 * Gate 0 completion check: every acceptance criterion must have run and passed
 * against the *current* code. An edit after the last run makes it stale.
 */
export function requireAcceptancePass(events: readonly AgentEvent[]): GuardViolation | null {
  const contract = latestContract(events);
  if (!contract) return null;

  // Integrity first: a tampered contract invalidates any green result.
  const audit = auditContract(events);
  if (!audit.ok) {
    return {
      code: "contract_tampered",
      message: `Contract integrity failed: ${audit.problems.join("; ")}`,
    };
  }

  // A fresh run whose user-named check already passes on the untouched tree has
  // nothing to change; the baseline recorded at seal time is its evidence.
  if (alreadySatisfiedAtBase(events)) return null;

  let lastCheck: Extract<AgentEvent, { type: "acceptance_checked" }> | null = null;
  let lastEdit = 0;
  for (const event of events) {
    if (event.type === "acceptance_checked") lastCheck = event;
    if (
      event.type === "tool_completed" &&
      event.status === "success" &&
      (event.name === "edit" || event.name === "write")
    ) {
      lastEdit = Math.max(lastEdit, event.seq);
    }
  }

  // The log is shared across runs in one repository. Acceptance recorded under
  // an earlier seal — or in an earlier run — says nothing about the current
  // tree. A fresh run must prove the current state, even when it believes the
  // work was already done.
  const sealSeq = Math.max(latestSealSeq(events), latestRunStartSeq(events));

  if (!lastCheck) {
    return {
      code: "acceptance_not_run",
      message: "An acceptance contract exists but its checks were never run. Call acceptance_run.",
    };
  }

  if (lastCheck.seq < sealSeq) {
    return {
      code: "acceptance_stale",
      message: "Acceptance was last run before the current contract or run started. Call acceptance_run on the current tree.",
    };
  }

  // Red-first evidence: the first run must have failed, or the contract must
  // have declared why that is not applicable.
  const red = redFirstEvidence(events);
  if (!red.ok) {
    return { code: "red_first_missing", message: red.detail };
  }

  if (lastCheck.seq < lastEdit) {
    return {
      code: "acceptance_stale",
      message: "Code changed after the last acceptance run. Re-run acceptance_run on the current code.",
    };
  }
  const failed = lastCheck.results.filter((result) => !result.ok);
  if (failed.length > 0) {
    return {
      code: "acceptance_failed",
      message: `Acceptance failed for: ${failed.map((result) => result.id).join(", ")}`,
    };
  }
  return null;
}

/**
 * Editing a file the agent has never read, and did not just create, is the
 * classic symptom of acting on a stale belief about the repository. Applied
 * before the edit runs so the mistake cannot land.
 *
 * `write` is exempt: creating a new file legitimately has nothing to read.
 */
export const requireReadBeforeEdit: PreToolGuard = (events, intent) => {
  if (intent.name !== "edit") return null;
  const path = typeof intent.arguments["path"] === "string" ? intent.arguments["path"] : "";
  if (!path) return null;

  // A read from an earlier run in the same repo does not mean the *current*
  // context has seen the file: only this run's reads and writes count.
  for (const event of scopeToCurrentRun(events)) {
    if (event.type !== "tool_started") continue;
    const seen = typeof event.input["path"] === "string" ? event.input["path"] : "";
    if (seen !== path) continue;
    // Only a read, or a write that created the file, satisfies the gate. A
    // previous edit does not: editing twice without ever reading means the
    // agent is guessing at contents it never looked at.
    if (event.name === "read" || event.name === "write") return null;
  }

  return {
    code: "read_before_edit",
    message: `${path} has not been read or created in this run. Read it before editing.`,
  };
};

/** Kept for trace-level auditing over a finished run. */
export const auditReadBeforeEdit: Guard = (events) => {
  const read = new Set<string>();
  for (const event of scopeToCurrentRun(events)) {
    if (event.type !== "tool_started") continue;
    const path = typeof event.input["path"] === "string" ? event.input["path"] : undefined;
    if (path && event.name === "read") read.add(path);
    if (path && (event.name === "edit" || event.name === "write") && !read.has(path)) {
      return {
        code: "read_before_edit",
        message: `Edited ${path} without reading it first. Read the file before changing it.`,
      };
    }
  }
  return null;
};