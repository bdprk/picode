/**
 * Final report. With no human in the loop, this is the only artifact a person
 * reads: what was done, what was proven, what was assumed, what is risky.
 */

import { latestContract, latestSealSeq } from "./acceptance.js";
import type { AgentEvent } from "./events.js";
import { latestLedger } from "./task-ledger.js";
import { measureDegradation, renderMetrics } from "./metrics.js";

export function buildHandoff(
  events: readonly AgentEvent[],
  cacheLine?: string,
  checkpoints?: ReadonlyArray<{ kind: "wip" | "green"; sha: string; label: string }>,
  usageTotals?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; costUSD: number },
): string {
  const contract = latestContract(events);
  const ledger = latestLedger(events);
  // The log is per repository and append-only: this report is about the latest
  // run only, so everything terminal is scoped from the last `run_started`.
  const lastStart = [...events].reverse().find((event) => event.type === "run_started");
  const runSeq = lastStart?.seq ?? 0;
  const scoped = events.filter((event) => event.seq >= runSeq);
  const completion = [...scoped].reverse().find((event) => event.type === "run_completed");
  const failure = [...scoped].reverse().find((event) => event.type === "run_failed");
  const sealSeq = latestSealSeq(events);
  const checks = [...scoped].reverse().find((event) => event.type === "acceptance_checked" && event.seq > sealSeq);
  const compactions = scoped.filter((event) => event.type === "compaction_committed").length;

  const lines: string[] = ["# Handoff"];

  const status =
    completion?.type === "run_completed"
      ? completion.status
      : failure?.type === "run_failed"
        ? "failed"
        : "partial (run did not reach a terminal event)";
  lines.push("", `Status: ${status}`);
  if (failure?.type === "run_failed") {
    lines.push("", `Failure: ${failure.code}`, `- ${failure.message}`);
  }

  if (contract) {
    lines.push("", `Requirement: ${contract.requirement}`);
    const results = checks?.type === "acceptance_checked" ? checks.results : [];
    const failed = results.filter((result) => !result.ok);
    lines.push(`Acceptance: ${results.length - failed.length}/${results.length} passed`);
    for (const result of failed) {
      lines.push(`- FAILED ${result.id}: ${result.check}`);
      lines.push(`  output: ${result.output.split("\n").slice(0, 5).join(" / ")}`);
    }
    if (contract.assumptions.length > 0) {
      lines.push("", "Assumptions made without asking:");
      for (const assumption of contract.assumptions) lines.push(`- ${assumption}`);
    }
    if (contract.outOfScope.length > 0) {
      lines.push("", "Out of scope:");
      for (const item of contract.outOfScope) lines.push(`- ${item}`);
    }
  } else {
    lines.push("", "Acceptance: no contract was recorded");
  }

  if (ledger) {
    const done = ledger.subtasks.filter((subtask) => subtask.status === "done").length;
    const blocked = ledger.subtasks.filter((subtask) => subtask.status === "blocked");
    lines.push("", `Subtasks: ${done}/${ledger.subtasks.length} done`);
    for (const subtask of blocked) {
      lines.push(`- BLOCKED ${subtask.id}: ${subtask.goal} (${subtask.blockedReason ?? "no reason recorded"})`);
    }
    if (ledger.lastGreenCommit) lines.push(`Last green commit: ${ledger.lastGreenCommit}`);
  }

  const revisions = events.filter((event) => event.type === "contract_revised");
  if (revisions.length > 0) {
    lines.push("", `Contract revisions: ${revisions.length}`);
    const last = revisions[revisions.length - 1];
    if (last?.type === "contract_revised") lines.push(`- last reason: ${last.reason}`);
  }

  const rollbacks = events.filter((event) => event.type === "rollback_performed");
  if (rollbacks.length > 0) {
    lines.push("", `Rollbacks: ${rollbacks.length} (last ${rollbacks[rollbacks.length - 1]?.sha.slice(0, 8)})`);
  }

  const parked = [...scoped].reverse().find((event) => event.type === "run_parked");
  if (parked?.type === "run_parked") {
    lines.push("", `Parked: ${parked.reason}`);
    if (parked.detail) lines.push(`- ${parked.detail}`);
  }

  lines.push("", `Compactions: ${compactions}`);
  lines.push(`Degradation: ${renderMetrics(measureDegradation(events))}`);
  if (cacheLine) lines.push(`Cache: ${cacheLine}`);
  if (usageTotals) {
    const cost = usageTotals.costUSD > 0 ? `$${usageTotals.costUSD.toFixed(4)}` : "cost unavailable";
    lines.push(
      `Usage: ${usageTotals.inputTokens} in / ${usageTotals.outputTokens} out / ${usageTotals.cacheReadTokens} cache-read, ${cost}`,
    );
  }
  if (checkpoints && checkpoints.length > 0) {
    const greens = checkpoints.filter((record) => record.kind === "green");
    lines.push(
      `Checkpoints: ${checkpoints.length} total, ${greens.length} green` +
        (greens.length > 0 ? `; last green ${greens[greens.length - 1]?.sha.slice(0, 8)}` : ""),
    );
  }

  const risks: string[] = [];
  if (contract && !checks) risks.push("acceptance checks were never executed");
  if (checks && checks.seq < lastEditSeq(events)) risks.push("acceptance ran before the latest edit");
  if (contract?.assumptions.length) risks.push("behaviour depends on assumptions listed above");
  if (risks.length > 0) {
    lines.push("", "Risks:");
    for (const risk of risks) lines.push(`- ${risk}`);
  }

  return lines.join("\n");
}

function lastEditSeq(events: readonly AgentEvent[]): number {
  let last = 0;
  for (const event of events) {
    if (
      event.type === "tool_completed" &&
      event.status === "success" &&
      (event.name === "edit" || event.name === "write")
    ) {
      last = Math.max(last, event.seq);
    }
  }
  return last;
}