/**
 * Contract freezing and tamper detection.
 *
 * With no human in the loop, "done is decided by tests" only holds if the
 * agent cannot quietly weaken the tests. Three defences, all deterministic:
 *
 *   1. The contract is hashed at Gate 0. Changing it needs an explicit
 *      contract_revised event that records the reason.
 *   2. The acceptance checks must fail on the untouched code (red-first),
 *      unless the contract declares `initialExpectation: "na"` with a reason.
 *   3. Weakened assertions are detected from a diff of the acceptance files.
 */

import type { AcceptanceContract } from "./acceptance.js";
import type { AgentEvent } from "./events.js";
import { latestRunStartSeq } from "./events.js";
import { compareCodeUnits } from "./replay-key.js";

export type InitialExpectation = "red" | "na";

export interface SealedContract extends AcceptanceContract {
  /** sha256 over the requirement and criteria, computed at Gate 0. */
  seal: string;
  /** "red": checks must fail before the fix. "na": declared with a reason. */
  initialExpectation: InitialExpectation;
  /** Required when initialExpectation is "na". */
  expectationReason?: string;
  /** Files the agent must not modify without a revision event. */
  frozenPaths: string[];
}

export function sealContract(input: {
  requirement: string;
  criteria: AcceptanceContract["criteria"];
  assumptions?: string[];
  outOfScope?: string[];
  initialExpectation?: InitialExpectation;
  expectationReason?: string;
  frozenPaths?: string[];
}): SealedContract {
  const base = {
    requirement: input.requirement,
    criteria: [...input.criteria].sort((a, b) => compareCodeUnits(a.id, b.id)),
    assumptions: input.assumptions ?? [],
    outOfScope: input.outOfScope ?? [],
  };
  const seal = hashContract(base);
  return {
    ...base,
    seal,
    initialExpectation: input.initialExpectation ?? "red",
    ...(input.expectationReason ? { expectationReason: input.expectationReason } : {}),
    frozenPaths: input.frozenPaths ?? [],
  };
}

/**
 * Pure non-cryptographic digest (FNV-1a, 64-bit via two 32-bit lanes).
 *
 * Not a security primitive: its job is to detect a quiet edit to the contract
 * between sealing and completion. Deliberately node-free so core stays testable
 * and replayable without an environment.
 */
