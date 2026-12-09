/**
 * Fact ledger: machine-extracted, non-LLM facts carried across compactions.
 *
 * Narrative summaries drift; identifiers must not. Everything here is derived
 * deterministically from the event log, so it survives any number of
 * compactions without compounding error.
 */

import type { AgentEvent } from "../events.js";

export interface LedgerFile {
  path: string;
  ops: Array<"read" | "write" | "edit">;
  lastSeq: number;
}

export interface LedgerError {
  code: string;
  raw: string;
  resolved: boolean;
  seq: number;
}

export interface LedgerNote {
  text: string;
  seq: number;
}

export interface LedgerCommit {
  sha: string;
  seq: number;
}

export interface FactLedger {
  files: LedgerFile[];
  errors: LedgerError[];
  decisions: LedgerNote[];
  constraints: LedgerNote[];
  commits: LedgerCommit[];
}

const CONSTRAINT_PATTERN =
  /不要|不许|禁止|不得|必须|只能|别再|不许再|must not|must only|do not|don't|never|only/i;
const DECISION_PATTERN =
  /同意|决定|采用|批准|就按|按这个|authorized|approved|decided|go ahead|agree/i;
const ERROR_CODE_PATTERN = /\bE[A-Z0-9_]{2,}\b/;
const FULL_SHA_PATTERN = /\b[0-9a-f]{40}\b/g;
const SHORT_SHA_PATTERN = /\bcommit\s+([0-9a-f]{7,39})\b/gi;

function extractErrorCode(output: string): string {
  const match = ERROR_CODE_PATTERN.exec(output);
  return match?.[0] ?? "TOOL_ERROR";
}

function extractCommits(text: string, seq: number, out: LedgerCommit[]): void {
  for (const match of text.matchAll(FULL_SHA_PATTERN)) {
    const sha = match[0];
    if (sha) out.push({ sha, seq });
  }
  for (const match of text.matchAll(SHORT_SHA_PATTERN)) {
    const sha = match[1];
    if (sha) out.push({ sha, seq });
  }
}

export function extractLedger(events: readonly AgentEvent[]): FactLedger {
  const files = new Map<string, LedgerFile>();
  const errors: LedgerError[] = [];
  const decisions: LedgerNote[] = [];
  const constraints: LedgerNote[] = [];
  const commits: LedgerCommit[] = [];

  for (const event of events) {
    switch (event.type) {
      case "tool_started": {
        const path = typeof event.input["path"] === "string" ? event.input["path"] : undefined;
        if (path && (event.name === "read" || event.name === "write" || event.name === "edit")) {
          const existing = files.get(path) ?? { path, ops: [], lastSeq: 0 };
          if (!existing.ops.includes(event.name)) existing.ops.push(event.name);
          existing.lastSeq = event.seq;
          files.set(path, existing);
        }
        break;
      }
      case "tool_completed": {
        if (event.status === "error") {
          errors.push({
            code: extractErrorCode(event.output),
            raw: event.output.slice(0, 500),
            resolved: false,
            seq: event.seq,
          });
        }
        break;
      }
      case "user_message": {
        if (CONSTRAINT_PATTERN.test(event.text)) constraints.push({ text: event.text, seq: event.seq });
        if (DECISION_PATTERN.test(event.text)) decisions.push({ text: event.text, seq: event.seq });
        extractCommits(event.text, event.seq, commits);
        break;
      }
      case "assistant_message": {
        extractCommits(event.text, event.seq, commits);
        break;
      }
      default:
        break;
    }
  }

  return {
    files: [...files.values()].sort((a, b) => a.lastSeq - b.lastSeq),
    errors,
    decisions,
    constraints,
    commits,
  };
}

/** Compact, deterministic text block. Kept small enough to stay out of compaction. */
export function renderLedger(ledger: FactLedger, maxItems = 12): string {
  const lines: string[] = ["[FACT LEDGER]"];

  const modified = ledger.files.filter((file) => file.ops.some((op) => op !== "read"));
  const readOnly = ledger.files.filter((file) => file.ops.every((op) => op === "read"));

  if (modified.length > 0) {
    lines.push(
      `modified files: ${modified
        .slice(-maxItems)
        .map((file) => `${file.path} (seq ${file.lastSeq})`)
        .join("; ")}`,
    );
  }
  if (readOnly.length > 0) {
    lines.push(`read files: ${readOnly.slice(-maxItems).map((file) => file.path).join("; ")}`);
  }

  const unresolved = ledger.errors.filter((error) => !error.resolved);
  if (unresolved.length > 0) {
    lines.push(
      `errors: ${unresolved
        .slice(-maxItems)
        .map((error) => `${error.code} at seq ${error.seq}: ${error.raw.slice(0, 120)}`)
        .join(" | ")}`,
    );
  }

  if (ledger.constraints.length > 0) {
    lines.push(`user constraints: ${ledger.constraints.slice(-maxItems).map((note) => note.text.slice(0, 200)).join(" | ")}`);
  }
  if (ledger.decisions.length > 0) {
    lines.push(`user decisions: ${ledger.decisions.slice(-maxItems).map((note) => note.text.slice(0, 200)).join(" | ")}`);
  }
  if (ledger.commits.length > 0) {
    lines.push(`commits: ${ledger.commits.slice(-maxItems).map((commit) => commit.sha).join(" ")}`);
  }

  return lines.join("\n");
}

/** Files worth re-mounting after a compaction: most recently read first. */
export function pinsFromLedger(ledger: FactLedger, limit = 5): string[] {
  return ledger.files
    .filter((file) => file.ops.includes("read"))
    .sort((a, b) => b.lastSeq - a.lastSeq)
    .slice(0, limit)
    .map((file) => file.path);
}