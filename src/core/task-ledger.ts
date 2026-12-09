/**
 * Task ledger: the durable answer to "where am I". Written to the event log as
 * snapshots, so a restart or a compaction can always rebuild it.
 */

import type { AgentEvent } from "./events.js";

export type SubtaskStatus = "todo" | "doing" | "done" | "blocked";

export interface Subtask {
  id: string;
  goal: string;
  status: SubtaskStatus;
  touchedFiles: string[];
  verifyCmd?: string;
  blockedReason?: string;
}

export interface TaskLedger {
  requirement: string;
  subtasks: Subtask[];
  /** Verbatim user constraints, never summarized. */
  constraints: string[];
  openQuestions: string[];
  lastGreenCommit?: string;
}

export function createLedger(requirement: string, constraints: string[] = []): TaskLedger {
  return { requirement, subtasks: [], constraints, openQuestions: [] };
}

export function addSubtask(ledger: TaskLedger, subtask: Omit<Subtask, "status" | "touchedFiles"> & {
  status?: SubtaskStatus;
  touchedFiles?: string[];
}): TaskLedger {
  return {
    ...ledger,
    subtasks: [...ledger.subtasks, { status: "todo", touchedFiles: [], ...subtask }],
  };
}

export function setSubtaskStatus(
  ledger: TaskLedger,
  id: string,
  status: SubtaskStatus,
  reason?: string,
): TaskLedger {
  return {
    ...ledger,
    subtasks: ledger.subtasks.map((subtask) =>
      subtask.id === id
        ? { ...subtask, status, ...(status === "blocked" && reason ? { blockedReason: reason } : {}) }
        : subtask,
    ),
  };
}

export function touchFiles(ledger: TaskLedger, id: string, paths: string[]): TaskLedger {
  return {
    ...ledger,
    subtasks: ledger.subtasks.map((subtask) =>
      subtask.id === id
        ? { ...subtask, touchedFiles: [...new Set([...subtask.touchedFiles, ...paths])] }
        : subtask,
    ),
  };
}

export function setLastGreenCommit(ledger: TaskLedger, sha: string): TaskLedger {
  return { ...ledger, lastGreenCommit: sha };
}

export function hasOpenWork(ledger: TaskLedger): boolean {
  return ledger.subtasks.some((subtask) => subtask.status !== "done" && subtask.status !== "blocked");
}

export function renderLedger(ledger: TaskLedger): string {
  const lines = [
    "[TASK LEDGER]",
    `requirement: ${ledger.requirement}`,
    "subtasks:",
    ...ledger.subtasks.map((subtask) => {
      const marker = subtask.status === "done" ? "x" : " ";
      const extra = subtask.blockedReason ? ` (blocked: ${subtask.blockedReason})` : "";
      return `- [${marker}] ${subtask.id} (${subtask.status})${extra} ${subtask.goal}` +
        (subtask.touchedFiles.length > 0 ? ` | files: ${subtask.touchedFiles.join(", ")}` : "");
    }),
  ];
  if (ledger.constraints.length > 0) lines.push(`constraints: ${ledger.constraints.join(" | ")}`);
  if (ledger.openQuestions.length > 0) lines.push(`open questions: ${ledger.openQuestions.join(" | ")}`);
  if (ledger.lastGreenCommit) lines.push(`last green commit: ${ledger.lastGreenCommit}`);
  return lines.join("\n");
}

export function latestLedger(events: readonly AgentEvent[]): TaskLedger | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type === "task_updated") return event.ledger as TaskLedger;
  }
  return null;
}