export function digest(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function hashContract(contract: Pick<AcceptanceContract, "requirement" | "criteria">): string {
  const canonical = JSON.stringify({
    requirement: contract.requirement,
    criteria: [...contract.criteria].sort((a, b) => compareCodeUnits(a.id, b.id)),
  });
  return digest(canonical);
}

export interface ContractAudit {
  ok: boolean;
  problems: string[];
}

/** Verify the recorded contract still matches its seal and its declared intent. */
export function auditContract(events: readonly AgentEvent[]): ContractAudit {
  const problems: string[] = [];
  let recorded: SealedContract | null = null;
  for (const event of events) {
    if (event.type === "contract_recorded") recorded = event.contract as SealedContract;
  }
  if (!recorded) return { ok: false, problems: ["no contract recorded"] };

  const expected = hashContract(recorded);
  if (recorded.seal && recorded.seal !== expected) {
    problems.push("contract contents changed after sealing");
  }
  if (recorded.initialExpectation === "na" && !recorded.expectationReason?.trim()) {
    problems.push('initialExpectation "na" requires a written reason');
  }

  const revisions = events.filter((event) => event.type === "contract_revised");
  if (problems.length > 0 && revisions.length === 0) {
    problems.push("contract changed without a contract_revised event");
  }

  return { ok: problems.length === 0, problems };
}

/**
 * Red-first evidence: the first acceptance run must have failed. A contract
 * that passes on untouched code proves nothing about the change.
 */
export function redFirstEvidence(events: readonly AgentEvent[]): { ok: boolean; detail: string } {
  const recorded = [...events].reverse().find((event) => event.type === "contract_recorded");
  const contract = recorded?.type === "contract_recorded" ? (recorded.contract as SealedContract) : null;
  if (!contract || !recorded) return { ok: false, detail: "no contract" };
  if (contract.initialExpectation === "na") {
    return { ok: true, detail: `red-first waived: ${contract.expectationReason ?? "(no reason)"}` };
  }

  // The log is shared across runs in one repository: only evidence recorded
  // after the latest seal and after this run started belongs to the contract
  // being proven now.
  const bound = Math.max(recorded.type === "contract_recorded" ? recorded.seq : 0, latestRunStartSeq(events));

  // The runtime records the contract's own checks at seal time, before any
  // edit. That baseline is stronger than trusting the model to run red first.
  const baseline = events.find((event) => event.type === "baseline_checked" && event.seq > bound);
  if (baseline?.type === "baseline_checked") {
    const anyFailed = baseline.results.some((result) => !result.ok);
    if (anyFailed) return { ok: true, detail: "baseline failed before any edit, as expected" };
    if (alreadySatisfiedAtBase(events)) {
      return {
        ok: true,
        detail: "the user-named check already passes on the untouched tree; nothing to change",
      };
    }
    return {
      ok: false,
      detail:
        "baseline passed before any edit; the checks may not test anything. " +
        "Record a stricter contract (contract_set) whose checks fail on the untouched tree, then repair.",
    };
  }

  const firstRun = events.find((event) => event.type === "acceptance_checked" && event.seq > bound);
  if (!firstRun || firstRun.type !== "acceptance_checked") {
    return { ok: false, detail: "acceptance never ran in this run. Call acceptance_run." };
  }
  const allFailed = firstRun.results.every((result) => !result.ok);
  return allFailed
    ? { ok: true, detail: "first run failed as expected" }
    : {
        ok: false,
        detail:
          "first run passed before any change; the checks may not test anything. " +
          "Record a stricter contract (contract_set) whose checks fail on the untouched tree, then repair.",
      };
}

/**
 * "Nothing to change" is a legitimate outcome: the user asked for a fix that a
 * previous run in the same repository already applied. Accepting that without
 * proof would let any weak check rubber-stamp an empty run, so the exception is
 * narrow:
 *
 *   - the contract was sealed in *this* run, and its baseline (run before any
 *     edit) passes;
 *   - the run made no edits;
 *   - at least one criterion is the user's own words, not one the model
 *     invented — its check text appears in the requirement;
 *   - that criterion passed in the baseline.
 *
 * Then the untouched tree already satisfies the user's own check, and the
 * honest result is "already satisfied" rather than a manufactured change.
 */
export function alreadySatisfiedAtBase(events: readonly AgentEvent[]): boolean {
  const recorded = [...events].reverse().find((event) => event.type === "contract_recorded");
  if (!recorded || recorded.type !== "contract_recorded") return false;
  const contract = recorded.contract as SealedContract;
  const start = latestRunStartSeq(events);
  if (recorded.seq < start) return false;

  const baseline = events.find((event) => event.type === "baseline_checked" && event.seq > recorded.seq);
  if (!baseline || baseline.type !== "baseline_checked") return false;
  if (baseline.results.some((result) => !result.ok)) return false;

  const edited = events.some(
    (event) =>
      event.type === "tool_completed" &&
      event.status === "success" &&
      (event.name === "edit" || event.name === "write") &&
      event.seq >= start,
  );
  if (edited) return false;

  const userText = events
    .filter(
      (event): event is Extract<AgentEvent, { type: "user_message" }> =>
        event.type === "user_message" && event.seq >= start,
    )
    .map((event) => normalizeForMatch(event.text))
    .join(" ");

  return contract.criteria.some((criterion) => {
    const needle = normalizeForMatch(criterion.check);
    if (needle.length === 0) return false;
    const result = baseline.results.find((candidate) => candidate.id === criterion.id);
    return result?.ok === true && userText.includes(needle);
  });
}

function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/[`'"]/g, "").replace(/\s+/g, " ").trim();
}

const WEAKENING_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\.(skip|only)\s*\(/, label: "test focus/skip modifier added" },
  { pattern: /\bx(it|describe)\s*\(/, label: "test disabled" },
  { pattern: /@pytest\.mark\.(skip|xfail)/, label: "pytest skip/xfail added" },
  { pattern: /assert\s*\(\s*true\s*\)/, label: "assertion replaced with a tautology" },
  { pattern: /assertTrue\(\s*true\s*\)/, label: "assertion replaced with a tautology" },
  { pattern: /expect\(\s*true\s*\)\.toBe\(\s*true\s*\)/, label: "assertion replaced with a tautology" },
];

export interface TamperFinding {
  path: string;
  label: string;
  line: number;
}

/**
 * Compare acceptance files before and after. Deleted tests, added skip/only
 * modifiers, and tautological assertions all count as tampering.
 */
export function detectTampering(before: Record<string, string>, after: Record<string, string>): TamperFinding[] {
  const findings: TamperFinding[] = [];

  for (const [path, beforeText] of Object.entries(before)) {
    const afterText = after[path];
    if (afterText === undefined) {
      findings.push({ path, label: "acceptance file deleted", line: 0 });
      continue;
    }
    if (afterText === beforeText) continue;

    const beforeTests = countTests(beforeText);
    const afterTests = countTests(afterText);
    if (afterTests < beforeTests) {
      findings.push({ path, label: `tests removed (${beforeTests} -> ${afterTests})`, line: 0 });
    }

    afterText.split("\n").forEach((line, index) => {
      for (const rule of WEAKENING_PATTERNS) {
        if (rule.pattern.test(line) && !rule.pattern.test(beforeText)) {
          findings.push({ path, label: rule.label, line: index + 1 });
        }
      }
    });
  }

  return findings;
}

function countTests(text: string): number {
  return (text.match(/\b(it|test|specify)\s*\(/g) ?? []).length;
}