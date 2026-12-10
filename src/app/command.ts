/**
 * Prompt-level commands.
 *
 * A task is free text; a command owns the whole prompt, starting at its first
 * character. Keeping the recognizer pure keeps the CLI thin and the rule
 * testable without a provider.
 */

export interface ManualCompact {
  focus?: string;
}

/**
 * `/compact [focus]` — fold the workspace log into a checkpoint now.
 * Returns null when the prompt is a task, not this command.
 */
export function parseManualCompact(prompt: string): ManualCompact | null {
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(prompt.trim());
  if (!match) return null;
  const focus = match[1]?.trim();
  return focus ? { focus } : {};
}

export interface ManualCompactReport {
  text: string;
  /** True only when summarisation itself failed; an empty log is not an error. */
  failed: boolean;
}

/** What the CLI prints for `/compact`, and whether it exits non-zero. */
export function manualCompactReport(
  result: { compacted: boolean; frozenUpTo: number | null },
  emptyReason: string,
): ManualCompactReport {
  if (result.compacted) {
    return { text: `compacted up to seq ${result.frozenUpTo}`, failed: false };
  }
  const reason = emptyReason.trim();
  return {
    text: `nothing to compact${reason ? ` (${reason})` : ""}`,
    failed: reason.startsWith("every shard failed"),
  };
}