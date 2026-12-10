/**
 * Acceptance contract: the requirement translated into executable checks
 * before any code is written. When there is no human in the loop, this is what
 * decides whether the work is done.
 */

import type { AgentEvent } from "./events.js";
import { latestRunStartSeq } from "./events.js";

export interface AcceptanceCriterion {
  id: string;
  /** A command that can actually run, e.g. "npm test -- compaction". */
  check: string;
  /** What success looks like: exit code, output match, file existence. */
  expect: string;
}

export interface AcceptanceContract {
  /** The user's requirement, quoted verbatim. Never summarized. */
  requirement: string;
  criteria: AcceptanceCriterion[];
  /** Decisions the agent made because the requirement was silent. */
  assumptions: string[];
  /** Explicitly excluded work. */
  outOfScope: string[];
}

export interface ContractValidation {
  ok: boolean;
  errors: string[];
}

/**
 * Validate a contract that came from a model, so every field is untrusted.
 * A missing `criteria[].check` must be a validation error, not a crash: the
 * model is allowed to send malformed arguments, and the handler must survive it.
 */
export function validateContract(contract: AcceptanceContract): ContractValidation {
  const errors: string[] = [];
  const requirement = typeof contract.requirement === "string" ? contract.requirement.trim() : "";
  if (!requirement) errors.push("requirement must not be empty");

  const criteria = Array.isArray(contract.criteria) ? contract.criteria : [];
  if (criteria.length === 0) errors.push("at least one acceptance criterion is required");

  const seenIds = new Set<string>();
  for (const raw of criteria) {
    const criterion = (raw ?? {}) as { id?: unknown; check?: unknown; expect?: unknown };
    const id = typeof criterion.id === "string" ? criterion.id.trim() : "";
    const check = typeof criterion.check === "string" ? criterion.check.trim() : "";
    const expect = typeof criterion.expect === "string" ? criterion.expect.trim() : "";
    if (!id) errors.push("criterion id must not be empty");
    else if (seenIds.has(id)) errors.push(`criterion id ${id} is duplicated; ids must be unique`);
    else seenIds.add(id);
    if (!check) errors.push(`criterion ${id || "(unnamed)"} has no runnable check`);
    if (!expect) errors.push(`criterion ${id || "(unnamed)"} has no expected result`);
  }
  return { ok: errors.length === 0, errors };
}

export function renderContract(contract: AcceptanceContract): string {
  const lines = [
    "[ACCEPTANCE CONTRACT]",
    `requirement: ${contract.requirement}`,
    "criteria:",
    ...contract.criteria.map((criterion) => `- ${criterion.id}: \`${criterion.check}\` -> ${criterion.expect}`),
  ];
  if (contract.assumptions.length > 0) {
    lines.push("assumptions:");
    for (const assumption of contract.assumptions) lines.push(`- ${assumption}`);
  }
  if (contract.outOfScope.length > 0) {
    lines.push("out of scope:");
    for (const item of contract.outOfScope) lines.push(`- ${item}`);
  }
  return lines.join("\n");
}

export function latestContract(events: readonly AgentEvent[]): AcceptanceContract | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type === "contract_recorded") {
      return event.contract as AcceptanceContract;
    }
  }
  return null;
}

export function hasContract(events: readonly AgentEvent[]): boolean {
  return events.some((event) => event.type === "contract_recorded");
}

/**
 * Seq of the latest contract seal. The log is append-only and per repository,
 * so a new run sees earlier runs' events; acceptance evidence is valid only if
 * it was recorded *after* the current seal.
 */
export function latestSealSeq(events: readonly AgentEvent[]): number {
  let seq = 0;
  for (const event of events) {
    if (event.type === "contract_recorded" || event.type === "contract_revised") {
      seq = Math.max(seq, event.seq);
    }
  }
  return seq;
}

/**
 * The contract sealed during the current run, if any. A new run may seal a
 * fresh contract for its own tree; a run that already sealed one must not
 * replace it, or a failing model can move the goalposts mid-run.
 */
export function contractForCurrentRun(
  events: readonly AgentEvent[],
): (AcceptanceContract & { seal: string }) | null {
  const start = latestRunStartSeq(events);
  let latest: (AcceptanceContract & { seal: string }) | null = null;
  for (const event of events) {
    if (event.type === "contract_recorded" && event.seq > start) {
      // contract_recorded carries the sealed shape; the log type keeps it
      // opaque so older recordings stay readable.
      latest = event.contract as AcceptanceContract & { seal: string };
    }
  }
  return latest;
}