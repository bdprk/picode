/**
 * Acceptance contract: the requirement translated into executable checks
 * before any code is written. When there is no human in the loop, this is what
 * decides whether the work is done.
 */

import type { AgentEvent } from "./events.js";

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

export function validateContract(contract: AcceptanceContract): ContractValidation {
  const errors: string[] = [];
  if (!contract.requirement.trim()) errors.push("requirement must not be empty");
  if (contract.criteria.length === 0) errors.push("at least one acceptance criterion is required");
  for (const criterion of contract.criteria) {
    if (!criterion.id.trim()) errors.push("criterion id must not be empty");
    if (!criterion.check.trim()) errors.push(`criterion ${criterion.id || "(unnamed)"} has no runnable check`);
    if (!criterion.expect.trim()) errors.push(`criterion ${criterion.id || "(unnamed)"} has no expected result`);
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