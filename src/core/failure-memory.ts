/**
 * Failure memory with normalized fingerprints.
 *
 * "Retry once, then change approach" only works if the runtime can tell that
 * two failures are the *same* failure. Raw error text cannot: paths, line
 * numbers, durations, and temp dirs differ every run. Normalizing first is what
 * makes the rule meaningful.
 */

import type { AgentEvent } from "./events.js";

export interface FailureFingerprint {
  /** Stable identity across runs: code + normalized message shape. */
  key: string;
  code: string;
  toolName: string;
  /** The first meaningful line, normalized. */
  message: string;
}

export interface FailureRecord extends FailureFingerprint {
  attempts: number;
  firstSeq: number;
  lastSeq: number;
  /** Approaches already tried, as short labels. */
  approaches: string[];
  resolved: boolean;
}

const NOISE: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // Absolute POSIX and Windows paths.
  { pattern: /[A-Za-z]:\\[^\s:]+/g, replacement: "<path>" },
  { pattern: /(?:\.{0,2}\/)[^\s:]+\.(?:ts|tsx|js|mjs|json|py|go|rs|java|md)\b/g, replacement: "<file>" },
  // Line/column references keep the file but drop the numbers.
  { pattern: /:\d+:\d+\b/g, replacement: ":<l>:<c>" },
  { pattern: /:\d+\b/g, replacement: ":<l>" },
  // Durations, timings, ports, pids, ids.
  { pattern: /\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|milliseconds)\b/g, replacement: "<duration>" },
  { pattern: /\blocalhost:\d+\b/g, replacement: "localhost:<port>" },
  { pattern: /\b\d{13,}\b/g, replacement: "<id>" },
  { pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, replacement: "<uuid>" },
  { pattern: /\/tmp\/[^\s]+/g, replacement: "<tmp>" },
  { pattern: /%TEMP%\\[^\s]+/g, replacement: "<tmp>" },
  // Counts that vary with retries.
  { pattern: /\b\d+\s+(?:failing|passing|failed|passed)\b/g, replacement: "<count> failed" },
];

export function normalizeFailure(text: string): string {
  let out = text;
  for (const rule of NOISE) out = out.replace(rule.pattern, rule.replacement);
  return out.trim().replace(/\s+/g, " ").slice(0, 400);
}

function firstMeaningfulLine(output: string): string {
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(at |\s+at |stack:|traceback)/i.test(trimmed)) continue;
    return trimmed;
  }
  return output.trim().slice(0, 200);
}

const CODE_PATTERN = /\bE[A-Z0-9_]{2,}\b/;

/** Derive a fingerprint from a failed tool result. Deterministic, no network. */
export function fingerprintFailure(toolName: string, output: string): FailureFingerprint {
  const code = CODE_PATTERN.exec(output)?.[0] ?? "TOOL_ERROR";
  const message = normalizeFailure(firstMeaningfulLine(output));
  return { key: `${toolName}:${code}:${message}`, code, toolName, message };
}

/** Short description of what was attempted, for the failure record. */
function describeAttempt(name: string, input: Record<string, unknown> | undefined): string {
  if (!input) return name;
  const command = typeof input["command"] === "string" ? input["command"] : undefined;
  if (command) return command.slice(0, 160);
  const path = typeof input["path"] === "string" ? input["path"] : undefined;
  if (path) return `${name} ${path}`;
  const keys = Object.keys(input);
  return keys.length > 0 ? `${name} ${JSON.stringify(input).slice(0, 140)}` : name;
}

/** Fold every failed tool result in the log into a fingerprint history. */
export function collectFailures(events: readonly AgentEvent[]): FailureRecord[] {
  const records = new Map<string, FailureRecord>();
  const attemptsByCall = new Map<string, string>();

  for (const event of events) {
    if (event.type === "tool_started") {
      attemptsByCall.set(event.toolCallId, describeAttempt(event.name, event.input));
      continue;
    }
    if (event.type !== "tool_completed" || event.status !== "error") continue;
    const print = fingerprintFailure(event.name, event.output);
    const approach = attemptsByCall.get(event.toolCallId) ?? event.name;
    const existing = records.get(print.key);
    if (existing) {
      existing.attempts += 1;
      existing.lastSeq = event.seq;
      if (!existing.approaches.includes(approach)) existing.approaches.push(approach);
    } else {
      records.set(print.key, {
        ...print,
        attempts: 1,
        firstSeq: event.seq,
        lastSeq: event.seq,
        approaches: [approach],
        resolved: false,
      });
    }
  }

  // A failure is "resolved" when the same tool later succeeds. Collect the last
  // success per tool in one pass: checking every record against the whole log
  // would be quadratic on a long session.
  const lastSuccessByTool = new Map<string, number>();
  for (const event of events) {
    if (event.type === "tool_completed" && event.status === "success") {
      lastSuccessByTool.set(event.name, event.seq);
    }
  }
  for (const record of records.values()) {
    const lastSuccess = lastSuccessByTool.get(record.toolName);
    record.resolved = lastSuccess !== undefined && lastSuccess > record.lastSeq;
  }

  return [...records.values()].sort((a, b) => b.lastSeq - a.lastSeq);
}

export interface FailureGuidance {
  /** Fingerprints the agent must not repeat verbatim. */
  exhausted: FailureRecord[];
  /** Fingerprints seen twice: change approach, do not retry. */
  repeated: FailureRecord[];
}

export function failureGuidance(events: readonly AgentEvent[], retryAllowance = 1): FailureGuidance {
  const records = collectFailures(events).filter((record) => !record.resolved);
  return {
    exhausted: records.filter((record) => record.attempts > retryAllowance),
    repeated: records.filter((record) => record.attempts > 1),
  };
}

/** Compact block injected into the stable prefix so the model sees its own history. */
export function renderFailures(records: readonly FailureRecord[], maxItems = 6): string {
  const unresolved = records.filter((record) => !record.resolved);
  if (unresolved.length === 0) return "";
  const lines = ["[FAILURE MEMORY]"];
  for (const record of unresolved.slice(0, maxItems)) {
    const tried = record.approaches.length > 0 ? ` | tried: ${record.approaches.slice(0, 3).join(" / ")}` : "";
    lines.push(
      `- ${record.code} via ${record.toolName} x${record.attempts} (seq ${record.firstSeq}-${record.lastSeq}): ${record.message.slice(0, 160)}${tried}`,
    );
  }
  lines.push("Do not repeat these attempts; change approach or mark the subtask blocked.");
  return lines.join("\n");
}